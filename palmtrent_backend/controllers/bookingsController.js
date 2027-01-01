const { randomUUID } = require('crypto');
const pricingService = require('../services/pricingService');
const {
  CASH_COLLECTION_METHODS,
  isCashCollectionBooking,
  commissionDueFor,
  broadcastCashBooking
} = require('../services/cashCommissionService');
const distanceService = require('../services/distanceService');
const PricingConfig = require('../models/PricingConfig');
const Booking = require('../models/Booking');
const Shipment = require('../models/Shipment');
const User = require('../models/User');
const CorporateAccount = require('../models/CorporateAccount');
const { validationResult } = require('express-validator');
const { recordAudit } = require('../services/auditService');
const ecocashOpenApiService = require('../services/ecocashOpenApiService');
const {
  resolveCrossBorderSelection,
  buildCrossBorderRecord,
  recordDestinationUse
} = require('./crossBorderController');
const {
  assertBookingTransition,
  assertCorporateCanBook,
  reserveCorporateCredit,
  releaseCorporateCredit,
  releaseIdleVehicles
} = require('../services/flowControlService');
const { isPlatformAdministrator } = require('../utils/platformAccess');

// Get all bookings for current user - Merged
exports.getAllBookings = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const ownership = [{ user: req.user.id }, { shipper: req.user.id }, { transporter: req.user.id }];
    if (req.user.corporateAccount) {
      ownership.push({ corporateAccount: req.user.corporateAccount });
    }
    const query = { $or: ownership };
    
    // Filter by status if provided
    if (req.query.status) {
      query.status = req.query.status;
    }

    const bookings = await Booking.find(query)
      .populate('transporter', 'fullName phone rating')
      .populate('user', 'fullName companyName')
      .populate('shipper', 'fullName companyName')
      .populate('shipments')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const total = await Booking.countDocuments(query);

    res.status(200).json({
      success: true,
      count: bookings.length,
      total,
      pages: Math.ceil(total / limit),
      currentPage: page,
      data: bookings
    });
  } catch (error) {
    console.error('Error fetching bookings:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching bookings',
      error: error.message
    });
  }
};

// Get booking details - Merged
exports.getBookingById = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id)
      .populate('user', 'fullName phone email companyName')
      .populate('transporter', 'fullName phone rating avatar')
      .populate('shipments')
      .populate('vehicles.vehicle', 'type registrationNumber capacity');

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    // Check authorization
    const isOwner = booking.user?._id?.toString() === req.user.id ||
      booking.shipper?.toString?.() === req.user.id ||
      booking.transporter?._id?.toString() === req.user.id ||
      (req.user.corporateAccount && booking.corporateAccount?.toString() === req.user.corporateAccount.toString()) ||
      isPlatformAdministrator(req.user);

    if (!isOwner) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to access this booking'
      });
    }

    res.status(200).json({
      success: true,
      data: booking
    });
  } catch (error) {
    console.error('Error fetching booking:', error);
    res.status(error.name === 'CastError' ? 404 : 500).json({
      success: false,
      message: 'Error fetching booking details',
      error: error.message
    });
  }
};


// Business documents (Purchase Order, Delivery Note, Goods Received Voucher, etc.)
// attached to a booking for compliance and audit purposes.
const BUSINESS_DOCUMENT_TYPES = ['purchase_order', 'delivery_note', 'grv', 'invoice', 'other'];

const userOwnsBooking = (booking, user) => {
  const userId = String(user.id || user._id);
  return String(booking.user?._id || booking.user) === userId ||
    String(booking.shipper || '') === userId ||
    String(booking.transporter?._id || booking.transporter || '') === userId ||
    (user.corporateAccount && String(booking.corporateAccount || '') === String(user.corporateAccount)) ||
    isPlatformAdministrator(user);
};

// Commission remittance for cash jobs. The transporter collects the fare in cash
// and remits Palmtrent's commission once the job is done (see
// cashCommissionService). Creates a dedicated commission Payment; when it is
// confirmed the commission flips to 'paid' and any job block lifts
// (see paymentService.finalizeConfirmedCommissionPayment).
exports.payBookingCommission = async (req, res) => {
  try {
    const Payment = require('../models/Payment');
    const { paymentMethod = 'cash_agent' } = req.body;

    if (req.user.userType !== 'transporter') {
      return res.status(403).json({ success: false, message: 'Only transporters remit commission.' });
    }

    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    if (!isCashCollectionBooking(booking)) {
      return res.status(400).json({ success: false, message: 'Commission remittance only applies to cash bookings.' });
    }
    if (!booking.transporter || String(booking.transporter) !== String(req.user._id || req.user.id)) {
      return res.status(403).json({ success: false, message: 'Only the assigned transporter remits commission for this job.' });
    }
    if (booking.commission?.status === 'paid') {
      return res.status(400).json({ success: false, message: 'Commission has already been paid for this booking.' });
    }

    const amount = booking.commission?.amount || await commissionDueFor(booking, req.user._id || req.user.id);
    if (!(amount > 0)) {
      return res.status(400).json({ success: false, message: 'Commission amount could not be determined for this booking.' });
    }

    // Methods the Payment model accepts for a remittance (the field is paymentMethod;
    // writing it as 'method' failed validation, so commission could never be paid)
    const COMMISSION_PAYMENT_METHODS = ['cash_agent', 'ecocash', 'onemoney', 'cash', 'cash_on_pickup', 'cash_on_delivery'];
    const method = COMMISSION_PAYMENT_METHODS.includes(paymentMethod) ? paymentMethod : 'cash_agent';
    const paymentService = require('../services/paymentService');
    const payment = await Payment.create({
      booking: booking._id,
      amount,
      currency: booking.pricing?.currency || 'USD',
      paymentMethod: method,
      gateway: paymentService.getGatewayForMethod(method),
      status: 'pending',
      customer: { phone: req.user.phone, email: req.user.email },
      metadata: { purpose: 'commission', transporter: String(req.user.id || req.user._id) }
    });

    booking.commission = {
      ...(booking.commission?.toObject ? booking.commission.toObject() : booking.commission || {}),
      required: true,
      amount,
      status: 'pending',
      paymentReference: payment.paymentReference
    };
    await booking.save();

    res.status(201).json({
      success: true,
      message: 'Commission payment created. Complete it to clear what you owe.',
      data: {
        paymentReference: payment.paymentReference,
        amount,
        currency: payment.currency,
        paymentMethod: payment.paymentMethod
      }
    });
  } catch (error) {
    console.error('Pay commission error:', error);
    res.status(500).json({ success: false, message: error.message || 'Error creating commission payment' });
  }
};

// Expose commission status/amount so the mobile app can prompt the transporter.
exports.getBookingCommission = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id).select('user shipper transporter corporateAccount payment paymentMethod pricing commission');
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    if (!userOwnsBooking(booking, req.user)) {
      return res.status(403).json({ success: false, message: 'Not authorized to view this commission' });
    }
    const required = isCashCollectionBooking(booking);
    res.json({
      success: true,
      data: {
        required,
        amount: booking.commission?.amount || await commissionDueFor(booking, req.user._id || req.user.id),
        status: booking.commission?.status || (required ? 'pending' : 'not_required'),
        dueAt: booking.commission?.dueAt || null,
        paymentReference: booking.commission?.paymentReference || null
      }
    });
  } catch (error) {
    console.error('Get commission error:', error);
    res.status(500).json({ success: false, message: 'Error fetching commission status' });
  }
};

exports.getBookingDocuments = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id).select('user shipper transporter corporateAccount documents');
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    if (!userOwnsBooking(booking, req.user)) {
      return res.status(403).json({ success: false, message: 'Not authorized to view these documents' });
    }
    res.json({ success: true, data: booking.documents || [] });
  } catch (error) {
    console.error('Error fetching booking documents:', error);
    res.status(500).json({ success: false, message: 'Error fetching documents' });
  }
};

exports.addBookingDocument = async (req, res) => {
  try {
    const { type, name, url } = req.body;
    if (!type || !url) {
      return res.status(400).json({ success: false, message: 'Document type and file URL are required.' });
    }
    const documentType = BUSINESS_DOCUMENT_TYPES.includes(type) ? type : 'other';

    const booking = await Booking.findById(req.params.id).select('user shipper transporter corporateAccount documents bookingReference');
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    if (!userOwnsBooking(booking, req.user)) {
      return res.status(403).json({ success: false, message: 'Not authorized to add documents to this booking' });
    }

    booking.documents = booking.documents || [];
    booking.documents.push({
      type: documentType,
      name: name || documentType.replace(/_/g, ' '),
      url,
      status: 'uploaded',
      uploadedAt: new Date()
    });
    await booking.save();

    await recordAudit({
      actor: req.user,
      action: 'booking.document_added',
      entityType: 'Booking',
      entityId: booking._id,
      entityRef: booking.bookingReference,
      after: { documentType },
      req
    });

    res.status(201).json({ success: true, message: 'Document attached', data: booking.documents });
  } catch (error) {
    console.error('Error adding booking document:', error);
    res.status(500).json({ success: false, message: 'Error attaching document', error: error.message });
  }
};

// Pickup schedule (date + time window) is mandatory so transporters know when to
// collect the load. The mobile client sends the time either as a separate
// `pickupTimeWindow` or embedded in `pickupDate` ("YYYY-MM-DD HH:MM").
// Returns an error message string, or null when valid.
function derivePickupTimeWindow(body) {
  const explicit = String(body?.pickupTimeWindow || '').trim();
  if (explicit) return explicit;
  const pickupDate = body?.pickupDate;
  if (typeof pickupDate === 'string') {
    const match = pickupDate.match(/\d{1,2}:\d{2}\s*(am|pm)?/i);
    if (match) return match[0].trim();
  }
  return '';
}

function getPickupScheduleError(body) {
  if (!body?.pickupDate) return 'Pickup date is required';
  if (Number.isNaN(new Date(body.pickupDate).getTime())) return 'Pickup date is invalid';
  if (!derivePickupTimeWindow(body)) return 'Pickup time window is required';
  return null;
}

// Create new booking - Merged
exports.createBooking = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errors: errors.array()
      });
    }

    const scheduleError = getPickupScheduleError(req.body);
    if (scheduleError) {
      return res.status(400).json({ success: false, message: scheduleError });
    }

    // Reject bookings where pickup and delivery are the same location.
    const pickupAddr = String(req.body.pickupLocation || '').trim().toLowerCase();
    const deliveryAddr = String(req.body.deliveryLocation || '').trim().toLowerCase();
    if (pickupAddr && deliveryAddr && pickupAddr === deliveryAddr) {
      return res.status(400).json({
        success: false,
        message: 'Pickup and delivery locations cannot be the same. Please enter different addresses.'
      });
    }

    console.log("Creating booking with data:");
    console.log(JSON.stringify(req.body, null, 2));

    // Cross-border bookings must name an active destination and open border post
    const crossBorderSelection = await resolveCrossBorderSelection(req.body);
    if (crossBorderSelection?.error) {
      return res.status(400).json({ success: false, message: crossBorderSelection.error });
    }

    // Transform frontend data to match backend schema
    const routeCoordinates = await resolveRouteCoordinates(req.body);
    const pricing = await calculateServerPricing(req.body, req.user, routeCoordinates, crossBorderSelection);
    const transformedData = transformFrontendToBackend({ ...req.body, pricing, crossBorderSelection }, req.user, routeCoordinates);

    console.log("Transformed booking data:");
    console.log(JSON.stringify(transformedData, null, 2));

    const bookingAmount = transformedData.totalAmount || transformedData.pricing?.totals?.total || 0;
    const corporateAccount = await assertCorporateCanBook(req.user, bookingAmount);
    if (corporateAccount && !transformedData.corporateAccount) {
      transformedData.corporateAccount = corporateAccount._id;
    }

    const booking = await Booking.create(transformedData);

    if (corporateAccount && transformedData.payment?.method === 'corporate') {
      await reserveCorporateCredit(corporateAccount._id, bookingAmount);
    }
    if (crossBorderSelection) await recordDestinationUse(crossBorderSelection.destination);

    await recordAudit({
      actor: req.user,
      action: 'booking.created',
      entityType: 'Booking',
      entityId: booking._id,
      entityRef: booking.bookingReference,
      after: { status: booking.status, paymentStatus: booking.paymentStatus, totalAmount: booking.totalAmount },
      req
    });

    res.status(201).json({
      success: true,
      message: 'Booking created successfully',
      data: booking
    });
  } catch (error) {
    console.error('Error creating booking:', error);
    res.status(error.statusCode || (error.name === 'ValidationError' ? 400 : 500)).json({
      success: false,
      message: error.statusCode ? error.message : 'Error creating booking',
      error: error.message
    });
  }
};

// Normalize a client-supplied coordinate pair ({latitude, longitude} or [lng, lat])
// into a GeoJSON Point, or null when absent/invalid.
function toGeoPoint(value) {
  if (!value) return null;
  let longitude;
  let latitude;
  if (Array.isArray(value) && value.length === 2) {
    [longitude, latitude] = value.map(Number);
  } else if (typeof value === 'object') {
    longitude = Number(value.longitude ?? value.lng ?? value.lon);
    latitude = Number(value.latitude ?? value.lat);
  }
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return null;
  if (longitude === 0 && latitude === 0) return null;
  return { type: 'Point', coordinates: [longitude, latitude] };
}

// Resolve precise coordinates for the pickup and delivery addresses. Prefers
// coordinates captured by the client (address autocomplete / GPS); falls back to
// geocoding the address string so bookings are never stored at [0,0] silently.
async function resolveRouteCoordinates(frontendData) {
  const googleMapsService = require('../services/googleMapsService');

  const resolveOne = async (clientCoordinates, address) => {
    const fromClient = toGeoPoint(clientCoordinates);
    if (fromClient) return fromClient;
    if (!address) return null;
    try {
      const result = await googleMapsService.geocode(address);
      if (result.success && result.data?.coordinates) {
        return toGeoPoint(result.data.coordinates);
      }
    } catch (error) {
      console.error(`Geocoding failed for address "${address}":`, error.message);
    }
    return null;
  };

  const [pickup, delivery] = await Promise.all([
    resolveOne(frontendData.pickupCoordinates, frontendData.pickupLocation),
    resolveOne(frontendData.deliveryCoordinates, frontendData.deliveryLocation)
  ]);

  if (!pickup) console.warn(`Booking pickup address could not be resolved to coordinates: "${frontendData.pickupLocation}"`);
  if (!delivery) console.warn(`Booking delivery address could not be resolved to coordinates: "${frontendData.deliveryLocation}"`);

  return {
    pickup: pickup || { type: 'Point', coordinates: [0, 0] },
    delivery: delivery || { type: 'Point', coordinates: [0, 0] }
  };
}

// NEW: Transform frontend data to backend schema structure
// `crossBorderSelection` is set by the server (resolveCrossBorderSelection), never
// taken from the client; callers always overwrite it alongside `pricing`.
function transformFrontendToBackend(frontendData, user, routeCoordinates = null) {
  const userId = user.id || user._id;
  const {
    cargoType, weight, weightUnit, cargoValue, specialInstructions, images,
    pickupLocation, deliveryLocation, pickupDate, pickupTimeWindow, deliveryDate,
    routeInfo, vehicleRecommendation, crossBorderSelection,
    paymentMethod, pricing, insurance, bookingType, vehicles = []
  } = frontendData;
  const insuranceSelection = typeof insurance === 'object' && insurance !== null
    ? insurance
    : { required: !!insurance };
  // Premium comes from server pricing; cover is capped at the declared cargo value
  // the premium was priced on.
  const insurancePremium = Number(
    pricing?.breakdown?.insurance ??
    pricing?.insurance ??
    0
  );
  const declaredCargoValue = Number(cargoValue || 0);
  const requestedCoverage = Number(
    insuranceSelection.coverage ??
    insuranceSelection.coverageAmount ??
    declaredCargoValue
  );
  const insuranceCoverage = declaredCargoValue > 0
    ? Math.min(requestedCoverage, declaredCargoValue)
    : requestedCoverage;

  // Generate booking reference
  const generateBookingReference = () => {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 8).toUpperCase();
    return `PT-${timestamp}-${random}`;
  };

  return {
    // Core required fields
    bookingReference: generateBookingReference(),
    user: userId,
    shipper: userId,
    corporateAccount: user.corporateAccount,
    status: 'pending_payment', // CRITICAL: Payment required before broadcasting to transporters
    bookingType: bookingType || 'single',
    
    // Route structure that backend expects
    route: {
      pickup: {
        address: pickupLocation || '',
        date: pickupDate ? new Date(pickupDate) : new Date(),
        timeWindow: derivePickupTimeWindow(frontendData),
        coordinates: routeCoordinates?.pickup || { type: 'Point', coordinates: [0, 0] }
      },
      delivery: {
        address: deliveryLocation || '',
        deadline: deliveryDate ? new Date(deliveryDate) : undefined,
        coordinates: routeCoordinates?.delivery || { type: 'Point', coordinates: [0, 0] }
      },
      distance: routeInfo?.distance || 0,
      estimatedDuration: routeInfo?.duration || ''
    },
    
    // Cargo details structure
    cargoDetails: {
      type: cargoType || '',
      weight: weight ? parseFloat(weight) || null : null,
      weightUnit: weightUnit || 'kg',
      value: parseFloat(cargoValue) || 0,
      description: cargoType || '',
      specialInstructions: specialInstructions || '',
      photos: images || []
    },
    
    // Insurance structure
    insurance: {
      required: Boolean(insuranceSelection.required || insuranceSelection.selected || insurancePremium > 0),
      provider: insuranceSelection.providerName || insuranceSelection.provider || insuranceSelection.providerCode || '',
      premium: insurancePremium,
      coverage: insuranceCoverage,
      policyNumber: insuranceSelection.productCode || ''
    },
    
    // Cross-border structure: destination, border post, declaration, checklist
    // and fee split, validated against CrossBorderDestination
    crossBorder: crossBorderSelection
      ? buildCrossBorderRecord(crossBorderSelection, pricing, user)
      : { enabled: false },
    
    // Payment structure
    payment: {
      method: paymentMethod || 'digital',
      status: 'pending'
    },
    
    // UPDATED: Enhanced pricing structure with commission support
    pricing: pricing || {
      breakdown: {
        baseTransportFee: 0,
        specialCargoFee: 0,
        crossBorderFees: {
          baseSurcharge: 0,
          documentationFee: 0,
          insurancePremium: 0,
          total: 0
        },
        platformFee: 0,
        platformFeeRate: 0,
        transporterCommission: 0,
        transporterCommissionRate: 0,
        transporterEarnings: 0,
        transporterGrossEarnings: 0,
        insurance: 0,
        insuranceRate: 0,
        paymentMethod: paymentMethod || 'digital'
      },
      totals: {
        subtotal: 0,
        total: 0,
        platformTotal: 0,
        transporterTotal: 0,
        insuranceTotal: 0
      },
      feeAllocation: {
        platform: {
          amount: 0,
          description: '',
          breakdown: {
            platformFee: 0,
            transporterCommission: 0
          }
        },
        transporter: {
          amount: 0,
          description: '',
          grossAmount: 0,
          commission: 0
        },
        insurance: {
          amount: 0,
          description: ''
        }
      },
      discountsApplied: [],
      surchargesApplied: [],
      currency: 'USD'
    },
    
    // Vehicle data
    vehicleType: vehicleRecommendation?.vehicleType || vehicles?.[0]?.vehicleType || '',
    trailerType: vehicleRecommendation?.trailerType || vehicles?.[0]?.trailerType || '',
    vehicles: Array.isArray(vehicles) ? vehicles.map(vehicle => ({
      vehicleType: vehicle.vehicleType || vehicle.type || '',
      trailerType: vehicle.trailerType || '',
      weight: Number(vehicle.weight || weight || 0),
      description: vehicle.description || cargoType || '',
      vehicle: vehicle.vehicle
    })) : [],
    
    // Additional fields for easier querying — store the full address so
    // "Ruwa, Mashonaland East" is preserved rather than truncated to "Ruwa".
    origin: pickupLocation?.trim() || '',
    destination: deliveryLocation?.trim() || '',
    totalAmount: pricing?.totals?.total || 0,
    pickupDate: pickupDate ? new Date(pickupDate) : new Date()
  };
}

// Update booking (for multi-step flow) - From my code
exports.updateBooking = async (req, res) => {
  try {
    let booking = await Booking.findById(req.params.id);

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    // Check if user owns this booking
    if (booking.user.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to update this booking'
      });
    }

    // Money, payment, assignment and status are owned by the server; status
    // changes go through their dedicated endpoints (payment, cancel, accept).
    // The cross-border selection is validated when the booking is created and
    // its documents go through the cross-border document endpoints.
    // The route is priced on the server from its addresses, so it cannot be
    // edited here either: a changed route needs a new booking.
    const SERVER_OWNED_FIELDS = [
      'status', 'pricing', 'totalAmount', 'payment', 'paymentStatus', 'paymentConfirmedAt',
      'escrow', 'commission', 'transporter', 'driver', 'user', 'shipper', 'corporateAccount',
      'bookingReference', 'matchResults', 'crossBorder', 'isCrossBorder', 'corporateInvoice',
      'corporateInvoicedAt', 'route', 'origin', 'destination', 'shipments', 'cancellation',
      'timeline', 'declines', 'serviceType', 'courierShipment', 'deliveryBatch', 'matchedAt',
      'roadsideAssistanceAllocations', '_id', 'createdAt', 'updatedAt'
    ];
    SERVER_OWNED_FIELDS.forEach(field => delete req.body[field]);

    if (!['draft', 'pending_payment'].includes(booking.status)) {
      return res.status(409).json({
        success: false,
        message: 'Bookings can only be edited before payment.'
      });
    }

    // Recalculate pricing if relevant fields changed
    if (shouldRecalculatePricing(req.body)) {
      req.body.pricing = await pricingService.calculatePricing({
        ...booking.toObject(),
        ...req.body
      });
      req.body.totalAmount = req.body.pricing?.totals?.total;
    }

    const before = {
      status: booking.status,
      paymentStatus: booking.paymentStatus,
      totalAmount: booking.totalAmount
    };

    booking = await Booking.findByIdAndUpdate(
      req.params.id,
      req.body,
      { new: true, runValidators: true }
    );

    await recordAudit({
      actor: req.user,
      action: 'booking.updated',
      entityType: 'Booking',
      entityId: booking._id,
      entityRef: booking.bookingReference,
      before,
      after: { status: booking.status, paymentStatus: booking.paymentStatus, totalAmount: booking.totalAmount },
      req
    });

    res.status(200).json({
      success: true,
      data: booking
    });
  } catch (error) {
    console.error('Error updating booking:', error);
    res.status(error.name === 'ValidationError' || error.name === 'CastError' ? 400 : 500).json({
      success: false,
      message: 'Error updating booking',
      error: error.message
    });
  }
};

// Confirm payment for booking - From your code
// Clients call this after the payment screen reports success. It never confirms
// a payment itself: confirmation only comes from a gateway webhook or a gateway
// status poll (paymentController.checkPaymentStatus), which also escrows the
// booking and broadcasts it. This endpoint just checks that has happened.
exports.confirmPayment = async (req, res) => {
  try {
    const Payment = require('../models/Payment');
    const { paymentReference } = req.body;

    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    if (booking.user.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized'
      });
    }

    const payment = paymentReference ? await Payment.findOne({ paymentReference }) : null;
    if (!payment || String(payment.booking) !== String(booking._id)) {
      return res.status(404).json({
        success: false,
        message: 'Payment not found for this booking'
      });
    }

    if (payment.status !== 'confirmed') {
      return res.status(409).json({
        success: false,
        message: 'Payment has not been confirmed by the payment provider yet.',
        data: { paymentStatus: payment.status }
      });
    }

    const updatedBooking = await Booking.findById(req.params.id)
      .populate('user', 'fullName phone email')
      .populate('transporter', 'fullName phone rating');

    res.status(200).json({
      success: true,
      message: 'Payment confirmed. Finding transporters for your booking...',
      data: { booking: updatedBooking }
    });
  } catch (error) {
    console.error('Error confirming payment:', error);
    res.status(500).json({
      success: false,
      message: 'Error confirming payment',
      error: error.message
    });
  }
};

// NEW: Create booking with payment
exports.createBookingWithPayment = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errors: errors.array()
      });
    }

    const scheduleError = getPickupScheduleError(req.body);
    if (scheduleError) {
      return res.status(400).json({ success: false, message: scheduleError });
    }

    console.log("Creating booking with payment:", req.body);

    // Cross-border bookings must name an active destination and open border post
    const crossBorderSelection = await resolveCrossBorderSelection(req.body);
    if (crossBorderSelection?.error) {
      return res.status(400).json({ success: false, message: crossBorderSelection.error });
    }

    // Transform frontend data
    const routeCoordinates = await resolveRouteCoordinates(req.body);
    const pricing = await calculateServerPricing(req.body, req.user, routeCoordinates, crossBorderSelection);
    const transformedData = transformFrontendToBackend({ ...req.body, pricing, crossBorderSelection }, req.user, routeCoordinates);

    // Create booking
    const bookingAmount = transformedData.totalAmount || 0;
    const corporateAccount = await assertCorporateCanBook(req.user, bookingAmount);
    if (corporateAccount && !transformedData.corporateAccount) {
      transformedData.corporateAccount = corporateAccount._id;
    }

    const booking = await Booking.create(transformedData);

    if (corporateAccount && transformedData.payment?.method === 'corporate') {
      await reserveCorporateCredit(corporateAccount._id, bookingAmount);
    }
    if (crossBorderSelection) await recordDestinationUse(crossBorderSelection.destination);

    // Create payment if payment method is provided
    let payment = null;
    if (req.body.paymentMethod && bookingAmount > 0) {
      const paymentService = require('../services/paymentService');
      payment = await paymentService.createPayment(
        booking._id,
        bookingAmount,
        req.body.paymentMethod,
        req.body.customer || {}
      );

      if (req.body.paymentMethod === 'cash_agent') {
        const agentCode = generateAgentCode();
        const ecocashSourceReference = randomUUID();
        const ecocashSourceMobileNumber = normalizeEcocashPhone(req.body.customer?.phone || req.user?.phone);
        payment.metadata = {
          ...(payment.metadata || {}),
          agentCode,
          agentCodeGeneratedAt: new Date(),
          ecocashLookup: {
            sourceReference: ecocashSourceReference,
            sourceMobileNumber: ecocashSourceMobileNumber,
            mode: process.env.ECOCASH_OPENAPI_MODE || process.env.ECOCASH_MODE || 'sandbox'
          }
        };
        await payment.save();
      }
    }

    // Cash on pickup/delivery has nothing to wait for: go straight to transporters
    try {
      await broadcastCashBooking(booking);
    } catch (broadcastError) {
      console.error('Cash booking broadcast error:', broadcastError);
    }

    const response = {
      success: true,
      message: 'Booking created successfully',
      data: {
        booking,
        payment: payment ? {
          paymentId: payment._id,
          paymentReference: payment.paymentReference,
          status: payment.status,
          amount: payment.amount,
          currency: payment.currency,
          expiresAt: payment.expiresAt,
          agentPayment: payment.paymentMethod === 'cash_agent'
            ? await buildAgentPaymentDetails(payment)
            : null
        } : null
      }
    };

    await recordAudit({
      actor: req.user,
      action: 'booking.created_with_payment',
      entityType: 'Booking',
      entityId: booking._id,
      entityRef: booking.bookingReference,
      after: { status: booking.status, paymentStatus: booking.paymentStatus, totalAmount: booking.totalAmount },
      metadata: { paymentCreated: Boolean(payment) },
      req
    });

    res.status(201).json(response);
  } catch (error) {
    console.error('Error creating booking with payment:', error);
    res.status(error.statusCode || (error.name === 'ValidationError' ? 400 : 500)).json({
      success: false,
      message: 'Error creating booking',
      error: error.message
    });
  }
};

function generateAgentCode() {
  const numbers = Math.floor(100000 + Math.random() * 900000);
  return `PT${numbers}`;
}

function normalizeEcocashPhone(value) {
  return ecocashOpenApiService.normalizeMsisdn
    ? ecocashOpenApiService.normalizeMsisdn(value)
    : String(value || '').replace(/[^\d]/g, '').replace(/^0/, '263');
}

async function buildAgentPaymentDetails(payment) {
  const agentCode = payment.metadata?.agentCode;
  const ecocashSourceReference = payment.metadata?.ecocashLookup?.sourceReference;
  const expiresAt = payment.expiresAt || new Date(Date.now() + 2 * 60 * 60 * 1000);
  const ecocashConfig = await ecocashOpenApiService.getConfig();

  return {
    paymentId: payment._id,
    paymentReference: payment.paymentReference,
    agentCode,
    ecocashSourceReference,
    amount: payment.amount,
    currency: payment.currency || 'USD',
    expiresAt,
    instructions: {
      title: 'Pay at EcoCash Agent',
      steps: [
        'Visit any EcoCash Agent near you',
        `Quote reference: ${agentCode}`,
        ...(ecocashSourceReference ? [`If the agent asks for the EcoCash source reference, use: ${ecocashSourceReference}`] : []),
        `Pay USD $${Number(payment.amount || 0).toFixed(2)}`,
        'Keep your receipt',
        'Payment will be confirmed automatically'
      ],
      merchantCode: ecocashConfig.merchantCode || 'PALMTRENT',
      supportPhone: process.env.SUPPORT_PHONE || '+263 77 123 4567',
      validUntil: expiresAt.toISOString ? expiresAt.toISOString() : expiresAt,
      note: 'Please ensure you quote the exact reference number to the agent'
    }
  };
}
// Cancelling after a transporter has been assigned keeps a share of the
// escrowed fare (escrowService.cancelAfterMatch); before that the refund is full.
// The rate and the transporter's part of it are set in admin Settings > Pricing.
const DEFAULT_LATE_CANCELLATION = { lateFeeRate: 0.2, transporterShare: 0.5 };

const fractionOr = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 1 ? number : fallback;
};

async function getLateCancellationTerms() {
  let settings = {};
  try {
    const config = await pricingService.getActivePricingConfig();
    settings = config?.cancellation || {};
  } catch (error) {
    console.error('Cancellation settings unavailable, using defaults:', error.message);
  }
  const rate = fractionOr(settings.lateFeeRate, DEFAULT_LATE_CANCELLATION.lateFeeRate);
  return {
    feePercent: Math.round(rate * 10000) / 100,
    transporterShare: fractionOr(settings.transporterShare, DEFAULT_LATE_CANCELLATION.transporterShare)
  };
}
const SHIPMENT_FINAL_STATUSES = ['delivered', 'completed', 'cancelled'];

// Refund a paid booking's escrow when it is cancelled. Admin cancellations and
// cancellations before a transporter was assigned are refunded in full.
async function refundCancelledBooking(booking, { hadTransporter, isAdmin, reason }) {
  const Escrow = require('../models/Escrow');
  const escrowService = require('../services/escrowService');
  const escrow = await Escrow.findOne({ booking: booking._id });
  if (!escrow || !['held', 'pending_release'].includes(escrow.status)) return null;

  if (!hadTransporter || isAdmin) {
    const refunded = await escrowService.processRefund(escrow._id, escrow.amount, reason || 'Booking cancelled');
    booking.paymentStatus = 'refunded';
    return refunded;
  }
  const terms = await getLateCancellationTerms();
  const refunded = await escrowService.cancelAfterMatch(booking._id, terms.feePercent, terms.transporterShare);
  booking.paymentStatus = 'partially_refunded';
  return refunded;
}

// The assigned transporter backed out before pickup: the shipper keeps their
// (paid) booking and it goes back to other transporters.
async function releaseBookingToOtherTransporters(booking, req, reason) {
  const transporterId = String(booking.transporter);
  const shipments = await Shipment.find({ booking: booking._id, status: { $nin: SHIPMENT_FINAL_STATUSES } }).select('vehicle');

  booking.transporter = undefined;
  booking.status = 'finding_transporter';
  booking.declines = booking.declines || [];
  booking.declines.push({ transporter: transporterId, reason: reason || 'Withdrew after accepting', declinedAt: new Date() });
  await booking.save();

  await Shipment.updateMany(
    { booking: booking._id, status: { $nin: SHIPMENT_FINAL_STATUSES } },
    {
      $set: { status: 'payment_confirmed' },
      $unset: { transporter: 1, vehicle: 1, assignedDriver: 1 },
      $push: { statusHistory: { status: 'payment_confirmed', timestamp: new Date(), notes: 'Transporter withdrew; job offered again' } }
    }
  );
  await releaseIdleVehicles(shipments.map(shipment => shipment.vehicle));

  try {
    const notificationService = require('../services/notificationService');
    const recipientId = booking.user || booking.shipper;
    if (recipientId) {
      await notificationService.notify(
        recipientId,
        'system_message',
        'Transporter withdrew',
        `The transporter for booking ${booking.bookingReference} withdrew. We are finding you another transporter.${reason ? ` Reason: ${reason}` : ''}`,
        { bookingId: booking._id.toString(), bookingReference: booking.bookingReference }
      );
    }
  } catch (notifyErr) {
    console.error('Transporter withdrawal notification error:', notifyErr);
  }

  try {
    await require('../services/matchingService').findAndNotifyTransporters(booking._id);
  } catch (matchError) {
    console.error('Re-broadcast after transporter withdrawal failed:', matchError);
  }

  await recordAudit({
    actor: req.user,
    action: 'booking.transporter_withdrew',
    entityType: 'Booking',
    entityId: booking._id,
    entityRef: booking.bookingReference,
    after: { status: booking.status, reason, transporter: transporterId },
    req
  });
}

// Cancel booking — accessible by the booking owner (shipper/corporate) at any
// pre-pickup status, and by an admin. The assigned transporter may withdraw
// before pickup starts: the booking is then offered to other transporters.
exports.cancelBooking = async (req, res) => {
  try {
    const { reason } = req.body || {};

    const booking = await Booking.findById(req.params.id);

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    const requesterId = String(req.user.id || req.user._id);
    const isOwner = [
      String(booking.user || ''),
      String(booking.shipper || '')
    ].includes(requesterId);
    const isAdmin = isPlatformAdministrator(req.user);

    // Transporters can withdraw before they have physically started pickup.
    const transporterCancellableStatuses = [
      'transporter_assigned', 'confirmed', 'matched'
    ];
    const isAssignedTransporter =
      !isOwner && !isAdmin &&
      req.user.userType === 'transporter' &&
      String(booking.transporter || '') === requesterId;

    if (!isOwner && !isAdmin && !isAssignedTransporter) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to cancel this booking'
      });
    }

    if (['delivered', 'completed', 'cancelled'].includes(booking.status)) {
      return res.status(400).json({
        success: false,
        message: 'Cannot cancel a booking that is already delivered, completed, or cancelled'
      });
    }

    if (isAssignedTransporter) {
      if (!transporterCancellableStatuses.includes(booking.status)) {
        return res.status(400).json({
          success: false,
          message: 'You can only cancel a job before you have started en-route to pickup'
        });
      }
      await releaseBookingToOtherTransporters(booking, req, reason);
      return res.status(200).json({
        success: true,
        message: 'You have withdrawn from this job. It has been offered to other transporters.',
        data: booking
      });
    }

    // Owners can cancel until the cargo is loaded (see bookingTransitions)
    assertBookingTransition(booking.status, 'cancelled');

    const hadTransporter = Boolean(booking.transporter);
    booking.status = 'cancelled';
    booking.cancellation = {
      cancelled: true,
      cancelledBy: req.user.id,
      cancelledByRole: req.user.userType,
      reason: reason || 'No reason provided',
      cancelledAt: new Date()
    };
    booking.timeline = { ...(booking.timeline?.toObject ? booking.timeline.toObject() : booking.timeline || {}), cancelledAt: new Date() };

    await booking.save();

    const openShipments = await Shipment.find({ booking: booking._id, status: { $nin: SHIPMENT_FINAL_STATUSES } }).select('vehicle');
    await Shipment.updateMany(
      { booking: booking._id, status: { $nin: SHIPMENT_FINAL_STATUSES } },
      { status: 'cancelled', 'timeline.cancelledAt': new Date() }
    );
    try {
      await releaseIdleVehicles(openShipments.map(shipment => shipment.vehicle));
    } catch (vehicleError) {
      console.error('Vehicle release after cancellation failed:', vehicleError);
    }

    // Only credit that was reserved (corporate account billing) is released
    if (booking.corporateAccount && booking.payment?.method === 'corporate') {
      await releaseCorporateCredit(
        booking.corporateAccount,
        booking.totalAmount || booking.pricing?.totals?.total || 0
      );
    }

    // Paid bookings: return the escrowed fare to the shipper
    let refund = null;
    try {
      refund = await refundCancelledBooking(booking, { hadTransporter, isAdmin, reason });
    } catch (refundError) {
      console.error(`Refund for cancelled booking ${booking.bookingReference} failed:`, refundError);
    }

    // Notify the transporter (if assigned) that the booking was cancelled.
    try {
      const notificationService = require('../services/notificationService');
      if (booking.transporter) {
        await notificationService.notify(
          booking.transporter,
          'system_message',
          'Booking Cancelled',
          `Booking ${booking.bookingReference} has been cancelled by the ${isAdmin ? 'Palmtrent team' : 'shipper'}. ${reason ? `Reason: ${reason}` : ''}`,
          { bookingId: booking._id.toString(), bookingReference: booking.bookingReference }
        );
      }
    } catch (notifyErr) {
      console.error('Cancel notification error:', notifyErr);
    }

    await recordAudit({
      actor: req.user,
      action: 'booking.cancelled',
      entityType: 'Booking',
      entityId: booking._id,
      entityRef: booking.bookingReference,
      after: {
        status: booking.status,
        reason,
        cancelledByRole: req.user.userType,
        refundStatus: refund?.status,
        refundAmount: refund?.refund?.amount
      },
      req
    });

    res.status(200).json({
      success: true,
      message: 'Booking cancelled successfully',
      data: booking,
      refund: refund ? { status: refund.status, amount: refund.refund?.amount } : null
    });
  } catch (error) {
    console.error('Error cancelling booking:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : 'Error cancelling booking',
      error: error.message
    });
  }
};

// Confirm booking and create shipment - From my code
exports.confirmBooking = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found'
      });
    }

    // Check if user owns this booking
    if (booking.user.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to confirm this booking'
      });
    }

    // Validate booking is complete
    if (!isBookingComplete(booking)) {
      return res.status(400).json({
        success: false,
        message: 'Booking is not complete. Please fill all required fields.'
      });
    }

    assertBookingTransition(booking.status, 'pending_payment');

    // Update booking status
    booking.status = 'pending_payment';
    await booking.save();

    await recordAudit({
      actor: req.user,
      action: 'booking.confirmed',
      entityType: 'Booking',
      entityId: booking._id,
      entityRef: booking.bookingReference,
      after: { status: booking.status },
      req
    });

    res.status(200).json({
      success: true,
      data: booking,
      message: 'Booking confirmed. Please proceed to payment.'
    });
  } catch (error) {
    console.error('Error confirming booking:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: 'Error confirming booking',
      error: error.message
    });
  }
};

// Helper functions
exports.calculatePricing = async (req, res) => {
  try {
    const bookingData = await normalizePricingRequest(req.body);

    if (!bookingData.route?.distance) {
      return res.status(400).json({
        success: false,
        message: 'Pickup and delivery locations are required for pricing calculation'
      });
    }

    await applyCorporatePaymentTerms(bookingData, req.user);

    // Calculate pricing using the service
    const pricing = await pricingService.calculatePricing(bookingData);
    
    res.status(200).json({
      success: true,
      data: {
        ...pricing,
        route: {
          distance: bookingData.route.distance,
          estimatedDuration: bookingData.route.estimatedDuration,
          source: bookingData.route.source,
          distanceText: bookingData.route.distanceText
        }
      }
    });
    
  } catch (error) {
    console.error('Error calculating pricing:', error);
    res.status(500).json({
      success: false,
      message: 'Error calculating pricing',
      error: error.message
    });
  }
};

// Admin endpoint to update pricing configuration
// Dotted paths whose values differ between two plain objects.
const listChangedFields = (before, after, prefix = '') => {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  const changed = [];
  keys.forEach((key) => {
    const a = before?.[key];
    const b = after?.[key];
    const path = prefix ? `${prefix}.${key}` : key;
    const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
    if (isObject(a) && isObject(b)) {
      changed.push(...listChangedFields(a, b, path));
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      changed.push(path);
    }
  });
  return changed;
};

exports.updatePricingConfig = async (req, res) => {
  try {
    const PricingConfig = require('../models/PricingConfig');
    
    // Only admins should access this
    if (!isPlatformAdministrator(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to update pricing configuration'
      });
    }
    
    const { _id, __v, createdAt, updatedAt, configName, active, ...updates } = req.body;
    updates.lastUpdated = new Date();
    updates.updatedBy = req.user.id;
    
    let config = await PricingConfig.findOne({ active: true });
    const sections = Object.keys(updates).filter(key => !['lastUpdated', 'updatedBy'].includes(key));
    const snapshot = (doc) => {
      const plain = doc ? (typeof doc.toObject === 'function' ? doc.toObject() : doc) : {};
      return Object.fromEntries(sections.map(key => [key, plain[key] === undefined ? null : JSON.parse(JSON.stringify(plain[key]))]));
    };
    const before = snapshot(config);

    if (!config) {
      config = await PricingConfig.create({
        ...updates,
        configName: 'default',
        active: true
      });
    } else {
      Object.assign(config, updates);
      await config.save();
    }

    // Pricing changes every new quote, so each save is kept in the audit log
    // with the fields that changed and their old and new values.
    const after = snapshot(config);
    const changedFields = listChangedFields(before, after);
    if (changedFields.length) {
      await recordAudit({
        actor: req.user,
        action: 'pricing.updated',
        entityType: 'PricingConfig',
        entityId: config._id,
        entityRef: config.configName || 'default',
        before,
        after,
        metadata: { changedFields },
        req
      });
    }

    res.status(200).json({
      success: true,
      message: 'Pricing configuration updated successfully',
      data: config
    });
    
  } catch (error) {
    console.error('Error updating pricing config:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating pricing configuration',
      error: error.message
    });
  }
};

// Get current pricing configuration (for admin dashboard)
exports.getPricingConfig = async (req, res) => {
  try {
    // Creates the default configuration on first use, as pricing does
    const config = await pricingService.getActivePricingConfig();
    
    res.status(200).json({
      success: true,
      data: config
    });
    
  } catch (error) {
    console.error('Error fetching pricing config:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching pricing configuration',
      error: error.message
    });
  }
};

// Invoice bookings are priced on the account's credit terms
async function applyCorporatePaymentTerms(bookingData, user) {
  const paymentMethod = String(bookingData.paymentMethod || '').toLowerCase();
  if (user?.corporateAccount && (paymentMethod === 'corporate' || paymentMethod === 'invoice')) {
    const account = await CorporateAccount.findById(user.corporateAccount).select('paymentTerms');
    bookingData.corporateAccount = user.corporateAccount;
    bookingData.paymentTerms = account?.paymentTerms;
  }
  return bookingData;
}

// Price a booking on the server from its create payload. Mirrors the quote the
// client requested from /calculate-pricing, but the distance always comes from
// the server so a client cannot lower the price by editing its own quote.
// Cross-border fees are priced from the validated destination (crossBorderSelection).
async function calculateServerPricing(frontendData, user, routeCoordinates, crossBorderSelection = null) {
  const [pickupLng, pickupLat] = routeCoordinates?.pickup?.coordinates || [];
  const [deliveryLng, deliveryLat] = routeCoordinates?.delivery?.coordinates || [];
  const insurance = frontendData.insurance;
  const bookingData = await normalizePricingRequest({
    pickup: { address: frontendData.pickupLocation, lat: pickupLat || undefined, lng: pickupLng || undefined },
    delivery: { address: frontendData.deliveryLocation, lat: deliveryLat || undefined, lng: deliveryLng || undefined },
    cargoDetails: {
      type: frontendData.cargoType,
      weight: parseFloat(frontendData.weight) || 0,
      value: parseFloat(frontendData.cargoValue) || 0,
      specialRequirements: frontendData.specialInstructions ? [frontendData.specialInstructions] : []
    },
    insurance: { required: typeof insurance === 'object' && insurance !== null ? !!insurance.required : !!insurance },
    paymentMethod: frontendData.paymentMethod,
    bookingType: frontendData.bookingType || 'single',
    isCrossBorder: Boolean(crossBorderSelection),
    crossBorder: crossBorderSelection
      ? {
          enabled: true,
          destinationCountry: crossBorderSelection.destination.countryCode,
          borderPost: crossBorderSelection.borderPost.name,
          yellowCardRequired: crossBorderSelection.details?.yellowCardRequired !== false
        }
      : undefined,
    urgency: frontendData.urgency || 'standard'
  });
  await applyCorporatePaymentTerms(bookingData, user);
  return pricingService.calculatePricing(bookingData);
}

async function normalizePricingRequest(payload) {
  if (payload.route?.distance) {
    return payload;
  }

  const pickupAddress = payload.pickup?.address ||
    [payload.pickup?.city, payload.pickupAddress, payload.pickupCity].filter(Boolean).join(', ') ||
    payload.pickupLocation;
  const deliveryAddress = payload.delivery?.address ||
    [payload.delivery?.city, payload.deliveryAddress, payload.deliveryCity].filter(Boolean).join(', ') ||
    payload.deliveryLocation;

  if (!pickupAddress || !deliveryAddress) {
    return payload;
  }

  const distance = await distanceService.calculateDistance(
    {
      address: pickupAddress,
      lat: payload.pickup?.lat || payload.pickup?.latitude,
      lng: payload.pickup?.lng || payload.pickup?.longitude
    },
    {
      address: deliveryAddress,
      lat: payload.delivery?.lat || payload.delivery?.latitude,
      lng: payload.delivery?.lng || payload.delivery?.longitude
    }
  );

  return {
    ...payload,
    route: {
      ...(payload.route || {}),
      pickup: {
        ...(payload.route?.pickup || {}),
        address: pickupAddress
      },
      delivery: {
        ...(payload.route?.delivery || {}),
        address: deliveryAddress
      },
      distance: distance.distance,
      estimatedDuration: distance.duration,
      source: distance.source,
      distanceText: distance.distanceText
    },
    cargoDetails: {
      ...(payload.cargoDetails || {}),
      type: payload.cargoDetails?.type || payload.cargo?.type || payload.cargoType || '',
      weight: Number(payload.cargoDetails?.weight || payload.cargo?.weight || payload.weight || 0),
      value: Number(payload.cargoDetails?.value || payload.cargoValue || payload.insuranceValue || 0),
      specialInstructions: payload.cargoDetails?.specialInstructions || payload.cargoDescription || ''
    },
    vehicles: payload.vehicles?.length
      ? payload.vehicles
      : [{
          vehicleType: payload.vehicleType || payload.vehicleRecommendation?.vehicleType || '',
          trailerType: payload.trailerType || payload.vehicleRecommendation?.trailerType || '',
          weight: Number(payload.cargo?.weight || payload.weight || 0)
        }],
    insurance: typeof payload.insurance === 'boolean'
      ? { required: payload.insurance, coverage: Number(payload.insuranceValue || 0) }
      : payload.insurance,
    paymentMethod: payload.paymentMethod || 'digital'
  };
}

exports.getBookingStats = async (req, res) => {
  try {
    const { period = 'month' } = req.query;
    const startDate = new Date();
    if (period === 'week') startDate.setDate(startDate.getDate() - 7);
    else if (period === 'year') startDate.setFullYear(startDate.getFullYear() - 1);
    else startDate.setMonth(startDate.getMonth() - 1);

    const ownership = [{ user: req.user.id }, { shipper: req.user.id }, { transporter: req.user.id }];
    if (req.user.corporateAccount) ownership.push({ corporateAccount: req.user.corporateAccount });

    const bookings = await Booking.find({
      $or: ownership,
      createdAt: { $gte: startDate }
    }).lean();

    const totalAmount = bookings.reduce((sum, booking) =>
      sum + (booking.totalAmount || booking.pricing?.totals?.total || booking.pricing?.total || 0), 0
    );
    const statusBreakdown = bookings.reduce((acc, booking) => {
      acc[booking.status] = (acc[booking.status] || 0) + 1;
      return acc;
    }, {});

    res.json({
      success: true,
      data: {
        period,
        totalBookings: bookings.length,
        activeBookings: bookings.filter(b => !['completed', 'cancelled'].includes(b.status)).length,
        completedBookings: bookings.filter(b => ['completed', 'delivered'].includes(b.status)).length,
        totalAmount,
        statusBreakdown
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch booking stats', error: error.message });
  }
};

function shouldRecalculatePricing(updatedFields) {
  const pricingRelatedFields = [
    'bookingType', 'vehicles', 'crossBorder', 'insurance', 'cargoDetails'
  ];
  return pricingRelatedFields.some(field => field in updatedFields);
}

function isBookingComplete(booking) {
  return booking.cargoDetails?.type &&
         booking.cargoDetails?.weight &&
         booking.route?.pickup?.address &&
         booking.route?.delivery?.address &&
         booking.route?.pickup?.date;
}

function createShipmentFromBooking(booking) {
  return {
    bookingReference: booking.bookingReference,
    shipper: booking.shipper,
    status: 'payment_confirmed',
    cargoDetails: booking.cargoDetails,
    route: booking.route,
    schedule: {
      pickupDate: booking.route.pickup.date,
      scheduledPickupTime: booking.route.pickup.date
    },
    pricing: booking.pricing,
    payment: booking.payment,
    insurance: booking.insurance,
    isCrossBorder: booking.crossBorder?.enabled || false,
    crossBorderDetails: booking.crossBorder,
    bookingType: booking.bookingType,
    multipleVehicles: booking.vehicles,
    coordination: booking.coordination
  };
}
