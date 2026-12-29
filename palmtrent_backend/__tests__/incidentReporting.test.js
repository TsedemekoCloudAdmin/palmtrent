jest.mock('../models/SafetyReport', () => ({
  create: jest.fn(),
  updateOne: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  countDocuments: jest.fn()
}));
jest.mock('../models/Shipment', () => ({
  findById: jest.fn(),
  findOne: jest.fn()
}));
jest.mock('../models/Booking', () => ({
  findById: jest.fn()
}));
jest.mock('../models/SupportTicket', () => ({
  create: jest.fn(),
  findByIdAndUpdate: jest.fn()
}));
jest.mock('../controllers/shipmentsController', () => ({
  canOperateShipment: jest.fn()
}));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/notificationService', () => ({
  notify: jest.fn(() => Promise.resolve()),
  notifyRole: jest.fn(() => Promise.resolve([]))
}));

const SafetyReport = require('../models/SafetyReport');
const Shipment = require('../models/Shipment');
const Booking = require('../models/Booking');
const SupportTicket = require('../models/SupportTicket');
const { canOperateShipment } = require('../controllers/shipmentsController');
const notificationService = require('../services/notificationService');
const {
  reportIncident,
  getShipmentIncidents,
  getIncident,
  getMyIncidents,
  resolveSafetyReport,
  getIncidentTypes
} = require('../controllers/safetyController');
const { INCIDENT_TYPE_KEYS, presentReport } = require('../services/incidentReportService');

function response() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn()
  };
}

// Mongoose query stand-in: chainable and awaitable
function query(result) {
  const chain = {};
  ['populate', 'sort', 'skip', 'limit', 'select'].forEach(method => {
    chain[method] = jest.fn(() => chain);
  });
  chain.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  return chain;
}

const shipper = { id: 'shipper-1', userType: 'shipper', fullName: 'Tariro Moyo', email: 't@example.com', phone: '+263771000001' };
const transporter = { id: 'transporter-1', userType: 'transporter', fullName: 'Fleet Co' };
const driver = { id: 'driver-user-1', userType: 'driver', fullName: 'Driver One' };
const outsider = { id: 'outsider-1', userType: 'shipper' };
const admin = { id: 'admin-1', userType: 'admin' };

function makeShipment(overrides = {}) {
  return {
    _id: 'shipment-1',
    booking: 'booking-1',
    bookingReference: 'PT-2026-0001',
    shipper: 'shipper-1',
    transporter: 'transporter-1',
    assignedDriver: 'driver-1',
    vehicle: 'vehicle-1',
    status: 'in_transit',
    save: jest.fn(),
    ...overrides
  };
}

function incidentBody(overrides = {}) {
  return {
    incidentType: 'accident',
    severity: 'high',
    description: 'Rear-ended at the Norton tollgate, minor damage',
    location: { latitude: -17.88, longitude: 30.7, address: 'Norton tollgate' },
    attachments: ['/api/v1/uploads/documents/photo-1.jpg', 'javascript:alert(1)'],
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  SafetyReport.create.mockImplementation(async (doc) => ({ _id: 'report-1', createdAt: new Date(), ...doc }));
  SupportTicket.create.mockImplementation(async (doc) => ({ _id: 'ticket-1', ticketReference: 'SUP-1', status: 'open', ...doc }));
  Booking.findById.mockResolvedValue({ _id: 'booking-1', bookingReference: 'PT-2026-0001', user: 'shipper-1', insurance: { required: false } });
  canOperateShipment.mockResolvedValue(false);
});

describe('incident types', () => {
  test('exposes the fixed list from the safety spec and the SOS hint', () => {
    const res = response();
    getIncidentTypes({}, res);
    const payload = res.json.mock.calls[0][0].data;
    expect(payload.types.map(t => t.key)).toEqual(INCIDENT_TYPE_KEYS);
    expect(INCIDENT_TYPE_KEYS).toEqual(expect.arrayContaining([
      'accident', 'breakdown', 'theft_hijacking', 'police_stop', 'cargo_damage', 'health_emergency', 'other'
    ]));
    expect(payload.sosGuidance).toMatch(/SOS/);
  });
});

describe('reportIncident', () => {
  test('creates the report, opens a linked safety support ticket and alerts admins', async () => {
    const shipment = makeShipment();
    Shipment.findById.mockResolvedValue(shipment);
    const res = response();

    await reportIncident({ user: shipper, body: incidentBody({ shipmentId: 'shipment-1' }) }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(SafetyReport.create).toHaveBeenCalledWith(expect.objectContaining({
      reporter: 'shipper-1',
      type: 'incident',
      incidentType: 'accident',
      severity: 'high',
      shipment: 'shipment-1',
      booking: 'booking-1',
      anonymous: false,
      location: { type: 'Point', coordinates: [30.7, -17.88], address: 'Norton tollgate' },
      attachments: ['/api/v1/uploads/documents/photo-1.jpg']
    }));
    expect(SupportTicket.create).toHaveBeenCalledWith(expect.objectContaining({
      requester: 'shipper-1',
      requesterRole: 'shipper',
      category: 'safety',
      priority: 'high',
      booking: 'booking-1'
    }));
    expect(SafetyReport.updateOne).toHaveBeenCalledWith({ _id: 'report-1' }, { $set: { supportTicket: 'ticket-1' } });
    expect(notificationService.notifyRole).toHaveBeenCalledWith(
      'admin', 'safety_alert', expect.stringContaining('Accident'), expect.any(String),
      expect.objectContaining({ reportId: 'report-1', ticketId: 'ticket-1', severity: 'high' })
    );
    // An accident after pickup pauses the trip
    expect(shipment.status).toBe('incident');
    const payload = res.json.mock.calls[0][0];
    expect(payload.supportTicket.ticketReference).toBe('SUP-1');
    expect(payload.sosGuidance).toMatch(/SOS/);
  });

  test('does not pause a trip that has not been picked up (pre-trip checklist stays in force)', async () => {
    const shipment = makeShipment({ status: 'en_route_pickup' });
    Shipment.findById.mockResolvedValue(shipment);
    canOperateShipment.mockResolvedValue(true);

    await reportIncident({ user: driver, body: incidentBody({ shipmentId: 'shipment-1' }) }, response());

    expect(shipment.status).toBe('en_route_pickup');
    expect(shipment.save).not.toHaveBeenCalled();
    expect(SupportTicket.create).toHaveBeenCalledWith(expect.objectContaining({ requesterRole: 'transporter' }));
  });

  test('rejects an unknown type and a missing description', async () => {
    const res = response();
    await reportIncident({ user: shipper, body: { incidentType: 'aliens', description: '' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(SafetyReport.create).not.toHaveBeenCalled();
  });

  test('works without a trip link', async () => {
    const res = response();
    await reportIncident({ user: outsider, body: incidentBody({ incidentType: 'harassment' }) }, res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(Shipment.findById).not.toHaveBeenCalled();
    expect(SupportTicket.create).toHaveBeenCalled();
  });

  test('anonymous report keeps the reporter for admins and drops contact details from the ticket', async () => {
    const shipment = makeShipment();
    Shipment.findById.mockResolvedValue(shipment);
    const res = response();

    await reportIncident({ user: shipper, body: incidentBody({ shipmentId: 'shipment-1', incidentType: 'unsafe_driving', anonymous: true }) }, res);

    expect(SafetyReport.create).toHaveBeenCalledWith(expect.objectContaining({ reporter: 'shipper-1', anonymous: true }));
    expect(SupportTicket.create.mock.calls[0][0].contact).toEqual({});
    // Unsafe driving is not trip-stopping on its own
    expect(shipment.status).toBe('in_transit');
    // The reporter's own response still shows it as theirs
    expect(res.json.mock.calls[0][0].data.isMine).toBe(true);
  });

  test('cargo damage on an insured booking tells the reporter how to file a claim without filing one', async () => {
    Shipment.findById.mockResolvedValue(makeShipment());
    Booking.findById.mockResolvedValue({ _id: 'booking-1', bookingReference: 'PT-2026-0001', user: 'shipper-1', insurance: { required: true } });
    const res = response();

    await reportIncident({ user: shipper, body: incidentBody({ shipmentId: 'shipment-1', incidentType: 'cargo_damage' }) }, res);

    const payload = res.json.mock.calls[0][0];
    expect(payload.claimGuidance).toEqual(expect.objectContaining({ eligible: true, booking: 'booking-1' }));
    expect(payload.claimGuidance.message).toMatch(/claim/i);
  });
});

describe('authorization for shipment-linked reports', () => {
  test('a user unrelated to the shipment cannot report on it', async () => {
    Shipment.findById.mockResolvedValue(makeShipment());
    const res = response();

    await reportIncident({ user: outsider, body: incidentBody({ shipmentId: 'shipment-1' }) }, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SafetyReport.create).not.toHaveBeenCalled();
    expect(SupportTicket.create).not.toHaveBeenCalled();
  });

  test('the assigned driver (via canOperateShipment) can report', async () => {
    Shipment.findById.mockResolvedValue(makeShipment());
    canOperateShipment.mockResolvedValue(true);
    const res = response();

    await reportIncident({ user: driver, body: incidentBody({ shipmentId: 'shipment-1', incidentType: 'breakdown' }) }, res);

    expect(canOperateShipment).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('a booking link without a shipment requires being a booking party', async () => {
    Shipment.findOne.mockResolvedValue(null);
    Booking.findById.mockResolvedValue({ _id: 'booking-9', user: 'someone-else' });
    const res = response();

    await reportIncident({ user: outsider, body: incidentBody({ bookingId: 'booking-9' }) }, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('unknown shipment is a 404', async () => {
    Shipment.findById.mockResolvedValue(null);
    const res = response();
    await reportIncident({ user: shipper, body: incidentBody({ shipmentId: 'missing' }) }, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('anonymity in non-admin views', () => {
  const anonymousReport = {
    _id: 'report-1',
    type: 'incident',
    incidentType: 'unsafe_driving',
    anonymous: true,
    reporter: { _id: 'shipper-1', fullName: 'Tariro Moyo' },
    supportTicket: 'ticket-1',
    guidedAnswers: [{ question: 'Q', answer: 'A' }],
    resolution: { notes: 'Driver coached', internalNotes: 'Second report this month', resolvedBy: 'admin-1' }
  };

  test('the reported transporter sees the incident on their shipment but not who filed it', async () => {
    Shipment.findById.mockResolvedValue(makeShipment());
    SafetyReport.find.mockReturnValue(query([anonymousReport]));
    const res = response();

    await getShipmentIncidents({ user: transporter, params: { shipmentId: 'shipment-1' } }, res);

    const [report] = res.json.mock.calls[0][0].data;
    expect(report.reporter).toBeUndefined();
    expect(report.reporterHidden).toBe(true);
    expect(report.supportTicket).toBeUndefined();
    expect(report.guidedAnswers).toBeUndefined();
    expect(report.resolution).toEqual({ notes: 'Driver coached' });
  });

  test('outsiders cannot list a shipment\'s incidents', async () => {
    Shipment.findById.mockResolvedValue(makeShipment());
    const res = response();
    await getShipmentIncidents({ user: outsider, params: { shipmentId: 'shipment-1' } }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(SafetyReport.find).not.toHaveBeenCalled();
  });

  test('admins see the anonymous reporter', async () => {
    SafetyReport.findById.mockReturnValue(query({ ...anonymousReport, shipment: makeShipment() }));
    const res = response();
    await getIncident({ user: admin, params: { id: 'report-1' } }, res);
    const report = res.json.mock.calls[0][0].data;
    expect(report.reporter).toEqual({ _id: 'shipper-1', fullName: 'Tariro Moyo' });
    expect(report.resolution.internalNotes).toBe('Second report this month');
  });

  test('the reporter still sees their own anonymous report, minus admin notes', () => {
    const view = presentReport(anonymousReport, shipper);
    expect(view.isMine).toBe(true);
    expect(view.reporter).toBeDefined();
    expect(view.resolution.internalNotes).toBeUndefined();
  });

  test('getIncident refuses users outside the shipment', async () => {
    SafetyReport.findById.mockReturnValue(query({ ...anonymousReport, shipment: makeShipment() }));
    const res = response();
    await getIncident({ user: outsider, params: { id: 'report-1' } }, res);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('my incidents only queries the caller\'s own reports', async () => {
    SafetyReport.find.mockReturnValue(query([]));
    SafetyReport.countDocuments.mockResolvedValue(0);
    const res = response();
    await getMyIncidents({ user: shipper, query: {} }, res);
    expect(SafetyReport.find).toHaveBeenCalledWith({ reporter: 'shipper-1', type: 'incident' });
  });
});

describe('resolveSafetyReport', () => {
  test('admin resolution stores notes, closes the ticket and notifies the reporter', async () => {
    SafetyReport.findByIdAndUpdate.mockResolvedValue({
      _id: 'report-1',
      type: 'incident',
      incidentType: 'accident',
      reporter: 'shipper-1',
      supportTicket: 'ticket-1',
      status: 'resolved'
    });
    const res = response();

    await resolveSafetyReport({
      user: admin,
      params: { id: 'report-1' },
      body: { status: 'resolved', notes: 'Insurer contacted, driver safe', internalNotes: 'Check dashcam' }
    }, res);

    const update = SafetyReport.findByIdAndUpdate.mock.calls[0][1];
    expect(update.$set).toEqual(expect.objectContaining({
      status: 'resolved',
      'resolution.notes': 'Insurer contacted, driver safe',
      'resolution.internalNotes': 'Check dashcam',
      'resolution.resolvedBy': 'admin-1'
    }));
    expect(SupportTicket.findByIdAndUpdate).toHaveBeenCalledWith('ticket-1', expect.objectContaining({ status: 'resolved' }));
    expect(notificationService.notify).toHaveBeenCalledWith(
      'shipper-1', 'safety_alert', expect.stringContaining('resolved'),
      expect.stringContaining('Insurer contacted, driver safe'),
      expect.objectContaining({ reportId: 'report-1', status: 'resolved' })
    );
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('non-admins cannot resolve', async () => {
    const res = response();
    await resolveSafetyReport({ user: shipper, params: { id: 'report-1' }, body: {} }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(SafetyReport.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('rejects an unknown status', async () => {
    const res = response();
    await resolveSafetyReport({ user: admin, params: { id: 'report-1' }, body: { status: 'closed_forever' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });
});
