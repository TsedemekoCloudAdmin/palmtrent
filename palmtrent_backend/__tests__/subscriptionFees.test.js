jest.mock('../models/Subscription', () => ({
  findOne: jest.fn()
}));

const Subscription = require('../models/Subscription');
const monetizationService = require('../services/monetizationService');
const { getSubscriptionAmountDue } = require('../controllers/publicController');

function mockActiveSubscription(plan) {
  Subscription.findOne.mockReturnValue({ populate: jest.fn().mockResolvedValue(plan ? { plan } : null) });
}

beforeEach(() => {
  jest.clearAllMocks();
});

test('first subscription payment includes a pending joining fee', () => {
  expect(getSubscriptionAmountDue({ amount: 10, joiningFee: { amount: 50, status: 'pending' } })).toBe(60);
});

test('joining fee is not charged again once paid or waived', () => {
  expect(getSubscriptionAmountDue({ amount: 10, joiningFee: { amount: 50, status: 'paid' } })).toBe(10);
  expect(getSubscriptionAmountDue({ amount: 10, joiningFee: { amount: 50, status: 'waived' } })).toBe(10);
});

test('pay-per-job plan charges only the joining fee', () => {
  expect(getSubscriptionAmountDue({ amount: 0, joiningFee: { amount: 20, status: 'pending' } })).toBe(20);
});

test('only paid-up active subscriptions earn a commission discount', async () => {
  mockActiveSubscription({ commissionAdjustments: { shipmentCommissionDiscount: 0.05 } });

  await expect(monetizationService.getSubscriptionCommissionDiscount('transporter-1')).resolves.toBe(0.05);
  expect(Subscription.findOne).toHaveBeenCalledWith(expect.objectContaining({
    user: 'transporter-1',
    status: 'active',
    'payment.status': { $in: ['paid', 'not_required', 'waived'] },
    // a lapsed period no longer earns the discount
    $or: expect.arrayContaining([{ currentPeriodEnd: { $gte: expect.any(Date) } }])
  }));
});

test('transporters without a plan pay the full commission', async () => {
  mockActiveSubscription(null);

  await expect(monetizationService.getSubscriptionCommissionDiscount('transporter-1')).resolves.toBe(0);
});

test('Premium discount takes a 15% commission down to 10% of gross', () => {
  const booking = { pricing: { breakdown: { transporterGrossEarnings: 1000, transporterCommission: 150 } } };

  expect(monetizationService.commissionDiscountAmount(booking, 0.05)).toBe(50);
});

test('discount never exceeds the commission charged', () => {
  const booking = { pricing: { breakdown: { transporterGrossEarnings: 1000, transporterCommission: 20 } } };

  expect(monetizationService.commissionDiscountAmount(booking, 0.05)).toBe(20);
});
