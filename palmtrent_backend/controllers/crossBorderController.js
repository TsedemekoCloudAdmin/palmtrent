const CrossBorderDestination = require('../models/CrossBorderDestination');
const Booking = require('../models/Booking');
const { recordAudit } = require('../services/auditService');
const pricingService = require('../services/pricingService');
const distanceService = require('../services/distanceService');
const { isUploadOwnedByUser } = require('../services/resourceAccessService');

const locationAddress = (location) => location?.address || (typeof location === 'string' ? location : '');

// Booking.crossBorder.requiredDocuments only has flags for these four documents
const LEGACY_REQUIRED_FLAGS = ['commercialInvoice', 'packingList', 'certificateOrigin', 'cargoManifest'];
const LEGACY_DOCUMENT_KEYS = { certificateOfOrigin: 'certificateOrigin' };

// Stable key for a destination document: its `key`, else the camel-cased name
// ('Certificate of Origin' -> 'certificateOrigin'). The mobile app derives the
// same key and uploads each file with it as the document type.
function documentKey(document) {
  if (document?.key) return document.key;
  const words = String(document?.name || document || '').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const key = words.map((word, index) => index === 0
    ? word.toLowerCase()
    : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join('');
  return LEGACY_DOCUMENT_KEYS[key] || key;
}

// A document URL that points at one of our private uploads may only be attached
// by the user who uploaded it: attaching it to a booking makes the file readable
// by every party to that booking (see privateUploadAccessService).
function isAttachableUpload(url, user) {
  const match = String(url || '').match(/\/uploads\/([^/?#]+)\/([^/?#]+)/);
  if (!match) return true; // external storage link, not a private local upload
  if (!user) return false;
  return isUploadOwnedByUser(decodeURIComponent(match[2]), user);
}

const looseKey = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const cleanText = (value, max = 500) => (value === undefined || value === null ? undefined : String(value).trim().slice(0, max));
const BORDER_POST_STATUSES = ['open', 'congested', 'limited', 'closed'];
const isBorderPostOpen = (borderPost) => Boolean(borderPost) && borderPost.currentStatus !== 'closed';

// Distance for pricing: road distance when both ends are known, otherwise the
// destination's approximate distance from Zimbabwe.
async function resolveDistance({ destination, pickupLocation, deliveryLocation }) {
  let distance = Number(destination.distanceFromOrigin?.value || 0);
  const pickup = locationAddress(pickupLocation);
  const delivery = locationAddress(deliveryLocation);
  if (pickup && delivery) {
    try {
      const route = await distanceService.calculateDistance({ address: pickup }, { address: delivery });
      if (route?.distance) distance = route.distance;
    } catch (error) {
      console.error('Cross-border distance lookup failed:', error.message);
    }
  }
  return distance;
}

// Validate the cross-border part of a booking payload against the destination
// catalogue. Returns null for a domestic booking, { error } when the country or
// border post is unknown/inactive/closed, else { destination, borderPost, details }.
async function resolveCrossBorderSelection(payload = {}) {
  const details = payload.crossBorder && typeof payload.crossBorder === 'object' ? payload.crossBorder : {};
  const requested = details.destinationCountry || payload.destinationCountry;
  const wantsCrossBorder = payload.isCrossBorder === true || payload.isCrossBorder === 'true' ||
    payload.crossBorder === true || details.enabled === true || Boolean(requested);
  if (!wantsCrossBorder) return null;

  const countryCode = String(requested?.countryCode || requested || '').trim().toUpperCase();
  if (!countryCode) {
    return { error: 'Select a destination country for this cross-border booking.' };
  }
  const destination = await CrossBorderDestination.findOne({ countryCode, isActive: true });
  if (!destination) {
    return { error: `Cross-border destination ${countryCode} is not available.` };
  }

  const requestedPost = details.borderPost || payload.borderPost;
  const postName = String(requestedPost?.name || requestedPost || '').trim();
  const borderPosts = destination.borderPosts || [];
  let borderPost;
  if (postName) {
    borderPost = borderPosts.find(post => String(post.name || '').toLowerCase() === postName.toLowerCase());
    if (!borderPost) {
      return { error: `${postName} is not a border post for ${destination.countryName}.` };
    }
    if (!isBorderPostOpen(borderPost)) {
      return { error: `${borderPost.name} border post is currently closed.` };
    }
  } else {
    borderPost = borderPosts.find(isBorderPostOpen);
    if (!borderPost) {
      return { error: `No open border post is available for ${destination.countryName}.` };
    }
  }

  return { destination, borderPost, details };
}

// Booking.crossBorder from a validated selection and the server-side quote.
// Destination, border post and checklist come from the catalogue; only the
// shipper's declaration, preferences and checklist ticks come from the request.
// Pass the booking user so private uploads they do not own are not attached.
function buildCrossBorderRecord({ destination, borderPost, details = {} }, pricing, user) {
  const checklist = details.documentChecklist || details.requiredDocuments || {};
  const confirmed = new Set(Object.entries(checklist)
    .filter(([, value]) => value === true || value?.confirmed === true)
    .map(([key]) => looseKey(key)));
  const requiredDocumentList = (destination.requiredDocuments || []).map(doc => {
    const key = documentKey(doc);
    return {
      key,
      name: doc.name,
      description: doc.description,
      required: doc.required !== false,
      uploadRequired: Boolean(doc.uploadRequired),
      confirmed: confirmed.has(looseKey(key)) || confirmed.has(looseKey(doc.name))
    };
  });
  const requiredDocuments = {};
  LEGACY_REQUIRED_FLAGS.forEach(flag => {
    requiredDocuments[flag] = requiredDocumentList.some(doc => doc.required && doc.key === flag);
  });

  const declaration = details.cargoDeclaration || {};
  const preferences = details.preferences || {};
  const declaredValue = Number(declaration.declaredValue ?? declaration.value);
  const fees = pricing?.breakdown?.crossBorderFees || {};

  return {
    enabled: true,
    destinationCountry: destination.countryCode,
    destinationCountryName: destination.countryName,
    borderPost: borderPost.name,
    tradeAgreement: destination.tradeAgreement,
    requiredDocuments,
    requiredDocumentList,
    cargoDeclaration: {
      hsCode: cleanText(declaration.hsCode, 20),
      description: cleanText(declaration.description),
      declaredValue: Number.isFinite(declaredValue) && declaredValue >= 0 ? declaredValue : undefined,
      countryOfOrigin: cleanText(declaration.countryOfOrigin, 100),
      intendedUse: cleanText(declaration.intendedUse),
      dangerousGoods: Boolean(declaration.dangerousGoods),
      dangerousGoodsClass: cleanText(declaration.dangerousGoodsClass, 50)
    },
    preferences: {
      preferredCrossingTime: cleanText(preferences.preferredCrossingTime, 100),
      customsBroker: cleanText(preferences.customsBroker, 200),
      preClearance: Boolean(preferences.preClearance)
    },
    yellowCardRequired: details.yellowCardRequired !== false,
    // Files already uploaded via /uploads; normally they are attached after
    // creation through POST /cross-border/bookings/:bookingId/documents.
    documents: Array.isArray(details.documents) ? details.documents
      .filter(document => document?.url && (document.type || document.name))
      .filter(document => user === undefined || isAttachableUpload(document.url, user))
      .map(document => ({
        type: document.type || documentKey(document),
        name: cleanText(document.name || document.type, 200),
        url: String(document.url),
        status: 'uploaded',
        uploadedAt: new Date()
      })) : [],
    // Server-computed fees and who receives them (see pricingService.calculateCrossBorderFees)
    pricing: {
      source: fees.source,
      borderSurcharge: fees.baseSurcharge || 0,
      documentationFee: fees.documentationFee || 0,
      customsClearanceFee: fees.customsClearanceFee || 0,
      transitPermitFee: fees.transitPermitFee || 0,
      yellowCardPremium: fees.insurancePremium || 0,
      total: fees.total || 0,
      platformReceives: fees.platformTotal || 0,
      insurerReceives: fees.insurancePremium || 0,
      currency: pricing?.currency || 'USD'
    }
  };
}

async function recordDestinationUse(destination) {
  try {
    await CrossBorderDestination.updateOne({ _id: destination._id }, { $inc: { popularityScore: 1 } });
  } catch (error) {
    console.error('Failed to update destination popularity:', error.message);
  }
}

exports.documentKey = documentKey;
exports.resolveCrossBorderSelection = resolveCrossBorderSelection;
exports.buildCrossBorderRecord = buildCrossBorderRecord;
exports.recordDestinationUse = recordDestinationUse;

// @desc    Get all available cross-border destinations
// @route   GET /api/v1/cross-border/destinations
// @access  Public
exports.getDestinations = async (req, res) => {
  try {
    const { popular, tradeAgreement } = req.query;

    let query = { isActive: true };

    if (popular === 'true') {
      query.isPopular = true;
    }

    if (tradeAgreement) {
      query.tradeAgreement = tradeAgreement;
    }

    const destinations = await CrossBorderDestination.find(query)
      .sort({ isPopular: -1, popularityScore: -1, countryName: 1 })
      .select('-__v');

    res.status(200).json({
      success: true,
      count: destinations.length,
      data: destinations
    });
  } catch (error) {
    console.error('Error fetching destinations:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch destinations',
      error: error.message
    });
  }
};

// @desc    Get single destination details
// @route   GET /api/v1/cross-border/destinations/:countryCode
// @access  Public
exports.getDestinationByCode = async (req, res) => {
  try {
    const destination = await CrossBorderDestination.findOne({
      countryCode: req.params.countryCode.toUpperCase(),
      isActive: true
    });

    if (!destination) {
      return res.status(404).json({
        success: false,
        message: 'Destination not found'
      });
    }

    res.status(200).json({
      success: true,
      data: destination
    });
  } catch (error) {
    console.error('Error fetching destination:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch destination',
      error: error.message
    });
  }
};

// @desc    Get border post information
// @route   GET /api/v1/cross-border/border-posts/:countryCode
// @access  Public
exports.getBorderPosts = async (req, res) => {
  try {
    const destination = await CrossBorderDestination.findOne({
      countryCode: req.params.countryCode.toUpperCase(),
      isActive: true
    }).select('countryName countryCode borderPosts');

    if (!destination) {
      return res.status(404).json({
        success: false,
        message: 'Destination not found'
      });
    }

    res.status(200).json({
      success: true,
      data: {
        countryCode: destination.countryCode,
        countryName: destination.countryName,
        borderPosts: destination.borderPosts
      }
    });
  } catch (error) {
    console.error('Error fetching border posts:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch border posts',
      error: error.message
    });
  }
};

// @desc    Get required documents for a destination
// @route   GET /api/v1/cross-border/documents/:countryCode
// @access  Public
exports.getRequiredDocuments = async (req, res) => {
  try {
    const destination = await CrossBorderDestination.findOne({
      countryCode: req.params.countryCode.toUpperCase(),
      isActive: true
    }).select('countryName countryCode requiredDocuments driverRequirements');

    if (!destination) {
      return res.status(404).json({
        success: false,
        message: 'Destination not found'
      });
    }

    res.status(200).json({
      success: true,
      data: {
        countryCode: destination.countryCode,
        countryName: destination.countryName,
        requiredDocuments: (destination.requiredDocuments || []).map(doc => ({
          ...(doc.toObject ? doc.toObject() : doc),
          key: documentKey(doc)
        })),
        driverRequirements: destination.driverRequirements
      }
    });
  } catch (error) {
    console.error('Error fetching documents:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch required documents',
      error: error.message
    });
  }
};

// @desc    Calculate cross-border pricing
// @route   POST /api/v1/cross-border/calculate-price
// @access  Public
// Quotes through pricingService.calculatePricing, the same calculation
// create-with-payment charges, so the estimate matches what the shipper pays.
exports.calculatePrice = async (req, res) => {
  try {
    const {
      countryCode,
      pickupLocation,
      deliveryLocation,
      vehicleType,
      insuranceRequired,
      cargoInsurance,
      cargoType,
      cargoValue
    } = req.body;

    if (!countryCode) {
      return res.status(400).json({ success: false, message: 'Destination country is required' });
    }

    const destination = await CrossBorderDestination.findOne({
      countryCode: String(countryCode).toUpperCase(),
      isActive: true
    });

    if (!destination) {
      return res.status(404).json({
        success: false,
        message: 'Destination not found'
      });
    }

    const distance = await resolveDistance({ destination, pickupLocation, deliveryLocation });
    const quote = await pricingService.calculatePricing({
      route: { distance },
      vehicleType,
      vehicles: vehicleType ? [{ vehicleType }] : [],
      cargoDetails: { type: cargoType || '', value: Number(cargoValue || 0) },
      insurance: { required: Boolean(cargoInsurance) },
      paymentMethod: req.body.paymentMethod || req.query.paymentMethod || 'digital',
      corporateAccount: req.user?.corporateAccount,
      isCrossBorder: true,
      crossBorder: {
        enabled: true,
        destinationCountry: destination.countryCode,
        // Yellow Card cover is on unless the shipper explicitly opts out
        yellowCardRequired: insuranceRequired !== false
      }
    });

    const breakdown = quote.breakdown || {};
    const fees = breakdown.crossBorderFees || {};
    const total = quote.totals?.total || 0;

    res.status(200).json({
      success: true,
      data: {
        destination: {
          countryCode: destination.countryCode,
          countryName: destination.countryName
        },
        breakdown: {
          baseTransport: breakdown.baseTransportFee || 0,
          crossBorderSurcharge: fees.baseSurcharge || 0,
          yellowCardInsurance: fees.insurancePremium || 0,
          documentationHandling: fees.documentationFee || 0,
          customsClearanceFee: fees.customsClearanceFee || 0,
          transitPermitFee: fees.transitPermitFee || 0,
          cargoInsurance: breakdown.insurance || 0,
          platformFee: breakdown.platformFee || 0,
          platformFeePercentage: Math.round((breakdown.platformFeeRate || 0) * 1000) / 10
        },
        // Who receives what: transporter (transport fee less commission), platform
        // (fees + border/documentation charges), insurer (Yellow Card + cargo cover)
        payout: {
          transporter: quote.totals?.transporterTotal || 0,
          platform: quote.totals?.platformTotal || 0,
          insurer: quote.totals?.insuranceTotal || 0
        },
        distance,
        subtotal: total - (breakdown.platformFee || 0),
        total,
        currency: 'USD'
      }
    });
  } catch (error) {
    console.error('Error calculating price:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to calculate price',
      error: error.message
    });
  }
};

// @desc    Update border post status (real-time updates)
// @route   PATCH /api/v1/cross-border/border-status/:countryCode/:borderPostName
// @access  Private (Admin)
exports.updateBorderStatus = async (req, res) => {
  try {
    const { countryCode, borderPostName } = req.params;
    const { currentStatus, averageWaitTime } = req.body;

    const destination = await CrossBorderDestination.findOne({
      countryCode: countryCode.toUpperCase()
    });

    if (!destination) {
      return res.status(404).json({
        success: false,
        message: 'Destination not found'
      });
    }

    const borderPost = destination.borderPosts.find(
      bp => bp.name.toLowerCase() === borderPostName.toLowerCase()
    );

    if (!borderPost) {
      return res.status(404).json({
        success: false,
        message: 'Border post not found'
      });
    }

    if (currentStatus && !BORDER_POST_STATUSES.includes(currentStatus)) {
      return res.status(400).json({
        success: false,
        message: `currentStatus must be one of: ${BORDER_POST_STATUSES.join(', ')}`
      });
    }

    if (currentStatus) {
      borderPost.currentStatus = currentStatus;
    }

    if (averageWaitTime) {
      borderPost.averageWaitTime = averageWaitTime;
    }

    await destination.save();

    res.status(200).json({
      success: true,
      message: 'Border status updated',
      data: borderPost
    });
  } catch (error) {
    console.error('Error updating border status:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update border status',
      error: error.message
    });
  }
};

// @desc    Create cross-border booking
// @route   POST /api/v1/cross-border/bookings
// @access  Private
// Thin adapter over bookingsController.createBookingWithPayment, the single
// booking-creation path: it maps this endpoint's payload shape and lets that
// handler validate the destination/border post, price on the server, create
// the payment and broadcast, exactly as the mobile booking flow does.
exports.createCrossBorderBooking = async (req, res) => {
  const body = req.body || {};
  const cargoDetails = body.cargoDetails || {};
  const crossBorder = body.crossBorder && typeof body.crossBorder === 'object' ? body.crossBorder : {};
  const coordinatesOf = (location) => location?.coordinates?.coordinates || location?.coordinates || null;

  req.body = {
    ...body,
    pickupLocation: locationAddress(body.pickupLocation),
    deliveryLocation: locationAddress(body.deliveryLocation),
    pickupCoordinates: body.pickupCoordinates || coordinatesOf(body.pickupLocation),
    deliveryCoordinates: body.deliveryCoordinates || coordinatesOf(body.deliveryLocation),
    pickupDate: body.pickupDate || body.scheduledDate,
    cargoType: body.cargoType || cargoDetails.type || cargoDetails.description,
    weight: body.weight ?? cargoDetails.weight,
    cargoValue: body.cargoValue ?? cargoDetails.value ?? cargoDetails.declaredValue,
    specialInstructions: body.specialInstructions || body.notes || cargoDetails.specialInstructions,
    vehicleRecommendation: body.vehicleRecommendation || (body.vehicleType ? { vehicleType: body.vehicleType } : undefined),
    isCrossBorder: true,
    crossBorder: {
      ...crossBorder,
      destinationCountry: crossBorder.destinationCountry || body.destinationCountry,
      borderPost: crossBorder.borderPost || body.borderPost,
      documents: crossBorder.documents || body.documents,
      cargoDeclaration: crossBorder.cargoDeclaration || {
        hsCode: cargoDetails.hsCode,
        description: cargoDetails.description,
        declaredValue: cargoDetails.declaredValue ?? cargoDetails.value,
        countryOfOrigin: cargoDetails.countryOfOrigin,
        intendedUse: cargoDetails.intendedUse,
        dangerousGoods: cargoDetails.dangerousGoods
      }
    }
  };

  // Required lazily: bookingsController requires this module for the helpers above
  return require('./bookingsController').createBookingWithPayment(req, res);
};

// @desc    Get cross-border bookings for current user
// @route   GET /api/v1/cross-border/my-bookings
// @access  Private
exports.getMyCrossBorderBookings = async (req, res) => {
  try {
    const { status } = req.query;

    let query = {
      shipper: req.user.id,
      'crossBorder.enabled': true
    };

    if (status) {
      query.status = status;
    }

    const bookings = await Booking.find(query)
      .populate('transporter', 'fullName phone')
      // Vehicles live on vehicles[].vehicle; populating a top-level 'vehicle'
      // path that is not in the schema throws (strictPopulate) and broke this list
      .populate('vehicles.vehicle')
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      count: bookings.length,
      data: bookings
    });
  } catch (error) {
    console.error('Error fetching bookings:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch bookings',
      error: error.message
    });
  }
};

exports.uploadBookingDocument = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { name, url } = req.body;
    const type = String(req.body.type || '').trim();
    if (!type || !url || typeof url !== 'string') {
      return res.status(400).json({ success: false, message: 'Document type and uploaded file URL are required.' });
    }
    const booking = await Booking.findById(bookingId);

    if (!booking || !booking.crossBorder?.enabled) {
      return res.status(404).json({ success: false, message: 'Cross-border booking not found' });
    }

    const canAccess = booking.shipper?.toString() === req.user.id ||
      booking.user?.toString() === req.user.id ||
      req.user.userType === 'admin';
    if (!canAccess) {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }
    if (!isAttachableUpload(url, req.user)) {
      return res.status(403).json({ success: false, message: 'You can only attach files you uploaded yourself.' });
    }

    // A re-upload replaces a pending or rejected copy so it goes back for review
    const listed = (booking.crossBorder.requiredDocumentList || []).find(doc => doc.key === type);
    const existing = booking.crossBorder.documents.find(doc => doc.type === type && ['pending', 'rejected'].includes(doc.status));
    if (existing) {
      existing.url = url;
      existing.name = name || existing.name || listed?.name || type;
      existing.status = 'uploaded';
      existing.notes = undefined;
      existing.uploadedAt = new Date();
    } else {
      booking.crossBorder.documents.push({
        type,
        name: name || listed?.name || type,
        url,
        status: 'uploaded',
        uploadedAt: new Date()
      });
    }
    await booking.save();

    await recordAudit({
      actor: req.user,
      action: 'cross_border.document_uploaded',
      entityType: 'Booking',
      entityId: booking._id,
      entityRef: booking.bookingReference,
      after: { type, status: 'uploaded', replaced: Boolean(existing) },
      req
    });

    res.status(201).json({ success: true, message: 'Document added', data: booking.crossBorder.documents });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to add document', error: error.message });
  }
};

exports.getBookingCompliance = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.bookingId);
    if (!booking || !booking.crossBorder?.enabled) {
      return res.status(404).json({ success: false, message: 'Cross-border booking not found' });
    }

    const canAccess = booking.shipper?.toString() === req.user.id ||
      booking.user?.toString() === req.user.id ||
      booking.transporter?.toString() === req.user.id ||
      req.user.userType === 'admin';
    if (!canAccess) {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }

    // Destination checklist captured at booking; older bookings only have the flags
    const checklist = booking.crossBorder.requiredDocumentList || [];
    const legacyFlags = booking.crossBorder.requiredDocuments || {};
    const required = checklist.length
      ? checklist.filter(doc => doc.required).map(doc => doc.key)
      : LEGACY_REQUIRED_FLAGS.filter(flag => legacyFlags[flag] === true);
    const documents = booking.crossBorder.documents || [];
    const uploadedTypes = new Set(documents.filter(doc => ['uploaded', 'verified'].includes(doc.status)).map(doc => doc.type));
    const missing = required.filter(type => !uploadedTypes.has(type));
    // A rejected copy only blocks while no newer copy of that type is uploaded
    const rejected = documents.filter(doc => doc.status === 'rejected' && !uploadedTypes.has(doc.type));
    const verifiedCount = documents.filter(doc => doc.status === 'verified').length;

    res.json({
      success: true,
      data: {
        ready: missing.length === 0 && rejected.length === 0,
        required,
        missing,
        rejected,
        verifiedCount,
        documents
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to check compliance', error: error.message });
  }
};

exports.reviewBookingDocument = async (req, res) => {
  try {
    if (req.user.userType !== 'admin') {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }

    const { bookingId, documentId } = req.params;
    const { status, notes } = req.body;
    if (!['verified', 'rejected'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Review status must be verified or rejected' });
    }
    const booking = await Booking.findById(bookingId);
    if (!booking || !booking.crossBorder?.enabled) return res.status(404).json({ success: false, message: 'Booking not found' });

    const document = booking.crossBorder.documents.id(documentId);
    if (!document) return res.status(404).json({ success: false, message: 'Document not found' });

    document.status = status;
    document.notes = notes;
    if (status === 'verified') document.verifiedAt = new Date();
    await booking.save();

    await recordAudit({
      actor: req.user,
      action: 'cross_border.document_reviewed',
      entityType: 'Booking',
      entityId: booking._id,
      entityRef: booking.bookingReference,
      after: { documentId, status, notes },
      req
    });

    res.json({ success: true, message: 'Document reviewed', data: document });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to review document', error: error.message });
  }
};

// @desc    Seed default SADC destinations
// @route   POST /api/v1/cross-border/seed
// @access  Private (Admin)
const DESTINATION_FEE_FIELDS = [
  'crossBorderSurcharge', 'yellowCardInsurance', 'documentationHandling', 'customsClearanceFee', 'transitPermitFee'
];

// @desc    List every destination, including inactive ones, for the admin
// @route   GET /api/v1/cross-border/admin/destinations
// @access  Admin
exports.adminListDestinations = async (req, res) => {
  try {
    const destinations = await CrossBorderDestination.find()
      .sort({ countryName: 1 })
      .select('countryCode countryName flag currency pricing isActive borderPosts.name borderPosts.currentStatus updatedAt');
    res.status(200).json({ success: true, count: destinations.length, data: destinations });
  } catch (error) {
    console.error('Error listing destinations:', error);
    res.status(500).json({ success: false, message: 'Failed to load destinations', error: error.message });
  }
};

// @desc    Update a destination's fees (USD) and availability
// @route   PATCH /api/v1/cross-border/admin/destinations/:countryCode
// @access  Admin
exports.adminUpdateDestination = async (req, res) => {
  try {
    const destination = await CrossBorderDestination.findOne({ countryCode: String(req.params.countryCode).toUpperCase() });
    if (!destination) {
      return res.status(404).json({ success: false, message: 'Destination not found' });
    }

    const before = { pricing: destination.pricing?.toObject?.() || destination.pricing, isActive: destination.isActive };
    const pricing = req.body.pricing || {};
    for (const field of DESTINATION_FEE_FIELDS) {
      if (pricing[field] === undefined) continue;
      const value = Number(pricing[field]);
      if (!Number.isFinite(value) || value < 0) {
        return res.status(400).json({ success: false, message: `${field} must be a non-negative amount` });
      }
      destination.pricing[field] = value;
    }
    if (req.body.isActive !== undefined) destination.isActive = Boolean(req.body.isActive);

    await destination.save();
    await recordAudit({
      actor: req.user,
      action: 'cross_border.destination_updated',
      entityType: 'CrossBorderDestination',
      entityId: destination._id,
      entityRef: destination.countryCode,
      before,
      after: { pricing: destination.pricing, isActive: destination.isActive },
      req
    });

    res.status(200).json({ success: true, message: 'Destination updated', data: destination });
  } catch (error) {
    console.error('Error updating destination:', error);
    res.status(500).json({ success: false, message: 'Failed to update destination', error: error.message });
  }
};

exports.seedDestinations = async (req, res) => {
  try {
    const defaultDestinations = [
      {
        countryCode: 'ZA',
        countryName: 'South Africa',
        flag: '🇿🇦',
        borderPosts: [{
          name: 'Beitbridge',
          operatingHours: '24/7',
          is24Hours: true,
          bestCrossingTimes: '6AM - 10AM',
          averageWaitTime: { min: 2, max: 4 },
          currentStatus: 'open',
          facilities: ['customs', 'immigration', 'health_check', 'weighbridge', 'rest_area', 'fuel_station', 'parking']
        }],
        distanceFromOrigin: { value: 1000, unit: 'km' },
        requiredDocuments: [
          { name: 'Commercial Invoice', description: 'Invoice for goods being transported', required: true },
          { name: 'Packing List', description: 'Detailed list of cargo contents', required: true },
          { name: 'Certificate of Origin', description: 'Document proving origin of goods', required: true },
          { name: 'Cargo Manifest', description: 'Summary of cargo being transported', required: true }
        ],
        driverRequirements: [
          { requirement: 'Valid passport (6+ months validity)', mandatory: true },
          { requirement: 'Cross-border experience (10+ trips)', mandatory: true },
          { requirement: 'Yellow Card insurance (SADC)', mandatory: true },
          { requirement: 'Valid vehicle documentation', mandatory: true }
        ],
        pricing: {
          crossBorderSurcharge: 50,
          yellowCardInsurance: 50,
          documentationHandling: 30,
          customsClearanceFee: 0,
          transitPermitFee: 0
        },
        transitInfo: {
          averageTransitDays: 2,
          customsProcedure: 'Standard SADC customs clearance'
        },
        tradeAgreement: 'SADC',
        currency: { code: 'ZAR', name: 'South African Rand' },
        isPopular: true,
        popularityScore: 100,
        isActive: true
      },
      {
        countryCode: 'BW',
        countryName: 'Botswana',
        flag: '🇧🇼',
        borderPosts: [{
          name: 'Plumtree',
          operatingHours: '6AM - 10PM',
          is24Hours: false,
          bestCrossingTimes: '8AM - 12PM',
          averageWaitTime: { min: 1, max: 3 },
          currentStatus: 'open',
          facilities: ['customs', 'immigration', 'weighbridge', 'parking']
        }],
        distanceFromOrigin: { value: 500, unit: 'km' },
        requiredDocuments: [
          { name: 'Commercial Invoice', description: 'Invoice for goods being transported', required: true },
          { name: 'Packing List', description: 'Detailed list of cargo contents', required: true },
          { name: 'Certificate of Origin', description: 'Document proving origin of goods', required: true },
          { name: 'Cargo Manifest', description: 'Summary of cargo being transported', required: true }
        ],
        driverRequirements: [
          { requirement: 'Valid passport (6+ months validity)', mandatory: true },
          { requirement: 'Cross-border experience (10+ trips)', mandatory: true },
          { requirement: 'Yellow Card insurance (SADC)', mandatory: true },
          { requirement: 'Valid vehicle documentation', mandatory: true }
        ],
        pricing: {
          crossBorderSurcharge: 40,
          yellowCardInsurance: 50,
          documentationHandling: 25,
          customsClearanceFee: 0,
          transitPermitFee: 0
        },
        transitInfo: {
          averageTransitDays: 1,
          customsProcedure: 'Standard SADC customs clearance'
        },
        tradeAgreement: 'SADC',
        currency: { code: 'BWP', name: 'Botswana Pula' },
        isPopular: true,
        popularityScore: 80,
        isActive: true
      },
      {
        countryCode: 'ZM',
        countryName: 'Zambia',
        flag: '🇿🇲',
        borderPosts: [{
          name: 'Chirundu',
          operatingHours: '24/7',
          is24Hours: true,
          bestCrossingTimes: '6AM - 10AM',
          averageWaitTime: { min: 1, max: 3 },
          currentStatus: 'open',
          facilities: ['customs', 'immigration', 'health_check', 'weighbridge', 'rest_area', 'parking']
        }],
        distanceFromOrigin: { value: 400, unit: 'km' },
        requiredDocuments: [
          { name: 'Commercial Invoice', description: 'Invoice for goods being transported', required: true },
          { name: 'Packing List', description: 'Detailed list of cargo contents', required: true },
          { name: 'Certificate of Origin', description: 'Document proving origin of goods', required: true },
          { name: 'Cargo Manifest', description: 'Summary of cargo being transported', required: true }
        ],
        driverRequirements: [
          { requirement: 'Valid passport (6+ months validity)', mandatory: true },
          { requirement: 'Cross-border experience (10+ trips)', mandatory: true },
          { requirement: 'Yellow Card insurance (SADC)', mandatory: true },
          { requirement: 'Valid vehicle documentation', mandatory: true }
        ],
        pricing: {
          crossBorderSurcharge: 45,
          yellowCardInsurance: 50,
          documentationHandling: 30,
          customsClearanceFee: 0,
          transitPermitFee: 0
        },
        transitInfo: {
          averageTransitDays: 1,
          customsProcedure: 'COMESA-SADC simplified clearance'
        },
        tradeAgreement: 'SADC',
        currency: { code: 'ZMW', name: 'Zambian Kwacha' },
        isPopular: true,
        popularityScore: 75,
        isActive: true
      },
      {
        countryCode: 'MZ',
        countryName: 'Mozambique',
        flag: '🇲🇿',
        borderPosts: [{
          name: 'Forbes/Machipanda',
          operatingHours: '6AM - 6PM',
          is24Hours: false,
          bestCrossingTimes: '8AM - 11AM',
          averageWaitTime: { min: 2, max: 4 },
          currentStatus: 'open',
          facilities: ['customs', 'immigration', 'parking']
        }],
        distanceFromOrigin: { value: 300, unit: 'km' },
        requiredDocuments: [
          { name: 'Commercial Invoice', description: 'Invoice for goods being transported', required: true },
          { name: 'Packing List', description: 'Detailed list of cargo contents', required: true },
          { name: 'Certificate of Origin', description: 'Document proving origin of goods', required: true },
          { name: 'Cargo Manifest', description: 'Summary of cargo being transported', required: true }
        ],
        driverRequirements: [
          { requirement: 'Valid passport (6+ months validity)', mandatory: true },
          { requirement: 'Cross-border experience (10+ trips)', mandatory: true },
          { requirement: 'Yellow Card insurance (SADC)', mandatory: true },
          { requirement: 'Valid vehicle documentation', mandatory: true }
        ],
        pricing: {
          crossBorderSurcharge: 55,
          yellowCardInsurance: 50,
          documentationHandling: 35,
          customsClearanceFee: 10,
          transitPermitFee: 0
        },
        transitInfo: {
          averageTransitDays: 1,
          customsProcedure: 'Standard SADC customs clearance'
        },
        tradeAgreement: 'SADC',
        currency: { code: 'MZN', name: 'Mozambican Metical' },
        isPopular: false,
        popularityScore: 40,
        isActive: true
      }
    ];

    // Only add countries that are missing, so fees and border status edited by
    // admins are never overwritten by a re-seed
    const results = await Promise.all(defaultDestinations.map(destination =>
      CrossBorderDestination.updateOne(
        { countryCode: destination.countryCode },
        { $setOnInsert: destination },
        { upsert: true }
      )
    ));
    const added = results.reduce((sum, result) => sum + (result.upsertedCount || 0), 0);
    const destinations = await CrossBorderDestination.find().sort({ countryName: 1 });

    res.status(201).json({
      success: true,
      message: added ? `Added ${added} destination(s)` : 'All default destinations already exist',
      count: added,
      data: destinations
    });
  } catch (error) {
    console.error('Error seeding destinations:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to seed destinations',
      error: error.message
    });
  }
};
