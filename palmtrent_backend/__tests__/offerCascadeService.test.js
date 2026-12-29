jest.mock('../models/Booking', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  updateOne: jest.fn()
}));

jest.mock('../models/PricingConfig', () => ({
  findOne: jest.fn()
}));

jest.mock('../models/User', () => ({
  find: jest.fn(),
  findById: jest.fn()
}));

jest.mock('../models/Vehicle', () => ({
  find: jest.fn()
}));

jest.mock('../models/Shipment', () => ({
  find: jest.fn()
}));

jest.mock('../services/auditService', () => ({
  recordAudit: jest.fn()
}));

jest.mock('../services/notificationService', () => ({
  notify: jest.fn().mockResolvedValue({})
}));

jest.mock('../controllers/whatsappController', () => ({
  sendNewJobNotification: jest.fn().mockResolvedValue()
}));

jest.mock('../services/cashCommissionService', () => ({
  broadcastablePaymentQuery: jest.fn(() => ({})),
  findTransportersWithOverdueCommission: jest.fn().mockResolvedValue([])
}));

jest.mock('../services/flowControlService', () => ({
  assertBookingReadyForMatching: jest.fn().mockResolvedValue(),
  getVehicleComplianceIssues: jest.fn(() => [])
}));

const Booking = require('../models/Booking');
const PricingConfig = require('../models/PricingConfig');
const User = require('../models/User');
const Vehicle = require('../models/Vehicle');
const Shipment = require('../models/Shipment');
const notificationService = require('../services/notificationService');
const whatsappController = require('../controllers/whatsappController');
const offerCascadeService = require('../services/offerCascadeService');
const matchingService = require('../services/matchingService');

const NOW = new Date('2026-12-29T10:00:00.000Z');
const MINUTE = 60 * 1000;
const PICKUP = [31.05, -17.83];

let stored;

function query(value) {
  const q = {
    select: jest.fn(() => q),
    populate: jest.fn(() => q),
    lean: jest.fn(() => Promise.resolve(value())),
    then: (resolve, reject) => Promise.resolve(value()).then(resolve, reject)
  };
  return q;
}

const clone = () => structuredClone(stored);

function matches(filter) {
  if (filter.status && stored.status !== filter.status) return false;
  if (filter.$or && stored.transporter) return false;
  if ('matchResults.round' in filter) {
    const expected = filter['matchResults.round'];
    const round = stored.matchResults.round;
    if (expected?.$in ? !expected.$in.includes(round ?? null) : round !== expected) return false;
  }
  if ('matchResults.expiresAt' in filter
    && stored.matchResults.expiresAt?.getTime() !== new Date(filter['matchResults.expiresAt']).getTime()) return false;
  if (filter['matchResults.shipperNotifiedAt'] && stored.matchResults.shipperNotifiedAt) return false;
  return true;
}

// Minimal in-memory conditional update: the check and the write happen
// together after an await, like a single MongoDB update
async function fakeUpdateOne(filter, update) {
  await Promise.resolve();
  if (!matches(filter)) return { modifiedCount: 0 };
  Object.entries(update.$set || {}).forEach(([path, value]) => {
    stored.matchResults[path.replace('matchResults.', '')] = value;
  });
  Object.entries(update.$inc || {}).forEach(([path, value]) => {
    const key = path.replace('matchResults.', '');
    stored.matchResults[key] = (stored.matchResults[key] || 0) + value;
  });
  Object.entries(update.$push || {}).forEach(([path, value]) => {
    const key = path.replace('matchResults.', '');
    stored.matchResults[key] = [...(stored.matchResults[key] || []), ...value.$each];
  });
  return { modifiedCount: 1 };
}

function transporter(id) {
  return {
    _id: id,
    fullName: `Transporter ${id}`,
    rating: 4.5,
    lastActive: NOW,
    location: { coordinates: PICKUP },
    stats: {}
  };
}

function baseBooking(overrides = {}) {
  return {
    _id: 'booking-1',
    bookingReference: 'PT-1',
    status: 'finding_transporter',
    shipper: 'shipper-1',
    route: {
      pickup: { address: 'Mbare Musika', coordinates: { coordinates: PICKUP } },
      delivery: { address: 'Bulawayo depot' }
    },
    declines: [],
    matchResults: {
      round: 1,
      startedAt: new Date(NOW.getTime() - 31 * MINUTE),
      roundStartedAt: new Date(NOW.getTime() - 31 * MINUTE),
      expiresAt: new Date(NOW.getTime() - MINUTE),
      notifiedCount: 2,
      topMatches: [
        { transporter: 't1', round: 1, notifiedAt: new Date(NOW.getTime() - 31 * MINUTE) },
        { transporter: 't2', round: 1, notifiedAt: new Date(NOW.getTime() - 31 * MINUTE) }
      ]
    },
    ...overrides
  };
}

function alertedTransporters() {
  return notificationService.notify.mock.calls
    .filter(([, type]) => type === 'new_job')
    .map(([id]) => id);
}

function shipperNotices() {
  return notificationService.notify.mock.calls.filter(([, type]) => type === 'system_message');
}

describe('offerCascadeService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    stored = baseBooking();
    PricingConfig.findOne.mockReturnValue(query(() => ({
      offers: { windowMinutes: 30, batchSize: 2, shipperNoticeHours: 2 }
    })));
    Booking.find.mockImplementation(() => query(() => [clone()]));
    Booking.findById.mockImplementation(() => query(clone));
    Booking.updateOne.mockImplementation(fakeUpdateOne);
    User.find.mockReturnValue(query(() => ['t1', 't2', 't3', 't4', 't5'].map(transporter)));
    Vehicle.find.mockImplementation(() => query(() => [{ _id: 'vehicle-1', vehicleType: { name: 'truck' } }]));
    Shipment.find.mockReturnValue(query(() => []));
  });

  afterEach(() => {
    console.log.mockRestore();
  });

  test('an expired round alerts only transporters not offered before', async () => {
    const summary = await offerCascadeService.processDueOffers({ now: NOW });

    expect(summary).toEqual(expect.objectContaining({ advanced: 1, alerted: 2 }));
    expect(alertedTransporters()).toEqual(['t3', 't4']);
    expect(whatsappController.sendNewJobNotification).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'booking-1' }),
      ['t3', 't4']
    );
    expect(stored.matchResults.round).toBe(2);
    expect(stored.matchResults.expiresAt).toEqual(new Date(NOW.getTime() + 30 * MINUTE));
    expect(stored.matchResults.notifiedCount).toBe(4);
    expect(stored.matchResults.topMatches.map(match => [match.transporter, match.round])).toEqual([
      ['t1', 1], ['t2', 1], ['t3', 2], ['t4', 2]
    ]);
  });

  test('a round that has not expired is left alone', async () => {
    stored.matchResults.expiresAt = new Date(NOW.getTime() + 10 * MINUTE);

    const summary = await offerCascadeService.processDueOffers({ now: NOW });

    expect(summary.advanced).toBe(0);
    expect(alertedTransporters()).toEqual([]);
    expect(stored.matchResults.round).toBe(1);
  });

  test('declined transporters are never alerted again', async () => {
    stored.declines = [{ transporter: 't3', declinedAt: NOW }];

    await offerCascadeService.processDueOffers({ now: NOW });

    expect(alertedTransporters()).toEqual(['t4', 't5']);
  });

  test('moves on early once everyone in the round has declined', async () => {
    stored.matchResults.expiresAt = new Date(NOW.getTime() + 20 * MINUTE);
    stored.declines = [{ transporter: 't1' }];

    // One of two declined: keep waiting
    await expect(offerCascadeService.advanceIfAllDeclined('booking-1', { now: NOW })).resolves.toBeNull();
    expect(alertedTransporters()).toEqual([]);

    stored.declines.push({ transporter: 't2' });
    const result = await offerCascadeService.advanceIfAllDeclined('booking-1', { now: NOW });

    expect(result).toEqual({ round: 2, notified: 2 });
    expect(alertedTransporters()).toEqual(['t3', 't4']);
  });

  test('the maintenance run also catches an all-declined round before expiry', async () => {
    stored.matchResults.expiresAt = new Date(NOW.getTime() + 20 * MINUTE);
    stored.declines = [{ transporter: 't1' }, { transporter: 't2' }];

    const summary = await offerCascadeService.processDueOffers({ now: NOW });

    expect(summary.advanced).toBe(1);
    expect(alertedTransporters()).toEqual(['t3', 't4']);
  });

  test('concurrent runners claim each round once and never double-alert', async () => {
    const results = await Promise.all([
      offerCascadeService.processDueOffers({ now: NOW }),
      offerCascadeService.processDueOffers({ now: NOW }),
      offerCascadeService.advanceIfAllDeclined('booking-1', { now: NOW })
    ]);

    expect(results[0].advanced + results[1].advanced).toBe(1);
    expect(alertedTransporters()).toEqual(['t3', 't4']);
    expect(whatsappController.sendNewJobNotification).toHaveBeenCalledTimes(1);
    expect(stored.matchResults.round).toBe(2);
  });

  test('when nobody new is eligible the round still advances so the next expiry retries', async () => {
    User.find.mockReturnValue(query(() => ['t1', 't2'].map(transporter)));

    const summary = await offerCascadeService.processDueOffers({ now: NOW });

    expect(summary).toEqual(expect.objectContaining({ advanced: 1, alerted: 0 }));
    expect(alertedTransporters()).toEqual([]);
    expect(stored.matchResults.round).toBe(2);
    expect(stored.matchResults.expiresAt).toEqual(new Date(NOW.getTime() + 30 * MINUTE));

    // A transporter who becomes eligible later is picked up next round
    User.find.mockReturnValue(query(() => ['t1', 't2', 't6'].map(transporter)));
    const later = new Date(NOW.getTime() + 31 * MINUTE);
    await offerCascadeService.processDueOffers({ now: later });

    expect(alertedTransporters()).toEqual(['t6']);
    expect(stored.matchResults.round).toBe(3);
  });

  test('tells the shipper once when the notice threshold passes', async () => {
    stored.matchResults.expiresAt = new Date(NOW.getTime() + 20 * MINUTE);
    stored.matchResults.startedAt = new Date(NOW.getTime() - 119 * MINUTE);

    await offerCascadeService.processDueOffers({ now: NOW });
    expect(shipperNotices()).toHaveLength(0);

    const atThreshold = new Date(NOW.getTime() + MINUTE);
    await offerCascadeService.processDueOffers({ now: atThreshold });
    await offerCascadeService.processDueOffers({ now: new Date(NOW.getTime() + 5 * MINUTE) });

    expect(shipperNotices()).toHaveLength(1);
    expect(shipperNotices()[0]).toEqual([
      'shipper-1',
      'system_message',
      'No transporter found yet',
      expect.stringContaining('PT-1'),
      expect.objectContaining({
        bookingId: 'booking-1',
        type: 'no_transporter_found',
        suggestions: expect.arrayContaining(['Increase price', 'Change pickup time'])
      })
    ]);
    expect(stored.matchResults.shipperNotifiedAt).toEqual(atThreshold);
    // The booking stays open for transporters
    expect(stored.status).toBe('finding_transporter');
  });

  test('concurrent runners send the shipper notice once', async () => {
    stored.matchResults.expiresAt = new Date(NOW.getTime() + 20 * MINUTE);
    stored.matchResults.startedAt = new Date(NOW.getTime() - 3 * 60 * MINUTE);

    await Promise.all([
      offerCascadeService.processDueOffers({ now: NOW }),
      offerCascadeService.processDueOffers({ now: NOW })
    ]);

    expect(shipperNotices()).toHaveLength(1);
  });

  test('skips bookings that were assigned or cancelled before the claim', async () => {
    stored.matchResults.startedAt = new Date(NOW.getTime() - 3 * 60 * MINUTE);
    // The runner listed the booking, then a transporter claimed it
    Booking.find.mockImplementationOnce(() => query(() => {
      const listed = clone();
      stored.transporter = 't9';
      stored.status = 'transporter_assigned';
      return [listed];
    }));

    const summary = await offerCascadeService.processDueOffers({ now: NOW });

    expect(summary).toEqual(expect.objectContaining({ advanced: 0, shipperNotified: 0 }));
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(stored.matchResults.round).toBe(1);

    stored = baseBooking({ status: 'cancelled', declines: [{ transporter: 't1' }, { transporter: 't2' }] });
    Booking.updateOne.mockClear();
    await expect(offerCascadeService.advanceIfAllDeclined('booking-1', { now: NOW })).resolves.toBeNull();
    expect(Booking.updateOne).not.toHaveBeenCalled();
  });

  test('falls back to the doc defaults when offer settings are missing', async () => {
    PricingConfig.findOne.mockReturnValue(query(() => null));

    await expect(offerCascadeService.getOfferSettings()).resolves.toEqual({
      windowMinutes: 30,
      batchSize: 10,
      shipperNoticeHours: 2
    });
  });
});

describe('findAndNotifyTransporters offer history', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    PricingConfig.findOne.mockReturnValue(query(() => ({ offers: { windowMinutes: 30, batchSize: 2 } })));
    User.find.mockReturnValue(query(() => ['t1', 't2', 't3', 't4'].map(transporter)));
    Vehicle.find.mockImplementation(() => query(() => [{ _id: 'vehicle-1', vehicleType: { name: 'truck' } }]));
    Shipment.find.mockReturnValue(query(() => []));
  });

  afterEach(() => {
    console.log.mockRestore();
  });

  test('a repeat broadcast keeps earlier offers and only alerts new transporters', async () => {
    const booking = {
      ...baseBooking({ declines: [{ transporter: 't3' }] }),
      save: jest.fn().mockResolvedValue()
    };
    Booking.findById.mockReturnValue(query(() => booking));

    const result = await matchingService.findAndNotifyTransporters('booking-1');

    expect(result).toEqual(expect.objectContaining({ success: true, notifiedCount: 1, round: 2 }));
    expect(alertedTransporters()).toEqual(['t4']);
    expect(booking.matchResults.topMatches.map(match => match.transporter)).toEqual(['t1', 't2', 't4']);
    expect(booking.matchResults.notifiedCount).toBe(3);
    expect(booking.matchResults.startedAt).toEqual(new Date(NOW.getTime() - 31 * MINUTE));
    expect(booking.save).toHaveBeenCalledTimes(1);
  });

  test('a first broadcast with nobody eligible still opens round 1 for the cascade', async () => {
    User.find.mockReturnValue(query(() => []));
    const booking = {
      ...baseBooking({ status: 'payment_confirmed', matchResults: undefined }),
      save: jest.fn().mockResolvedValue()
    };
    Booking.findById.mockReturnValue(query(() => booking));

    const result = await matchingService.findAndNotifyTransporters('booking-1');

    expect(result.success).toBe(false);
    expect(booking.status).toBe('finding_transporter');
    expect(booking.matchResults).toEqual(expect.objectContaining({ round: 1, notifiedCount: 0, topMatches: [] }));
    expect(booking.matchResults.expiresAt).toBeInstanceOf(Date);
  });
});
