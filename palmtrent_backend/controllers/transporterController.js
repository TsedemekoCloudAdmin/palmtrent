const Shipment = require('../models/Shipment');
const Booking = require('../models/Booking');
const Escrow = require('../models/Escrow');
const User = require('../models/User');
const Rental = require('../models/Rental');
const Vehicle = require('../models/Vehicle');
const escrowService = require('../services/escrowService');
const notificationService = require('../services/notificationService');
const whatsappController = require('./whatsappController');
const { formatRelativeTime } = require('../utils/formatDate');
const { recordAudit } = require('../services/auditService');
const tractorTrailerMatchingService = require('../services/tractorTrailerMatchingService');
const monetizationService = require('../services/monetizationService');
const { validateShipmentEvidence } = require('../services/shipmentEvidenceService');
const podService = require('../services/podService');
const matchingService = require('../services/matchingService');
const { finalizeUploadedFile } = require('../services/uploadFinalizationService');
const {
  assertBookingTransition,
  assertShipmentTransition,
  assertTransporterEligible,
  assertVehicleAssignable,
  findAssignableVehicle,
  assertLicenceCoversVehicles,
  assertPreTripChecklistPassed,
  getMissingVerificationDocuments,
  isPaymentConfirmed,
  bookingStatusesLeadingTo,
  releaseIdleVehicles
} = require('../services/flowControlService');
const { claimBookingForTransporter } = require('../services/jobClaimService');
const { syncCourierFromBooking } = require('../services/courierService');
const { canOperateShipment } = require('./shipmentsController');
const { assertCrossBorderDocumentsReady } = require('../services/crossBorderComplianceService');
const {
  isCashCollectionBooking,
  broadcastablePaymentQuery,
  recordCommissionOwed
} = require('../services/cashCommissionService');

const ACTIVE_SHIPMENT_STATUSES = ['assigned', 'en_route_pickup', 'picked_up', 'in_transit', 'arrived_delivery'];

function parseStatusFilter(status) {
  if (!status) return [];

  const values = Array.isArray(status)
    ? status
    : String(status).split(',');

  const normalized = values
    .flatMap(value => String(value).split(','))
    .map(value => value.trim())
    .filter(Boolean);

  if (normalized.includes('active')) {
    return ACTIVE_SHIPMENT_STATUSES;
  }

  return [...new Set(normalized)];
}

function applyStatusFilter(query, status) {
  const statuses = parseStatusFilter(status);

  if (statuses.length === 1) {
    query.status = statuses[0];
  } else if (statuses.length > 1) {
    query.status = { $in: statuses };
  }

  return query;
}

// Accepts ISO dates and the DD/MM/YYYY format typed in the mobile app
function parseDateInput(value) {
  if (!value) return null;
  const match = String(value).trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  const date = match
    ? new Date(Date.UTC(Number(match[3]), Number(match[2]) - 1, Number(match[1])))
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Move the shipment's booking forward to nextStatus. The booking follows its most
// advanced shipment and never moves backwards (see bookingStatusesLeadingTo).
// Resolves to the updated booking, or null when the booking is already past it.
async function advanceBookingForShipment(shipment, nextStatus, timelineField) {
  const update = { status: nextStatus };
  if (timelineField) update[`timeline.${timelineField}`] = new Date();
  return Booking.findOneAndUpdate(
    {
      bookingReference: shipment.bookingReference,
      status: { $in: bookingStatusesLeadingTo(nextStatus) }
    },
    update,
    { new: true }
  );
}

// Rejects missing, non-numeric or out-of-range GPS coordinates
function invalidCoordinates(latitude, longitude) {
  if (latitude === undefined || latitude === null || latitude === '' ||
    longitude === undefined || longitude === null || longitude === '') {
    return 'latitude and longitude are required';
  }
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return 'latitude and longitude must be valid coordinates';
  }
  return null;
}

function errorStatus(error) {
  if (error?.statusCode) return error.statusCode;
  if (error?.name === 'ValidationError' || error?.name === 'CastError') return 400;
  return 500;
}

function parseJsonList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

exports.submitVerification = async (req, res) => {
  try {
    if (req.user.userType !== 'transporter') {
      return res.status(403).json({
        success: false,
        message: 'Only transporters can submit transporter verification'
      });
    }

    const {
      fullName,
      idNumber,
      dateOfBirth,
      address,
      city,
      province,
      licenseNumber,
      licenseExpiry,
      licenseClasses,
      idDocumentType,
      references
    } = req.body;

    const documentTypeByField = {
      // A passport photo page replaces both sides of the national ID
      idFront: idDocumentType === 'passport' ? 'passport' : 'national_id_front',
      idBack: 'national_id_back',
      licenseFront: 'driver_license_front',
      licenseBack: 'driver_license_back',
      selfie: 'selfie',
      proofOfAddress: 'proof_of_address',
      policeClearance: 'police_clearance'
    };

    const parsedLicenseClasses = (() => {
      if (!licenseClasses) return [];
      try {
        return Array.isArray(licenseClasses) ? licenseClasses : JSON.parse(licenseClasses);
      } catch {
        return String(licenseClasses).split(',').map(item => item.trim()).filter(Boolean);
      }
    })();
    const licenseExpiryDate = parseDateInput(licenseExpiry);

    const user = await User.findById(req.user.id);
    const existingVerification = user.verification?.toObject?.() || user.verification || {};

    // Refuse incomplete submissions up front: the licence details and every mandatory
    // document (already on file or uploaded now) must be present before review.
    if (!licenseNumber || !licenseExpiryDate || !parsedLicenseClasses.length) {
      return res.status(400).json({
        success: false,
        message: 'Licence number, licence expiry date and licence class are required'
      });
    }
    if (licenseExpiryDate < new Date()) {
      return res.status(400).json({ success: false, message: 'Your driver licence has expired. Renew it before applying.' });
    }
    const incomingDocuments = Object.entries(req.files || {})
      .filter(([, files]) => files?.length)
      .map(([fieldName]) => ({ type: documentTypeByField[fieldName] || 'other', url: 'pending-upload' }));
    const missingDocuments = getMissingVerificationDocuments({
      userType: 'transporter',
      verification: {
        driverLicense: { number: licenseNumber, expiryDate: licenseExpiryDate, classes: parsedLicenseClasses },
        documents: [...(existingVerification.documents || []), ...incomingDocuments]
      }
    });
    if (missingDocuments.length) {
      return res.status(400).json({
        success: false,
        message: `Missing required documents: ${missingDocuments.join(', ')}`,
        missingDocuments
      });
    }

    const uploadedDocuments = [];
    for (const [fieldName, files] of Object.entries(req.files || {})) {
      const documentType = documentTypeByField[fieldName] || 'other';
      for (const file of files) {
        const finalized = await finalizeUploadedFile(file, 'verification');
        uploadedDocuments.push({
          type: documentType,
          url: finalized.url,
          originalName: finalized.originalName,
          uploadedAt: new Date(),
          storageKey: finalized.key,
          storageProvider: finalized.provider
        });
      }
    }

    // Up to two contactable references (optional but recommended)
    const parsedReferences = parseJsonList(references)
      .map(reference => ({
        name: String(reference?.name || '').trim(),
        phone: String(reference?.phone || '').trim(),
        relationship: String(reference?.relationship || '').trim(),
        company: String(reference?.company || '').trim()
      }))
      .filter(reference => reference.name && reference.phone)
      .slice(0, 2);

    user.fullName = fullName || user.fullName;

    user.verification = {
      ...existingVerification,
      status: 'pending',
      isVerified: false,
      submittedAt: new Date(),
      personalInfo: {
        idNumber,
        dateOfBirth: parseDateInput(dateOfBirth) || undefined,
        address,
        city,
        province
      },
      driverLicense: {
        number: licenseNumber,
        expiryDate: licenseExpiryDate,
        classes: parsedLicenseClasses
      },
      references: parsedReferences.length ? parsedReferences : (existingVerification.references || []),
      documents: [
        ...(user.verification?.documents || []),
        ...uploadedDocuments
      ]
    };

    await user.save();

    res.status(200).json({
      success: true,
      message: 'Verification submitted successfully',
      data: {
        status: user.verification.status,
        submittedAt: user.verification.submittedAt,
        documents: uploadedDocuments.length
      }
    });
  } catch (error) {
    console.error('Submit transporter verification error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to submit verification',
      error: error.message
    });
  }
};

exports.getDashboardStats = async (req, res) => {
  try {
    const transporterId = req.user.id;

    // Get active jobs count
    const activeJobs = await Shipment.countDocuments({
      transporter: transporterId,
      status: { $in: ACTIVE_SHIPMENT_STATUSES }
    });

    // Get pending payment count
    const pendingPayment = await Shipment.countDocuments({
      transporter: transporterId,
      status: 'delivered',
      paymentStatus: 'pending'
    });

    // Calculate this month's earnings
    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);

    const completedShipments = await Shipment.find({
      transporter: transporterId,
      status: 'completed',
      completedAt: { $gte: startOfMonth }
    });

    const earnings = completedShipments.reduce((total, shipment) => {
      return total + (shipment.transporterEarnings || 0);
    }, 0);

    // Get total completed trips
    const totalTrips = await Shipment.countDocuments({
      transporter: transporterId,
      status: 'completed'
    });

    // Calculate average rating
    const ratingsAgg = await Shipment.aggregate([
      {
        $match: {
          transporter: req.user._id,
          rating: { $exists: true, $ne: null }
        }
      },
      {
        $group: {
          _id: null,
          avgRating: { $avg: '$rating' },
          totalRatings: { $sum: 1 }
        }
      }
    ]);

    const ratingData = ratingsAgg[0] || { avgRating: 0, totalRatings: 0 };
    const onTimeShipments = completedShipments.filter((shipment) => {
      const actualDelivery = shipment.schedule?.actualDeliveryTime || shipment.timeline?.deliveredAt || shipment.completedAt;
      const scheduledDelivery = shipment.schedule?.scheduledDeliveryTime || shipment.schedule?.estimatedDelivery;
      return actualDelivery && scheduledDelivery && new Date(actualDelivery) <= new Date(scheduledDelivery);
    });
    const onTimeDelivery = completedShipments.length
      ? Math.round((onTimeShipments.length / completedShipments.length) * 100)
      : 0;

    res.status(200).json({
      success: true,
      data: {
        activeJobs,
        pendingPayment,
        earnings: parseFloat(earnings.toFixed(2)),
        totalTrips,
        rating: parseFloat(ratingData.avgRating.toFixed(1)),
        totalRatings: ratingData.totalRatings,
        onTimeDelivery
      }
    });
  } catch (error) {
    console.error('Get transporter dashboard stats error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch dashboard statistics'
    });
  }
};

exports.getRecentActivity = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 5;

    const recentShipments = await Shipment.find({
      transporter: req.user._id
    })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .select('origin destination route status amount transporterEarnings pricing updatedAt booking bookingReference')
      .lean();

    const activities = recentShipments.map(shipment => {
      // Always present the transporter's EARNINGS here so the amount matches the
      // job listing and job details (never the gross booking cost).
      const earnings = shipment.transporterEarnings
        ?? shipment.pricing?.feeAllocation?.transporter?.amount
        ?? shipment.pricing?.totals?.transporterTotal
        ?? shipment.amount
        ?? 0;
      const from = shipment.route?.pickup?.address || shipment.origin || 'Pickup';
      const to = shipment.route?.delivery?.address || shipment.destination || 'Delivery';
      return {
        id: shipment._id,
        shipmentId: shipment._id,
        bookingId: shipment.booking,
        bookingReference: shipment.bookingReference,
        title: `${from} → ${to}`,
        status: shipment.status,
        date: formatRelativeTime(shipment.updatedAt),
        amount: `$${earnings}`
      };
    });

    res.status(200).json({
      success: true,
      data: activities
    });
  } catch (error) {
    console.error('Get recent activity error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch recent activity'
    });
  }
};

exports.getAvailableJobs = async (req, res) => {
  try {
    const { page = 1, limit = 10, vehicleType, maxDistance, minPrice } = req.query;

    const query = {
      status: 'finding_transporter',
      transporter: { $exists: false },
      // A job this transporter declined is not offered to them again
      'declines.transporter': { $ne: req.user._id },
      $and: [
        broadcastablePaymentQuery(),
        ...matchingService.excludeUserOwnedBookingsQuery(req.user._id).$and
      ]
    };

    if (vehicleType) {
      query.vehicleType = vehicleType;
    }

    if (minPrice) {
      query.totalAmount = { $gte: parseFloat(minPrice) };
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const jobs = await Booking.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .populate('shipper', 'fullName email phone rating')
      .select('origin destination vehicleType amount totalAmount pricing pickupDate deliveryDate cargoDetails route bookingReference serviceType courierShipment')
      .lean();
    const normalizedJobs = jobs.map(job => {
      // Transporter-facing screens must always show the transporter's EARNINGS,
      // never the gross booking cost. Only admins see the full cost breakdown.
      const transporterEarnings = job.pricing?.feeAllocation?.transporter?.amount
        ?? job.pricing?.totals?.transporterTotal
        ?? 0;
      return {
        ...job,
        id: job._id,
        transporterEarnings,
        amount: transporterEarnings,
        // Flag courier last-mile jobs (batchable from the same pickup depot).
        isCourier: job.serviceType === 'courier_delivery',
        pickupPoint: job.route?.pickup?.address || job.origin || ''
      };
    });

    const total = await Booking.countDocuments(query);

    res.status(200).json({
      success: true,
      data: normalizedJobs,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get available jobs error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch available jobs'
    });
  }
};

// Get my accepted jobs
exports.getMyJobs = async (req, res) => {
  try {
    const transporterId = req.user.id;
    const { status, page = 1, limit = 10 } = req.query;

    const query = { transporter: transporterId };
    applyStatusFilter(query, status);

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const shipments = await Shipment.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .populate('shipper', 'fullName email phone')
      .populate('assignedDriver', 'fullName phone licenseNumber licenseClass')
      .lean();

    const total = await Shipment.countDocuments(query);

    res.status(200).json({
      success: true,
      data: shipments,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get my jobs error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch your jobs'
    });
  }
};

// Get job details
exports.getJobDetails = async (req, res) => {
  try {
    const { jobId } = req.params;

    // Try to find in shipments first (accepted job)
    let job = await Shipment.findById(jobId)
      .populate('shipper', 'name email phone')
      .populate('booking');

    if (!job) {
      // Try to find in bookings (available job)
      job = await Booking.findById(jobId)
        .populate('user', 'fullName rating');

      // A booking is only a job to view while it is open, or for the transporter
      // who took it; other bookings (and their cargo and route) stay private.
      const isOpenJob = job?.status === 'finding_transporter' && !job.transporter;
      const isMyJob = job?.transporter && job.transporter.toString() === String(req.user.id);
      if (!job || (!isOpenJob && !isMyJob)) {
        return res.status(404).json({
          success: false,
          message: 'Job not found'
        });
      }

      if (matchingService.bookingBelongsToUser(job, req.user.id)) {
        return res.status(403).json({
          success: false,
          message: 'You cannot view your own booking as an available transporter job'
        });
      }

      // Format booking as job
      return res.status(200).json({
        success: true,
        data: {
          _id: job._id,
          type: 'available',
          bookingReference: job.bookingReference,
          shipper: job.user,
          origin: job.route?.pickup?.address,
          originCity: job.route?.pickup?.city,
          destination: job.route?.delivery?.address,
          destinationCity: job.route?.delivery?.city,
          distance: job.route?.distance,
          vehicleType: job.vehicles?.[0]?.vehicleType || job.vehicleType,
          cargoDetails: job.cargoDetails,
          pickupDate: job.route?.pickup?.date,
          pickupTimeWindow: job.route?.pickup?.timeWindow,
          deliveryDate: job.route?.delivery?.date,
          route: job.route,
          amount: job.pricing?.feeAllocation?.transporter?.amount ?? job.pricing?.totals?.transporterTotal ?? 0,
          transporterEarnings: job.pricing?.feeAllocation?.transporter?.amount ?? job.pricing?.totals?.transporterTotal ?? 0,
          platformFee: job.pricing?.totals?.platformTotal,
          insurance: job.insurance,
          status: job.status,
          createdAt: job.createdAt
        }
      });
    }

    if (job.transporter?.toString?.() !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to view this accepted job'
      });
    }

    res.status(200).json({
      success: true,
      data: {
        _id: job._id,
        type: 'accepted',
        ...job.toObject()
      }
    });
  } catch (error) {
    console.error('Get job details error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch job details'
    });
  }
};

// Accept a job
exports.acceptJob = async (req, res) => {
  try {
    const { jobId } = req.params;
    const transporterId = req.user.id;
    const { vehicleAssignments = [], linkedRentalIds = [] } = req.body || {};

    const booking = await Booking.findById(jobId);

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Job not found'
      });
    }

    if (matchingService.bookingBelongsToUser(booking, transporterId)) {
      return res.status(403).json({
        success: false,
        message: 'You cannot accept your own booking'
      });
    }

    if (booking.status !== 'finding_transporter') {
      return res.status(400).json({
        success: false,
        message: 'This job is no longer available'
      });
    }

    // Cash-collection jobs are paid to the driver, and the commission is owed after
    // delivery; every other job needs its payment confirmed first.
    if (!isCashCollectionBooking(booking) && !isPaymentConfirmed(booking)) {
      return res.status(400).json({
        success: false,
        message: 'Payment must be confirmed before this job can be accepted'
      });
    }

    const transporter = await assertTransporterEligible(transporterId);
    assertBookingTransition(booking.status, 'transporter_assigned');

    // Multi-vehicle bookings need one vehicle per truck slot (one shipment each)
    const slotCount = bookingVehicleSlots(booking).length;
    const rawVehicleIds = (Array.isArray(vehicleAssignments) ? vehicleAssignments : [])
      .map(item => item?.vehicle || item?.vehicleId || item)
      .filter(Boolean)
      .map(id => id.toString());
    const requestedVehicleIds = [...new Set(rawVehicleIds)];
    if (requestedVehicleIds.length !== rawVehicleIds.length) {
      return res.status(400).json({ success: false, message: 'The same vehicle cannot be assigned to two trucks on one job' });
    }
    if (requestedVehicleIds.length > slotCount) {
      return res.status(400).json({ success: false, message: `This job needs ${slotCount} vehicle(s); ${requestedVehicleIds.length} were selected` });
    }

    const assignedVehicles = [];
    for (const vehicleId of requestedVehicleIds) {
      assignedVehicles.push(await assertVehicleAssignable(vehicleId, transporterId));
    }
    // Every job needs an approved, compliant vehicle. When the app did not choose
    // enough, take the transporter's next vehicles that qualify (or explain why none does).
    while (assignedVehicles.length < slotCount) {
      const vehicle = await findAssignableVehicle(transporterId, { excludeIds: [...requestedVehicleIds] });
      assignedVehicles.push(vehicle);
      requestedVehicleIds.push(vehicle._id.toString());
    }
    await assertLicenceCoversVehicles(transporter, assignedVehicles);

    const linkedRentals = linkedRentalIds.length
      ? await Rental.find({
          _id: { $in: linkedRentalIds },
          renter: transporterId,
          status: { $in: ['confirmed', 'active'] }
        }).populate('trailer')
      : [];

    if (linkedRentalIds.length !== linkedRentals.length) {
      return res.status(400).json({ success: false, message: 'All linked rentals must be paid and confirmed before accepting the job' });
    }

    // Update booking (atomic, so only one transporter can win the job)
    await claimBookingForTransporter(booking, transporterId);
    if (booking.serviceType === 'courier_delivery') {
      try { await syncCourierFromBooking(booking); } catch (e) { console.error('Courier sync error:', e.message); }
    }

    // Create or update shipment(s): one shipment per vehicle slot
    const shipments = await assignBookingShipments(booking, transporterId, {
      vehicleIds: requestedVehicleIds,
      linkedRentals
    });

    if (requestedVehicleIds.length > 0) {
      await require('../models/Vehicle').updateMany(
        { _id: { $in: requestedVehicleIds } },
        { status: 'in_use' }
      );
    }

    if (linkedRentals.length > 0) {
      await Rental.updateMany(
        { _id: { $in: linkedRentals.map(rental => rental._id) } },
        {
          'linkedShipment.booking': booking._id,
          'linkedShipment.shipment': shipments[0]?._id
        }
      );
    }

    // Update escrow with transporter
    try {
      const escrow = await Escrow.findOne({ booking: booking._id });
      if (escrow) {
        await escrowService.assignTransporter(escrow._id, transporterId);
      }
    } catch (escrowError) {
      console.error('Escrow update error:', escrowError);
    }

    // Notify shipper via push notification
    try {
      await notificationService.notifyTransporterAssigned(booking, req.user);
    } catch (notifyError) {
      console.error('Push notification error:', notifyError);
    }

    try {
      await matchingService.recordTransporterOfferResponse(transporterId, 'accepted');
    } catch (statsError) {
      console.error('Transporter acceptance stats error:', statsError);
    }

    // Send WhatsApp notification to shipper
    try {
      await whatsappController.sendBookingStatusUpdate(booking, 'matched');
    } catch (whatsappError) {
      console.error('WhatsApp notification error:', whatsappError);
    }

    await recordAudit({
      actor: req.user,
      action: 'job.accepted',
      entityType: 'Booking',
      entityId: booking._id,
      entityRef: booking.bookingReference,
      after: {
        status: booking.status,
        transporter: transporterId,
        shipmentIds: shipments.map(shipment => shipment._id),
        vehicleIds: requestedVehicleIds,
        linkedRentalIds
      },
      req
    });

    res.status(200).json({
      success: true,
      data: {
        shipmentId: shipments[0]?._id,
        shipmentIds: shipments.map(shipment => shipment._id),
        bookingReference: booking.bookingReference,
        status: 'assigned'
      },
      message: 'Job accepted successfully'
    });
  } catch (error) {
    console.error('Accept job error:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'Failed to accept job'
    });
  }
};

// Accept several courier last-mile delivery jobs as ONE batched run. Courier
// parcels are usually small, so a transporter can carry many at once on a single
// trip; an optional vehicle-capacity check stops oversized/over-weight batches.
exports.acceptCourierBatch = async (req, res) => {
  try {
    const transporterId = req.user.id;
    const { bookingIds = [], vehicleId } = req.body || {};

    if (!Array.isArray(bookingIds) || bookingIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Select at least one job to accept' });
    }

    const bookings = await Booking.find({ _id: { $in: bookingIds }, serviceType: 'courier_delivery' });
    if (bookings.length !== bookingIds.length) {
      return res.status(400).json({ success: false, message: 'Some jobs were not found or are not courier deliveries' });
    }
    for (const booking of bookings) {
      if (matchingService.bookingBelongsToUser(booking, transporterId)) {
        return res.status(403).json({ success: false, message: 'You cannot accept your own booking' });
      }
      if (booking.status !== 'finding_transporter') {
        return res.status(400).json({ success: false, message: `Job ${booking.bookingReference} is no longer available` });
      }
      if (!isPaymentConfirmed(booking)) {
        return res.status(400).json({ success: false, message: `Job ${booking.bookingReference} is not payment-confirmed` });
      }
    }

    // All jobs in one run must depart from the SAME depot (the last-mile pickup
    // point). Resolve by the linked courier shipment's destination depot, with a
    // pickup-name fallback.
    const CourierShipment = require('../models/CourierShipment');
    const courierIds = bookings.map(b => b.courierShipment).filter(Boolean);
    const couriers = courierIds.length
      ? await CourierShipment.find({ _id: { $in: courierIds } }).select('destinationDepot destinationName')
      : [];
    const courierById = new Map(couriers.map(c => [String(c._id), c]));
    const depotKeyOf = (b) => {
      const c = b.courierShipment ? courierById.get(String(b.courierShipment)) : null;
      return String(c?.destinationDepot || c?.destinationName || b.route?.pickup?.address || b.origin || '').trim().toLowerCase();
    };
    if (new Set(bookings.map(depotKeyOf)).size > 1) {
      return res.status(400).json({
        success: false,
        message: 'All deliveries in one run must depart from the same depot. Select jobs from a single depot only.'
      });
    }

    const transporter = await assertTransporterEligible(transporterId);

    // Weight guard: combined parcel weight must fit the carrying vehicle.
    // Vehicle capacity may be stored in tonnes or kg; normalise to kg (parcel
    // weights are in kg).
    const toKg = (capacity) => {
      const value = Number(capacity?.weight?.value || 0);
      return capacity?.weight?.unit === 'tonnes' ? value * 1000 : value;
    };
    const totalWeight = bookings.reduce((sum, b) => sum + Number(b.cargoDetails?.weight || 0), 0);

    let assignedDriver;
    let capacityKg = 0;
    let capacityLabel = '';
    if (vehicleId) {
      const assignable = await assertVehicleAssignable(vehicleId, transporterId);
      await assertLicenceCoversVehicles(transporter, [assignable]);
      const vehicle = await Vehicle.findOne({ _id: vehicleId, owner: transporterId }).select('capacity assignedDriver');
      assignedDriver = vehicle?.assignedDriver;
      capacityKg = toKg(vehicle?.capacity);
      capacityLabel = 'the selected vehicle';
    } else {
      // No explicit vehicle chosen: the run still needs a compliant vehicle the
      // licence covers; capacity is capped against the largest vehicle.
      await assertLicenceCoversVehicles(transporter, [await findAssignableVehicle(transporterId)]);
      const myVehicles = await Vehicle.find({ owner: transporterId }).select('capacity');
      capacityKg = myVehicles.reduce((max, v) => Math.max(max, toKg(v.capacity)), 0);
      capacityLabel = 'your largest vehicle';
    }
    if (capacityKg > 0 && totalWeight > capacityKg) {
      return res.status(400).json({
        success: false,
        message: `Combined parcel weight (${totalWeight}kg) exceeds ${capacityLabel} capacity (${capacityKg}kg). Remove some parcels${vehicleId ? ' or pick a larger vehicle' : ''}.`
      });
    }

    const batchId = `BATCH-${Date.now().toString(36).toUpperCase()}`;
    const jobs = [];

    for (const booking of bookings) {
      assertBookingTransition(booking.status, 'transporter_assigned');
      await claimBookingForTransporter(booking, transporterId, { deliveryBatch: batchId });

      const earningsSplit = await calculateEarningsSplit(booking, []);
      const shipment = await Shipment.create({
        bookingReference: booking.bookingReference,
        booking: booking._id,
        shipper: booking.user,
        transporter: transporterId,
        vehicle: vehicleId || undefined,
        assignedDriver,
        status: 'assigned',
        deliveryBatch: batchId,
        cargoDetails: booking.cargoDetails,
        route: booking.route,
        pricing: {
          total: booking.pricing?.totals?.total,
          platformFee: booking.pricing?.totals?.platformTotal,
          currency: booking.pricing?.currency || 'USD'
        },
        origin: booking.origin,
        destination: booking.destination,
        amount: booking.totalAmount,
        transporterEarnings: booking.pricing?.totals?.transporterTotal,
        earningsSplit,
        schedule: { pickupDate: booking.route?.pickup?.date, deliveryDate: booking.route?.delivery?.date },
        statusHistory: [{ status: 'assigned', notes: `Batched courier delivery ${batchId}` }]
      });

      try { await notificationService.notifyTransporterAssigned(booking, req.user); } catch (e) { /* non-fatal */ }
      try { await whatsappController.sendBookingStatusUpdate(booking, 'matched'); } catch (e) { /* non-fatal */ }

      jobs.push({ bookingId: booking._id, bookingReference: booking.bookingReference, shipmentId: shipment._id });

      // The delivery leg's escrow pays this transporter; the parcel is now out for delivery
      try {
        const escrow = await Escrow.findOne({ booking: booking._id });
        if (escrow) await escrowService.assignTransporter(escrow._id, transporterId);
      } catch (escrowError) {
        console.error('Courier escrow assignment error:', escrowError);
      }
      try { await syncCourierFromBooking(booking); } catch (e) { console.error('Courier sync error:', e.message); }
    }

    if (vehicleId) {
      await Vehicle.updateMany({ _id: vehicleId }, { status: 'in_use' });
    }
    try { await matchingService.recordTransporterOfferResponse(transporterId, 'accepted'); } catch (e) { /* non-fatal */ }

    await recordAudit({
      actor: req.user,
      action: 'job.batch_accepted',
      entityType: 'Booking',
      entityId: batchId,
      entityRef: batchId,
      after: { batchId, count: jobs.length, shipmentIds: jobs.map(j => j.shipmentId) },
      req
    });

    res.status(200).json({
      success: true,
      data: { batchId, accepted: jobs.length, jobs },
      message: `Accepted ${jobs.length} courier delivery job(s) as one run`
    });
  } catch (error) {
    console.error('Accept courier batch error:', error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to accept jobs' });
  }
};

// One slot per truck: multi-vehicle bookings carry one row per vehicle, every
// other booking is a single slot.
function bookingVehicleSlots(booking) {
  return booking?.bookingType === 'multiple' && booking.vehicles?.length > 0
    ? [...booking.vehicles]
    : [null];
}

// Split a money amount across n shipments in cents, the remainder on the first,
// so the shipments of one booking add up to the booking (not n times it).
function splitAmount(total, count) {
  const value = Number(total);
  if (!Number.isFinite(value)) return Array(count).fill(undefined);
  const cents = Math.round(value * 100);
  const share = Math.floor(cents / count);
  return Array.from({ length: count }, (_, index) =>
    (share + (index === 0 ? cents - share * count : 0)) / 100);
}

function splitEarnings(earningsSplit, count) {
  if (count <= 1) return earningsSplit;
  const fields = ['shipmentTotal', 'platformFee', 'rentalCosts', 'trailerOwnerEarnings', 'transporterEarnings', 'driverEarnings'];
  const shares = Object.fromEntries(fields.map(field => [field, splitAmount(earningsSplit[field] || 0, count)]));
  return Array.from({ length: count }, (_, index) => ({
    ...earningsSplit,
    ...Object.fromEntries(fields.map(field => [field, shares[field][index]]))
  }));
}

/**
 * Put the accepting transporter on every shipment of a booking: one shipment per
 * vehicle slot, reusing the shipment created at payment and creating the rest.
 * Each shipment carries its vehicle, the vehicle's driver and its share of the
 * booking's money, so dashboards and earnings add up to the booking once.
 */
async function assignBookingShipments(booking, transporterId, { vehicleIds = [], linkedRentals = [] } = {}) {
  const slots = bookingVehicleSlots(booking);
  const existing = (await Shipment.find({ booking: booking._id }))
    .filter(shipment => shipment.status !== 'cancelled');

  const earningsSplit = await calculateEarningsSplit(booking, linkedRentals);
  const earningsShares = slots.length > 1 ? splitEarnings(earningsSplit, slots.length) : [earningsSplit];
  const amountShares = splitAmount(booking.totalAmount || booking.pricing?.totals?.total, slots.length);
  const platformShares = splitAmount(booking.pricing?.totals?.platformTotal, slots.length);
  const insuranceShares = splitAmount(booking.pricing?.totals?.insuranceTotal, slots.length);

  const selectedVehicles = vehicleIds.length
    ? await Vehicle.find({ _id: { $in: vehicleIds }, owner: transporterId }).select('_id assignedDriver')
    : [];
  const driverByVehicle = new Map(selectedVehicles
    .filter(vehicle => vehicle.assignedDriver)
    .map(vehicle => [vehicle._id.toString(), vehicle.assignedDriver]));

  const rentedAssets = linkedRentals.map(rental => ({
    rental: rental._id,
    asset: rental.trailer?._id,
    assetType: rental.itemType,
    role: rental.linkedShipment?.role || 'supporting_trailer',
    owner: rental.owner,
    amount: rental.pricing?.total || 0
  }));
  const now = new Date();

  const shipments = [];
  for (let index = 0; index < slots.length; index += 1) {
    const vehicleRow = slots[index];
    const vehicleId = vehicleIds[index] || vehicleRow?.vehicle;
    const pricing = {
      total: amountShares[index],
      platformFee: platformShares[index],
      insurance: insuranceShares[index],
      currency: booking.pricing?.currency || 'USD'
    };
    const assignment = {
      transporter: transporterId,
      vehicle: vehicleId || undefined,
      assignedDriver: vehicleId ? driverByVehicle.get(vehicleId.toString()) : undefined,
      // Trailer rentals travel with the first truck
      rentedAssets: index === 0 ? rentedAssets : [],
      earningsSplit: earningsShares[index],
      pricing,
      amount: amountShares[index],
      transporterEarnings: earningsShares[index].transporterEarnings
    };

    const shipment = existing[index];
    if (shipment) {
      assertShipmentTransition(shipment.status, 'assigned');
      Object.assign(shipment, assignment);
      if (!assignment.assignedDriver) shipment.assignedDriver = undefined;
      shipment.status = 'assigned';
      shipment.timeline = { ...(shipment.timeline || {}), assignedAt: now };
      if (Array.isArray(shipment.statusHistory)) {
        shipment.statusHistory.push({ status: 'assigned', notes: slots.length > 1 ? `Vehicle slot ${index + 1} assigned` : 'Shipment assigned' });
      }
      await shipment.save();
      shipments.push(shipment);
      continue;
    }

    shipments.push(await Shipment.create({
      bookingReference: booking.bookingReference,
      booking: booking._id,
      shipper: booking.shipper || booking.user,
      ...assignment,
      status: 'assigned',
      bookingType: booking.bookingType,
      cargoDetails: vehicleRow ? {
        type: booking.cargoDetails?.type || vehicleRow.vehicleType || 'cargo',
        weight: vehicleRow.weight || booking.cargoDetails?.weight || 0,
        value: booking.cargoDetails?.value,
        description: vehicleRow.description || booking.cargoDetails?.description,
        specialInstructions: booking.cargoDetails?.specialInstructions,
        photos: booking.cargoDetails?.photos
      } : booking.cargoDetails,
      route: booking.route,
      insurance: booking.insurance,
      origin: booking.origin,
      destination: booking.destination,
      schedule: {
        pickupDate: booking.route?.pickup?.date,
        deliveryDate: booking.route?.delivery?.date
      },
      timeline: { assignedAt: now },
      statusHistory: [{
        status: 'assigned',
        notes: vehicleRow ? `Vehicle slot ${index + 1} assigned` : 'Shipment assigned'
      }]
    }));
  }

  try {
    await Booking.updateOne(
      { _id: booking._id },
      { $addToSet: { shipments: { $each: shipments.map(shipment => shipment._id) } } }
    );
  } catch (linkError) {
    console.error('Booking shipment link error:', linkError);
  }

  return shipments;
}

async function calculateEarningsSplit(booking, rentals = []) {
  const shipmentTotal = Number(booking.pricing?.totals?.total || booking.totalAmount || 0);
  const calculatedFees = booking.pricing?.totals?.platformTotal
    ? null
    : await monetizationService.calculateShipmentFees(shipmentTotal, shipmentTotal, {
      audience: booking.corporateAccount ? 'corporate' : 'all',
      paymentMethod: booking.payment?.method || 'openapi_africa'
    });
  const platformFee = Number(booking.pricing?.totals?.platformTotal || calculatedFees?.platformFee || 0);
  const baseTransporterEarnings = Number(booking.pricing?.totals?.transporterTotal || Math.max(0, shipmentTotal - platformFee));
  const rentalCosts = rentals.reduce((sum, rental) => sum + Number(rental.pricing?.total || 0), 0);
  return {
    shipmentTotal,
    platformFee,
    rentalCosts,
    trailerOwnerEarnings: rentalCosts,
    transporterEarnings: Math.max(0, baseTransporterEarnings - rentalCosts),
    driverEarnings: 0,
    currency: booking.pricing?.currency || 'USD'
  };
}

exports.getTrailerPairingOptions = async (req, res) => {
  try {
    const result = await tractorTrailerMatchingService.getTrailerPairingOptions({
      bookingId: req.params.jobId,
      transporterId: req.user.id,
      vehicleId: req.query.vehicleId,
      limit: req.query.limit || 10
    });
    res.json({ success: true, data: result });
  } catch (error) {
    console.error('Trailer pairing options error:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to get trailer options' });
  }
};

exports.requestTrailerPairing = async (req, res) => {
  try {
    await assertTransporterEligible(req.user.id);
    const rental = await tractorTrailerMatchingService.createLinkedTrailerRental({
      bookingId: req.params.jobId,
      transporterId: req.user.id,
      vehicleId: req.body.vehicleId,
      trailerId: req.body.trailerId
    });
    res.status(201).json({ success: true, data: rental, message: 'Trailer rental requested for this job' });
  } catch (error) {
    console.error('Request trailer pairing error:', error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to request trailer pairing' });
  }
};

// Reject/decline a job
exports.rejectJob = async (req, res) => {
  try {
    const { jobId } = req.params;
    const { reason } = req.body;
    const transporterId = req.user.id;

    // Just log the rejection - job stays available for others
    console.log(`Transporter ${transporterId} rejected job ${jobId}: ${reason}`);

    const booking = await Booking.findOneAndUpdate({
      _id: jobId,
      'declines.transporter': { $ne: transporterId }
    }, {
      $push: {
        declines: {
          transporter: transporterId,
          reason,
          declinedAt: new Date()
        }
      }
    }, { new: true });

    if (booking) {
      await matchingService.recordTransporterOfferResponse(transporterId, 'declined');

      // Everyone in this offer round declined: alert the next batch now
      try {
        await require('../services/offerCascadeService').advanceIfAllDeclined(booking._id);
      } catch (cascadeError) {
        console.error('Offer cascade after decline failed:', cascadeError);
      }
    }

    await recordAudit({
      actor: req.user,
      action: 'job.declined',
      entityType: 'Booking',
      entityId: jobId,
      metadata: { reason },
      req
    });

    res.status(200).json({
      success: true,
      message: 'Job declined'
    });
  } catch (error) {
    console.error('Reject job error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to decline job'
    });
  }
};

// Start pickup - transporter is on the way
exports.startPickup = async (req, res) => {
  try {
    const { shipmentId } = req.params;
    const transporterId = req.user.id;

    const shipment = await Shipment.findOne({
      _id: shipmentId,
      transporter: transporterId
    });

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: 'Shipment not found'
      });
    }

    if (shipment.status !== 'assigned') {
      return res.status(400).json({
        success: false,
        message: 'Cannot start pickup from current status'
      });
    }

    assertShipmentTransition(shipment.status, 'en_route_pickup');
    shipment.status = 'en_route_pickup';
    shipment.timeline = {
      ...shipment.timeline,
      enRoutePickupAt: new Date()
    };
    await shipment.save();

    // Update booking (forward only: another truck may already be further along)
    await advanceBookingForShipment(shipment, 'en_route_pickup', 'enRoutePickupAt');

    await recordAudit({
      actor: req.user,
      action: 'shipment.pickup_started',
      entityType: 'Shipment',
      entityId: shipment._id,
      entityRef: shipment.bookingReference,
      after: { status: shipment.status },
      req
    });

    res.status(200).json({
      success: true,
      data: { status: shipment.status },
      message: 'Pickup started'
    });
  } catch (error) {
    console.error('Start pickup error:', error);
    res.status(errorStatus(error)).json({
      success: false,
      message: error.statusCode ? error.message : 'Failed to start pickup'
    });
  }
};

// Confirm pickup - cargo loaded
exports.confirmPickup = async (req, res) => {
  try {
    const { shipmentId } = req.params;
    const { photos, notes, signature } = req.body;

    // The transporter or the driver assigned to the shipment can confirm pickup
    const shipment = await Shipment.findById(shipmentId);

    if (!shipment || !(await canOperateShipment(shipment, req.user))) {
      return res.status(404).json({
        success: false,
        message: 'Shipment not found'
      });
    }

    // Pickup is where the loaded trip begins, so the vehicle must have passed today's
    // pre-trip safety checklist (no failed critical item) for this shipment.
    if (shipment.status === 'en_route_pickup' || shipment.status === 'assigned') {
      await assertPreTripChecklistPassed(shipment);
      // Cross-border trips may also need their documents uploaded first (admin setting)
      const bookingForDocuments = await Booking.findById(shipment.booking).select('crossBorder');
      await assertCrossBorderDocumentsReady(bookingForDocuments);
    }

    const evidence = validateShipmentEvidence({
      photos,
      signature,
      user: req.user
    });
    if (!evidence.valid) {
      return res.status(400).json({
        success: false,
        message: evidence.errors[0],
        errors: evidence.errors
      });
    }

    assertShipmentTransition(shipment.status, 'picked_up');
    shipment.status = 'picked_up';
    shipment.timeline = {
      ...shipment.timeline,
      pickedUpAt: new Date()
    };
    shipment.pickupDetails = {
      photos: evidence.photos,
      notes,
      signature: evidence.signature,
      confirmedAt: new Date()
    };
    await shipment.save();

    // Update booking (forward only). On a multi-vehicle booking only the first
    // truck to load moves it, so the shipper is told once.
    const booking = await advanceBookingForShipment(shipment, 'picked_up', 'pickedUpAt');

    // Send WhatsApp notification to shipper
    try {
      if (booking) {
        await whatsappController.sendBookingStatusUpdate(booking, 'picked_up');
      }
    } catch (whatsappError) {
      console.error('WhatsApp notification error:', whatsappError);
    }

    await recordAudit({
      actor: req.user,
      action: 'shipment.pickup_confirmed',
      entityType: 'Shipment',
      entityId: shipment._id,
      entityRef: shipment.bookingReference,
      after: { status: shipment.status, hasSignature: Boolean(evidence.signature), photoCount: evidence.photos.length },
      req
    });

    res.status(200).json({
      success: true,
      data: { status: shipment.status },
      message: 'Pickup confirmed'
    });
  } catch (error) {
    console.error('Confirm pickup error:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : 'Failed to confirm pickup',
      code: error.code
    });
  }
};

// Start transit
exports.startTransit = async (req, res) => {
  try {
    const { shipmentId } = req.params;
    const transporterId = req.user.id;

    const shipment = await Shipment.findOne({
      _id: shipmentId,
      transporter: transporterId
    });

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: 'Shipment not found'
      });
    }

    assertShipmentTransition(shipment.status, 'in_transit');
    shipment.status = 'in_transit';
    shipment.timeline = {
      ...shipment.timeline,
      inTransitAt: new Date()
    };
    await shipment.save();

    // Update booking (forward only)
    await advanceBookingForShipment(shipment, 'in_transit', 'inTransitAt');

    await recordAudit({
      actor: req.user,
      action: 'shipment.transit_started',
      entityType: 'Shipment',
      entityId: shipment._id,
      entityRef: shipment.bookingReference,
      after: { status: shipment.status },
      req
    });

    res.status(200).json({
      success: true,
      data: { status: shipment.status },
      message: 'Transit started'
    });
  } catch (error) {
    console.error('Start transit error:', error);
    res.status(errorStatus(error)).json({
      success: false,
      message: error.statusCode ? error.message : 'Failed to start transit'
    });
  }
};

// Update location during transit
exports.updateLocation = async (req, res) => {
  try {
    const { shipmentId } = req.params;
    const { latitude, longitude, address } = req.body;
    const transporterId = req.user.id;

    const coordinatesError = invalidCoordinates(latitude, longitude);
    if (coordinatesError) {
      return res.status(400).json({ success: false, message: coordinatesError });
    }

    const shipment = await Shipment.findOne({
      _id: shipmentId,
      transporter: transporterId
    });

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: 'Shipment not found'
      });
    }

    const coordinates = [Number(longitude), Number(latitude)];

    shipment.tracking.push({
      location: {
        type: 'Point',
        coordinates
      },
      event: 'location_update',
      note: address,
      timestamp: new Date()
    });

    shipment.currentLocation = {
      type: 'Point',
      coordinates
    };

    await shipment.save();

    res.status(200).json({
      success: true,
      message: 'Location updated'
    });
  } catch (error) {
    console.error('Update location error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update location'
    });
  }
};

// Arrive at delivery location
exports.arriveAtDelivery = async (req, res) => {
  try {
    const { shipmentId } = req.params;
    const transporterId = req.user.id;

    const shipment = await Shipment.findOne({
      _id: shipmentId,
      transporter: transporterId
    });

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: 'Shipment not found'
      });
    }

    assertShipmentTransition(shipment.status, 'arrived_delivery');
    shipment.status = 'arrived_delivery';
    shipment.timeline = {
      ...shipment.timeline,
      arrivedDeliveryAt: new Date()
    };
    await shipment.save();

    // Keep the booking in step with its shipment (forward only)
    await advanceBookingForShipment(shipment, 'arrived_delivery', 'arrivedDeliveryAt');

    await recordAudit({
      actor: req.user,
      action: 'shipment.arrived_delivery',
      entityType: 'Shipment',
      entityId: shipment._id,
      entityRef: shipment.bookingReference,
      after: { status: shipment.status },
      req
    });

    res.status(200).json({
      success: true,
      data: { status: shipment.status },
      message: 'Arrived at delivery location'
    });
  } catch (error) {
    console.error('Arrive at delivery error:', error);
    res.status(errorStatus(error)).json({
      success: false,
      message: 'Failed to update status'
    });
  }
};

// Confirm delivery
exports.confirmDelivery = async (req, res) => {
  try {
    const { shipmentId } = req.params;
    const { photos, notes, signature, receiverName, receiverPhone } = req.body;

    // The transporter or the driver assigned to the shipment can confirm delivery;
    // commission and payouts always belong to the transporter
    const shipment = await Shipment.findById(shipmentId).populate('booking');

    if (!shipment || !(await canOperateShipment(shipment, req.user))) {
      return res.status(404).json({
        success: false,
        message: 'Shipment not found'
      });
    }
    const transporterId = String(shipment.transporter);

    const evidence = validateShipmentEvidence({
      photos,
      signature,
      user: req.user
    });
    if (!evidence.valid) {
      return res.status(400).json({
        success: false,
        message: evidence.errors[0],
        errors: evidence.errors
      });
    }

    assertShipmentTransition(shipment.status, 'delivered');
    shipment.status = 'delivered';
    shipment.timeline = {
      ...shipment.timeline,
      deliveredAt: new Date()
    };
    shipment.deliveryDetails = {
      photos: evidence.photos,
      notes,
      signature: evidence.signature,
      receiverName,
      receiverPhone,
      confirmedAt: new Date()
    };
    await shipment.save();

    // The vehicle is free for the next job once it carries nothing else
    try {
      await releaseIdleVehicles([shipment.vehicle]);
    } catch (vehicleError) {
      console.error('Vehicle release error:', vehicleError);
    }

    // A multi-vehicle booking is delivered when its last truck delivers; until
    // then escrow, cash commission and the shipper's "delivered" notice wait.
    const otherTrucksStillMoving = shipment.booking
      ? await Shipment.countDocuments({
          booking: shipment.booking._id || shipment.booking,
          _id: { $ne: shipment._id },
          status: { $nin: ['delivered', 'completed', 'cancelled'] }
        })
      : 0;

    const booking = otherTrucksStillMoving
      ? null
      : await advanceBookingForShipment(shipment, 'delivered', 'deliveredAt');

    // Start escrow grace period
    if (booking) {
      try {
        await escrowService.confirmDelivery(booking._id);
      } catch (escrowError) {
        console.error('Escrow delivery confirmation error:', escrowError);
      }
    }

    // Bus parcels: tell the sender and recipient it has been delivered
    if (booking?.serviceType === 'courier_delivery') {
      try { await syncCourierFromBooking(booking); } catch (e) { console.error('Courier sync error:', e.message); }
    }

    // Cash jobs: the commission falls due now that the job is delivered
    if (booking) {
      try {
        const owed = await recordCommissionOwed(booking, transporterId);
        if (owed) {
          await notificationService.notify(
            transporterId,
            'commission_due',
            'Commission due',
            `Pay USD ${owed.amount.toFixed(2)} commission for ${booking.bookingReference} by ${owed.dueAt.toLocaleString()} to keep receiving jobs.`,
            { bookingId: String(booking._id), amount: owed.amount, dueAt: owed.dueAt }
          );
        }
      } catch (commissionError) {
        console.error('Cash commission recording error:', commissionError);
      }
    }

    // Every truck gets its own POD
    let podDocument = null;
    try {
      const podBooking = booking || shipment.booking;
      if (podBooking?._id) {
        podDocument = await podService.ensurePDFFromShipment(shipment, podBooking);
      }
    } catch (podError) {
      console.error('POD document generation error:', podError);
    }

    // Notify shipper via push notification
    try {
      if (booking) await notificationService.notifyDeliveryCompleted(booking);
    } catch (notifyError) {
      console.error('Push notification error:', notifyError);
    }

    // Send WhatsApp notification to shipper
    try {
      if (booking) {
        await whatsappController.sendBookingStatusUpdate(booking, 'delivered');
      }
    } catch (whatsappError) {
      console.error('WhatsApp notification error:', whatsappError);
    }

    await recordAudit({
      actor: req.user,
      action: 'shipment.delivered',
      entityType: 'Shipment',
      entityId: shipment._id,
      entityRef: shipment.bookingReference,
      after: {
        status: shipment.status,
        receiverName,
        receiverPhone,
        hasSignature: Boolean(evidence.signature),
        photoCount: evidence.photos.length
      },
      req
    });

    res.status(200).json({
      success: true,
      data: {
        status: shipment.status,
        bookingId: booking?._id || shipment.booking?._id || shipment.booking,
        bookingStatus: booking?.status,
        remainingShipments: otherTrucksStillMoving,
        podReference: podDocument?.podReference,
        podDocumentReady: Boolean(podDocument?.pdfUrl)
      },
      message: 'Delivery confirmed successfully'
    });
  } catch (error) {
    console.error('Confirm delivery error:', error);
    res.status(errorStatus(error)).json({
      success: false,
      message: error.statusCode ? error.message : 'Failed to confirm delivery'
    });
  }
};

// Get transporter earnings
exports.getEarnings = async (req, res) => {
  try {
    const transporterId = req.user.id;
    const { period = 'month' } = req.query;

    const normalizedPeriod = ['week', 'month', 'year', 'all'].includes(period) ? period : 'month';
    let startDate = null;
    if (normalizedPeriod !== 'all') {
      startDate = new Date();
    }

    if (normalizedPeriod === 'week') {
      startDate.setDate(startDate.getDate() - 7);
    } else if (normalizedPeriod === 'month') {
      startDate.setMonth(startDate.getMonth() - 1);
    } else if (normalizedPeriod === 'year') {
      startDate.setFullYear(startDate.getFullYear() - 1);
    }

    const completedQuery = {
      transporter: transporterId,
      status: 'completed'
    };

    if (startDate) {
      completedQuery.$or = [
        { completedAt: { $gte: startDate } },
        { 'timeline.completedAt': { $gte: startDate } }
      ];
    }

    const completedShipments = await Shipment.find(completedQuery).sort({
      completedAt: -1,
      'timeline.completedAt': -1
    });

    const totalEarnings = completedShipments.reduce((sum, s) =>
      sum + (s.transporterEarnings || s.pricing?.totals?.transporterTotal || 0), 0
    );

    const pendingEarnings = await Shipment.aggregate([
      {
        $match: {
          transporter: req.user._id,
          status: 'delivered',
          'timeline.deliveredAt': { $exists: true }
        }
      },
      {
        $group: {
          _id: null,
          total: { $sum: { $ifNull: ['$transporterEarnings', '$pricing.totals.transporterTotal'] } }
        }
      }
    ]);

    res.status(200).json({
      success: true,
      data: {
        totalEarnings: Math.round(totalEarnings * 100) / 100,
        pendingEarnings: pendingEarnings[0]?.total || 0,
        completedTrips: completedShipments.length,
        recentEarnings: completedShipments.slice(0, 10).map(s => ({
          id: s._id,
          reference: s.bookingReference,
          amount: s.transporterEarnings || s.pricing?.totals?.transporterTotal || 0,
          route: [s.origin, s.destination].filter(Boolean).join(' to '),
          date: s.completedAt || s.timeline?.completedAt
        }))
      }
    });
  } catch (error) {
    console.error('Get earnings error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch earnings'
    });
  }
};

exports.getEarningStats = async (req, res) => {
  try {
    const transporterId = req.user.id;
    const delivered = await Shipment.find({
      transporter: transporterId,
      status: { $in: ['delivered', 'completed'] }
    }).lean();

    const totalEarnings = delivered.reduce((sum, s) =>
      sum + (s.transporterEarnings || s.pricing?.transporterTotal || s.pricing?.total || 0), 0
    );

    res.json({
      success: true,
      data: {
        totalEarnings,
        deliveredJobs: delivered.length,
        averagePerJob: delivered.length ? totalEarnings / delivered.length : 0
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch earning stats', error: error.message });
  }
};

exports.getPerformance = async (req, res) => {
  try {
    const transporterId = req.user.id;
    const shipments = await Shipment.find({ transporter: transporterId }).lean();
    const completed = shipments.filter(s => ['delivered', 'completed'].includes(s.status));
    const cancelled = shipments.filter(s => s.status === 'cancelled');
    const ratings = completed.map(s => s.rating).filter(Boolean);

    res.json({
      success: true,
      data: {
        totalJobs: shipments.length,
        completedJobs: completed.length,
        cancelledJobs: cancelled.length,
        completionRate: shipments.length ? Math.round((completed.length / shipments.length) * 100) : 0,
        averageRating: ratings.length ? ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length : 0
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch performance', error: error.message });
  }
};

exports.assignBookingShipments = assignBookingShipments;
exports.bookingVehicleSlots = bookingVehicleSlots;
