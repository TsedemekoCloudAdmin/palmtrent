const SafetyReport = require('../models/SafetyReport');
const Shipment = require('../models/Shipment');
const Booking = require('../models/Booking');
const SupportTicket = require('../models/SupportTicket');
const { recordAudit } = require('../services/auditService');
const notificationService = require('../services/notificationService');
const {
  PRE_TRIP_CHECKLIST_ITEMS,
  PRE_TRIP_CHECKLIST_VERSION,
  PRE_TRIP_CHECKLIST_MAX_AGE_HOURS,
  evaluatePreTripChecklist,
  getPreTripChecklistIssues
} = require('../services/flowControlService');
const {
  INCIDENT_TYPES,
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  TRIP_PAUSE_STATUSES,
  SOS_GUIDANCE,
  getIncidentType,
  normalizeIncidentInput,
  ticketRoleFor,
  ticketPriorityFor,
  claimGuidanceFor,
  presentReport,
  statusMessage,
  isAdmin,
  idOf
} = require('../services/incidentReportService');

// The checklist can be (re)submitted any time before the cargo is picked up
const PRE_TRIP_STATUSES = ['assigned', 'en_route_pickup'];

// The transporter, the assigned driver or an admin operates a shipment
const { canOperateShipment } = require('./shipmentsController');
const { isPlatformAdministrator } = require('../utils/platformAccess');

function ownsShipment(shipment, userId, isAdminUser) {
  return isAdminUser ||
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

// Fixed incident-type list, severities and the SOS hint for the report form
exports.getIncidentTypes = (req, res) => {
  res.json({
    success: true,
    data: {
      types: INCIDENT_TYPES.map(({ key, label, defaultSeverity, emergency, claimable, questions }) => ({
        key, label, defaultSeverity, emergency: Boolean(emergency), claimable: Boolean(claimable), questions
      })),
      severities: INCIDENT_SEVERITIES,
      sosGuidance: SOS_GUIDANCE
    }
  });
};

// Shipper, transporter, assigned driver or admin may tie a report to a shipment
async function canReportOnShipment(shipment, user) {
  return ownsShipment(shipment, user.id, isPlatformAdministrator(user)) || await canOperateShipment(shipment, user);
}

function isBookingParty(booking, user) {
  if (isPlatformAdministrator(user)) return true;
  const userId = idOf(user._id || user.id);
  return [booking?.user, booking?.shipper, booking?.transporter].filter(Boolean).some(party => idOf(party) === userId);
}

exports.reportIncident = async (req, res) => {
  try {
    const { errors, value } = normalizeIncidentInput(req.body);
    if (errors.length) {
      return res.status(400).json({ success: false, message: errors.join('; '), errors });
    }
    const incidentType = getIncidentType(value.incidentType);

    // Optional trip link: a shipment, or a booking (resolved to its shipment when there is one)
    let shipment = null;
    if (value.shipmentId) {
      shipment = await Shipment.findById(value.shipmentId);
      if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    } else if (value.bookingId) {
      shipment = await Shipment.findOne({ booking: value.bookingId });
    }
    const bookingId = shipment?.booking || value.bookingId;
    const booking = bookingId ? await Booking.findById(bookingId) : null;
    if (value.bookingId && !shipment && !booking) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    if (shipment && !(await canReportOnShipment(shipment, req.user))) {
      return res.status(403).json({ success: false, message: 'Not authorized for this shipment' });
    }
    if (!shipment && booking && !isBookingParty(booking, req.user)) {
      return res.status(403).json({ success: false, message: 'Not authorized for this booking' });
    }

    const claimGuidance = claimGuidanceFor(value.incidentType, booking);
    const report = await SafetyReport.create({
      reporter: req.user.id,
      shipment: shipment?._id,
      booking: bookingId,
      vehicle: shipment?.vehicle || value.vehicleId,
      driver: shipment?.assignedDriver || value.driverId,
      type: 'incident',
      incidentType: value.incidentType,
      severity: value.severity,
      status: 'open',
      anonymous: value.anonymous,
      occurredAt: value.occurredAt,
      guidedAnswers: value.guidedAnswers,
      description: value.description,
      location: value.location,
      attachments: value.attachments,
      claimGuidance,
      history: [{ status: 'open', note: 'Reported', by: req.user.id, at: new Date() }]
    });
    const reportId = report._id.toString();
    const tripRef = shipment?.bookingReference || booking?.bookingReference;

    // Every incident opens a support case so it is tracked like any other ticket
    let ticket = null;
    try {
      ticket = await SupportTicket.create({
        requester: req.user.id,
        requesterRole: ticketRoleFor(req.user.userType),
        category: 'safety',
        subject: `Safety incident: ${incidentType.label}${tripRef ? ` (${tripRef})` : ''}`.slice(0, 140),
        message: [
          `${value.anonymous ? 'Anonymous ' : ''}incident report ${reportId}, severity ${value.severity}.`,
          value.description
        ].join('\n').slice(0, 4000),
        contact: value.anonymous ? {} : {
          name: req.user.fullName || req.user.name,
          email: req.user.email,
          phone: req.user.phone
        },
        booking: bookingId,
        source: value.source,
        priority: ticketPriorityFor(value.severity)
      });
      report.supportTicket = ticket._id;
      await SafetyReport.updateOne({ _id: report._id }, { $set: { supportTicket: ticket._id } });
    } catch (ticketError) {
      console.error('Incident support ticket error:', ticketError);
    }

    // A serious event after pickup pauses the trip (ops moves it on from 'incident')
    if (shipment && incidentType.disruptsTrip && TRIP_PAUSE_STATUSES.includes(shipment.status)) {
      shipment.status = 'incident';
      await shipment.save();
    }

    try {
      await notificationService.notifyRole('admin', 'safety_alert',
        `Safety incident: ${incidentType.label}`,
        `${value.severity.toUpperCase()}${tripRef ? ` on ${tripRef}` : ''}: ${value.description}`.slice(0, 300), {
          reportId,
          incidentType: value.incidentType,
          severity: value.severity,
          shipmentId: shipment?._id?.toString(),
          ticketId: ticket?._id?.toString(),
          anonymous: value.anonymous
        });
    } catch (notifyError) {
      console.error('Incident admin notification error:', notifyError);
    }

    await recordAudit({
      actor: req.user,
      action: 'safety.incident_reported',
      entityType: 'SafetyReport',
      entityId: report._id,
      after: {
        incidentType: value.incidentType,
        severity: value.severity,
        shipmentId: shipment?._id,
        anonymous: value.anonymous,
        supportTicket: ticket?.ticketReference
      },
      req
    });

    res.status(201).json({
      success: true,
      message: ticket
        ? `Incident reported. Support case ${ticket.ticketReference} is open and you will be notified when it is resolved.`
        : 'Incident reported. You will be notified when it is resolved.',
      data: presentReport(report, req.user),
      supportTicket: ticket ? { id: ticket._id, ticketReference: ticket.ticketReference, status: ticket.status } : null,
      claimGuidance,
      sosGuidance: incidentType.emergency ? SOS_GUIDANCE : undefined
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to report incident', error: error.message });
  }
};

// The reporter's own incident reports with status and Palmtrent's feedback
exports.getMyIncidents = async (req, res) => {
  try {
    const { status, page = 1, limit = 20 } = req.query;
    const query = { reporter: req.user.id, type: 'incident' };
    if (status && INCIDENT_STATUSES.includes(status)) query.status = status;
    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);

    const reports = await SafetyReport.find(query)
      .populate('shipment', 'bookingReference status')
      .populate('supportTicket', 'ticketReference status')
      .sort({ createdAt: -1 })
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum);
    const total = await SafetyReport.countDocuments(query);

    res.json({
      success: true,
      data: reports.map(report => presentReport(report, req.user)),
      pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch your incident reports', error: error.message });
  }
};

// One incident: admins, the reporter, or a party to the linked shipment (reporter hidden if anonymous)
exports.getIncident = async (req, res) => {
  try {
    const report = await SafetyReport.findById(req.params.id)
      .populate('reporter', 'fullName email phone userType')
      .populate('shipment', 'bookingReference status shipper transporter assignedDriver')
      .populate('supportTicket', 'ticketReference status priority')
      .populate('vehicle', 'registrationNumber');
    if (!report || report.type !== 'incident') {
      return res.status(404).json({ success: false, message: 'Incident report not found' });
    }

    const isReporter = idOf(report.reporter) === idOf(req.user.id);
    if (!isAdmin(req.user) && !isReporter) {
      const shipment = report.shipment;
      if (!shipment || !(await canReportOnShipment(shipment, req.user))) {
        return res.status(403).json({ success: false, message: 'Not authorized to view this report' });
      }
    }
    res.json({ success: true, data: presentReport(report, req.user) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch incident report', error: error.message });
  }
};

// Incidents on a shipment, for its shipper / transporter / driver; anonymous reporters stay hidden
exports.getShipmentIncidents = async (req, res) => {
  try {
    const shipment = await Shipment.findById(req.params.shipmentId);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    if (!(await canReportOnShipment(shipment, req.user))) {
      return res.status(403).json({ success: false, message: 'Not authorized for this shipment' });
    }

    const reports = await SafetyReport.find({ shipment: shipment._id, type: 'incident' })
      .populate('reporter', 'fullName userType')
      .sort({ createdAt: -1 })
      .limit(50);
    res.json({ success: true, data: reports.map(report => presentReport(report, req.user)) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch shipment incidents', error: error.message });
  }
};

// Admin incident queue with filters and headline counts
exports.adminGetIncidents = async (req, res) => {
  try {
    if (!isAdmin(req.user)) {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }
    const { status, severity, incidentType, anonymous, shipmentId, search, from, to, page = 1, limit = 25 } = req.query;
    const query = { type: 'incident' };
    if (status && status !== 'all') query.status = status;
    if (severity && severity !== 'all') query.severity = severity;
    if (incidentType && incidentType !== 'all') query.incidentType = incidentType;
    if (anonymous === 'true') query.anonymous = true;
    if (shipmentId) query.shipment = shipmentId;
    if (search) query.description = { $regex: String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 100), $options: 'i' };
    if (from || to) {
      query.createdAt = {};
      if (from) query.createdAt.$gte = new Date(from);
      if (to) query.createdAt.$lte = new Date(to);
    }
    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 25, 1), 100);

    const [reports, total, open, critical] = await Promise.all([
      SafetyReport.find(query)
        .populate('reporter', 'fullName email phone userType')
        .populate('shipment', 'bookingReference status origin destination')
        .populate('booking', 'bookingReference insurance')
        .populate('vehicle', 'registrationNumber')
        .populate('supportTicket', 'ticketReference status priority')
        .populate('resolution.resolvedBy', 'fullName')
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum),
      SafetyReport.countDocuments(query),
      SafetyReport.countDocuments({ type: 'incident', status: { $in: ['open', 'acknowledged'] } }),
      SafetyReport.countDocuments({ type: 'incident', severity: 'critical', status: { $in: ['open', 'acknowledged'] } })
    ]);

    res.json({
      success: true,
      data: reports,
      summary: { open, critical },
      pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch incident reports', error: error.message });
  }
};

// Fatigue / speed reports may only be tied to a shipment the caller operates,
// otherwise anyone could file reports against another carrier's trip.
async function assertOperatedShipment(shipmentId, user) {
  if (!shipmentId) return null;
  const shipment = await Shipment.findById(shipmentId);
  if (!shipment) {
    const error = new Error('Shipment not found');
    error.statusCode = 404;
    throw error;
  }
  if (!(await canOperateShipment(shipment, user))) {
    const error = new Error('Not authorized for this shipment');
    error.statusCode = 403;
    throw error;
  }
  return shipment;
}

exports.reportFatigue = async (req, res) => {
  try {
    const { shipmentId, hoursDriving, lastRestAt, location } = req.body;
    try {
      await assertOperatedShipment(shipmentId, req.user);
    } catch (accessError) {
      return res.status(accessError.statusCode || 400).json({ success: false, message: accessError.message });
    }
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
    try {
      await assertOperatedShipment(shipmentId, req.user);
    } catch (accessError) {
      return res.status(accessError.statusCode || 400).json({ success: false, message: accessError.message });
    }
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
    const { status, type, incidentType, severity } = req.query;
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const admin = isAdmin(req.user);
    const query = admin ? {} : { reporter: req.user.id };
    if (status) query.status = status;
    if (type) query.type = type;
    if (incidentType) query.incidentType = incidentType;
    if (severity) query.severity = severity;

    let finder = SafetyReport.find(query)
      .populate('shipment', 'bookingReference status')
      .populate('vehicle', 'registrationNumber');
    if (admin) finder = finder.populate('reporter', 'fullName email phone userType');
    const reports = await finder
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);
    const total = await SafetyReport.countDocuments(query);

    res.json({ success: true, data: reports.map(report => presentReport(report, req.user)), pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch safety reports', error: error.message });
  }
};

// Admin review: acknowledge / resolve / dismiss with notes. `notes` go back to the reporter as
// feedback; `internalNotes` stay with Palmtrent. The reporter is told about every status change.
exports.resolveSafetyReport = async (req, res) => {
  try {
    if (!isPlatformAdministrator(req.user)) {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }
    const status = req.body.status || 'resolved';
    if (!INCIDENT_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: `status must be one of: ${INCIDENT_STATUSES.join(', ')}` });
    }
    const notes = typeof req.body.notes === 'string' ? req.body.notes.trim().slice(0, 2000) : undefined;
    const internalNotes = typeof req.body.internalNotes === 'string' ? req.body.internalNotes.trim().slice(0, 2000) : undefined;
    const closing = ['resolved', 'dismissed'].includes(status);

    const update = {
      $set: { status },
      $push: { history: { status, note: notes, by: req.user.id, at: new Date() } }
    };
    if (notes !== undefined) update.$set['resolution.notes'] = notes;
    if (internalNotes !== undefined) update.$set['resolution.internalNotes'] = internalNotes;
    if (closing) {
      update.$set['resolution.resolvedBy'] = req.user.id;
      update.$set['resolution.resolvedAt'] = new Date();
    }
    const report = await SafetyReport.findByIdAndUpdate(req.params.id, update, { new: true });

    if (!report) return res.status(404).json({ success: false, message: 'Safety report not found' });

    // Keep the linked support case in step
    if (report.supportTicket) {
      try {
        const ticketUpdate = closing
          ? { status: 'resolved', resolvedAt: new Date() }
          : { status: status === 'acknowledged' ? 'pending' : 'open' };
        await SupportTicket.findByIdAndUpdate(report.supportTicket, ticketUpdate);
      } catch (ticketError) {
        console.error('Safety report ticket sync error:', ticketError);
      }
    }

    // Feedback to the reporter (pre-trip checklists are the driver's own sign-off, not a report)
    if (report.reporter && report.type !== 'pre_trip_checklist') {
      try {
        const label = getIncidentType(report.incidentType)?.label;
        await notificationService.notify(report.reporter, 'safety_alert',
          label ? `Incident report ${status}: ${label}` : `Safety report ${status}`,
          statusMessage(status, notes), {
            reportId: report._id.toString(),
            status,
            screen: 'MySafetyReports'
          });
      } catch (notifyError) {
        console.error('Safety report reporter notification error:', notifyError);
      }
    }

    await recordAudit({
      actor: req.user,
      action: 'safety.report_reviewed',
      entityType: 'SafetyReport',
      entityId: report._id,
      after: { status, hasNotes: Boolean(notes) },
      req
    });

    res.json({ success: true, message: 'Safety report updated', data: report });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to update safety report', error: error.message });
  }
};
