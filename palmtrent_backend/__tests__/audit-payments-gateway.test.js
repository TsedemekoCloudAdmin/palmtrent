jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));

jest.mock('../models/Payment', () => ({
  findOne: jest.fn()
}));

jest.mock('../services/paymentService', () => ({
  confirmPayment: jest.fn(),
  updatePaymentStatus: jest.fn()
}));

jest.mock('../services/integrationSettingsService', () => ({
  getIntegrationConfig: jest.fn().mockResolvedValue({ publicUniqueId: 'pub-1' })
}));

jest.mock('../services/rentalPaymentService', () => ({
  confirmRentalPayment: jest.fn()
}));

const axios = require('axios');
const Payment = require('../models/Payment');
const paymentService = require('../services/paymentService');
const rentalPaymentService = require('../services/rentalPaymentService');
const openApiAfricaService = require('../services/openApiAfricaService');

function paymentDoc(overrides = {}) {
  return {
    paymentReference: 'PAY-1',
    amount: 100,
    status: 'initiated',
    metadata: {},
    save: jest.fn().mockResolvedValue(),
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  console.log.mockRestore();
});

describe('ClicknPay status checks', () => {
  test('do not confirm a booking payment when less than the amount due was paid', async () => {
    Payment.findOne.mockResolvedValue(paymentDoc({ booking: 'booking-1' }));
    axios.get.mockResolvedValue({ data: { status: 'SUCCESS', totalPaid: 40 } });

    const result = await openApiAfricaService.checkAndUpdateStatus('PAY-1');

    expect(result.status).toBe('processing');
    expect(paymentService.confirmPayment).not.toHaveBeenCalled();
    expect(paymentService.updatePaymentStatus).toHaveBeenCalledWith(
      'PAY-1',
      'processing',
      expect.objectContaining({ openApiAfricaAmountMismatch: expect.objectContaining({ expected: 100, received: 40 }) })
    );
  });

  test('confirm when the full amount was paid', async () => {
    Payment.findOne.mockResolvedValue(paymentDoc({ booking: 'booking-1' }));
    axios.get.mockResolvedValue({ data: { status: 'SUCCESS', totalPaid: 100 } });

    await openApiAfricaService.checkAndUpdateStatus('PAY-1');

    expect(paymentService.confirmPayment).toHaveBeenCalledWith('PAY-1', expect.any(Object));
  });

  test('never move a confirmed subscription payment back to processing', async () => {
    const payment = paymentDoc({ subscription: 'sub-1', status: 'confirmed' });
    Payment.findOne.mockResolvedValue(payment);
    axios.get.mockResolvedValue({ data: { status: 'PENDING' } });

    await openApiAfricaService.checkAndUpdateStatus('PAY-1');

    expect(payment.status).toBe('confirmed');
    expect(payment.save).not.toHaveBeenCalled();
  });

  test('confirm the rental itself, not just the payment, when a rental payment is paid', async () => {
    const payment = paymentDoc({ rental: 'rental-1' });
    Payment.findOne.mockResolvedValue(payment);
    axios.get.mockResolvedValue({ data: { status: 'PAID', totalPaid: 100 } });

    await openApiAfricaService.checkAndUpdateStatus('PAY-1');

    expect(rentalPaymentService.confirmRentalPayment).toHaveBeenCalledWith('PAY-1', expect.objectContaining({
      source: 'gateway_status_check'
    }));
  });

  test('never fail a confirmed rental payment from a later gateway status', async () => {
    const payment = paymentDoc({ rental: 'rental-1', status: 'confirmed' });
    Payment.findOne.mockResolvedValue(payment);
    axios.get.mockResolvedValue({ data: { status: 'FAILED' } });

    await openApiAfricaService.checkAndUpdateStatus('PAY-1');

    expect(payment.status).toBe('confirmed');
    expect(rentalPaymentService.confirmRentalPayment).not.toHaveBeenCalled();
  });
});
