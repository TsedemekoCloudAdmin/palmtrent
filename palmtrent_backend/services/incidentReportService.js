const { isPlatformAdministrator } = require('../utils/platformAccess');
// Incident reporting rules (Safety & Compliance 11.1 "Incident Reporting" and 11.5 "Safety Reporting").
// Pure helpers only: no model requires, so the SafetyReport model can import the type list.

// The in-app form's fixed list. The first seven come straight from the spec's incident form; the
// last three cover the conduct issues the spec asks people to report (reckless driving/speeding,
// fatigue, harassment/discrimination).
const INCIDENT_TYPES = [
  {
    key: 'accident',
    label: 'Accident (minor or major)',
    defaultSeverity: 'high',
    emergency: true,
    disruptsTrip: true,
    questions: ['Was anyone injured?', 'Were other vehicles or people involved?', 'Were the police called (case number)?']
  },
  {
    key: 'breakdown',
    label: 'Vehicle breakdown',
    defaultSeverity: 'medium',
    disruptsTrip: true,
    questions: ['What failed (engine, tyre, brakes, electrical...)?', 'Is the vehicle parked in a safe place?']
  },
  {
    key: 'theft_hijacking',
    label: 'Theft / hijacking (or attempt)',
    defaultSeverity: 'critical',
    emergency: true,
    disruptsTrip: true,
    claimable: true,
    questions: ['Is everyone safe now?', 'What was taken (cargo, vehicle, personal items)?', 'Has it been reported to the police (case number)?']
  },
  {
    key: 'police_stop',
    label: 'Police stop',
    defaultSeverity: 'low',
    questions: ['Why were you stopped?', 'Were you fined or asked for documents you did not have?']
  },
  {
    key: 'cargo_damage',
    label: 'Cargo damage',
    defaultSeverity: 'medium',
    claimable: true,
    questions: ['What is damaged and roughly how much of the load?', 'How did it happen (shifting, weather, accident, handling)?']
  },
  {
    key: 'health_emergency',
    label: 'Health emergency',
    defaultSeverity: 'critical',
    emergency: true,
    questions: ['Who is unwell and what are the symptoms?', 'Has medical help been called?']
  },
  {
    key: 'unsafe_driving',
    label: 'Unsafe or reckless driving / speeding',
    defaultSeverity: 'high',
    questions: ['What happened (speeding, dangerous overtaking, phone use, suspected DUI...)?', 'Is it still happening?']
  },
  {
    key: 'fatigue',
    label: 'Driver fatigue',
    defaultSeverity: 'medium',
    questions: ['How long has the driver been driving without a break?', 'Is there a safe place to rest nearby?']
  },
  {
    key: 'harassment',
    label: 'Harassment, threats or discrimination',
    defaultSeverity: 'high',
    questions: ['Who was involved (role only is fine)?', 'Is anyone in immediate danger?']
  },
  {
    key: 'other',
    label: 'Other',
    defaultSeverity: 'medium',
    questions: ['What happened?']
  }
];

const INCIDENT_TYPE_KEYS = INCIDENT_TYPES.map(item => item.key);
const INCIDENT_SEVERITIES = ['low', 'medium', 'high', 'critical'];
const INCIDENT_STATUSES = ['open', 'acknowledged', 'resolved', 'dismissed'];
// An incident only pauses a trip once the cargo is on board; flipping a pre-pickup shipment to
// 'incident' would let it skip the pre-trip checklist on the way back to 'in_transit'.
const TRIP_PAUSE_STATUSES = ['picked_up', 'in_transit', 'arrived_delivery'];
const MAX_ATTACHMENTS = 10;

const SOS_GUIDANCE = 'If anyone is in danger or injured, use the SOS button now. This form is for reporting, not emergency dispatch.';

function getIncidentType(key) {
  return INCIDENT_TYPES.find(item => item.key === key) || null;
}

function idOf(value) {
  if (!value) return '';
  return (value._id || value.id || value).toString();
}

function cleanText(value, max) {
  if (value === undefined || value === null) return '';
  return String(value).trim().slice(0, max);
}

function normalizeLocation(location) {
  if (!location || typeof location !== 'object') return undefined;
  let coordinates = null;
  if (Array.isArray(location.coordinates) && location.coordinates.length === 2) {
    coordinates = location.coordinates.map(Number);
  } else if (location.latitude !== undefined && location.longitude !== undefined) {
    coordinates = [Number(location.longitude), Number(location.latitude)];
  }
  const address = cleanText(location.address, 300) || undefined;
  if (coordinates && coordinates.every(Number.isFinite) &&
    Math.abs(coordinates[0]) <= 180 && Math.abs(coordinates[1]) <= 90) {
    return { type: 'Point', coordinates, address };
  }
  return address ? { type: 'Point', coordinates: [0, 0], address } : undefined;
}

function normalizeAttachments(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map(item => (typeof item === 'string' ? item : item?.url || item?.path || ''))
    .map(url => String(url).trim())
    .filter(url => url && (url.startsWith('/') || /^https?:\/\//i.test(url)))
    .slice(0, MAX_ATTACHMENTS);
}

// Validate and clean a POST /safety/incidents body
function normalizeIncidentInput(body = {}) {
  const errors = [];
  const typeKey = cleanText(body.incidentType, 40);
  const type = getIncidentType(typeKey);
  if (!type) errors.push(`incidentType must be one of: ${INCIDENT_TYPE_KEYS.join(', ')}`);

  const severity = body.severity ? cleanText(body.severity, 20) : (type?.defaultSeverity || 'medium');
  if (!INCIDENT_SEVERITIES.includes(severity)) errors.push(`severity must be one of: ${INCIDENT_SEVERITIES.join(', ')}`);

  const description = cleanText(body.description, 4000);
  if (!description) errors.push('Describe what happened');

  let occurredAt = body.occurredAt ? new Date(body.occurredAt) : new Date();
  if (Number.isNaN(occurredAt.getTime()) || occurredAt.getTime() > Date.now() + 5 * 60 * 1000) {
    occurredAt = new Date();
  }

  const guidedAnswers = Array.isArray(body.guidedAnswers)
    ? body.guidedAnswers
      .map(item => ({ question: cleanText(item?.question, 300), answer: cleanText(item?.answer, 1000) }))
      .filter(item => item.question && item.answer)
      .slice(0, 10)
    : [];

  return {
    errors,
    value: {
      incidentType: type?.key,
      severity,
      description,
      occurredAt,
      guidedAnswers,
      anonymous: body.anonymous === true || body.anonymous === 'true',
      location: normalizeLocation(body.location),
      attachments: normalizeAttachments(body.attachments || body.photos),
      shipmentId: body.shipmentId || undefined,
      bookingId: body.bookingId || undefined,
      vehicleId: body.vehicleId || undefined,
      driverId: body.driverId || undefined,
      source: ['mobile', 'web'].includes(body.source) ? body.source : 'mobile'
    }
  };
}

// SupportTicket.requesterRole only knows the main account types
function ticketRoleFor(userType) {
  if (['shipper', 'transporter', 'trailer_owner', 'corporate', 'admin'].includes(userType)) return userType;
  if (userType === 'rental_owner') return 'trailer_owner';
  if (userType === 'clerk') return 'admin';
  return 'transporter'; // drivers and roadside providers work on the carrier side
}

function ticketPriorityFor(severity) {
  return { low: 'low', medium: 'normal', high: 'high', critical: 'urgent' }[severity] || 'normal';
}

function bookingIsInsured(booking) {
  return Boolean(booking?.insurance?.required || booking?.insurance?.selected || booking?.insurance?.policyNumber);
}

// Cargo damage or theft on an insured booking: point the reporter at the claims flow (never auto-file)
function claimGuidanceFor(incidentType, booking) {
  const type = getIncidentType(incidentType);
  if (!type?.claimable || !booking) return { eligible: false };
  if (!bookingIsInsured(booking)) {
    return {
      eligible: false,
      booking: booking._id,
      message: 'This booking has no cargo insurance, so an insurance claim is not available. Palmtrent support will still review the incident.'
    };
  }
  return {
    eligible: true,
    booking: booking._id,
    message: `This booking${booking.bookingReference ? ` (${booking.bookingReference})` : ''} is insured. The shipper can file an insurance claim with File a claim on this screen or the booking's job details; these photos and any police case number should be attached.`
  };
}

function isAdmin(user) {
  return isPlatformAdministrator(user);
}

// What a viewer may see of a report. Admins see everything. The reporter sees their own report
// minus admin-only notes. Anyone else never learns who filed an anonymous report.
function presentReport(report, viewer) {
  if (!report) return report;
  const data = typeof report.toObject === 'function' ? report.toObject() : { ...report };
  if (isAdmin(viewer)) return data;

  const viewerId = idOf(viewer?._id || viewer?.id);
  const isReporter = viewerId && idOf(data.reporter) === viewerId;
  if (data.resolution) {
    const { internalNotes, resolvedBy, ...resolution } = data.resolution;
    data.resolution = resolution;
  }
  if (Array.isArray(data.history)) {
    data.history = data.history.map(({ by, ...entry }) => entry);
  }
  if (!isReporter && data.anonymous) {
    delete data.reporter;
    delete data.supportTicket;
    data.reporterHidden = true;
  }
  if (!isReporter) {
    // Evidence and the reporter's own answers stay between the reporter and Palmtrent
    delete data.guidedAnswers;
    delete data.claimGuidance;
    delete data.attachments;
    delete data.supportTicket;
    // A named reporter is shown by name and role only, never their contact details
    if (data.reporter && typeof data.reporter === 'object' && data.reporter.fullName !== undefined) {
      data.reporter = { _id: data.reporter._id, fullName: data.reporter.fullName, userType: data.reporter.userType };
    }
  }
  data.isMine = Boolean(isReporter);
  return data;
}

function statusMessage(status, notes) {
  const base = {
    acknowledged: 'Palmtrent safety is looking into your incident report.',
    resolved: 'Your incident report has been resolved.',
    dismissed: 'Your incident report was reviewed and closed.',
    open: 'Your incident report was reopened.'
  }[status] || 'Your incident report was updated.';
  return notes ? `${base} ${notes}`.slice(0, 500) : base;
}

module.exports = {
  INCIDENT_TYPES,
  INCIDENT_TYPE_KEYS,
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  TRIP_PAUSE_STATUSES,
  SOS_GUIDANCE,
  getIncidentType,
  normalizeIncidentInput,
  ticketRoleFor,
  ticketPriorityFor,
  bookingIsInsured,
  claimGuidanceFor,
  presentReport,
  statusMessage,
  isAdmin,
  idOf
};
