const SafetyReport = require('../models/SafetyReport');
const Shipment = require('../models/Shipment');
const { recordAudit } = require('../services/auditService');
const notificationService = require('../services/notificationService');
const {
  PRE_TRIP_CHECKLIST_ITEMS,
  PRE_TRIP_CHECKLIST_VERSION,
  PRE_TRIP_CHECKLIST_MAX_AGE_HOURS,
  evaluatePreTripChecklist,
  getPreTripChecklistIssues
} = require('../services/flowControlService');

// The checklist can be (re)submitted any time before the cargo is picked up
const PRE_TRIP_STATUSES = ['assigned', 'en_route_pickup'];

// The transporter, the assigned driver or an admin operates a shipment
const { canOperateShipment } = require('./shipmentsController');

function ownsShipment(shipment, userId, userType) {
  return userType === 'admin' ||
    shipment?.transporter?.toString() === userId ||
    shipment?.shipper?.toString() === userId;
}

exports.getPreTripChecklistTemplate = (req, res) => {
  res.json({
    success: true,
    data: {
      version: PRE_TRIP_CHECKLIST_VERSION,
      maxAgeHours: PRE_TRIP_CHECKLIST_MAX_AGE_HOURS,
      items: PRE_TRIP_CHECKLIST_ITEMS
    }
  });
};

// Whether the shipment's pre-trip checklist currently allows pickup, plus the latest submission
exports.getPreTripChecklistStatus = async (req, res) => {
  try {
    const shipment = await Shipment.findById(req.params.shipmentId);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    if (!(await canOperateShipment(shipment, req.user))) {
      return res.status(403).json({ success: false, message: 'Not authorized for this shipment' });
    }

    const latest = await SafetyReport.findOne({ shipment: shipment._id, type: 'pre_trip_checklist' }).sort({ createdAt: -1 });
    const issues = await getPreTripChecklistIssues(shipment);
    res.json({ success: true, data: { ready: issues.length === 0, issues, latest } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to load checklist status', error: error.message });
  }
};

exports.submitPreTripChecklist = async (req, res) => {
  try {
    const { shipmentId, vehicleId, driverId, checklist = [], notes, location } = req.body;
    if (!shipmentId) {
      return res.status(400).json({ success: false, message: 'shipmentId is required for a pre-trip checklist' });
    }
    const shipment = await Shipment.findById(shipmentId);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    // The transporter or the driver taking the trip signs the vehicle off
    if (!(await canOperateShipment(shipment, req.user))) {
      return res.status(403).json({ success: false, message: 'Not authorized for this shipment' });
    }
    if (!PRE_TRIP_STATUSES.includes(shipment.status)) {
      return res.status(400).json({ success: false, message: 'The pre-trip checklist can only be submitted before pickup' });
    }

    const result = evaluatePreTripChecklist(checklist);
    if (result.missing.length) {
      return res.status(400).json({
        success: false,
        message: `Answer every checklist item: ${result.missing.join(', ')}`,
        missing: result.missing
      });
    }

    const blocked = result.criticalFailures.length > 0;
    const report = await SafetyReport.create({
      reporter: req.user.id,
      shipment: shipment._id,
      booking: shipment.booking,
      vehicle: shipment.vehicle || vehicleId,
      driver: driverId || shipment.assignedDriver,
      type: 'pre_trip_checklist',
      severity: blocked ? 'high' : (result.advisoryFailures.length ? 'medium' : 'low'),
      status: blocked ? 'open' : (result.advisoryFailures.length ? 'acknowledged' : 'resolved'),
      checklist: result.items,
      preTrip: {
        passed: result.passed,
        criticalFailures: result.criticalFailures,
        advisoryFailures: result.advisoryFailures,
        templateVersion: PRE_TRIP_CHECKLIST_VERSION
      },
      description: notes,
      location
    });

    // A failed critical item blocks pickup (see assertPreTripChecklistPassed); ops is told so
    // they can help the driver or reassign the job.
    if (blocked) {
      try {
        await notificationService.notifyRole('admin', 'system_message', 'Pre-trip check failed',
          `${shipment.bookingReference || 'A shipment'} is blocked: ${result.criticalFailures.join(', ')}`, {
            reportId: report._id.toString(),
            shipmentId: shipment._id.toString()
          });
      } catch (notifyError) {
        console.error('Pre-trip checklist notification error:', notifyError);
      }
    }

    await recordAudit({
      actor: req.user,
      action: 'safety.pre_trip_submitted',
      entityType: 'SafetyReport',
      entityId: report._id,
      after: {
        status: report.status,
        severity: report.severity,
        passed: result.passed,
        criticalFailures: result.criticalFailures.length,
        advisoryFailures: result.advisoryFailures.length
      },
      req
    });

    res.status(201).json({
      success: true,
      message: blocked
        ? 'Checklist recorded. The trip is blocked until the failed critical items are fixed and the checklist is resubmitted.'
        : 'Pre-trip checklist passed',
      data: report
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to submit checklist', error: error.message });
  }
};

exports.reportIncident = async (req, res) => {
  try {
    const { shipmentId, bookingId, vehicleId, driverId, incidentType, severity = 'high', description, location, attachments = [] } = req.body;
    const shipment = shipmentId ? await Shipment.findById(shipmentId) : null;
    if (shipmentId && !(ownsShipment(shipment, req.user.id, req.user.userType) || await canOperateShipment(shipment, req.user))) {
      return res.status(403).json({ success: false, message: 'Not authorized for this shipment' });
    }

    const report = await SafetyReport.create({
      reporter: req.user.id,
      shipment: shipmentId,
      booking: bookingId || shipment?.booking,
      vehicle: vehicleId || shipment?.vehicle,
      driver: driverId,
      type: 'incident',
      severity,
      description: incidentType ? `${incidentType}: ${description || ''}` : description,
      location,
      attachments
    });

    if (shipment) {
      shipment.status = 'incident';
      await shipment.save();
    }

    await notificationService.notifyRole('admin', 'emergency_alert', 'Safety Incident Reported', description || 'A safety incident was reported.', {
      reportId: report._id.toString(),
      shipmentId
    });

    await recordAudit({
      actor: req.user,
      action: 'safety.incident_reported',
      entityType: 'SafetyReport',
      entityId: report._id,
      after: { severity, shipmentId },
      req
    });

    res.status(201).json({ success: true, message: 'Incident reported', data: report });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to report incident', error: error.message });
  }
};

exports.reportFatigue = async (req, res) => {
  try {
    const { shipmentId, hoursDriving, lastRestAt, location } = req.body;
    const restRequired = Number(hoursDriving || 0) >= 8;
    const report = await SafetyReport.create({
      reporter: req.user.id,
      shipment: shipmentId,
      type: 'fatigue',
      severity: restRequired ? 'high' : 'medium',
      fatigue: { hoursDriving, lastRestAt: lastRestAt ? new Date(lastRestAt) : undefined, restRequired },
      location,
      description: restRequired ? 'Driver rest required' : 'Fatigue check submitted'
    });

    res.status(201).json({ success: true, message: 'Fatigue report submitted', data: report });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to submit fatigue report', error: error.message });
  }
};

exports.reportSpeedAlert = async (req, res) => {
  try {
    const { shipmentId, speed, speedLimit, location } = req.body;
    const severity = Number(speed) > Number(speedLimit || 0) + 20 ? 'high' : 'medium';
    const report = await SafetyReport.create({
      reporter: req.user.id,
      shipment: shipmentId,
      type: 'speed_alert',
      severity,
      speed,
      location,
      description: `Speed ${speed} exceeded limit ${speedLimit}`
    });

    res.status(201).json({ success: true, message: 'Speed alert recorded', data: report });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to record speed alert', error: error.message });
  }
};

exports.getSafetyReports = async (req, res) => {
  try {
    const { status, type, page = 1, limit = 20 } = req.query;
    const query = req.user.userType === 'admin' ? {} : { reporter: req.user.id };
    if (status) query.status = status;
    if (type) query.type = type;

    const reports = await SafetyReport.find(query)
      .populate('shipment', 'bookingReference status')
      .populate('vehicle', 'registrationNumber')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit));
    const total = await SafetyReport.countDocuments(query);

    res.json({ success: true, data: reports, pagination: { page: parseInt(page), limit: parseInt(limit), total, pages: Math.ceil(total / limit) } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch safety reports', error: error.message });
  }
};

exports.resolveSafetyReport = async (req, res) => {
  try {
    if (req.user.userType !== 'admin') {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }
    const report = await SafetyReport.findByIdAndUpdate(req.params.id, {
      status: req.body.status || 'resolved',
      resolution: {
        notes: req.body.notes,
        resolvedBy: req.user.id,
        resolvedAt: new Date()
      }
    }, { new: true });

    if (!report) return res.status(404).json({ success: false, message: 'Safety report not found' });
    res.json({ success: true, message: 'Safety report updated', data: report });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to update safety report', error: error.message });
  }
};
