jest.mock('../models/Payment', () => ({
  findOne: jest.fn(),
  create: jest.fn()
}));

jest.mock('../models/Booking', () => ({
  findById: jest.fn(),
  updateOne: jest.fn(),
  findByIdAndUpdate: jest.fn()
}));

jest.mock('../models/Subscription', () => ({
  findById: jest.fn()
}));

jest.mock('../services/escrowService', () => ({
  createEscrow: jest.fn()
}));

jest.mock('../services/monetizationService', () => ({
  recordLedgerEntryOnce: jest.fn(),
  getPeriodEnd: jest.requireActual('../services/monetizationService').getPeriodEnd
}));

const Payment = require('../models/Payment');
const Booking = require('../models/Booking');
const Subscription = require('../models/Subscription');
const monetizationService = require('../services/monetizationService');
const paymentService = require('../services/paymentService');

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  console.error.mockRestore();
});

describe('booking payment creation', () => {
  test('refuses a client-chosen amount when the booking has no server total', async () => {
    Booking.findById.mockResolvedValue({ _id: 'booking-1', totalAmount: 0, pricing: {}, payment: {} });

    await expect(paymentService.createPayment('booking-1', 1, 'ecocash'))
      .rejects.toThrow('no payable total');
    expect(Payment.create).not.toHaveBeenCalled();
  });

  test('refuses internal funding methods', async () => {
    Booking.findById.mockResolvedValue({ _id: 'booking-1', totalAmount: 50, payment: {} });

    await expect(paymentService.createPayment('booking-1', 50, 'courier_prepaid'))
      .rejects.toThrow('cannot be used');
    expect(Payment.create).not.toHaveBeenCalled();
  });
});

describe('payment expiry check', () => {
  test('cancels only a booking still waiting on payment', async () => {
    const payment = {
      status: 'initiated',
      booking: 'booking-1',
      expiresAt: new Date(Date.now() - 1000),
      save: jest.fn().mockResolvedValue()
    };
    Payment.findOne.mockResolvedValue(payment);
    Booking.updateOne.mockResolvedValue({ modifiedCount: 0 });

    const result = await paymentService.checkPaymentExpiry('PAY-OLD');

    expect(result.expired).toBe(true);
    expect(payment.status).toBe('cancelled');
    expect(Booking.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(Booking.updateOne).toHaveBeenCalledWith(
      { _id: 'booking-1', status: 'pending_payment' },
      expect.objectContaining({ status: 'cancelled' })
    );
  });
});

describe('subscription payment finalization', () => {
  function subscription(overrides = {}) {
    return {
      _id: 'sub-1',
      user: 'user-1',
      plan: 'plan-premium',
      amount: 25,
      currency: 'USD',
      billingCycle: 'monthly',
      joiningFee: { amount: 50, status: 'pending' },
      payment: { status: 'pending' },
      currentPeriodStart: new Date('2026-12-01T00:00:00Z'),
      currentPeriodEnd: new Date('2027-01-01T00:00:00Z'),
      save: jest.fn().mockResolvedValue(),
      ...overrides
    };
  }

  test('a payment raised for a cheaper plan does not unlock the dearer plan', async () => {
    const sub = subscription();
    Subscription.findById.mockResolvedValue(sub);

    await paymentService.finalizeConfirmedSubscriptionPayment({
      subscription: 'sub-1',
      paymentReference: 'PAY-BASIC',
      amount: 60, // basic $10 + $50 joining fee, but the plan is now premium ($75 due)
      confirmedAt: new Date('2026-12-10T00:00:00Z')
    });

    expect(sub.payment.status).toBe('pending');
    expect(sub.joiningFee.status).toBe('pending');
    expect(sub.metadata.underpaidPayment).toEqual(expect.objectContaining({ amountPaid: 60, amountDue: 75 }));
    expect(monetizationService.recordLedgerEntryOnce).not.toHaveBeenCalled();
  });

  test('a renewal payment extends the period from the end of the lapsed one', async () => {
    const sub = subscription({
      joiningFee: { amount: 50, status: 'paid' },
      payment: { status: 'paid', reference: 'PAY-FIRST' },
      currentPeriodStart: new Date('2026-11-01T00:00:00Z'),
      currentPeriodEnd: new Date('2026-12-01T00:00:00Z')
    });
    Subscription.findById.mockResolvedValue(sub);
    const confirmedAt = new Date('2026-12-20T00:00:00Z');

    const payment = {
      subscription: 'sub-1',
      paymentReference: 'PAY-RENEW',
      amount: 25,
      confirmedAt,
      metadata: { renewal: true }
    };
    await paymentService.finalizeConfirmedSubscriptionPayment(payment);

    expect(sub.payment.status).toBe('paid');
    expect(sub.currentPeriodStart).toEqual(confirmedAt);
    expect(sub.currentPeriodEnd.getUTCMonth()).toBe(0); // January 2027
    expect(sub.currentPeriodEnd.getUTCFullYear()).toBe(2027);

    // Processing the same confirmation again does not extend it twice.
    const endAfterFirst = sub.currentPeriodEnd;
    await paymentService.finalizeConfirmedSubscriptionPayment(payment);
    expect(sub.currentPeriodEnd).toBe(endAfterFirst);
  });
});
