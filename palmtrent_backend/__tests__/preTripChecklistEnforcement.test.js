jest.mock('../models/Shipment', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn()
}));
jest.mock('../models/Booking', () => ({
  findById: jest.fn(),
  findOneAndUpdate: jest.fn()
}));
jest.mock('../models/Vehicle', () => ({
  find: jest.fn(),
  findById: jest.fn()
}));
jest.mock('../models/Driver', () => ({
  findById: jest.fn()
}));
jest.mock('../models/SafetyReport', () => ({
  create: jest.fn(),
  findOne: jest.fn()
}));
jest.mock('../models/Escrow', () => ({}));
jest.mock('../models/User', () => ({}));
jest.mock('../models/Rental', () => ({ find: jest.fn() }));

jest.mock('../services/escrowService', () => ({}));
jest.mock('../services/notificationService', () => ({
  notify: jest.fn(),
  notifyRole: jest.fn()
}));
jest.mock('../controllers/whatsappController', () => ({}));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/tractorTrailerMatchingService', () => ({}));
jest.mock('../services/monetizationService', () => ({}));
jest.mock('../services/shipmentEvidenceService', () => ({
  validateShipmentEvidence: jest.fn(() => ({ valid: true, photos: ['/p1.jpg'], signature: '/sig.jpg' }))
}));
jest.mock('../services/podService', () => ({}));
jest.mock('../services/matchingService', () => ({
  bookingBelongsToUser: jest.fn(() => false)
}));
jest.mock('../services/uploadFinalizationService', () => ({}));
jest.mock('../services/jobClaimService', () => ({
  claimBookingForTransporter: jest.fn()
}));
jest.mock('../services/cashCommissionService', () => ({
  isCashCollectionBooking: jest.fn(() => false),
  broadcastablePaymentQuery: jest.fn(),
  recordCommissionOwed: jest.fn()
}));
// Real compliance rules; only the account/subscription eligibility lookup is stubbed
jest.mock('../services/flowControlService', () => ({
  ...jest.requireActual('../services/flowControlService'),
  assertTransporterEligible: jest.fn()
}));

const Shipment = require('../models/Shipment');
const Booking = require('../models/Booking');
const Vehicle = require('../models/Vehicle');
const SafetyReport = require('../models/SafetyReport');
const notificationService = require('../services/notificationService');
const { claimBookingForTransporter } = require('../services/jobClaimService');
const { assertTransporterEligible, PRE_TRIP_CHECKLIST_ITEMS, evaluatePreTripChecklist } = require('../services/flowControlService');
const { acceptJob, confirmPickup } = require('../controllers/transporterController');
const { submitPreTripChecklist } = require('../controllers/safetyController');

const nextYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

function response() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn()
  };
}

function allPassing(overrides = {}) {
  return PRE_TRIP_CHECKLIST_ITEMS.map(item => ({ key: item.key, passed: overrides[item.key] ?? true }));
}

function latestReport(report) {
  SafetyReport.findOne.mockReturnValue({ sort: jest.fn().mockResolvedValue(report) });
}

function selectChain(value) {
  return { select: jest.fn().mockResolvedValue(value) };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('pre-trip checklist grading', () => {
  test('every item must be answered; optional items may be N/A', () => {
    const answers = allPassing().filter(item => item.key !== 'gps_working');
    answers.find(item => item.key === 'tarpaulin').notApplicable = true;
    delete answers.find(item => item.key === 'tarpaulin').passed;

    const result = evaluatePreTripChecklist(answers);
    expect(result.missing).toEqual(['GPS working']);
    expect(result.passed).toBe(false);
  });

  test('critical failures block, advisory failures do not', () => {
    expect(evaluatePreTripChecklist(allPassing({ washer_fluid: false }))).toEqual(expect.objectContaining({
      passed: true,
      advisoryFailures: ['Windscreen washer fluid OK'],
      criticalFailures: []
    }));
    expect(evaluatePreTripChecklist(allPassing({ brake_pedal: false }))).toEqual(expect.objectContaining({
      passed: false,
      criticalFailures: ['Brake pedal firm (not spongy)']
    }));
  });
});

describe('safetyController.submitPreTripChecklist', () => {
  const shipment = {
    _id: 'shipment-1',
    bookingReference: 'PT-1',
    transporter: 'transporter-1',
    vehicle: 'vehicle-1',
    status: 'assigned'
  };

  test('rejects an incomplete checklist without recording it', async () => {
    Shipment.findById.mockResolvedValue(shipment);
    const res = response();

    await submitPreTripChecklist({
      user: { id: 'transporter-1', userType: 'transporter' },
      body: { shipmentId: 'shipment-1', checklist: allPassing().slice(1) }
    }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(SafetyReport.create).not.toHaveBeenCalled();
  });

  test('records a failed critical item as a blocking report and alerts ops', async () => {
    Shipment.findById.mockResolvedValue(shipment);
    SafetyReport.create.mockImplementation(async doc => ({ _id: 'report-1', ...doc }));
    const res = response();

    await submitPreTripChecklist({
      user: { id: 'transporter-1', userType: 'transporter' },
      body: { shipmentId: 'shipment-1', checklist: allPassing({ hand_brake: false }) }
    }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(SafetyReport.create).toHaveBeenCalledWith(expect.objectContaining({
      vehicle: 'vehicle-1',
      status: 'open',
      severity: 'high',
      preTrip: expect.objectContaining({ passed: false, criticalFailures: ['Hand brake working'] })
    }));
    expect(notificationService.notifyRole).toHaveBeenCalledWith('admin', 'system_message', 'Pre-trip check failed', expect.any(String), expect.any(Object));
  });

  test('only the assigned transporter can submit', async () => {
    Shipment.findById.mockResolvedValue(shipment);
    const res = response();

    await submitPreTripChecklist({
      user: { id: 'shipper-1', userType: 'shipper' },
      body: { shipmentId: 'shipment-1', checklist: allPassing() }
    }, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('transporterController.confirmPickup', () => {
  function shipmentForPickup() {
    return {
      _id: 'shipment-1',
      bookingReference: 'PT-1',
      transporter: 'transporter-1',
      vehicle: 'vehicle-1',
      status: 'en_route_pickup',
      save: jest.fn().mockResolvedValue(undefined)
    };
  }

  const request = { params: { shipmentId: 'shipment-1' }, body: {}, user: { id: 'transporter-1' } };

  test('is blocked until a pre-trip checklist is submitted', async () => {
    const shipment = shipmentForPickup();
    Shipment.findById.mockResolvedValue(shipment);
    latestReport(null);
    const res = response();

    await confirmPickup(request, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'PRE_TRIP_CHECKLIST_REQUIRED' }));
    expect(shipment.save).not.toHaveBeenCalled();
  });

  test('is blocked when the latest checklist failed a critical item', async () => {
    const shipment = shipmentForPickup();
    Shipment.findById.mockResolvedValue(shipment);
    latestReport({ vehicle: 'vehicle-1', createdAt: new Date(), preTrip: { passed: false, criticalFailures: ['Brake lights working'] } });
    const res = response();

    await confirmPickup(request, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].message).toContain('Brake lights working');
    expect(shipment.save).not.toHaveBeenCalled();
  });

  test('is blocked when the checklist is stale', async () => {
    Shipment.findById.mockResolvedValue(shipmentForPickup());
    latestReport({ vehicle: 'vehicle-1', createdAt: new Date(Date.now() - 30 * 60 * 60 * 1000), preTrip: { passed: true } });
    const res = response();

    await confirmPickup(request, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('proceeds once a recent passing checklist exists', async () => {
    const shipment = shipmentForPickup();
    Shipment.findById.mockResolvedValue(shipment);
    latestReport({ vehicle: 'vehicle-1', createdAt: new Date(), preTrip: { passed: true, criticalFailures: [] } });
    Booking.findOneAndUpdate.mockResolvedValue(null);
    Booking.findById.mockReturnValue({ select: jest.fn().mockResolvedValue({ crossBorder: { enabled: false } }) });
    const res = response();

    await confirmPickup(request, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(shipment.status).toBe('picked_up');
  });

  test('someone who does not operate the shipment cannot confirm pickup', async () => {
    Shipment.findById.mockResolvedValue(shipmentForPickup());
    const res = response();

    await confirmPickup({ ...request, user: { id: 'transporter-2', userType: 'transporter' } }, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('transporterController.acceptJob vehicle requirement', () => {
  const booking = {
    _id: 'booking-1',
    bookingReference: 'PT-1',
    status: 'finding_transporter',
    paymentStatus: 'confirmed'
  };

  function acceptRequest(body = {}) {
    return { params: { jobId: 'booking-1' }, body, user: { id: 'transporter-1' } };
  }

  beforeEach(() => {
    Booking.findById.mockResolvedValue(booking);
  });

  test('refuses when no vehicle is selected and none is compliant', async () => {
    assertTransporterEligible.mockResolvedValue({ verification: { driverLicense: { classes: ['2'] } } });
    Vehicle.find.mockResolvedValue([{
      _id: 'vehicle-1',
      registrationNumber: 'ABC1234',
      status: 'available',
      verification: { status: 'pending' },
      insurance: { expiryDate: nextYear }
    }]);
    Shipment.find.mockReturnValue(selectChain([]));
    const res = response();

    await acceptJob(acceptRequest(), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].message).toContain('ABC1234: Vehicle verification is not approved');
    expect(claimBookingForTransporter).not.toHaveBeenCalled();
  });

  test('refuses when the transporter has no vehicle at all', async () => {
    assertTransporterEligible.mockResolvedValue({});
    Vehicle.find.mockResolvedValue([]);
    const res = response();

    await acceptJob(acceptRequest(), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(claimBookingForTransporter).not.toHaveBeenCalled();
  });

  test('refuses a truck when the driver only holds a light-vehicle licence', async () => {
    assertTransporterEligible.mockResolvedValue({ verification: { driverLicense: { classes: ['4'] } } });
    Vehicle.find.mockResolvedValue([{
      _id: 'vehicle-1',
      registrationNumber: 'TRK001',
      category: 'truck',
      status: 'available',
      verification: { status: 'approved' },
      insurance: { expiryDate: nextYear }
    }]);
    Shipment.find.mockReturnValue(selectChain([]));
    const res = response();

    await acceptJob(acceptRequest(), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].message).toContain('Class 2 or higher');
    expect(claimBookingForTransporter).not.toHaveBeenCalled();
  });
});
