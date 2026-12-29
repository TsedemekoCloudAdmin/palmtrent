jest.mock('../models/Booking', () => ({ findById: jest.fn() }));
jest.mock('../models/InsurancePolicy', () => ({ findById: jest.fn(), findOne: jest.fn(), create: jest.fn(), find: jest.fn() }));
jest.mock('../models/InsuranceProvider', () => ({ findById: jest.fn() }));
jest.mock('../models/SafetyReport', () => ({ create: jest.fn() }));
jest.mock('../models/Shipment', () => ({ findById: jest.fn() }));
jest.mock('../models/SupportTicket', () => ({ create: jest.fn() }));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/monetizationService', () => ({ recordLedgerEntryOnce: jest.fn().mockResolvedValue({ _id: 'ledger-1' }) }));
jest.mock('../services/notificationService', () => ({ notify: jest.fn(), notifyRole: jest.fn() }));
jest.mock('../controllers/shipmentsController', () => ({ canOperateShipment: jest.fn() }));

const Booking = require('../models/Booking');
const InsurancePolicy = require('../models/InsurancePolicy');
const SafetyReport = require('../models/SafetyReport');
const Shipment = require('../models/Shipment');
const { canOperateShipment } = require('../controllers/shipmentsController');
const { issuePolicy, renewPolicy } = require('../controllers/insuranceController');
const { reportFatigue, reportSpeedAlert } = require('../controllers/safetyController');
const { presentReport } = require('../services/incidentReportService');

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function policyDoc(data) {
  return { ...data, _id: data._id || 'policy-new', save: jest.fn(), toObject() { return { ...data }; } };
}

beforeEach(() => {
  jest.clearAllMocks();
  InsurancePolicy.create.mockImplementation(async data => policyDoc(data));
});

describe('insurance policies', () => {
  test('a booking cannot get a second live policy (double premium and commission)', async () => {
    Booking.findById.mockResolvedValue({ _id: 'booking-1', user: 'shipper-1', shipper: 'shipper-1', cargoDetails: { value: 1000 }, insurance: {}, save: jest.fn() });
    InsurancePolicy.findOne.mockResolvedValue({ _id: 'policy-1', policyNumber: 'POL-1' });
    const res = response();

    await issuePolicy({ user: { id: 'shipper-1', userType: 'shipper' }, body: { bookingId: 'booking-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(InsurancePolicy.create).not.toHaveBeenCalled();
  });

  test('a booking with only a shipper (no user) can still be insured', async () => {
    Booking.findById.mockResolvedValue({ _id: 'booking-1', shipper: { toString: () => 'shipper-1' }, cargoDetails: { value: 1000 }, insurance: { premium: 20 }, save: jest.fn() });
    InsurancePolicy.findOne.mockResolvedValue(null);
    const res = response();

    await issuePolicy({ user: { id: 'shipper-1', userType: 'shipper' }, body: { bookingId: 'booking-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(InsurancePolicy.create.mock.calls[0][0].holder.toString()).toBe('shipper-1');
  });

  test('a policy holder cannot set their own renewal premium or an endless term', async () => {
    const current = policyDoc({ booking: 'booking-1', holder: { toString: () => 'shipper-1' }, premium: 200, status: 'issued' });
    InsurancePolicy.findById.mockResolvedValue(current);
    const res = response();

    await renewPolicy({ user: { id: 'shipper-1', userType: 'shipper' }, params: { id: 'policy-old' }, body: { premium: 0.01, days: 100000 } }, res);

    const created = InsurancePolicy.create.mock.calls[0][0];
    expect(created.premium).toBe(200);
    const termDays = (created.expiresAt - created.effectiveFrom) / (24 * 60 * 60 * 1000);
    expect(Math.round(termDays)).toBeLessThanOrEqual(366);
  });

  test('a policy that was already renewed cannot be renewed again', async () => {
    InsurancePolicy.findById.mockResolvedValue(policyDoc({ holder: { toString: () => 'shipper-1' }, status: 'renewed' }));
    const res = response();

    await renewPolicy({ user: { id: 'shipper-1', userType: 'shipper' }, params: { id: 'policy-old' }, body: {} }, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(InsurancePolicy.create).not.toHaveBeenCalled();
  });
});

describe('safety telemetry reports', () => {
  test('fatigue reports cannot be filed against a shipment the caller does not operate', async () => {
    Shipment.findById.mockResolvedValue({ _id: 'shipment-1' });
    canOperateShipment.mockResolvedValue(false);
    const res = response();

    await reportFatigue({ user: { id: 'other' }, body: { shipmentId: 'shipment-1', hoursDriving: 12 } }, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SafetyReport.create).not.toHaveBeenCalled();
  });

  test('speed alerts for an unknown shipment are rejected', async () => {
    Shipment.findById.mockResolvedValue(null);
    const res = response();

    await reportSpeedAlert({ user: { id: 'driver-1' }, body: { shipmentId: 'missing', speed: 140, speedLimit: 100 } }, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(SafetyReport.create).not.toHaveBeenCalled();
  });
});

describe('incident report views', () => {
  test('other trip parties see neither the evidence nor the reporter\'s contact details', () => {
    const report = {
      _id: 'report-1',
      reporter: { _id: 'shipper-1', fullName: 'Tariro Moyo', email: 't@example.com', phone: '+263771000001', userType: 'shipper' },
      anonymous: false,
      attachments: ['/api/v1/uploads/documents/photo-1.jpg'],
      supportTicket: 'ticket-1'
    };

    const view = presentReport(report, { id: 'transporter-1', userType: 'transporter' });

    expect(view.attachments).toBeUndefined();
    expect(view.supportTicket).toBeUndefined();
    expect(view.reporter).toEqual({ _id: 'shipper-1', fullName: 'Tariro Moyo', userType: 'shipper' });
  });

  test('the reporter keeps their own evidence', () => {
    const view = presentReport({ reporter: 'shipper-1', attachments: ['/a.jpg'] }, { id: 'shipper-1', userType: 'shipper' });
    expect(view.attachments).toEqual(['/a.jpg']);
  });
});
