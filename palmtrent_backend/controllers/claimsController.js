// controllers/claimsController.js
const InsuranceClaim = require('../models/InsuranceClaim');
const Booking = require('../models/Booking');
const { recordAudit } = require('../services/auditService');
const { assertBookingTransition } = require('../services/flowControlService');
const escrowService = require('../services/escrowService');
const notificationService = require('../services/notificationService');
const { finalizeUploadedFiles } = require('../services/uploadFinalizationService');
const insurerClaimService = require('../services/insurerClaimService');
const { isPlatformAdministrator } = require('../utils/platformAccess');

// Statuses after which a case no longer holds escrow or blocks a new claim
const CLOSED_CLAIM_STATUSES = ['closed', 'withdrawn', 'rejected', 'paid', 'insurer_rejected'];
const CLAIM_DOCUMENT_TYPES = ['photo_damage', 'photo_cargo', 'delivery_receipt', 'police_report', 'invoice', 'waybill', 'driver_statement', 'other'];

function idOf(value) {
  const id = value?._id || value;
  return id ? id.toString() : undefined;
}

// Platform disputes share the InsuranceClaim model but are settled by
// Palmtrent; everything else is an insurance claim decided by the insurer.
function isInsuranceClaim(claim) {
  return claim?.metadata?.caseType !== 'platform_dispute';
}

function mapDisputeCategoryToIncident(category) {
  const map = {
    payment_issue: 'other',
    service_quality: 'other',
    unprofessional_conduct: 'other',
    late_delivery: 'delay',
    cargo_damage: 'damage',
    cargo_missing: 'loss',
    wrong_delivery: 'partial_loss',
    booking_issue: 'other',
    other: 'other'
  };
  return map[category] || 'other';
}

function canAccessBooking(booking, userId) {
  return booking.user?._id?.toString() === userId ||
    booking.user?.toString?.() === userId ||
    booking.shipper?._id?.toString() === userId ||
    booking.shipper?.toString?.() === userId ||
    booking.transporter?._id?.toString() === userId ||
    booking.transporter?.toString?.() === userId;
}

function getBookingCounterparty(booking, userId) {
  const claimantIsTransporter = booking.transporter?._id?.toString() === userId ||
    booking.transporter?.toString?.() === userId;
  const counterparty = claimantIsTransporter ? booking.shipper || booking.user : booking.transporter;

  if (!counterparty) return undefined;
  return {
    user: counterparty._id || counterparty,
    name: counterparty.fullName || counterparty.name,
    email: counterparty.email,
    phone: counterparty.phone,
    role: claimantIsTransporter ? 'shipper' : 'transporter'
  };
}

// Disputes filed after completion leave the booking 'completed' (earnings,
// ratings and reports key off it); the claim and escrow hold carry the dispute.
function getDisputeBookingStatus(currentStatus) {
  if (currentStatus === 'completed') return currentStatus;
  assertBookingTransition(currentStatus, 'disputed');
  return 'disputed';
}

// Notification failures are logged and never fail the dispute request.
async function notifyClaimUsers(userIds, claim, title, body) {
  const recipients = [...new Set(userIds.filter(Boolean).map(id => (id._id || id).toString()))];
  await Promise.all(recipients.map(userId =>
    notificationService.notify(userId, 'claim_update', title, body, {
      claimId: claim._id?.toString(),
      claimReference: claim.claimReference,
      bookingId: (claim.booking?._id || claim.booking)?.toString()
    }).catch(error => console.error('Dispute notification failed:', error.message))
  ));
}

const OPEN_DISPUTE_STATUSES = ['submitted', 'under_review', 'additional_info_required'];
// Platform dispute lifecycle (Disputes desk / admin status endpoint)
const DISPUTE_TRANSITIONS = {
  submitted: ['under_review', 'additional_info_required', 'approved', 'partially_approved', 'rejected', 'closed'],
  under_review: ['additional_info_required', 'approved', 'partially_approved', 'rejected', 'closed'],
  additional_info_required: ['under_review', 'approved', 'partially_approved', 'rejected', 'closed'],
  approved: ['paid', 'closed'],
  partially_approved: ['paid', 'closed'],
  rejected: ['closed'],
  paid: ['closed'],
  closed: [],
  withdrawn: []
};
const DISPUTE_RULING_STATUSES = ['approved', 'partially_approved', 'rejected'];

function disputeClaimedValue(claimedValue, booking) {
  const value = Number(claimedValue || booking.cargoDetails?.value || 0);
  return Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : 0;
}

// Puts a booking that a dispute moved to 'disputed' back where it was once
// the dispute is over (withdrawn or ruled), unless another dispute is open.
// Never throws: the dispute outcome is already saved.
async function restoreBookingAfterDispute(claim) {
  const previous = claim.metadata?.previousBookingStatus;
  if (!previous) return;
  try {
    const bookingId = claim.booking?._id || claim.booking;
    const otherOpen = await InsuranceClaim.findOne({
      booking: bookingId,
      _id: { $ne: claim._id },
      'metadata.caseType': 'platform_dispute',
      status: { $in: OPEN_DISPUTE_STATUSES }
    });
    if (otherOpen) return;
    const booking = await Booking.findById(bookingId);
    if (booking && booking.status === 'disputed') {
      booking.status = previous;
      await booking.save();
    }
  } catch (error) {
    console.error('Restoring booking after dispute failed:', error.message);
  }
}

async function holdEscrowForClaim(booking, claim, userId, reason, description) {
  try {
    const escrow = await escrowService.raiseDispute(booking._id, userId, reason, description);
    claim.metadata = {
      ...(claim.metadata || {}),
      escrowHold: {
        status: 'held',
        escrow: escrow._id,
        escrowReference: escrow.escrowReference,
        heldAt: new Date()
      }
    };
  } catch (error) {
    claim.metadata = {
      ...(claim.metadata || {}),
      escrowHold: {
        status: 'not_held',
        reason: error.message,
        checkedAt: new Date()
      }
    };
  }
}

exports.createDispute = async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      bookingId,
      category,
      issueType,
      description,
      desiredOutcome,
      claimedValue
    } = req.body;

    const disputeCategory = category || issueType;

    if (!bookingId || !disputeCategory || !description) {
      return res.status(400).json({
        success: false,
        message: 'bookingId, category, and description are required'
      });
    }

    const booking = await Booking.findById(bookingId)
      .populate('user')
      .populate('shipper')
      .populate('transporter');

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    if (!canAccessBooking(booking, userId)) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to file a dispute for this booking'
      });
    }

    // Only a withdrawn dispute can be filed again. A ruled (or closed) dispute
    // is final: re-filing would put the escrow back on hold after the payout
    // was decided.
    const existingDispute = await InsuranceClaim.findOne({
      booking: bookingId,
      'metadata.caseType': 'platform_dispute',
      status: { $ne: 'withdrawn' }
    });
    if (existingDispute) {
      const stillOpen = OPEN_DISPUTE_STATUSES.includes(existingDispute.status);
      return res.status(409).json({
        success: false,
        message: stillOpen
          ? 'An active dispute already exists for this booking'
          : 'A dispute on this booking has already been decided',
        data: {
          claimId: existingDispute._id,
          claimReference: existingDispute.claimReference,
          status: existingDispute.status
        }
      });
    }

    let nextBookingStatus;
    try {
      nextBookingStatus = getDisputeBookingStatus(booking.status);
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: `A dispute cannot be filed while the booking is ${booking.status}`
      });
    }

    const isTransporter = booking.transporter?._id?.toString() === userId;
    const finalizedFiles = await finalizeUploadedFiles(req.files || [], 'claims');
    const uploadedDocuments = finalizedFiles.map(file => ({
      type: file.mimetype === 'application/pdf' ? 'other' : 'photo_damage',
      name: file.originalName,
      url: file.url,
      uploadedAt: new Date(),
      storageKey: file.key,
      storageProvider: file.provider
    }));

    const claim = new InsuranceClaim({
      booking: bookingId,
      policy: {
        providerCode: booking.insurance?.provider || 'PLATFORM',
        providerName: booking.insurance?.provider || 'Palmtrent Dispute Desk',
        coverageType: booking.insurance?.required ? 'insured_dispute' : 'platform_dispute',
        premium: booking.insurance?.premium || 0
      },
      claimant: {
        user: userId,
        name: req.user.fullName,
        email: req.user.email,
        phone: req.user.phone,
        role: isTransporter ? 'transporter' : 'shipper'
      },
      respondent: getBookingCounterparty(booking, userId),
      incident: {
        type: mapDisputeCategoryToIncident(disputeCategory),
        description,
        dateOccurred: new Date(),
        locationDescription: booking.route?.pickup?.address || booking.route?.delivery?.address
      },
      cargo: {
        description: booking.cargoDetails?.description || booking.cargoDetails?.type,
        declaredValue: booking.cargoDetails?.value || 0,
        claimedValue: disputeClaimedValue(claimedValue, booking)
      },
      documents: uploadedDocuments,
      status: 'submitted',
      timeline: {
        submittedAt: new Date()
      },
      metadata: {
        caseType: 'platform_dispute',
        category: disputeCategory,
        desiredOutcome,
        // Restored when the dispute closes so the trip can carry on
        ...(booking.status !== nextBookingStatus ? { previousBookingStatus: booking.status } : {})
      }
    });

    claim.setSLADeadlines();
    await holdEscrowForClaim(booking, claim, userId, disputeCategory, description);
    await claim.save();

    if (booking.status !== nextBookingStatus) {
      booking.status = nextBookingStatus;
      await booking.save();
    }

    await recordAudit({
      actor: req.user,
      action: 'dispute.created',
      entityType: 'InsuranceClaim',
      entityId: claim._id,
      entityRef: claim.claimReference,
      after: { status: claim.status, booking: booking._id, bookingStatus: booking.status, category: disputeCategory },
      req
    });

    await notifyClaimUsers(
      [claim.respondent?.user],
      claim,
      'Dispute filed',
      `A dispute (${claim.claimReference}) was filed on booking ${booking.bookingReference || booking._id}. Open the app to respond.`
    );

    res.status(201).json({
      success: true,
      message: 'Dispute submitted successfully',
      data: {
        claimId: claim._id,
        claimReference: claim.claimReference,
        status: claim.status,
        documents: uploadedDocuments.length
      }
    });
  } catch (error) {
    console.error('Error creating dispute:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to submit dispute'
    });
  }
};

// Insurance cover runs from pickup to delivery, so claims are only filed once the
// cargo has been collected.
const CLAIMABLE_BOOKING_STATUSES = ['pickup_started', 'picked_up', 'in_progress', 'in_transit', 'arrived_delivery', 'delivered', 'completed', 'disputed'];
const INSURANCE_INCIDENT_TYPES = ['damage', 'loss', 'theft', 'partial_loss', 'contamination', 'delay', 'other'];
const MAX_CLAIM_ITEMS = 50;
const MAX_CLAIM_DOCUMENTS = 10;
// Total evidence across the life of a case (initial upload + later additions)
const MAX_CASE_DOCUMENTS = 30;
// Allow for a phone clock that runs slightly ahead of the server
const INCIDENT_CLOCK_SKEW_MS = 10 * 60 * 1000;

function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function roundMoney(value) {
  return Math.round(value * 100) / 100;
}

// The most the insurer covers on this booking: the issued policy's cover, else the
// cover recorded at booking, else the declared cargo value. 0 means unknown.
function coverageLimitFor(booking, policy) {
  const candidates = [policy?.coverageAmount, booking.insurance?.coverage, booking.cargoDetails?.value];
  const limit = candidates.map(Number).find(value => Number.isFinite(value) && value > 0);
  return limit || 0;
}

function parseClaimItems(items) {
  if (items === undefined || items === null) return { items: [] };
  if (!Array.isArray(items)) return { error: 'itemsAffected must be a list' };
  if (items.length > MAX_CLAIM_ITEMS) return { error: `List at most ${MAX_CLAIM_ITEMS} affected items` };

  const parsed = [];
  for (const [index, item] of items.entries()) {
    const label = `Item ${index + 1}`;
    const name = cleanText(item?.name, 200);
    if (!name) return { error: `${label}: enter what was damaged or lost` };
    const quantity = item?.quantity === undefined || item?.quantity === '' ? 1 : Number(item.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) return { error: `${label}: quantity must be more than 0` };
    const unitValue = item?.unitValue === undefined || item?.unitValue === '' ? undefined : Number(item.unitValue);
    if (unitValue !== undefined && (!Number.isFinite(unitValue) || unitValue < 0)) {
      return { error: `${label}: value must be a positive number` };
    }
    const totalValue = item?.totalValue === undefined || item?.totalValue === ''
      ? roundMoney(quantity * (unitValue || 0))
      : Number(item.totalValue);
    if (!Number.isFinite(totalValue) || totalValue < 0) return { error: `${label}: value must be a positive number` };
    parsed.push({
      name,
      quantity,
      unitValue: unitValue === undefined ? undefined : roundMoney(unitValue),
      totalValue: roundMoney(totalValue),
      condition: cleanText(item?.condition, 200) || undefined
    });
  }
  return { items: parsed };
}

// Evidence must be the caller's own /uploads/claims files (as for uploadDocument):
// attaching a URL grants claim parties read access to that file.
function parseClaimDocuments(documents, userId) {
  if (documents === undefined || documents === null) return { documents: [] };
  if (!Array.isArray(documents)) return { error: 'documents must be a list' };
  if (documents.length > MAX_CLAIM_DOCUMENTS) return { error: `Attach at most ${MAX_CLAIM_DOCUMENTS} files` };

  const parsed = [];
  for (const document of documents) {
    const url = ownClaimUploadPath(document?.url || document?.documentUrl, userId);
    if (!url) {
      return { error: 'Upload each file to /uploads/claims first, then attach the returned path' };
    }
    const type = document?.type || document?.documentType;
    parsed.push({
      type: CLAIM_DOCUMENT_TYPES.includes(type) ? type : 'other',
      name: String(document?.name || document?.documentName || url.split('/').pop()).slice(0, 200),
      url,
      uploadedAt: new Date()
    });
  }
  return { documents: parsed };
}

function hasClaimPhoto(claim) {
  return (claim.documents || []).some(document => String(document?.type || '').startsWith('photo'));
}

// Moves a draft insurance claim to submitted and holds the job payment in escrow
// while Palmtrent and the insurer handle it. The caller saves the claim.
async function markClaimSubmitted(claim, booking, userId) {
  claim.status = 'submitted';
  claim.timeline.submittedAt = new Date();
  // SLA clocks run from submission: a draft can sit for days before it is sent.
  if (typeof claim.setSLADeadlines === 'function') claim.setSLADeadlines();
  if (booking) {
    await holdEscrowForClaim(
      booking,
      claim,
      userId,
      claim.incident?.type || 'insurance_claim',
      claim.incident?.description || 'Insurance claim submitted'
    );
  }
}

function notifyClaimSubmitted(claim) {
  return notifyClaimUsers(
    [claim.claimant?.user],
    claim,
    'Insurance claim received',
    `Claim ${claim.claimReference} was submitted. Palmtrent will review it and send it to your insurer.`
  );
}

// Create a new insurance claim. With submit: true (the mobile form) the claim is
// submitted straight away; otherwise it stays a draft until /:claimId/submit.
exports.createClaim = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const userId = req.user.id;
    const body = req.body || {};
    const submit = body.submit === true || body.submit === 'true';
    const badRequest = (message, data) => res.status(400).json({ success: false, message, ...(data ? { data } : {}) });

    const incidentType = body.incidentType;
    if (!INSURANCE_INCIDENT_TYPES.includes(incidentType)) {
      return badRequest('Choose what happened: damage, loss, theft or other');
    }
    const incidentDescription = cleanText(body.incidentDescription, 4000);
    if (incidentDescription.length < 10) {
      return badRequest('Describe what happened (at least 10 characters)');
    }
    const incidentDate = new Date(body.incidentDate);
    if (!body.incidentDate || Number.isNaN(incidentDate.getTime())) {
      return badRequest('Enter the date and time of the incident');
    }
    if (incidentDate.getTime() > Date.now() + INCIDENT_CLOCK_SKEW_MS) {
      return badRequest('The incident date cannot be in the future');
    }
    const locationDescription = cleanText(body.locationDescription, 500);
    // Optional GPS position of the incident, stored as a GeoJSON point
    let incidentLocation;
    if (body.locationCoordinates) {
      const latitude = Number(body.locationCoordinates.latitude);
      const longitude = Number(body.locationCoordinates.longitude);
      if (!(Math.abs(latitude) <= 90) || !(Math.abs(longitude) <= 180) || (latitude === 0 && longitude === 0)) {
        return badRequest('The incident location coordinates are not valid');
      }
      incidentLocation = { type: 'Point', coordinates: [longitude, latitude] };
    }
    const policeReportNumber = cleanText(body.policeReportNumber, 100);
    if (incidentType === 'theft' && !policeReportNumber) {
      return badRequest('A police report number is required for theft claims');
    }
    if (submit && body.declarationAccepted !== true) {
      return badRequest('Confirm the declaration that the information in your claim is true');
    }

    const itemResult = parseClaimItems(body.itemsAffected);
    if (itemResult.error) return badRequest(itemResult.error);
    const itemsAffected = itemResult.items;

    const documentResult = parseClaimDocuments(body.documents, userId);
    if (documentResult.error) return badRequest(documentResult.error);

    const itemsTotal = roundMoney(itemsAffected.reduce((sum, item) => sum + (item.totalValue || 0), 0));
    const claimedValue = body.claimedValue === undefined || body.claimedValue === null || body.claimedValue === ''
      ? itemsTotal
      : Number(body.claimedValue);
    if (!Number.isFinite(claimedValue) || claimedValue <= 0) {
      return badRequest('Enter the amount you are claiming');
    }

    // Get booking with insurance details
    const booking = await Booking.findById(bookingId)
      .populate('user')
      .populate('transporter');

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    // Determine claimant role
    const isShipper = idOf(booking.user) === userId || idOf(booking.shipper) === userId;
    const isTransporter = idOf(booking.transporter) === userId;

    if (!isShipper && !isTransporter) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to file a claim for this booking'
      });
    }

    // Check if booking has insurance
    if (!booking.insurance?.required && !booking.insurance?.selected) {
      return badRequest('This booking does not have insurance coverage. Raise a dispute with Palmtrent instead.');
    }

    if (!CLAIMABLE_BOOKING_STATUSES.includes(booking.status)) {
      return badRequest('Insurance cover starts at pickup. A claim can be filed once the cargo has been collected.');
    }

    // Check if claim already exists (platform disputes and withdrawn claims don't count)
    const existingClaim = await InsuranceClaim.findOne({
      booking: bookingId,
      'claimant.user': userId,
      'metadata.caseType': { $ne: 'platform_dispute' },
      status: { $ne: 'withdrawn' }
    });

    if (existingClaim) {
      return badRequest('A claim has already been filed for this booking', {
        claimId: existingClaim._id,
        claimReference: existingClaim.claimReference
      });
    }

    // Link the issued policy and its insurer so the claim can be sent to them
    const issuedPolicy = await insurerClaimService.resolvePolicy({ booking: booking._id }, booking);
    const provider = await insurerClaimService.resolveProvider({}, booking, issuedPolicy);

    const coverageLimit = coverageLimitFor(booking, issuedPolicy);
    if (coverageLimit && claimedValue > coverageLimit) {
      return badRequest(
        `The amount claimed (USD ${roundMoney(claimedValue).toFixed(2)}) is more than this booking's insurance cover of USD ${roundMoney(coverageLimit).toFixed(2)}`,
        { coverageLimit }
      );
    }

    if (submit && !documentResult.documents.some(document => document.type.startsWith('photo'))) {
      return badRequest('At least one photo is required to submit the claim');
    }

    // Create claim
    const claim = new InsuranceClaim({
      booking: bookingId,
      policy: {
        policyId: issuedPolicy?._id,
        policyNumber: issuedPolicy?.policyNumber || booking.insurance.policyNumber,
        providerId: provider?._id,
        providerCode: provider?.code || booking.insurance.provider || 'ZIMNAT',
        providerName: provider?.displayName || booking.insurance.providerName || 'Zimnat Lion Insurance',
        coverageType: issuedPolicy?.coverageType || booking.insurance.coverageType || 'standard',
        coveragePercentage: booking.insurance.coveragePercentage || 85,
        premium: issuedPolicy?.premium ?? booking.insurance.premium,
        excess: issuedPolicy?.excess ?? booking.insurance.excess ?? 0
      },
      claimant: {
        user: userId,
        name: req.user.fullName,
        email: req.user.email,
        phone: req.user.phone,
        role: isShipper ? 'shipper' : 'transporter'
      },
      respondent: getBookingCounterparty(booking, userId),
      incident: {
        type: incidentType,
        description: incidentDescription,
        dateOccurred: incidentDate,
        locationDescription: locationDescription || undefined,
        location: incidentLocation,
        reportedToPolice: !!policeReportNumber,
        policeReportNumber: policeReportNumber || undefined
      },
      cargo: {
        description: booking.cargoDetails?.description,
        declaredValue: booking.cargoDetails?.value,
        claimedValue: roundMoney(claimedValue),
        itemsAffected
      },
      documents: documentResult.documents,
      status: 'draft',
      timeline: { incidentDate },
      metadata: {
        caseType: 'insurance_claim',
        coverageLimit: coverageLimit || undefined,
        ...(cleanText(body.safetyReportId, 64) ? { safetyReport: cleanText(body.safetyReportId, 64) } : {}),
        ...(body.declarationAccepted === true ? { declaration: { accepted: true, acceptedAt: new Date() } } : {})
      }
    });

    // Check if reported within 24 hours
    claim.checkReportingTimeline();

    // Set SLA deadlines
    claim.setSLADeadlines();

    if (submit) await markClaimSubmitted(claim, booking, userId);

    await claim.save();

    if (submit) await notifyClaimSubmitted(claim);

    res.status(201).json({
      success: true,
      message: submit
        ? 'Claim submitted. Palmtrent will review it and send it to your insurer.'
        : 'Claim created. Please upload supporting documents to submit.',
      data: {
        claimId: claim._id,
        claimReference: claim.claimReference,
        status: claim.status,
        documents: claim.documents.length,
        message: submit
          ? 'Claim submitted. Palmtrent will review it and send it to your insurer.'
          : 'Claim created. Please upload supporting documents to submit.'
      }
    });

  } catch (error) {
    console.error('Error creating claim:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to create claim'
    });
  }
};

// Upload document to claim
exports.uploadDocument = async (req, res) => {
  try {
    const { claimId } = req.params;
    const { documentType, documentName, documentUrl } = req.body;
    const userId = req.user.id;

    const claim = await InsuranceClaim.findById(claimId);

    if (!claim) {
      return res.status(404).json({
        success: false,
        message: 'Claim not found'
      });
    }

    const isClaimant = claim.claimant.user.toString() === userId;
    const isRespondent = claim.respondent?.user?.toString() === userId;
    if (!isClaimant && !isRespondent) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to upload documents to this claim'
      });
    }

    if (CLOSED_CLAIM_STATUSES.includes(claim.status)) {
      return res.status(400).json({
        success: false,
        message: 'This case is closed and no longer accepts documents'
      });
    }
    if ((claim.documents || []).length >= MAX_CASE_DOCUMENTS) {
      return res.status(400).json({
        success: false,
        message: `A case can hold at most ${MAX_CASE_DOCUMENTS} documents`
      });
    }

    // Only the caller's own /uploads/claims files can be attached: attaching a
    // URL grants claim parties read access to that file.
    const url = ownClaimUploadPath(documentUrl, userId);
    if (!url) {
      return res.status(400).json({
        success: false,
        message: 'Upload the file to /uploads/claims first, then attach the returned path'
      });
    }

    claim.documents.push({
      type: CLAIM_DOCUMENT_TYPES.includes(documentType) ? documentType : 'other',
      name: String(documentName || url.split('/').pop()).slice(0, 200),
      url,
      uploadedAt: new Date()
    });

    if (isClaimant) markAdditionalInfoReceived(claim);

    await claim.save();

    const view = toPartyView(claim, userId);
    res.json({
      success: true,
      data: {
        status: view.status,
        documents: view.documents
      },
      message: 'Document uploaded successfully'
    });

  } catch (error) {
    console.error('Error uploading document:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to upload document'
    });
  }
};

// Submit claim for review
exports.submitClaim = async (req, res) => {
  try {
    const { claimId } = req.params;
    const userId = req.user.id;

    const claim = await InsuranceClaim.findById(claimId);

    if (!claim) {
      return res.status(404).json({
        success: false,
        message: 'Claim not found'
      });
    }

    if (claim.claimant.user.toString() !== userId) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized'
      });
    }

    if (claim.status !== 'draft') {
      return res.status(400).json({
        success: false,
        message: 'Claim has already been submitted'
      });
    }

    // Validate required documents
    if (!hasClaimPhoto(claim)) {
      return res.status(400).json({
        success: false,
        message: 'At least one photo is required to submit the claim'
      });
    }

    const booking = await Booking.findById(claim.booking);
    await markClaimSubmitted(claim, booking, userId);

    await claim.save();

    await notifyClaimSubmitted(claim);

    res.json({
      success: true,
      data: {
        claimReference: claim.claimReference,
        status: claim.status,
        sla: claim.sla
      },
      message: 'Claim submitted successfully. You will be notified of updates.'
    });

  } catch (error) {
    console.error('Error submitting claim:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to submit claim'
    });
  }
};

// Get claim details
exports.getClaim = async (req, res) => {
  try {
    const { claimId } = req.params;
    const userId = req.user.id;

    const claim = await InsuranceClaim.findById(claimId)
      .populate('booking', 'bookingReference route cargoDetails user shipper transporter')
      .populate('claimant.user', 'name email phone');

    if (!claim) {
      return res.status(404).json({
        success: false,
        message: 'Claim not found'
      });
    }

    // Check access
    const isClaimant = idOf(claim.claimant?.user) === userId;
    const isRespondent = idOf(claim.respondent?.user) === userId;
    const isAdmin = isPlatformAdministrator(req.user);
    const isBookingParty = Boolean(claim.booking) && canAccessBooking(claim.booking, userId);

    if (!isClaimant && !isRespondent && !isAdmin && !isBookingParty) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to view this claim'
      });
    }

    res.json({
      success: true,
      data: isAdmin ? claim : toPartyView(claim, userId)
    });

  } catch (error) {
    console.error('Error getting claim:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get claim details'
    });
  }
};

// Get my claims
exports.getMyClaims = async (req, res) => {
  try {
    const userId = req.user.id;
    const { status, type, role } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));

    // Claims the user filed and cases filed against them (respondent)
    const parties = role === 'claimant'
      ? [{ 'claimant.user': userId }]
      : role === 'respondent'
        ? [{ 'respondent.user': userId }]
        : [{ 'claimant.user': userId }, { 'respondent.user': userId }];
    const query = { $or: parties };
    if (status) query.status = String(status);
    if (type === 'dispute') query['metadata.caseType'] = 'platform_dispute';
    if (type === 'insurance') query['metadata.caseType'] = { $ne: 'platform_dispute' };

    const claims = await InsuranceClaim.find(query)
      .select('-insurer.package')
      .populate('booking', 'bookingReference')
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    const total = await InsuranceClaim.countDocuments(query);

    res.json({
      success: true,
      data: {
        claims: claims.map(claim => toPartyView(claim, userId)),
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit)
        }
      }
    });

  } catch (error) {
    console.error('Error getting claims:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get claims'
    });
  }
};

// Add communication to claim
exports.addCommunication = async (req, res) => {
  try {
    const { claimId } = req.params;
    const { message, attachments } = req.body;
    const userId = req.user.id;

    const claim = await InsuranceClaim.findById(claimId);

    if (!claim) {
      return res.status(404).json({
        success: false,
        message: 'Claim not found'
      });
    }

    const isClaimant = claim.claimant.user.toString() === userId;
    const isRespondent = claim.respondent?.user?.toString() === userId;
    const isAdmin = isPlatformAdministrator(req.user);

    if (!isClaimant && !isRespondent && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized'
      });
    }

    const text = String(message || '').trim();
    const files = (Array.isArray(attachments) ? attachments : []).slice(0, 10).map(file => ({
      name: String(file?.name || '').slice(0, 200),
      url: isAdmin ? file?.url : ownClaimUploadPath(file?.url, userId)
    }));
    if (files.some(file => !file.url)) {
      return res.status(400).json({
        success: false,
        message: 'Attachments must be files you uploaded to /uploads/claims'
      });
    }
    if (!text && !files.length) {
      return res.status(400).json({
        success: false,
        message: 'Write a message or attach a file'
      });
    }
    if (text.length > 4000) {
      return res.status(400).json({
        success: false,
        message: 'Messages are limited to 4000 characters'
      });
    }

    claim.communication.push({
      from: isAdmin ? 'platform' : isRespondent ? 'respondent' : 'claimant',
      message: text,
      attachments: files.map(file => ({ ...file, name: file.name || file.url.split('/').pop() })),
      sentAt: new Date()
    });

    if (isClaimant && !isAdmin) markAdditionalInfoReceived(claim);

    await claim.save();

    res.json({
      success: true,
      data: { status: claim.status },
      message: 'Message sent successfully'
    });

  } catch (error) {
    console.error('Error adding communication:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to send message'
    });
  }
};

// Withdraw claim
exports.withdrawClaim = async (req, res) => {
  try {
    const { claimId } = req.params;
    const userId = req.user.id;

    const claim = await InsuranceClaim.findById(claimId);

    if (!claim) {
      return res.status(404).json({
        success: false,
        message: 'Claim not found'
      });
    }

    if (claim.claimant.user.toString() !== userId) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized'
      });
    }

    if (['approved', 'partially_approved', 'paid', 'closed', 'insurer_approved', 'insurer_partially_approved', 'insurer_rejected', 'rejected', 'withdrawn'].includes(claim.status)) {
      return res.status(400).json({
        success: false,
        message: 'Cannot withdraw claim in current status'
      });
    }

    claim.status = 'withdrawn';
    claim.timeline.closedAt = new Date();
    // Either kind of case may have put the job payment on hold; withdrawing
    // must hand it back to the normal release flow, or it stays frozen.
    await releaseInsuranceEscrowHold(
      claim,
      isInsuranceClaim(claim)
        ? `Insurance claim ${claim.claimReference} withdrawn by claimant`
        : `Dispute ${claim.claimReference} withdrawn by claimant`
    );
    await claim.save();

    if (!isInsuranceClaim(claim)) {
      await restoreBookingAfterDispute(claim);
      await notifyClaimUsers(
        [claim.respondent?.user],
        claim,
        'Dispute withdrawn',
        `Dispute ${claim.claimReference} was withdrawn. No further action is needed.`
      );
    }

    res.json({
      success: true,
      message: 'Claim withdrawn successfully'
    });

  } catch (error) {
    console.error('Error withdrawing claim:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to withdraw claim'
    });
  }
};

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

// Shared by the claims admin endpoint and the admin Disputes desk. Applies a
// status change (and optional escrow settlement), saves, audits and notifies.
// Set options.escrowOptional to skip settlement when no escrow is on hold.
async function applyClaimStatusUpdate(claim, body, req, options = {}) {
  const { status, notes, assessment, settlement, rejection, escrowResolution } = body;
  const actorId = req.user.id || req.user._id;
  const before = { status: claim.status, settlement: claim.settlement };

  if (!status) {
    throw httpError(400, 'status is required');
  }
  if (!isInsuranceClaim(claim) && status !== claim.status) {
    const allowed = DISPUTE_TRANSITIONS[claim.status] || [];
    if (!allowed.includes(status)) {
      throw httpError(409, `A dispute that is ${String(claim.status).replace(/_/g, ' ')} cannot move to ${String(status).replace(/_/g, ' ')}`);
    }
  }
  if (!isInsuranceClaim(claim) && status === claim.status && DISPUTE_TRANSITIONS[claim.status]?.length === 0) {
    throw httpError(409, 'This dispute is closed');
  }
  if (escrowResolution && !isInsuranceClaim(claim) && !DISPUTE_RULING_STATUSES.includes(status)) {
    throw httpError(400, 'Escrow can only be settled with an approve, partial or reject ruling');
  }
  // A ruling decides who gets the held job payment; without one the escrow
  // would stay frozen with nothing left to release it.
  if (!isInsuranceClaim(claim) && !escrowResolution && status !== claim.status &&
    DISPUTE_RULING_STATUSES.includes(status) && claim.metadata?.escrowHold?.status === 'held') {
    throw httpError(400, 'This dispute holds the job payment in escrow: include escrowResolution with the ruling');
  }

  if (escrowResolution) {
    const { resolution, resolvedInFavorOf, splitPercentage } = escrowResolution;
    if (!resolution || !['shipper', 'transporter', 'split'].includes(resolvedInFavorOf)) {
      throw httpError(400, 'Escrow resolution requires resolution and resolvedInFavorOf');
    }
    const shipperPercentage = Number(splitPercentage);
    if (resolvedInFavorOf === 'split' && !(shipperPercentage > 0 && shipperPercentage < 100)) {
      throw httpError(400, 'Split resolutions require a splitPercentage between 0 and 100');
    }
  }

  // Update status
  claim.status = status;

  // Update timeline
  if (status === 'under_review') {
    claim.timeline.reviewStartedAt = new Date();
    claim.timeline.acknowledgedAt = new Date();
    claim.sla.acknowledgementMet = new Date() <= claim.sla.acknowledgementDue;
  }

  if (status === 'additional_info_required') {
    claim.timeline.additionalInfoRequestedAt = new Date();
  }

  if (assessment) {
    claim.assessment = {
      ...assessment,
      assessor: actorId,
      assessedAt: new Date()
    };
    claim.timeline.assessmentCompletedAt = new Date();
  }

  if (status === 'approved' || status === 'partially_approved') {
    claim.calculateSettlement();
    claim.timeline.decisionMadeAt = new Date();
    claim.sla.decisionMet = new Date() <= claim.sla.decisionDue;
  }

  if (settlement) {
    claim.settlement = {
      ...claim.settlement,
      ...settlement,
      paidBy: actorId
    };
    if (settlement.paidAt) {
      claim.timeline.paymentProcessedAt = new Date();
      claim.sla.paymentMet = new Date() <= claim.sla.paymentDue;
    }
  }

  if (status === 'rejected' && rejection) {
    claim.rejection = {
      ...rejection,
      rejectedAt: new Date(),
      rejectedBy: actorId,
      appealDeadline: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
    };
    claim.timeline.decisionMadeAt = new Date();
  }

  if (status === 'closed') {
    claim.timeline.closedAt = new Date();
    // Closed without a ruling: the dispute is dropped, so its escrow hold goes
    // back to the normal release flow (a ruled dispute already settled it).
    if (!isInsuranceClaim(claim) && OPEN_DISPUTE_STATUSES.includes(before.status)) {
      await releaseInsuranceEscrowHold(claim, `Dispute ${claim.claimReference} closed without a ruling`);
    }
  }

  if (escrowResolution) {
    const { resolution, resolvedInFavorOf, splitPercentage } = escrowResolution;
    const escrow = await escrowService.getEscrowByBooking(claim.booking?._id || claim.booking);
    if (!escrow || escrow.status !== 'disputed') {
      if (!options.escrowOptional) {
        throw httpError(400, 'No disputed escrow is available for this claim');
      }
      claim.metadata = {
        ...(claim.metadata || {}),
        escrowResolution: {
          status: 'not_applicable',
          escrowStatus: escrow?.status,
          resolvedInFavorOf,
          resolution,
          resolvedAt: new Date()
        }
      };
    } else {
      const resolvedEscrow = await escrowService.resolveDispute(
        escrow._id,
        resolution,
        resolvedInFavorOf,
        splitPercentage
      );
      claim.metadata = {
        ...(claim.metadata || {}),
        escrowResolution: {
          status: resolvedEscrow.status,
          escrow: resolvedEscrow._id,
          escrowReference: resolvedEscrow.escrowReference,
          resolvedInFavorOf,
          splitPercentage: resolvedInFavorOf === 'split' ? Number(splitPercentage) : undefined,
          resolution,
          resolvedAt: new Date()
        }
      };
    }
  }

  // Add status change note
  if (notes) {
    const lastHistory = claim.statusHistory[claim.statusHistory.length - 1];
    if (lastHistory) {
      lastHistory.notes = notes;
      lastHistory.changedBy = actorId;
    }
  }

  await claim.save();

  if (!isInsuranceClaim(claim) && before.status !== claim.status &&
    [...DISPUTE_RULING_STATUSES, 'closed'].includes(claim.status)) {
    await restoreBookingAfterDispute(claim);
  }

  await recordAudit({
    actor: req.user,
    action: options.auditAction || 'claim.status_updated',
    entityType: 'InsuranceClaim',
    entityId: claim._id,
    entityRef: claim.claimReference,
    before,
    after: { status: claim.status, settlement: claim.settlement },
    metadata: { notes },
    req
  });

  if (before.status !== claim.status || escrowResolution) {
    const outcome = claim.metadata?.escrowResolution?.resolution;
    await notifyClaimUsers(
      [claim.claimant?.user, claim.respondent?.user],
      claim,
      'Dispute update',
      `Case ${claim.claimReference} is now ${String(claim.status).replace(/_/g, ' ')}.${escrowResolution && outcome ? ` Decision: ${outcome}` : ''}`
    );
  }

  return claim;
}

exports.applyClaimStatusUpdate = applyClaimStatusUpdate;

// ============ Insurance claim workflow ============
// Palmtrent reviews, then submits the claim package to the insurer, who
// decides and pays. Admins record the insurer's decision and payment.

const REVIEW_ACTIONS = {
  start: { from: ['submitted', 'additional_info_required'], to: 'under_review' },
  request_info: { from: ['submitted', 'under_review', 'approved_for_submission'], to: 'additional_info_required' },
  reject: { from: ['submitted', 'under_review', 'additional_info_required', 'approved_for_submission'], to: 'rejected' },
  approve: { from: ['submitted', 'under_review'], to: 'approved_for_submission' }
};
const INSURER_SUBMISSION_STATUSES = ['approved_for_submission', 'submitted_to_insurer'];
const INSURER_DECISIONS = {
  approved: 'insurer_approved',
  partially_approved: 'insurer_partially_approved',
  rejected: 'insurer_rejected'
};

function assertInsuranceTransition(claim, allowed, action) {
  // Nested paths always exist on documents; plain objects may lack them
  for (const path of ['timeline', 'sla', 'insurer', 'settlement']) {
    if (!claim[path]) claim[path] = {};
  }
  if (!isInsuranceClaim(claim)) {
    throw httpError(400, 'Platform disputes are settled from the Disputes desk, not the insurer workflow');
  }
  if (!allowed.includes(claim.status)) {
    throw httpError(409, `Cannot ${action} a claim that is ${String(claim.status).replace(/_/g, ' ')}`);
  }
}

// Claimant replies to a request for more information put the claim back in review.
function markAdditionalInfoReceived(claim) {
  if (!isInsuranceClaim(claim) || claim.status !== 'additional_info_required') return;
  claim.status = 'under_review';
  claim.timeline.additionalInfoReceivedAt = new Date();
}

// Uploaded files are named `${userId}-...`, so ownership is read from the name.
function isOwnUpload(url, userId) {
  if (!url || !userId) return false;
  const filename = String(url).split(/[?#]/)[0].split('/').pop();
  return filename.startsWith(`${userId}-`);
}

// Accepts an /uploads/claims URL or path the caller uploaded and returns the
// canonical download path (what the upload access check matches), else null.
function ownClaimUploadPath(url, userId) {
  const match = /\/uploads\/claims\/([^/?#]+)(?:[?#].*)?$/.exec(String(url || ''));
  if (!match || !isOwnUpload(match[1], userId)) return null;
  return `/api/v1/uploads/claims/${match[1]}`;
}

function publicParty(party) {
  if (!party) return party;
  return { user: idOf(party.user), name: party.name || party.user?.name, role: party.role };
}

function stripStaff(entry, ...fields) {
  if (!entry) return entry;
  const copy = { ...entry };
  fields.forEach(field => delete copy[field]);
  return copy;
}

// Party-facing view. Everyone loses the insurer package, delivery log, staff
// ids, escrow internals and the other party's contact details. Each party sees
// Palmtrent's messages and its own; messages and evidence between the parties
// are relayed by the dispute desk, never shown directly. Respondents (and other
// booking parties) see the allegation, status, timeline and outcome, but not the
// claimant's evidence, review notes, assessment or desired outcome.
// Admins get the full record from getClaim instead.
function toPartyView(claim, viewerId) {
  const data = typeof claim?.toObject === 'function' ? claim.toObject() : { ...claim };
  const viewer = viewerId ? String(viewerId) : idOf(data.claimant?.user);
  const viewerIsClaimant = idOf(data.claimant?.user) === viewer;
  const caseType = data.metadata?.caseType === 'platform_dispute' ? 'platform_dispute' : 'insurance_claim';
  const metadata = data.metadata || {};

  if (data.insurer) {
    const { package: ignoredPackage, submissions, ...insurer } = data.insurer;
    data.insurer = {
      ...insurer,
      decision: stripStaff(insurer.decision, 'recordedBy', 'notes'),
      payment: stripStaff(insurer.payment, 'recordedBy'),
      submissionCount: (submissions || []).filter(entry => entry.status === 'sent').length
    };
  }

  data.claimant = publicParty(data.claimant);
  data.respondent = publicParty(data.respondent);
  data.settlement = stripStaff(data.settlement, 'paidBy');
  data.rejection = stripStaff(data.rejection, 'rejectedBy');
  data.review = stripStaff(data.review, 'reviewedBy');
  data.assessment = stripStaff(data.assessment, 'assessor');
  data.statusHistory = (data.statusHistory || []).map(entry => ({
    _id: entry._id,
    status: entry.status,
    changedAt: entry.changedAt,
    ...(viewerIsClaimant && entry.notes ? { notes: entry.notes } : {})
  }));
  data.metadata = {
    caseType,
    category: metadata.category,
    ...(viewerIsClaimant && metadata.desiredOutcome ? { desiredOutcome: metadata.desiredOutcome } : {}),
    ...(metadata.escrowHold ? { escrowHold: { status: metadata.escrowHold.status, heldAt: metadata.escrowHold.heldAt } } : {}),
    ...(metadata.escrowResolution ? {
      escrowResolution: {
        resolvedInFavorOf: metadata.escrowResolution.resolvedInFavorOf,
        splitPercentage: metadata.escrowResolution.splitPercentage,
        resolution: metadata.escrowResolution.resolution,
        resolvedAt: metadata.escrowResolution.resolvedAt
      }
    } : {})
  };

  const ownSide = viewerIsClaimant ? ['claimant', 'provider'] : ['respondent'];
  data.communication = (data.communication || [])
    .filter(entry => entry.from === 'platform' || ownSide.includes(entry.from));

  const otherParty = viewerIsClaimant ? idOf(data.respondent?.user) : null;
  const documents = data.documents || [];
  const visibleDocuments = viewerIsClaimant
    ? documents.filter(doc => !otherParty || !isOwnUpload(doc.url, otherParty))
    : documents.filter(doc => isOwnUpload(doc.url, viewer));
  data.documents = visibleDocuments.map(doc => stripStaff(doc, 'storageKey', 'storageProvider'));
  data.hiddenDocumentCount = documents.length - visibleDocuments.length;

  if (!viewerIsClaimant) {
    delete data.review;
    delete data.assessment;
    delete data.appeal;
    delete data.sla;
    data.policy = data.policy && { providerName: data.policy.providerName, coverageType: data.policy.coverageType };
    data.rejection = data.rejection && { reason: data.rejection.reason, rejectedAt: data.rejection.rejectedAt };
    if (data.incident) {
      const { location, policeReportNumber, reportedToPolice, ...incident } = data.incident;
      data.incident = incident;
    }
  }

  data.caseType = caseType;
  data.viewerRole = viewerIsClaimant ? 'claimant' : 'respondent';
  return data;
}

// Lifts the claim's escrow hold back into the normal release flow: the
// insurer pays the shipper, so the transporter's escrow is not refunded.
// If a platform dispute (or another claim) on the booking still holds the
// escrow, it stays disputed for the Disputes desk to settle. Never throws.
async function releaseInsuranceEscrowHold(claim, resolution) {
  const record = (escrowRelease) => {
    claim.metadata = { ...(claim.metadata || {}), escrowRelease: { ...escrowRelease, recordedAt: new Date() } };
  };

  try {
    if (claim.metadata?.escrowHold?.status !== 'held') {
      record({ status: 'not_applicable', reason: 'No escrow hold was placed for this claim' });
      return;
    }

    const bookingId = claim.booking?._id || claim.booking;
    const blockingCase = await InsuranceClaim.findOne({
      booking: bookingId,
      _id: { $ne: claim._id },
      status: { $nin: [...CLOSED_CLAIM_STATUSES, 'draft'] },
      $or: [{ 'metadata.caseType': 'platform_dispute' }, { 'metadata.escrowHold.status': 'held' }]
    });
    if (blockingCase) {
      record({
        status: 'deferred',
        reason: blockingCase.metadata?.caseType === 'platform_dispute'
          ? 'A platform dispute on this booking still holds the escrow'
          : 'Another open claim on this booking still holds the escrow',
        blockingClaim: blockingCase._id,
        blockingClaimReference: blockingCase.claimReference
      });
      return;
    }

    const escrow = await escrowService.getEscrowByBooking(bookingId);
    if (!escrow || escrow.status !== 'disputed') {
      record({ status: 'not_applicable', escrowStatus: escrow?.status, reason: 'Escrow is no longer on hold' });
      return;
    }

    const released = await escrowService.resolveDispute(escrow._id, resolution, 'transporter');
    record({
      status: 'released_to_normal_flow',
      escrow: released._id,
      escrowReference: released.escrowReference,
      escrowStatus: released.status,
      // Without delivery confirmation the scheduled release won't pick it up;
      // an admin releases it manually once the job is settled.
      awaitingDeliveryConfirmation: !released.releaseConditions?.deliveryConfirmed,
      resolution
    });
  } catch (error) {
    console.error('Insurance claim escrow release failed:', error.message);
    record({ status: 'failed', error: error.message });
  }
}

async function finishInsuranceStep(claim, req, { before, auditAction, notes, title, body, recipients }) {
  await claim.save();

  await recordAudit({
    actor: req.user,
    action: auditAction,
    entityType: 'InsuranceClaim',
    entityId: claim._id,
    entityRef: claim.claimReference,
    before,
    after: { status: claim.status, insurer: { decision: claim.insurer?.decision, payment: claim.insurer?.payment } },
    metadata: { notes, escrowRelease: claim.metadata?.escrowRelease },
    req
  });

  if (title) {
    await notifyClaimUsers(recipients || [claim.claimant?.user], claim, title, body);
  }
  return claim;
}

async function submitInsuranceClaimToInsurer(claim, req, { notes } = {}) {
  assertInsuranceTransition(claim, INSURER_SUBMISSION_STATUSES, 'send to the insurer');
  const before = { status: claim.status };
  const firstDelivery = claim.status === 'approved_for_submission';

  const submission = await insurerClaimService.submitToInsurer(claim, {
    actorId: req.user.id || req.user._id,
    resend: !firstDelivery
  });

  const delivered = submission.status === 'sent';
  if (delivered && firstDelivery) {
    claim.status = 'submitted_to_insurer';
    claim.timeline.submittedToInsurerAt = submission.sentAt;
  }

  await finishInsuranceStep(claim, req, {
    before,
    auditAction: firstDelivery ? 'claim.insurer_submitted' : 'claim.insurer_resubmitted',
    notes,
    ...(delivered && firstDelivery ? {
      title: 'Claim sent to your insurer',
      body: `Palmtrent sent claim ${claim.claimReference} to ${claim.insurer?.providerName || 'your insurer'}. The insurer will review it and contact you about payment.`
    } : {})
  });

  return { claim, submission };
}

async function reviewInsuranceClaim(claim, body, req) {
  const { action, notes, reason, infoRequested } = body;
  const step = REVIEW_ACTIONS[action];
  if (!step) throw httpError(400, 'action must be one of start, request_info, reject or approve');
  assertInsuranceTransition(claim, step.from, action.replace(/_/g, ' '));
  if (action === 'reject' && !String(reason || '').trim()) throw httpError(400, 'A rejection reason is required');
  if (action === 'request_info' && !String(infoRequested || notes || '').trim()) {
    throw httpError(400, 'Describe the information the claimant must provide');
  }

  const actorId = req.user.id || req.user._id;
  const now = new Date();
  const before = { status: claim.status };
  claim.status = step.to;

  if (!claim.timeline.reviewStartedAt) {
    claim.timeline.reviewStartedAt = now;
    claim.timeline.acknowledgedAt = now;
    if (claim.sla?.acknowledgementDue) claim.sla.acknowledgementMet = now <= claim.sla.acknowledgementDue;
  }
  if (action !== 'start') {
    claim.review = {
      decision: { approve: 'approved_for_submission', request_info: 'info_requested', reject: 'rejected' }[action],
      notes,
      infoRequested: action === 'request_info' ? infoRequested || notes : undefined,
      reviewedBy: actorId,
      reviewedAt: now
    };
  }
  if (action === 'request_info') {
    claim.timeline.additionalInfoRequestedAt = now;
    claim.communication.push({ from: 'platform', message: `More information needed: ${infoRequested || notes}`, sentAt: now });
  }
  if (action === 'reject') {
    claim.rejection = { reason, rejectedAt: now, rejectedBy: actorId, appealDeadline: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000) };
    claim.timeline.decisionMadeAt = now;
    claim.timeline.closedAt = now;
    await releaseInsuranceEscrowHold(claim, `Insurance claim ${claim.claimReference} rejected by Palmtrent review: ${reason}`);
  }

  const messages = {
    start: ['Claim under review', `Palmtrent is reviewing claim ${claim.claimReference}.`],
    request_info: ['More information needed', `Claim ${claim.claimReference}: ${infoRequested || notes}. Reply or upload documents in the app.`],
    reject: ['Claim not submitted', `Claim ${claim.claimReference} was not submitted to the insurer. Reason: ${reason}`],
    approve: ['Claim approved for submission', `Claim ${claim.claimReference} passed Palmtrent review and is being sent to your insurer.`]
  };
  const [title, message] = messages[action];
  await finishInsuranceStep(claim, req, { before, auditAction: `claim.review_${action}`, notes, title, body: message });

  if (action === 'approve') {
    return submitInsuranceClaimToInsurer(claim, req, { notes });
  }
  return { claim };
}

async function recordInsurerDecision(claim, body, req) {
  const { outcome, approvedAmount, reason, notes, insurerReference, decidedAt } = body;
  const status = INSURER_DECISIONS[outcome];
  if (!status) throw httpError(400, 'outcome must be approved, partially_approved or rejected');
  assertInsuranceTransition(claim, ['submitted_to_insurer'], 'record an insurer decision on');

  const amount = Number(approvedAmount);
  if (outcome !== 'rejected' && !(amount > 0)) throw httpError(400, 'The insurer-approved amount must be greater than zero');
  if (outcome === 'rejected' && !String(reason || '').trim()) throw httpError(400, 'Record the insurer\'s rejection reason');
  const decisionDate = decidedAt ? new Date(decidedAt) : new Date();
  if (Number.isNaN(decisionDate.getTime())) throw httpError(400, 'decidedAt is not a valid date');

  const now = new Date();
  const before = { status: claim.status };
  claim.status = status;
  if (insurerReference) claim.insurer.claimReference = String(insurerReference).trim();
  claim.insurer.decision = {
    outcome,
    approvedAmount: outcome === 'rejected' ? 0 : amount,
    reason,
    notes,
    decidedAt: decisionDate,
    recordedAt: now,
    recordedBy: req.user.id || req.user._id
  };
  claim.timeline.insurerDecisionAt = decisionDate;
  claim.timeline.decisionMadeAt = decisionDate;
  if (claim.sla?.insurerDecisionDue) claim.sla.insurerDecisionMet = decisionDate <= claim.sla.insurerDecisionDue;
  if (outcome !== 'rejected') {
    claim.settlement.approvedAmount = amount;
  } else {
    claim.timeline.closedAt = now;
    await releaseInsuranceEscrowHold(claim, `Insurer rejected claim ${claim.claimReference}: ${reason}`);
  }

  const insurerName = claim.insurer?.providerName || 'Your insurer';
  const message = outcome === 'rejected'
    ? `${insurerName} rejected claim ${claim.claimReference}. Reason: ${reason}`
    : `${insurerName} ${outcome === 'approved' ? 'approved' : 'partially approved'} claim ${claim.claimReference} for USD ${amount.toFixed(2)}. Payment comes directly from the insurer.`;
  await finishInsuranceStep(claim, req, {
    before,
    auditAction: 'claim.insurer_decision_recorded',
    notes,
    title: outcome === 'rejected' ? 'Insurer rejected your claim' : 'Insurer approved your claim',
    body: message
  });
  return { claim };
}

async function recordInsurerPayment(claim, body, req) {
  const { amount, reference, paidAt, method, currency, notes } = body;
  assertInsuranceTransition(claim, ['insurer_approved', 'insurer_partially_approved'], 'record an insurer payment on');

  const paidAmount = Number(amount);
  if (!(paidAmount > 0)) throw httpError(400, 'The amount paid by the insurer must be greater than zero');
  if (!String(reference || '').trim()) throw httpError(400, 'The insurer payment reference is required');
  const paymentDate = paidAt ? new Date(paidAt) : new Date();
  if (Number.isNaN(paymentDate.getTime())) throw httpError(400, 'paidAt is not a valid date');

  const now = new Date();
  const before = { status: claim.status };
  claim.status = 'paid';
  claim.insurer.payment = {
    amount: paidAmount,
    currency: currency || 'USD',
    reference: String(reference).trim(),
    method,
    paidAt: paymentDate,
    recordedAt: now,
    recordedBy: req.user.id || req.user._id
  };
  claim.settlement.netPayment = paidAmount;
  claim.settlement.paymentMethod = method || 'insurer';
  claim.settlement.paymentReference = String(reference).trim();
  claim.settlement.paidAt = paymentDate;
  claim.timeline.paymentProcessedAt = paymentDate;
  claim.timeline.closedAt = now;
  if (claim.sla?.paymentDue) claim.sla.paymentMet = paymentDate <= claim.sla.paymentDue;

  await releaseInsuranceEscrowHold(claim, `Insurer paid claim ${claim.claimReference} (ref ${String(reference).trim()}); escrow returned to normal release`);

  await finishInsuranceStep(claim, req, {
    before,
    auditAction: 'claim.insurer_payment_recorded',
    notes,
    title: 'Insurance claim paid',
    body: `${claim.insurer?.providerName || 'Your insurer'} paid USD ${paidAmount.toFixed(2)} on claim ${claim.claimReference} (ref ${String(reference).trim()}). This claim is now closed.`,
    recipients: [claim.claimant?.user, claim.respondent?.user]
  });
  return { claim };
}

exports.reviewInsuranceClaim = reviewInsuranceClaim;
exports.submitInsuranceClaimToInsurer = submitInsuranceClaimToInsurer;
exports.recordInsurerDecision = recordInsurerDecision;
exports.recordInsurerPayment = recordInsurerPayment;
exports.releaseInsuranceEscrowHold = releaseInsuranceEscrowHold;
exports.toPartyView = toPartyView;

function insuranceAdminHandler(work, failureMessage) {
  return async (req, res) => {
    try {
      if (!isPlatformAdministrator(req.user)) {
        return res.status(403).json({ success: false, message: 'Admin access required' });
      }
      const claim = await InsuranceClaim.findById(req.params.claimId);
      if (!claim) {
        return res.status(404).json({ success: false, message: 'Claim not found' });
      }

      const result = await work(claim, req.body || {}, req);
      const submission = result.submission;
      res.json({
        success: true,
        data: result.claim,
        submission,
        message: submission && submission.status !== 'sent'
          ? `Claim saved, but delivery to the insurer failed: ${submission.error || submission.status}`
          : `Claim is now ${String(result.claim.status).replace(/_/g, ' ')}`
      });
    } catch (error) {
      console.error(`${failureMessage}:`, error);
      res.status(error.statusCode || 500).json({
        success: false,
        message: error.statusCode ? error.message : failureMessage
      });
    }
  };
}

// Admin: Palmtrent review (start, request_info, reject, approve -> send)
exports.adminReviewClaim = insuranceAdminHandler(reviewInsuranceClaim, 'Failed to review claim');
// Admin: send (or re-send) the claim package to the insurer
exports.adminSubmitToInsurer = insuranceAdminHandler(
  (claim, body, req) => submitInsuranceClaimToInsurer(claim, req, body),
  'Failed to send claim to insurer'
);
// Admin: record the insurer's decision / payment as reported by the insurer
exports.adminRecordInsurerDecision = insuranceAdminHandler(recordInsurerDecision, 'Failed to record insurer decision');
exports.adminRecordInsurerPayment = insuranceAdminHandler(recordInsurerPayment, 'Failed to record insurer payment');

// Admin: preview the package that would be sent to the insurer
exports.adminGetClaimPackage = async (req, res) => {
  try {
    if (!isPlatformAdministrator(req.user)) {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }
    const claim = await InsuranceClaim.findById(req.params.claimId);
    if (!claim) {
      return res.status(404).json({ success: false, message: 'Claim not found' });
    }
    if (!isInsuranceClaim(claim)) {
      return res.status(400).json({ success: false, message: 'Platform disputes are not sent to insurers' });
    }
    const { claimPackage, sources } = await insurerClaimService.buildClaimPackage(claim);
    res.json({
      success: true,
      data: {
        package: claimPackage,
        channel: sources.provider ? insurerClaimService.claimsChannel(sources.provider) : null
      }
    });
  } catch (error) {
    console.error('Error building claim package:', error);
    res.status(500).json({ success: false, message: 'Failed to build claim package' });
  }
};

// Admin: Update claim status
exports.adminUpdateStatus = async (req, res) => {
  try {
    const { claimId } = req.params;
    const { status } = req.body;

    if (!isPlatformAdministrator(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Admin access required'
      });
    }

    const claim = await InsuranceClaim.findById(claimId);

    if (!claim) {
      return res.status(404).json({
        success: false,
        message: 'Claim not found'
      });
    }

    // Insurance claims are decided and paid by the insurer: only the review
    // steps map onto this generic endpoint; Palmtrent rulings don't apply.
    if (isInsuranceClaim(claim)) {
      const action = { under_review: 'start', additional_info_required: 'request_info', rejected: 'reject' }[status];
      if (!action) {
        return res.status(400).json({
          success: false,
          message: 'Insurance claims are decided by the insurer. Use the review and insurer endpoints instead.'
        });
      }
      await reviewInsuranceClaim(claim, {
        action,
        notes: req.body.notes,
        reason: req.body.rejection?.reason || req.body.reason,
        infoRequested: req.body.infoRequested || req.body.notes
      }, req);
    } else {
      await applyClaimStatusUpdate(claim, req.body, req);
    }

    res.json({
      success: true,
      data: claim,
      message: `Claim status updated to ${claim.status}`
    });

  } catch (error) {
    console.error('Error updating claim status:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : 'Failed to update claim status'
    });
  }
};

// Admin: Get all claims
exports.adminGetClaims = async (req, res) => {
  try {
    if (!isPlatformAdministrator(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Admin access required'
      });
    }

    const { status, caseType } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const query = {};
    if (status) query.status = { $in: String(status).split(',') };
    if (caseType === 'platform_dispute') query['metadata.caseType'] = 'platform_dispute';
    if (caseType === 'insurance_claim') query['metadata.caseType'] = { $ne: 'platform_dispute' };

    const claims = await InsuranceClaim.find(query)
      .select('-insurer.package')
      .populate('booking', 'bookingReference status')
      .populate('claimant.user', 'name email')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    const total = await InsuranceClaim.countDocuments(query);
    const stats = await InsuranceClaim.getStatistics();

    res.json({
      success: true,
      data: {
        claims,
        statistics: stats,
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit)
        }
      }
    });

  } catch (error) {
    console.error('Error getting claims:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get claims'
    });
  }
};

module.exports = exports;
