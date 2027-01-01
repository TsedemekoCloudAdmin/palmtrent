const Shipment = require('../models/Shipment');
const Booking = require('../models/Booking');
const Rating = require('../models/Rating');
const User = require('../models/User');
const Driver = require('../models/Driver');
const Vehicle = require('../models/Vehicle');
const { validationResult } = require('express-validator');
const {
  assertShipmentTransition,
  assertVehicleAssignable,
  bookingStatusesLeadingTo
} = require('../services/flowControlService');

const ACTIVE_SHIPMENT_STATUSES = ['assigned', 'en_route_pickup', 'picked_up', 'in_transit', 'arrived_delivery'];
const { recordAudit } = require('../services/auditService');
const { finalizeUploadedFiles } = require('../services/uploadFinalizationService');
const podService = require('../services/podService');
const notificationService = require('../services/notificationService');
const { isPlatformAdministrator } = require('../utils/platformAccess');

const idOf = (value) => {
  if (!value) return null;
  if (value._id) return value._id.toString();
  return value.toString();
};

// Resolve the Driver record id for a 'driver' user (linked via Driver.user).
const getDriverIdForUser = async (user) => {
  if (!user || user.userType !== 'driver') return null;
  const driver = await Driver.findOne({ user: user._id || user.id }).select('_id');
  return driver?._id || null;
};

// A shipment is accessible to its shipper, its transporter, an admin, or the
// driver assigned to carry it. The driver check requires a DB lookup so it is
// async and should be awaited.
const canAccessShipment = async (shipment, user) => {
  if (!shipment || !user) return false;
  if (isPlatformAdministrator(user)) return true;
  const userId = idOf(user._id || user.id);
  if ([shipment.shipper, shipment.transporter].some(party => idOf(party) === userId)) return true;
  if (user.userType === 'driver' && shipment.assignedDriver) {
    const driverId = await getDriverIdForUser(user);
    if (driverId && idOf(shipment.assignedDriver) === idOf(driverId)) return true;
  }
  return false;
};

// Who may operate a shipment (push location, change status, upload POD): the
// assigned transporter, the assigned driver, or an admin — not the shipper.
const canOperateShipment = async (shipment, user) => {
  if (!shipment || !user) return false;
  if (isPlatformAdministrator(user)) return true;
  const userId = idOf(user._id || user.id);
  if (idOf(shipment.transporter) === userId) return true;
  if (user.userType === 'driver' && shipment.assignedDriver) {
    const driverId = await getDriverIdForUser(user);
    if (driverId && idOf(shipment.assignedDriver) === idOf(driverId)) return true;
  }
  return false;
};

const canReadShipment = (shipment, user) => {
  if (isPlatformAdministrator(user)) return true;
  const userId = user._id?.toString() || user.id?.toString();
  return [shipment.shipper, shipment.transporter]
    .filter(Boolean)
    .some(party => party.toString() === userId);
};

const getReadablePODShipment = async (shipmentId, user) => {
  const shipment = await Shipment.findById(shipmentId).populate('booking');
  if (!shipment) return { shipment: null, status: 404, message: 'Shipment not found' };
  if (!canReadShipment(shipment, user) && !(await canAccessShipment(shipment, user))) {
    return { shipment: null, status: 403, message: 'Not authorized to access this shipment' };
  }
  if (!shipment.booking && shipment.bookingReference) {
    shipment.booking = await Booking.findOne({ bookingReference: shipment.bookingReference });
  }
  if (!shipment.booking) {
    return { shipment: null, status: 409, message: 'Proof of delivery document requires a booking-backed shipment' };
  }
  if (!shipment.deliveryDetails?.signature && !shipment.proofOfDelivery?.signature) {
    return { shipment: null, status: 409, message: 'Proof of delivery evidence has not been confirmed' };
  }
  return { shipment };
};

// Tracking progress (percent) for every shipment status
const TRACKING_PROGRESS = {
  pending_payment: 0,
  payment_confirmed: 10,
  matched: 20,
  assigned: 25,
  en_route_pickup: 35,
  picked_up: 50,
  in_transit: 65,
  incident: 65,
  arrived_delivery: 85,
  delivered: 95,
  completed: 100,
  cancelled: 0
};

// Statuses the generic status endpoint may set. Pickup and delivery need their
// checklists; cancelling goes through the booking (refund, re-matching) and
// completion follows escrow settlement.
const DIRECT_STATUS_UPDATES = ['en_route_pickup', 'in_transit', 'arrived_delivery', 'incident'];
const BOOKING_TIMELINE_FIELD = {
  en_route_pickup: 'enRoutePickupAt',
  in_transit: 'inTransitAt',
  arrived_delivery: 'arrivedDeliveryAt'
};

const invalidCoordinates = (latitude, longitude) => {
  if ([latitude, longitude].some(value => value === undefined || value === null || value === '')) {
    return 'latitude and longitude are required';
  }
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return 'latitude and longitude must be valid coordinates';
  }
  return null;
};

// Get all active shipments for user
exports.getActiveShipments = async (req, res) => {
  try {
    const user = req.user;
    
    let query = {};
    
    // Different logic based on user type
    if (user.userType === 'shipper' || user.userType === 'corporate') {
      query = { 
        shipper: user._id, 
        status: { $in: ['assigned', 'matched', 'en_route_pickup', 'picked_up', 'in_transit', 'arrived_delivery'] } 
      };
    } else if (user.userType === 'transporter') {
      query = { 
        transporter: user._id, 
        status: { $in: ['assigned', 'matched', 'en_route_pickup', 'picked_up', 'in_transit', 'arrived_delivery'] } 
      };
    } else {
      return res.status(400).json({
        success: false,
        message: 'Invalid user type for shipments'
      });
    }

    const shipments = await Shipment.find(query)
      .populate('shipper', 'fullName phone rating companyName')
      .populate('transporter', 'fullName phone rating')
      .populate('vehicle', 'type registrationNumber capacity')
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      count: shipments.length,
      data: shipments
    });
  } catch (error) {
    console.error('Error fetching active shipments:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching shipments',
      error: error.message
    });
  }
};

// Get shipments assigned to the current driver (the person physically carrying
// the load), filtered to active jobs by default.
exports.getDriverShipments = async (req, res) => {
  try {
    if (req.user.userType !== 'driver') {
      return res.status(403).json({ success: false, message: 'Driver account required' });
    }

    const driverId = await getDriverIdForUser(req.user);
    if (!driverId) {
      return res.status(404).json({ success: false, message: 'Driver profile not found' });
    }

    const scope = req.query.scope || 'active';
    const activeStatuses = ['assigned', 'matched', 'en_route_pickup', 'picked_up', 'in_transit', 'arrived_delivery'];
    const query = { assignedDriver: driverId };
    if (scope === 'active') query.status = { $in: activeStatuses };

    const shipments = await Shipment.find(query)
      .populate('shipper', 'fullName phone companyName')
      .populate('transporter', 'fullName phone rating')
      .populate('vehicle', 'type registrationNumber capacity make model category')
      .populate('booking')
      .sort({ updatedAt: -1 });

    res.status(200).json({
      success: true,
      count: shipments.length,
      data: shipments
    });
  } catch (error) {
    console.error('Error fetching driver shipments:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching driver shipments',
      error: error.message
    });
  }
};

// Get all shipments (with pagination) - From your code
exports.getAllShipments = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const query = req.user.userType === 'transporter'
      ? { transporter: req.user.id }
      : { shipper: req.user.id };
    
    // Filter by status if provided
    if (req.query.status) {
      query.status = req.query.status;
    }

    const shipments = await Shipment.find(query)
      .populate('transporter', 'fullName phone rating')
      .populate('vehicle', 'type registrationNumber')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const total = await Shipment.countDocuments(query);

    res.status(200).json({
      success: true,
      count: shipments.length,
      total,
      pages: Math.ceil(total / limit),
      currentPage: page,
      data: shipments
    });
  } catch (error) {
    console.error('Error fetching shipments:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching shipments',
      error: error.message
    });
  }
};

// Get single shipment details - Merged
exports.getShipmentById = async (req, res) => {
  try {
    const shipment = await Shipment.findById(req.params.id)
      .populate('shipper', 'fullName phone email companyName')
      .populate('transporter', 'fullName phone rating avatar')
      .populate('vehicle', 'type registrationNumber capacity');

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: 'Shipment not found'
      });
    }

    // Check authorization (shipper, transporter, assigned driver, or admin)
    if (!(await canAccessShipment(shipment, req.user))) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to access this shipment'
      });
    }

    res.status(200).json({
      success: true,
      data: shipment
    });
  } catch (error) {
    console.error('Error fetching shipment:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching shipment details',
      error: error.message
    });
  }
};

// Track shipment (real-time location and status) - From your code
exports.trackShipment = async (req, res) => {
  try {
    const shipment = await Shipment.findById(req.params.id)
      .populate('transporter', 'fullName phone avatar')
      .populate('vehicle', 'type registrationNumber')
      .select('shipper transporter assignedDriver status route currentLocation schedule pricing tracking');

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: 'Shipment not found'
      });
    }

    // Check authorization (shipper, transporter, assigned driver, or admin)
    if (!(await canAccessShipment(shipment, req.user))) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to track this shipment'
      });
    }

    // Calculate progress based on status and tracking
    const progress = TRACKING_PROGRESS[shipment.status] ?? 0;

    res.status(200).json({
      success: true,
      data: {
        id: shipment._id,
        shipmentId: shipment.shipmentId,
        status: shipment.status,
        progress,
        route: shipment.route,
        currentLocation: shipment.currentLocation,
        schedule: shipment.schedule,
        pricing: shipment.pricing,
        transporter: shipment.transporter,
        vehicle: shipment.vehicle,
        tracking: shipment.tracking
      }
    });
  } catch (error) {
    console.error('Error tracking shipment:', error);
    res.status(500).json({
      success: false,
      message: 'Error tracking shipment',
      error: error.message
    });
  }
};

// Update shipment location (for transporters) - From your code
exports.updateLocation = async (req, res) => {
  try {
    const { latitude, longitude, note } = req.body;

    const coordinatesError = invalidCoordinates(latitude, longitude);
    if (coordinatesError) {
      return res.status(400).json({ success: false, message: coordinatesError });
    }

    const shipment = await Shipment.findById(req.params.id);

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: 'Shipment not found'
      });
    }

    // The assigned transporter or the assigned driver may push location updates.
    if (!(await canOperateShipment(shipment, req.user))) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to update this shipment'
      });
    }

    if (['delivered', 'completed', 'cancelled'].includes(shipment.status)) {
      return res.status(409).json({ success: false, message: 'This shipment is no longer being tracked' });
    }

    const coordinates = [Number(longitude), Number(latitude)];

    // Update current location
    shipment.currentLocation = {
      type: 'Point',
      coordinates
    };

    // Add to tracking history
    shipment.tracking.push({
      location: {
        type: 'Point',
        coordinates
      },
      timestamp: new Date(),
      event: 'location_updated',
      note: note || 'Location updated'
    });

    await shipment.save();

    res.status(200).json({
      success: true,
      message: 'Location updated successfully',
      data: {
        currentLocation: shipment.currentLocation,
        timestamp: new Date()
      }
    });
  } catch (error) {
    console.error('Error updating location:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating location',
      error: error.message
    });
  }
};

// Update shipment status - From your code
exports.updateStatus = async (req, res) => {
  try {
    const { status, notes } = req.body;
    
    const shipment = await Shipment.findById(req.params.id);

    if (!shipment) {
      return res.status(404).json({
        success: false,
        message: 'Shipment not found'
      });
    }

    // Authorization check (assigned transporter or assigned driver)
    if (!(await canOperateShipment(shipment, req.user))) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to update this shipment'
      });
    }

    // Pickup and delivery carry evidence (safety checklist, photos, signature,
    // POD, escrow and cash commission), so they only go through their own endpoints
    if (status === 'picked_up' || status === 'delivered') {
      return res.status(409).json({
        success: false,
        code: 'CHECKLIST_REQUIRED',
        message: status === 'picked_up'
          ? 'Confirm pickup with the pickup checklist (POST /shipments/:id/confirm-pickup).'
          : 'Confirm delivery with the delivery checklist (POST /shipments/:id/confirm-delivery).'
      });
    }

    if (!DIRECT_STATUS_UPDATES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: status === 'cancelled'
          ? 'Cancel the booking instead (POST /bookings/:id/cancel) so refunds and re-matching run.'
          : `Status must be one of: ${DIRECT_STATUS_UPDATES.join(', ')}`
      });
    }

    const oldStatus = shipment.status;
    assertShipmentTransition(oldStatus, status);
    shipment.status = status;
    
    // Update specific timestamps based on status
    shipment.schedule = shipment.schedule || {};
    if (status === 'in_transit' && !shipment.schedule.actualPickupTime) {
      shipment.schedule.actualPickupTime = new Date();
    }
    const timelineField = BOOKING_TIMELINE_FIELD[status];
    if (timelineField) {
      shipment.timeline = { ...(shipment.timeline || {}), [timelineField]: new Date() };
    }

    // Add status history
    shipment.statusHistory.push({
      status,
      timestamp: new Date(),
      notes: notes || `Status changed from ${oldStatus} to ${status}`
    });

    await shipment.save();

    // Keep the booking in step with its most advanced shipment (never backwards)
    if (timelineField && oldStatus !== status) {
      try {
        await Booking.findOneAndUpdate(
          {
            bookingReference: shipment.bookingReference,
            status: { $in: bookingStatusesLeadingTo(status) }
          },
          { status, [`timeline.${timelineField}`]: new Date() }
        );
      } catch (bookingError) {
        console.error('Booking status sync error:', bookingError);
      }
    }

    // Push a lifecycle notification to the shipper (and transporter where relevant).
    // Fire-and-forget: a notification failure must not fail the status update.
    if (oldStatus !== status) {
      notificationService.notifyShipmentStatus(shipment, status).catch((err) => {
        console.error('Shipment status notification failed:', err.message);
      });
    }

    res.status(200).json({
      success: true,
      message: 'Status updated successfully',
      data: shipment
    });
  } catch (error) {
    console.error('Error updating status:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: 'Error updating shipment status',
      error: error.message
    });
  }
};

// Assign (or change) the vehicle carrying a shipment. Only the assigned
// transporter (or an admin) may do this. The vehicle must belong to the
// transporter, be compliant/available, and not already be on another active job.
exports.assignVehicle = async (req, res) => {
  try {
    const { vehicleId } = req.body;
    if (!vehicleId) {
      return res.status(400).json({ success: false, message: 'vehicleId is required' });
    }

    const shipment = await Shipment.findById(req.params.id);
    if (!shipment) {
      return res.status(404).json({ success: false, message: 'Shipment not found' });
    }

    const userId = idOf(req.user._id || req.user.id);
    const isTransporter = idOf(shipment.transporter) === userId;
    if (!isPlatformAdministrator(req.user) && !isTransporter) {
      return res.status(403).json({ success: false, message: 'Not authorized to assign a vehicle to this shipment' });
    }

    if (idOf(shipment.vehicle) === idOf(vehicleId)) {
      const current = await Shipment.findById(shipment._id).populate('vehicle', 'registrationNumber make model capacity');
      return res.status(200).json({ success: true, message: 'Vehicle already assigned', data: current });
    }

    const ownerId = isTransporter ? (req.user._id || req.user.id) : shipment.transporter;
    if (!ownerId) {
      return res.status(400).json({ success: false, message: 'Shipment has no transporter to own the vehicle' });
    }

    // Validates ownership, compliance, and that the vehicle is free.
    await assertVehicleAssignable(vehicleId, ownerId);

    const vehicle = await Vehicle.findById(vehicleId).select('_id assignedDriver');
    const previousVehicleId = shipment.vehicle;

    shipment.vehicle = vehicleId;
    if (vehicle?.assignedDriver) shipment.assignedDriver = vehicle.assignedDriver;
    await shipment.save();

    // The newly assigned vehicle is now in use; free the previous one if it is
    // no longer carrying any active shipment.
    await Vehicle.findByIdAndUpdate(vehicleId, { status: 'in_use' });
    if (previousVehicleId && idOf(previousVehicleId) !== idOf(vehicleId)) {
      const stillActive = await Shipment.findOne({
        vehicle: previousVehicleId,
        status: { $in: ACTIVE_SHIPMENT_STATUSES }
      }).select('_id');
      if (!stillActive) await Vehicle.findByIdAndUpdate(previousVehicleId, { status: 'available' });
    }

    await recordAudit({
      actor: req.user,
      action: 'shipment.vehicle_assigned',
      entityType: 'Shipment',
      entityId: shipment._id,
      entityRef: shipment.bookingReference,
      before: { vehicle: previousVehicleId },
      after: { vehicle: vehicleId },
      req
    });

    const populated = await Shipment.findById(shipment._id)
      .populate('vehicle', 'registrationNumber make model capacity')
      .populate('assignedDriver', 'fullName phone');

    res.status(200).json({ success: true, message: 'Vehicle assigned to shipment', data: populated });
  } catch (error) {
    console.error('Assign vehicle error:', error);
    res.status(400).json({ success: false, message: error.message || 'Failed to assign vehicle to shipment' });
  }
};

// Create new shipment from booking - From my code
exports.createShipment = async (req, res) => {
  try {
    const user = req.user;
    const shipmentData = { ...(req.body || {}) };

    // Shipments are created from paid or accepted bookings; this manual route is
    // for Palmtrent staff only
    if (!isPlatformAdministrator(user)) {
      return res.status(403).json({
        success: false,
        message: 'Shipments are created from bookings. Create a booking instead.'
      });
    }

    // Add shipper to shipment data
    shipmentData.shipper = shipmentData.shipper || user._id;

    const shipment = await Shipment.create(shipmentData);

    res.status(201).json({
      success: true,
      data: shipment
    });
  } catch (error) {
    console.error('Error creating shipment:', error);
    res.status(500).json({
      success: false,
      message: 'Error creating shipment',
      error: error.message
    });
  }
};

exports.uploadProofOfDelivery = async (req, res) => {
  try {
    const shipment = await Shipment.findById(req.params.id);
    if (!shipment) {
      return res.status(404).json({ success: false, message: 'Shipment not found' });
    }

    if (!(await canOperateShipment(shipment, req.user))) {
      return res.status(403).json({ success: false, message: 'Not authorized to upload proof for this shipment' });
    }

    const finalizedFiles = await finalizeUploadedFiles(req.files || [], 'pod');
    const uploadedFiles = finalizedFiles.map(file => file.url);
    shipment.proofOfDelivery = {
      ...shipment.proofOfDelivery,
      photos: [...(shipment.proofOfDelivery?.photos || []), ...uploadedFiles],
      signature: req.body.signature || shipment.proofOfDelivery?.signature,
      receivedBy: req.body.receivedBy || req.body.receiverName || shipment.proofOfDelivery?.receivedBy,
      receivedAt: req.body.receivedAt ? new Date(req.body.receivedAt) : shipment.proofOfDelivery?.receivedAt,
      notes: req.body.notes || shipment.proofOfDelivery?.notes
    };

    await shipment.save();

    await recordAudit({
      actor: req.user,
      action: 'shipment.pod_uploaded',
      entityType: 'Shipment',
      entityId: shipment._id,
      entityRef: shipment.bookingReference,
      after: {
        photoCount: uploadedFiles.length,
        hasSignature: Boolean(req.body.signature),
        receivedBy: req.body.receivedBy || req.body.receiverName
      },
      metadata: { notes: req.body.notes },
      req
    });
    res.json({ success: true, message: 'Proof of delivery uploaded', data: shipment.proofOfDelivery });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to upload proof of delivery', error: error.message });
  }
};

exports.getProofOfDeliveryDocument = async (req, res) => {
  try {
    const result = await getReadablePODShipment(req.params.id, req.user);
    if (!result.shipment) {
      return res.status(result.status).json({ success: false, message: result.message });
    }

    const pod = await podService.ensurePDFFromShipment(result.shipment, result.shipment.booking);
    const download = await podService.getDownloadData(pod);

    res.json({
      success: true,
      data: download
    });
  } catch (error) {
    console.error('POD document error:', error);
    res.status(500).json({ success: false, message: 'Failed to prepare proof of delivery document' });
  }
};

exports.emailProofOfDeliveryDocument = async (req, res) => {
  try {
    const email = String(req.body.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'A valid recipient email is required' });
    }

    const result = await getReadablePODShipment(req.params.id, req.user);
    if (!result.shipment) {
      return res.status(result.status).json({ success: false, message: result.message });
    }

    const pod = await podService.ensurePDFFromShipment(result.shipment, result.shipment.booking);
    const delivery = await podService.emailPOD(pod._id, email);

    res.json({
      success: true,
      message: delivery.message,
      data: {
        podReference: pod.podReference,
        email
      }
    });
  } catch (error) {
    console.error('POD email error:', error);
    res.status(500).json({ success: false, message: 'Failed to email proof of delivery document' });
  }
};

exports.rateShipment = async (req, res) => {
  try {
    const { rating, review, comment } = req.body;
    const shipment = await Shipment.findById(req.params.id);
    if (!shipment) {
      return res.status(404).json({ success: false, message: 'Shipment not found' });
    }

    const userId = req.user.id;
    const isShipper = shipment.shipper?.toString() === userId;
    const isTransporter = shipment.transporter?.toString() === userId;
    if (!isShipper && !isTransporter) {
      return res.status(403).json({ success: false, message: 'Not authorized to rate this shipment' });
    }

    const ratee = isShipper ? shipment.transporter : shipment.shipper;
    if (!ratee) {
      return res.status(400).json({ success: false, message: 'No counterparty available to rate' });
    }

    const score = Number(rating);
    if (!Number.isFinite(score) || score < 1 || score > 5) {
      return res.status(400).json({ success: false, message: 'Rating must be a number from 1 to 5' });
    }

    // Same rules as the ratings API: after delivery, once per booking, in the window
    if (!shipment.booking) {
      return res.status(409).json({ success: false, message: 'Only shipments that belong to a booking can be rated' });
    }
    const eligibility = await Rating.canRate(shipment.booking, userId);
    if (!eligibility.canRate) {
      return res.status(400).json({ success: false, message: eligibility.reason });
    }

    const ratingDoc = await Rating.create({
      booking: shipment.booking,
      rater: { user: userId, role: isShipper ? 'shipper' : 'transporter' },
      ratee: { user: ratee, role: isShipper ? 'transporter' : 'shipper' },
      overallRating: score,
      review: { text: String(review || comment || '').slice(0, 1000) },
      tripDetails: {
        distance: shipment.route?.distance,
        origin: shipment.route?.pickup?.address || shipment.origin,
        destination: shipment.route?.delivery?.address || shipment.destination,
        cargoType: shipment.cargoDetails?.type,
        completedAt: shipment.completedAt || shipment.timeline?.deliveredAt
      }
    });

    // The shipment's own score is the shipper's rating of the transporter
    // (transporter dashboards average it)
    if (isShipper) {
      shipment.rating = score;
      shipment.ratedAt = new Date();
      await shipment.save();
    }
    await require('./ratingController').updateUserRating(ratee);

    await recordAudit({
      actor: req.user,
      action: 'shipment.rated',
      entityType: 'Shipment',
      entityId: shipment._id,
      entityRef: shipment.bookingReference,
      after: {
        rating: Number(rating),
        ratee: ratee.toString()
      },
      req
    });

    res.status(201).json({ success: true, message: 'Rating submitted', data: ratingDoc });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ success: false, message: 'Already rated this booking' });
    }
    if (error?.name === 'ValidationError') {
      return res.status(400).json({ success: false, message: error.message });
    }
    res.status(500).json({ success: false, message: 'Failed to submit rating', error: error.message });
  }
};

exports.getShipmentAnalytics = async (req, res) => {
  try {
    const { period = 'month' } = req.query;
    const startDate = new Date();
    if (period === 'week') startDate.setDate(startDate.getDate() - 7);
    else if (period === 'year') startDate.setFullYear(startDate.getFullYear() - 1);
    else startDate.setMonth(startDate.getMonth() - 1);

    const match = {
      createdAt: { $gte: startDate },
      ...(req.user.userType === 'transporter' ? { transporter: req.user._id } : { shipper: req.user._id })
    };

    const shipments = await Shipment.find(match).lean();
    const completed = shipments.filter(s => ['completed', 'delivered'].includes(s.status));
    const totalAmount = shipments.reduce((sum, s) => sum + (s.amount || s.pricing?.total || 0), 0);

    res.json({
      success: true,
      data: {
        period,
        totalShipments: shipments.length,
        activeShipments: shipments.filter(s => !['completed', 'cancelled'].includes(s.status)).length,
        completedShipments: completed.length,
        completionRate: shipments.length ? Math.round((completed.length / shipments.length) * 100) : 0,
        totalAmount
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch shipment analytics', error: error.message });
  }
};

exports.canOperateShipment = canOperateShipment;
