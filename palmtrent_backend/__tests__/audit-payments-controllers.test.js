jest.mock('../models/Payment', () => {
  const actual = jest.requireActual('../models/Payment');
  actual.findOne = jest.fn();
  return actual;
});

jest.mock('../models/Payout', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn()
}));

jest.mock('../models/PlatformLedger', () => ({
  updateMany: jest.fn()
}));

jest.mock('../services/paymentService', () => ({}));
jest.mock('../services/escrowService', () => ({}));
jest.mock('../services/openApiAfricaService', () => ({ createOrder: jest.fn() }));
jest.mock('../services/payoutService', () => ({}));
jest.mock('../services/monetizationService', () => ({ recordLedgerEntryOnce: jest.fn() }));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/integrationSettingsService', () => ({
  getIntegrationConfig: jest.fn()
}));

const Payment = require('../models/Payment');
const Payout = require('../models/Payout');
const PlatformLedger = require('../models/PlatformLedger');
const openApiAfricaService = require('../services/openApiAfricaService');
const { initiatePayment } = require('../controllers/paymentController');
const { updatePayout } = require('../controllers/monetizationController');

const createRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn(),
  send: jest.fn()
});

function populatedQuery(value) {
  const query = {
    populate: jest.fn(() => query),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject)
  };
  return query;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  console.log.mockRestore();
});

test('a payment record created without a reference still validates (reference is defaulted)', async () => {
  const payment = new Payment({ amount: 10, paymentMethod: 'courier_prepaid', status: 'confirmed' });
  await expect(payment.validate()).resolves.toBeUndefined();
  expect(payment.paymentReference).toMatch(/^PAY-/);
});

test('initiating a payment that is already confirmed is refused instead of resetting it', async () => {
  const payment = {
    paymentReference: 'PAY-1',
    status: 'confirmed',
    gateway: 'openapi_africa',
    booking: { shipper: 'user-1', user: 'user-1' },
    save: jest.fn()
  };
  Payment.findOne.mockReturnValue(populatedQuery(payment));
  const res = createRes();

  await initiatePayment({ body: { paymentReference: 'PAY-1' }, user: { id: 'user-1', _id: 'user-1' } }, res);

  expect(res.status).toHaveBeenCalledWith(409);
  expect(payment.status).toBe('confirmed');
  expect(payment.save).not.toHaveBeenCalled();
  expect(openApiAfricaService.createOrder).not.toHaveBeenCalled();
});

test('a failed payout can be put back to pending, releasing its withdrawal reservation', async () => {
  Payout.findById.mockResolvedValue({ _id: 'payout-1', status: 'failed' });
  Payout.findByIdAndUpdate.mockResolvedValue({ _id: 'payout-1', status: 'pending' });
  const res = createRes();

  await updatePayout({ params: { id: 'payout-1' }, body: { status: 'pending' }, user: { _id: 'admin-1' } }, res);

  expect(Payout.findByIdAndUpdate).toHaveBeenCalledWith(
    'payout-1',
    expect.objectContaining({
      $set: expect.objectContaining({ status: 'pending' }),
      $unset: expect.objectContaining({ 'metadata.withdrawalReference': '' })
    }),
    expect.any(Object)
  );
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
});

test('cancelling a payout reverses the payout debit posted when it was created', async () => {
  Payout.findById.mockResolvedValue({ _id: 'payout-1', status: 'pending' });
  Payout.findByIdAndUpdate.mockResolvedValue({ _id: 'payout-1', status: 'cancelled' });
  const res = createRes();

  await updatePayout({
    params: { id: 'payout-1' },
    body: { status: 'cancelled', failureReason: 'Duplicate' },
    user: { _id: 'admin-1' }
  }, res);

  expect(PlatformLedger.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({ sourceType: 'payout', sourceId: 'payout-1', category: 'payout', status: 'posted' }),
    expect.objectContaining({ $set: expect.objectContaining({ status: 'reversed' }) })
  );
});
