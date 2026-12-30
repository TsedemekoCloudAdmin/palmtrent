jest.mock('../models/CourierShipment', () => ({ findById: jest.fn(), findOne: jest.fn(), find: jest.fn() }));
jest.mock('../models/Booking', () => ({ create: jest.fn(), findOne: jest.fn(), findById: jest.fn() }));
jest.mock('../models/Escrow', () => ({ create: jest.fn() }));
jest.mock('../models/Payment', () => ({ create: jest.fn() }));
jest.mock('../models/PricingConfig', () => ({ findOne: jest.fn() }));
jest.mock('../models/Depot', () => ({ findById: jest.fn(id => Promise.resolve({ _id: id, name: 'Depot', city: 'Harare' })) }));
jest.mock('../models/User', () => ({ findOne: jest.fn() }));
jest.mock('../services/notificationService', () => ({
  notify: jest.fn().mockResolvedValue(undefined),
  notifyRole: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../utils/sendSMS', () => ({ sendSMS: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/matchingService', () => ({ findAndNotifyTransporters: jest.fn().mockResolvedValue({}) }));

const CourierShipment = require('../models/CourierShipment');
const Booking = require('../models/Booking');
const User = require('../models/User');
const PricingConfig = require('../models/PricingConfig');
const { sendSMS } = require('../utils/sendSMS');
const courierService = require('../services/courierService');
const courierController = require('../controllers/courierController');

const ORIGIN_DEPOT = '64b000000000000000000001';
const DEST_DEPOT = '64b000000000000000000002';
const clerk = { id: 'clerk-1', _id: 'clerk-1', userType: 'clerk', depot: ORIGIN_DEPOT };

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn(), headersSent: false };
}

function parcel(overrides = {}) {
  return {
    _id: 'parcel-1',
    reference: 'CR-ABC',
    status: 'created',
    deliveryPreference: 'collection',
    sender: { name: 'Sam', phone: '+263771111111', user: 'sender-1' },
    recipient: { name: 'Rita', phone: '+263772222222' },
    alternateContacts: [],
    pricing: { amount: 20, currency: 'USD', paymentStatus: 'paid', amountPaid: 20, payments: [] },
    statusHistory: [],
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  PricingConfig.findOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(null) }) });
});

describe('phone numbers', () => {
  test('local formats are normalised to E.164', () => {
    expect(courierService.normalizePhone('0771 234 567')).toBe('+263771234567');
    expect(courierService.normalizePhone('263771234567')).toBe('+263771234567');
    expect(courierService.normalizePhone('+27 82 123 4567')).toBe('+27821234567');
  });

  test('one SMS per person even when their number is typed two ways', async () => {
    await courierService.notifyCourierParties(parcel({
      sender: { phone: '0771111111' },
      recipient: { phone: '+263771111111' },
      alternateContacts: [{ phone: '263 77 111 1111' }]
    }), 'Update', 'Hello');
    expect(sendSMS).toHaveBeenCalledTimes(1);
    expect(sendSMS).toHaveBeenCalledWith('+263771111111', expect.any(String));
  });

  test('the sender account is found from a locally typed number', async () => {
    const select = jest.fn().mockResolvedValue(null);
    User.findOne.mockReturnValue({ select });
    CourierShipment.create = jest.fn(async (doc) => ({ _id: 'p', save: jest.fn(), ...doc }));
    const res = response();
    await courierController.createShipment({
      user: clerk,
      body: {
        destinationDepot: DEST_DEPOT,
        sender: { name: 'Sam', phone: '0771111111' },
        recipient: { name: 'Rita', phone: '0772222222' },
        deliveryPreference: 'collection',
        items: [{ description: 'Box', quantity: 1, weight: 2 }],
        pricing: { amountReceived: 3 }
      }
    }, res);
    expect(User.findOne).toHaveBeenCalledWith({ phone: '+263771111111' });
    expect(CourierShipment.create.mock.calls[0][0].recipient.phone).toBe('+263772222222');
  });
});

describe('parcel validation', () => {
  test('a negative weight cannot shrink the charge', async () => {
    CourierShipment.create = jest.fn();
    const res = response();
    await courierController.createShipment({
      user: clerk,
      body: {
        destinationDepot: DEST_DEPOT,
        sender: { name: 'Sam', phone: '+263771111111' },
        recipient: { name: 'Rita', phone: '+263772222222' },
        deliveryPreference: 'collection',
        items: [{ description: 'Box', quantity: 1, weight: -40 }],
        pricing: { amountReceived: 3 }
      }
    }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(CourierShipment.create).not.toHaveBeenCalled();
  });
});

describe('cancelling a paid parcel', () => {
  test('records the refund that is owed', async () => {
    const shipment = parcel();
    CourierShipment.findById.mockResolvedValue(shipment);
    const res = response();

    await courierController.cancelShipment({ user: clerk, params: { id: 'parcel-1' }, body: { reason: 'Sender changed mind' } }, res);

    expect(shipment.status).toBe('cancelled');
    expect(shipment.pricing).toMatchObject({ refundStatus: 'due', refundAmount: 20 });
    expect(courierService.balanceDueOf(shipment)).toBe(0);
  });

  test('a pay-forward deposit refunded at the counter is recorded as paid out', async () => {
    const shipment = parcel({ pricing: { amount: 20, currency: 'USD', paymentOption: 'pay_forward', paymentStatus: 'deposit_paid', amountPaid: 10, payments: [] } });
    CourierShipment.findById.mockResolvedValue(shipment);
    const res = response();

    await courierController.cancelShipment({ user: clerk, params: { id: 'parcel-1' }, body: { refundIssued: true, refundMethod: 'cash' } }, res);

    expect(shipment.pricing).toMatchObject({ refundStatus: 'refunded', refundAmount: 10 });
    expect(shipment.pricing.payments).toEqual([expect.objectContaining({ kind: 'refund', amount: 10, method: 'cash' })]);
  });

  test('a refund due can be settled later', async () => {
    const shipment = parcel({ status: 'cancelled', pricing: { amount: 20, amountPaid: 20, paymentStatus: 'paid', refundStatus: 'due', refundAmount: 20, payments: [] } });
    CourierShipment.findById.mockResolvedValue(shipment);
    const res = response();
    await courierController.recordRefund({ user: clerk, params: { id: 'parcel-1' }, body: {} }, res);
    expect(shipment.pricing.refundStatus).toBe('refunded');

    const again = response();
    await courierController.recordRefund({ user: clerk, params: { id: 'parcel-1' }, body: {} }, again);
    expect(again.status).toHaveBeenCalledWith(409);
  });

  test('a parcel already with a last-mile transporter cannot be cancelled', async () => {
    const shipment = parcel({ status: 'awaiting_delivery', deliveryPreference: 'delivery', deliveryBooking: 'job-1' });
    CourierShipment.findById.mockResolvedValue(shipment);
    Booking.findById.mockReturnValue({ select: jest.fn().mockResolvedValue({ status: 'transporter_assigned', transporter: 't-1', save: jest.fn() }) });
    const res = response();

    await courierController.cancelShipment({ user: clerk, params: { id: 'parcel-1' }, body: {} }, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(shipment.status).toBe('awaiting_delivery');
  });

  test('an untaken delivery job is withdrawn with the parcel', async () => {
    const job = { status: 'finding_transporter', save: jest.fn() };
    const shipment = parcel({ status: 'awaiting_delivery', deliveryPreference: 'delivery', deliveryBooking: 'job-1' });
    CourierShipment.findById.mockResolvedValue(shipment);
    Booking.findById.mockReturnValue({ select: jest.fn().mockResolvedValue(job) });

    await courierController.cancelShipment({ user: clerk, params: { id: 'parcel-1' }, body: {} }, response());

    expect(job.status).toBe('cancelled');
    expect(job.save).toHaveBeenCalled();
    expect(shipment.status).toBe('cancelled');
  });
});

describe('extra SMS contacts', () => {
  const sender = { id: 'sender-1', _id: 'sender-1', userType: 'shipper' };

  test('are capped and de-duplicated', async () => {
    const shipment = parcel({ alternateContacts: [1, 2, 3, 4, 5].map(n => ({ phone: `+26377000000${n}` })) });
    CourierShipment.findById.mockResolvedValue(shipment);

    const full = response();
    await courierController.addContact({ user: sender, params: { id: 'parcel-1' }, body: { phone: '0779999999' } }, full);
    expect(full.status).toHaveBeenCalledWith(400);

    const repeat = response();
    await courierController.addContact({ user: sender, params: { id: 'parcel-1' }, body: { phone: '0771111111' } }, repeat);
    expect(repeat.json.mock.calls[0][0].message).toMatch(/already receives/);
    expect(sendSMS).not.toHaveBeenCalled();
  });

  test('need a valid number', async () => {
    CourierShipment.findById.mockResolvedValue(parcel());
    const res = response();
    await courierController.addContact({ user: sender, params: { id: 'parcel-1' }, body: { phone: 'call me' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('shipment lookups and printing', () => {
  test('an id that is neither a reference nor an ObjectId is a 404, not a 500', async () => {
    const res = response();
    await courierController.getShipment({ user: clerk, params: { id: 'not-an-id' } }, res);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(CourierShipment.findOne).not.toHaveBeenCalled();
  });

  test('the depot filter survives a search', async () => {
    const chain = { sort: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), populate: jest.fn().mockResolvedValue([]) };
    CourierShipment.find.mockReturnValue(chain);
    const admin = { id: 'admin-1', userType: 'admin', platformRole: 'admin' };
    await courierController.listShipments({ user: admin, query: { depot: DEST_DEPOT, search: '0771' } }, response());

    const query = CourierShipment.find.mock.calls[0][0];
    expect(query.$and).toHaveLength(2);
    expect(query.$and[0].$or).toEqual([{ originDepot: DEST_DEPOT }, { destinationDepot: DEST_DEPOT }]);
  });

  test('labels are only sent to raw-print ports on IP addresses', async () => {
    CourierShipment.findById.mockResolvedValue(parcel());
    for (const body of [
      { printerIp: 'internal-db.local' },
      { printerIp: '169.254.169.254', port: 9100 },
      { printerIp: '10.0.0.5', port: 6379 }
    ]) {
      const res = response();
      await courierController.printZpl({ user: clerk, params: { id: 'parcel-1' }, body }, res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
  });
});
