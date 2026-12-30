// Rules switched or sized from the admin panel: cross-border uploads before
// pickup, clerks limited to their depot, and corporate team seats.
jest.mock('../services/pricingService', () => ({ getActivePricingConfig: jest.fn() }));
jest.mock('../models/Subscription', () => ({ find: jest.fn(), updateOne: jest.fn() }));
jest.mock('../models/CourierShipment', () => ({ findById: jest.fn(), find: jest.fn() }));
jest.mock('../models/Depot', () => ({ findById: jest.fn(id => Promise.resolve({ _id: id, name: 'Depot', city: 'Harare' })), find: jest.fn() }));
jest.mock('../models/Booking', () => ({ findById: jest.fn() }));
jest.mock('../models/PricingConfig', () => ({ findOne: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve(null) }) })) }));
jest.mock('../models/User', () => ({ findOne: jest.fn() }));
jest.mock('../services/notificationService', () => ({ notify: jest.fn(), notifyRole: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../utils/sendSMS', () => ({ sendSMS: jest.fn().mockResolvedValue(undefined) }));

const pricingService = require('../services/pricingService');
const Subscription = require('../models/Subscription');
const CourierShipment = require('../models/CourierShipment');
const { assertCrossBorderDocumentsReady } = require('../services/crossBorderComplianceService');
const { assertSeatAvailable, getSeatUsage } = require('../services/corporateSeatService');
const courierController = require('../controllers/courierController');

const HARARE = '64b000000000000000000001';
const BULAWAYO = '64b000000000000000000002';
const MUTARE = '64b000000000000000000003';

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn(), headersSent: false };
}

function settings(values) {
  pricingService.getActivePricingConfig.mockResolvedValue(values);
}

beforeEach(() => {
  jest.clearAllMocks();
  settings({});
});

describe('cross-border documents before pickup', () => {
  const booking = (documents = []) => ({
    crossBorder: {
      enabled: true,
      requiredDocumentList: [
        { key: 'commercialInvoice', name: 'Commercial invoice', required: true },
        { key: 'packingList', name: 'Packing list', required: true }
      ],
      documents
    }
  });

  test('paper copies are allowed while the setting is off', async () => {
    settings({ crossBorder: { requireDocumentsBeforePickup: false } });
    await expect(assertCrossBorderDocumentsReady(booking())).resolves.toBeUndefined();
  });

  test('missing uploads block pickup when the setting is on', async () => {
    settings({ crossBorder: { requireDocumentsBeforePickup: true } });
    const pending = assertCrossBorderDocumentsReady(booking([{ type: 'commercialInvoice', status: 'uploaded' }]));
    await expect(pending).rejects.toMatchObject({ statusCode: 403, code: 'CROSS_BORDER_DOCUMENTS_REQUIRED' });
    await expect(assertCrossBorderDocumentsReady(booking([{ type: 'commercialInvoice', status: 'uploaded' }])))
      .rejects.toThrow('Packing list');
  });

  test('a rejected copy blocks pickup until it is replaced', async () => {
    settings({ crossBorder: { requireDocumentsBeforePickup: true } });
    await expect(assertCrossBorderDocumentsReady(booking([
      { type: 'commercialInvoice', status: 'verified' },
      { type: 'packingList', status: 'rejected', name: 'Packing list' }
    ]))).rejects.toThrow('rejected');
  });

  test('pickup goes ahead once everything is uploaded, and domestic trips are never checked', async () => {
    settings({ crossBorder: { requireDocumentsBeforePickup: true } });
    await expect(assertCrossBorderDocumentsReady(booking([
      { type: 'commercialInvoice', status: 'uploaded' },
      { type: 'packingList', status: 'verified' }
    ]))).resolves.toBeUndefined();
    await expect(assertCrossBorderDocumentsReady({ crossBorder: { enabled: false } })).resolves.toBeUndefined();
  });
});

describe('clerks are limited to their depot', () => {
  const clerkAt = (depot) => ({ id: 'clerk-1', _id: 'clerk-1', userType: 'clerk', depot });
  const admin = { id: 'admin-1', userType: 'admin', platformRole: 'admin' };
  const parcel = (overrides = {}) => ({
    _id: 'parcel-1',
    reference: 'CR-1',
    status: 'in_transit',
    deliveryPreference: 'collection',
    originDepot: HARARE,
    destinationDepot: BULAWAYO,
    sender: { name: 'Sam', phone: '+263771111111' },
    recipient: { name: 'Rita', phone: '+263772222222' },
    pricing: { amount: 10, amountPaid: 10, paymentStatus: 'paid' },
    statusHistory: [],
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides
  });

  test('a clerk with no depot cannot use the courier desk', async () => {
    const res = response();
    await courierController.listShipments({ user: clerkAt(undefined), query: {} }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].code).toBe('DEPOT_NOT_ASSIGNED');
  });

  test('only the destination depot can scan a parcel in', async () => {
    CourierShipment.findById.mockResolvedValue(parcel());
    const res = response();
    await courierController.markArrived({ user: clerkAt(HARARE), params: { id: 'parcel-1' }, body: {} }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].code).toBe('OTHER_DEPOT');

    const shipment = parcel();
    CourierShipment.findById.mockResolvedValue(shipment);
    const ok = response();
    await courierController.markArrived({ user: clerkAt(BULAWAYO), params: { id: 'parcel-1' }, body: {} }, ok);
    expect(ok.status).not.toHaveBeenCalledWith(403);
    expect(shipment.status).toBe('awaiting_collection');
  });

  test('only the origin depot can load a parcel onto the bus', async () => {
    CourierShipment.findById.mockResolvedValue(parcel({ status: 'created' }));
    const res = response();
    await courierController.markLoaded({ user: clerkAt(BULAWAYO), params: { id: 'parcel-1' }, body: {} }, res);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('a clerk at an unrelated depot cannot view, print or release the parcel', async () => {
    CourierShipment.findById.mockResolvedValue(parcel({ status: 'awaiting_collection' }));
    const collect = response();
    await courierController.markCollected({ user: clerkAt(MUTARE), params: { id: 'parcel-1' }, body: { name: 'Rita', idNumber: '1' } }, collect);
    expect(collect.status).toHaveBeenCalledWith(403);

    const label = response();
    await courierController.getLabel({ user: clerkAt(MUTARE), params: { id: 'parcel-1' } }, label);
    expect(label.status).toHaveBeenCalledWith(403);
  });

  test("a clerk's list only shows their depot's parcels", async () => {
    const chain = { sort: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), populate: jest.fn().mockResolvedValue([]) };
    CourierShipment.find.mockReturnValue(chain);
    await courierController.listShipments({ user: clerkAt(HARARE), query: { depot: MUTARE } }, response());
    const query = CourierShipment.find.mock.calls[0][0];
    expect(query.$and).toContainEqual({ $or: [{ originDepot: HARARE }, { destinationDepot: HARARE }] });
  });

  test('parcels are booked in at the clerk’s own depot, for a destination depot', async () => {
    CourierShipment.create = jest.fn(async (doc) => ({ _id: 'p', save: jest.fn(), ...doc }));
    require('../models/User').findOne.mockReturnValue({ select: jest.fn().mockResolvedValue(null) });
    const body = {
      sender: { name: 'Sam', phone: '+263771111111' },
      recipient: { name: 'Rita', phone: '+263772222222' },
      deliveryPreference: 'collection',
      items: [{ description: 'Box', quantity: 1, weight: 2 }],
      pricing: { amountReceived: 100 }
    };

    const noDestination = response();
    await courierController.createShipment({ user: clerkAt(HARARE), body: { ...body } }, noDestination);
    expect(noDestination.status).toHaveBeenCalledWith(400);

    const otherOrigin = response();
    await courierController.createShipment({ user: clerkAt(HARARE), body: { ...body, originDepot: MUTARE, destinationDepot: BULAWAYO } }, otherOrigin);
    expect(otherOrigin.status).toHaveBeenCalledWith(403);

    const ok = response();
    await courierController.createShipment({ user: clerkAt(HARARE), body: { ...body, destinationDepot: BULAWAYO } }, ok);
    expect(ok.status).toHaveBeenCalledWith(201);
    expect(String(CourierShipment.create.mock.calls[0][0].originDepot)).toBe(HARARE);
  });

  test('platform admins are not limited to a depot', async () => {
    CourierShipment.findById.mockResolvedValue(parcel());
    const res = response();
    await courierController.markArrived({ user: admin, params: { id: 'parcel-1' }, body: {} }, res);
    expect(res.status).not.toHaveBeenCalledWith(403);
  });
});

describe('corporate team seats', () => {
  const account = (memberIds = []) => ({
    _id: 'account-1',
    user: 'owner-1',
    settings: { allowedUsers: memberIds.map(id => ({ user: id, role: 'manager' })) }
  });
  const subscriptions = (list) => {
    Subscription.find.mockReturnValue({ sort: () => ({ populate: () => Promise.resolve(list) }) });
  };
  const activePlan = (seats) => ({
    _id: 'sub-1',
    status: 'active',
    payment: { status: 'paid' },
    seats: { included: 1 },
    plan: { name: 'Corporate Enterprise', limits: { corporateSeats: seats } }
  });

  test('without a plan only the owner has a seat by default', async () => {
    subscriptions([]);
    await expect(assertSeatAvailable(account(), 'new-user')).rejects.toMatchObject({ code: 'SEAT_LIMIT_REACHED', statusCode: 403 });
  });

  test('admin can allow more seats without a plan', async () => {
    subscriptions([]);
    settings({ corporate: { seatsWithoutPlan: 3 } });
    await expect(assertSeatAvailable(account(['m1']), 'new-user')).resolves.toMatchObject({ used: 2, limit: 3 });
  });

  test("the plan's seats apply, counting the owner", async () => {
    subscriptions([activePlan(3)]);
    await expect(assertSeatAvailable(account(['m1']), 'new-user')).resolves.toMatchObject({ limit: 3 });
    await expect(assertSeatAvailable(account(['m1', 'm2']), 'new-user')).rejects.toThrow('All 3 seats on your Corporate Enterprise plan are in use');
  });

  test('an unpaid plan does not give its seats', async () => {
    subscriptions([{ ...activePlan(25), payment: { status: 'pending' } }]);
    const usage = await getSeatUsage(account());
    expect(usage.limit).toBe(1);
    expect(usage.plan).toBeNull();
  });

  test('an existing member never needs a new seat', async () => {
    subscriptions([]);
    await expect(assertSeatAvailable(account(['m1', 'm2']), 'm1')).resolves.toBeNull();
  });
});
