jest.mock('../models/Payment', () => ({
  findOne: jest.fn()
}));

jest.mock('../models/Rental', () => ({
  findById: jest.fn()
}));

jest.mock('../services/openApiAfricaService', () => ({}));

jest.mock('../services/monetizationService', () => ({
  calculateRentalSettlement: jest.fn().mockResolvedValue({ platformFee: 0 }),
  recordLedgerEntryOnce: jest.fn()
}));

jest.mock('../services/notificationService', () => ({
  notify: jest.fn()
}));

const Payment = require('../models/Payment');
const Rental = require('../models/Rental');
const rentalPaymentService = require('../services/rentalPaymentService');

function rentalDoc(overrides = {}) {
  return {
    _id: 'rental-1',
    status: 'payment_pending',
    pricing: { total: 100 },
    payment: {
      rentalPayment: { status: 'pending' },
      depositPayment: { status: 'pending' }
    },
    settlement: {},
    statusHistory: [],
    save: jest.fn().mockResolvedValue(),
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

test('confirming a rental payment moves a waiting rental to confirmed', async () => {
  const payment = { rental: 'rental-1', status: 'initiated', amount: 100, metadata: {}, save: jest.fn() };
  const rental = rentalDoc();
  Payment.findOne.mockResolvedValue(payment);
  Rental.findById.mockResolvedValue(rental);

  await rentalPaymentService.confirmRentalPayment('PAY-R1', { source: 'gateway' });

  expect(payment.status).toBe('confirmed');
  expect(rental.status).toBe('confirmed');
  expect(rental.payment.rentalPayment.status).toBe('paid');
});

test('a repeated status check does not roll an active rental back to confirmed', async () => {
  const payment = { rental: 'rental-1', status: 'confirmed', amount: 100, metadata: {}, save: jest.fn() };
  const rental = rentalDoc({
    status: 'active',
    payment: { rentalPayment: { status: 'paid' }, depositPayment: { status: 'paid' } }
  });
  Payment.findOne.mockResolvedValue(payment);
  Rental.findById.mockResolvedValue(rental);

  await rentalPaymentService.confirmRentalPayment('PAY-R1', { source: 'status_check' });

  expect(rental.status).toBe('active');
  expect(rental.save).not.toHaveBeenCalled();
  expect(payment.save).not.toHaveBeenCalled();
});

test('a refunded rental payment cannot be confirmed again', async () => {
  Payment.findOne.mockResolvedValue({ rental: 'rental-1', status: 'refunded', save: jest.fn() });

  await expect(rentalPaymentService.confirmRentalPayment('PAY-R1')).rejects.toThrow('Refunded');
});
