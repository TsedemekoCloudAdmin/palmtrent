jest.mock('../models/Payment', () => ({ findOne: jest.fn() }));
jest.mock('../services/paymentService', () => ({
  confirmPayment: jest.fn(),
  updatePaymentStatus: jest.fn(),
  getGatewayForMethod: jest.fn()
}));
jest.mock('../services/ecocashOpenApiService', () => ({
  isConfigured: jest.fn(),
  refreshCashAgentPayment: jest.fn(),
  normalizeStatus: jest.fn(status => (String(status).toUpperCase() === 'SUCCESS' ? 'confirmed' : 'processing')),
  getConfig: jest.fn().mockResolvedValue({})
}));

const crypto = require('crypto');
const Payment = require('../models/Payment');
const paymentService = require('../services/paymentService');
const ecocashOpenApiService = require('../services/ecocashOpenApiService');
const { handleEcocashAgentWebhook } = require('../controllers/paymentController');

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function pendingPayment() {
  return {
    _id: 'payment-1',
    paymentReference: 'PAY-1',
    paymentMethod: 'cash_agent',
    amount: 120,
    status: 'pending',
    metadata: { agentCode: 'PT123456' },
    save: jest.fn().mockResolvedValue(undefined)
  };
}

const paidCallback = { reference: 'PT123456', amount: '120', transactionId: 'EC-1', status: 'SUCCESS', timestamp: '1' };

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.ECOCASH_WEBHOOK_SECRET;
  Payment.findOne.mockReturnValue({ populate: jest.fn().mockResolvedValue(pendingPayment()) });
});

test('an unsigned "paid" callback never confirms the payment by itself', async () => {
  ecocashOpenApiService.isConfigured.mockResolvedValue(false);
  const res = response();

  await handleEcocashAgentWebhook({ body: paidCallback, app: { get: () => null } }, res);

  expect(paymentService.confirmPayment).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(202);
});

test('an unsigned callback is checked against EcoCash when the Open API is set up', async () => {
  ecocashOpenApiService.isConfigured.mockResolvedValue(true);
  ecocashOpenApiService.refreshCashAgentPayment.mockResolvedValue({ status: 'confirmed' });
  const res = response();

  await handleEcocashAgentWebhook({ body: paidCallback, app: { get: () => null } }, res);

  expect(ecocashOpenApiService.refreshCashAgentPayment).toHaveBeenCalled();
  expect(paymentService.confirmPayment).not.toHaveBeenCalled();
});

test('a correctly signed callback confirms the payment', async () => {
  process.env.ECOCASH_WEBHOOK_SECRET = 'test-secret';
  const signature = crypto.createHmac('sha256', 'test-secret').update('PT123456120EC-11').digest('hex');
  const res = response();

  await handleEcocashAgentWebhook({ body: { ...paidCallback, signature }, app: { get: () => null } }, res);

  expect(paymentService.confirmPayment).toHaveBeenCalledWith('PAY-1', expect.objectContaining({ gatewayReference: 'EC-1' }));
});

test('a wrongly signed callback is rejected', async () => {
  process.env.ECOCASH_WEBHOOK_SECRET = 'test-secret';
  const res = response();

  await handleEcocashAgentWebhook({ body: { ...paidCallback, signature: 'bad' }, app: { get: () => null } }, res);

  expect(res.status).toHaveBeenCalledWith(401);
  expect(paymentService.confirmPayment).not.toHaveBeenCalled();
});
