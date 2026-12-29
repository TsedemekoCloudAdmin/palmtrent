jest.mock('../models/Booking', () => ({
  updateOne: jest.fn(),
  find: jest.fn(),
  distinct: jest.fn()
}));

jest.mock('../models/PricingConfig', () => ({
  findOne: jest.fn()
}));

jest.mock('../services/monetizationService', () => ({
  getSubscriptionCommissionDiscount: jest.fn().mockResolvedValue(0),
  commissionDiscountAmount: jest.fn().mockReturnValue(0)
}));

const Booking = require('../models/Booking');
const PricingConfig = require('../models/PricingConfig');
const cashCommissionService = require('../services/cashCommissionService');

function mockGraceHours(graceHours) {
  PricingConfig.findOne.mockReturnValue({
    select: () => ({ lean: () => Promise.resolve(graceHours === undefined ? null : { cashCommission: { graceHours } }) })
  });
}

const cashBooking = (overrides = {}) => ({
  _id: 'booking-1',
  bookingReference: 'PT-1',
  payment: { method: 'cash_on_delivery' },
  pricing: { feeAllocation: { platform: { amount: 60 } } },
  ...overrides
});

beforeEach(() => {
  jest.clearAllMocks();
});

test('cash on pickup and delivery are collected by the driver; agent payments are not', () => {
  expect(cashCommissionService.isCashCollectionBooking({ payment: { method: 'cash_on_pickup' } })).toBe(true);
  expect(cashCommissionService.isCashCollectionBooking({ payment: { method: 'cash_on_delivery' } })).toBe(true);
  expect(cashCommissionService.isCashCollectionBooking({ payment: { method: 'cash_agent' } })).toBe(false);
  expect(cashCommissionService.isCashCollectionBooking({ payment: { method: 'ecocash' } })).toBe(false);
});

test('delivery records the commission owed, due after the platform grace period', async () => {
  mockGraceHours(24);
  Booking.updateOne.mockResolvedValue({ modifiedCount: 1 });
  const now = new Date('2026-12-29T10:00:00Z');

  const owed = await cashCommissionService.recordCommissionOwed(cashBooking(), 'transporter-1', now);

  expect(owed).toEqual(expect.objectContaining({ required: true, amount: 60, status: 'pending' }));
  expect(owed.dueAt).toEqual(new Date('2026-12-30T10:00:00Z'));
  expect(Booking.updateOne).toHaveBeenCalledWith(
    { _id: 'booking-1', 'commission.status': { $ne: 'paid' } },
    { $set: { commission: owed } }
  );
});

test('grace period falls back to 48 hours when the platform has none set', async () => {
  mockGraceHours(undefined);
  Booking.updateOne.mockResolvedValue({ modifiedCount: 1 });
  const now = new Date('2026-12-29T10:00:00Z');

  const owed = await cashCommissionService.recordCommissionOwed(cashBooking(), 'transporter-1', now);

  expect(owed.dueAt).toEqual(new Date('2026-12-31T10:00:00Z'));
});

test('nothing is recorded for paid commission or non-cash jobs', async () => {
  await expect(cashCommissionService.recordCommissionOwed(cashBooking({ commission: { status: 'paid' } }), 't')).resolves.toBeNull();
  await expect(cashCommissionService.recordCommissionOwed(cashBooking({ payment: { method: 'ecocash' } }), 't')).resolves.toBeNull();
  expect(Booking.updateOne).not.toHaveBeenCalled();
});

test('only commission past its due date counts as overdue', async () => {
  const now = new Date('2026-12-29T10:00:00Z');
  Booking.distinct.mockResolvedValue(['transporter-1']);

  await cashCommissionService.findTransportersWithOverdueCommission(now);

  expect(Booking.distinct).toHaveBeenCalledWith('transporter', {
    'commission.required': true,
    'commission.status': 'pending',
    'commission.dueAt': { $lt: now }
  });
});

test('cash bookings go straight to transporters when created', async () => {
  Booking.updateOne.mockResolvedValue({ modifiedCount: 1 });
  jest.doMock('../services/matchingService', () => ({ findAndNotifyTransporters: jest.fn() }));
  const matchingService = require('../services/matchingService');
  const booking = cashBooking({ status: 'pending_payment' });

  await expect(cashCommissionService.broadcastCashBooking(booking)).resolves.toBe(true);

  expect(Booking.updateOne).toHaveBeenCalledWith(
    { _id: 'booking-1', status: 'pending_payment' },
    { $set: { status: 'finding_transporter' } }
  );
  expect(matchingService.findAndNotifyTransporters).toHaveBeenCalledWith('booking-1');
});
