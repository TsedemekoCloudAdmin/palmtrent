jest.mock('../models/User', () => ({
  findById: jest.fn()
}));

jest.mock('../models/Subscription', () => ({
  findOne: jest.fn()
}));

jest.mock('../services/cashCommissionService', () => ({
  getOverdueCommissions: jest.fn(),
  isCashCollectionBooking: jest.fn(booking => booking?.payment?.method === 'cash_on_delivery')
}));

const User = require('../models/User');
const Subscription = require('../models/Subscription');
const cashCommissionService = require('../services/cashCommissionService');
const { assertTransporterEligible, assertBookingReadyForMatching } = require('../services/flowControlService');

const verifiedTransporter = {
  _id: 'transporter-1',
  userType: 'transporter',
  status: 'active',
  isVerified: true,
  verification: { status: 'approved', isVerified: true }
};

beforeEach(() => {
  jest.clearAllMocks();
  User.findById.mockResolvedValue(verifiedTransporter);
  Subscription.findOne.mockReturnValue({
    sort: () => ({ populate: () => Promise.resolve({ status: 'active', payment: { status: 'paid' }, plan: { audience: 'transporter' } }) }),
    populate: () => Promise.resolve({ status: 'active', payment: { status: 'paid' }, plan: { audience: 'transporter' } })
  });
});

test('a transporter with overdue cash commission cannot take new jobs', async () => {
  cashCommissionService.getOverdueCommissions.mockResolvedValue([
    { bookingReference: 'PT-1', commission: { amount: 40 } },
    { bookingReference: 'PT-2', commission: { amount: 25.5 } }
  ]);

  await expect(assertTransporterEligible('transporter-1')).rejects.toThrow(
    'USD 65.50 commission is overdue on PT-1, PT-2; pay it to accept new jobs'
  );
});

test('cash bookings can be matched before any payment exists', async () => {
  await expect(assertBookingReadyForMatching({
    status: 'finding_transporter',
    paymentStatus: 'pending',
    payment: { method: 'cash_on_delivery' }
  })).resolves.toBeUndefined();

  await expect(assertBookingReadyForMatching({
    status: 'finding_transporter',
    paymentStatus: 'pending',
    payment: { method: 'ecocash' }
  })).rejects.toThrow('Payment must be confirmed');
});
