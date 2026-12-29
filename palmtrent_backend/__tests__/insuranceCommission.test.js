jest.mock('../models/Booking', () => ({ findById: jest.fn() }));
jest.mock('../models/InsurancePolicy', () => ({ findById: jest.fn(), findOne: jest.fn().mockResolvedValue(null), create: jest.fn(), find: jest.fn() }));
jest.mock('../models/InsuranceProvider', () => ({ findById: jest.fn() }));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/monetizationService', () => ({ recordLedgerEntryOnce: jest.fn() }));

const Booking = require('../models/Booking');
const InsurancePolicy = require('../models/InsurancePolicy');
const InsuranceProvider = require('../models/InsuranceProvider');
const monetizationService = require('../services/monetizationService');
const InsuranceProviderModel = jest.requireActual('../models/InsuranceProvider');
const { issuePolicy, renewPolicy, updateProviderClaimSettings } = require('../controllers/insuranceController');

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function policyDoc(data) {
  return {
    ...data,
    _id: data._id || 'policy-new',
    policyNumber: data.policyNumber || 'POL-NEW',
    save: jest.fn(),
    toObject() { return { ...data }; }
  };
}

describe('insurance referral commission', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    monetizationService.recordLedgerEntryOnce.mockResolvedValue({ _id: 'ledger-1' });
    InsurancePolicy.create.mockImplementation(async (data) => policyDoc(data));
  });

  test('provider defaults follow the insurance agreement: 10% new, 5% renewals', () => {
    const provider = new InsuranceProviderModel({ name: 'Test', code: 'TEST', displayName: 'Test' });
    expect(provider.commissionRate).toBe(0.10);
    expect(provider.renewalCommissionRate).toBe(0.05);
  });

  test('issuing a policy books the provider commission rate on the premium', async () => {
    Booking.findById.mockResolvedValue({
      _id: 'booking-1',
      user: 'shipper-1',
      shipper: 'shipper-1',
      cargoDetails: { value: 10000, type: 'general' },
      insurance: {},
      save: jest.fn()
    });
    InsuranceProvider.findById.mockResolvedValue({
      _id: 'provider-1',
      code: 'ZIMNAT',
      commissionRate: 0.08,
      getQuote: () => ({ premium: 150, excess: 25, coverageAmount: 8500 })
    });
    const res = response();

    await issuePolicy({ user: { id: 'shipper-1', userType: 'shipper' }, body: { bookingId: 'booking-1', providerId: 'provider-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(monetizationService.recordLedgerEntryOnce).toHaveBeenCalledWith(
      { category: 'commission', 'metadata.type': 'insurance_referral', 'metadata.policy': 'policy-new' },
      expect.objectContaining({
        sourceType: 'booking',
        sourceId: 'booking-1',
        direction: 'credit',
        category: 'commission',
        amount: 12,
        status: 'posted',
        metadata: expect.objectContaining({ type: 'insurance_referral', commissionType: 'new', rate: 0.08, premium: 150, providerCode: 'ZIMNAT' })
      })
    );
    const policy = await InsurancePolicy.create.mock.results[0].value;
    expect(policy.commission).toEqual(expect.objectContaining({ type: 'new', rate: 0.08, amount: 12, ledgerEntry: 'ledger-1' }));
  });

  test('a ledger failure does not block issuing cover', async () => {
    Booking.findById.mockResolvedValue({ _id: 'booking-1', user: 'shipper-1', shipper: 'shipper-1', cargoDetails: { value: 1000 }, insurance: { premium: 15 }, save: jest.fn() });
    monetizationService.recordLedgerEntryOnce.mockRejectedValue(new Error('ledger down'));
    const res = response();

    await issuePolicy({ user: { id: 'shipper-1', userType: 'shipper' }, body: { bookingId: 'booking-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    // No provider: falls back to the 10% default
    expect(monetizationService.recordLedgerEntryOnce.mock.calls[0][1].amount).toBe(1.5);
  });

  test('renewals use the renewal rate', async () => {
    const current = policyDoc({ booking: 'booking-1', holder: { toString: () => 'shipper-1' }, provider: 'provider-1', premium: 200, commission: { type: 'new', amount: 20 } });
    current._id = 'policy-old';
    InsurancePolicy.findById.mockResolvedValue(current);
    InsuranceProvider.findById.mockResolvedValue({ _id: 'provider-1', code: 'ZIMNAT', commissionRate: 0.1, renewalCommissionRate: 0.05 });
    const res = response();

    await renewPolicy({ user: { id: 'shipper-1', userType: 'shipper' }, params: { id: 'policy-old' }, body: {} }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(InsurancePolicy.create.mock.calls[0][0].commission).toBeUndefined();
    expect(monetizationService.recordLedgerEntryOnce).toHaveBeenCalledWith(
      expect.objectContaining({ 'metadata.type': 'insurance_referral' }),
      expect.objectContaining({ amount: 10, metadata: expect.objectContaining({ commissionType: 'renewal', rate: 0.05, renewalOf: 'policy-old' }) })
    );
  });

  test('admins edit commission rates and the claims channel', async () => {
    const provider = { _id: 'provider-1', code: 'ZIMNAT', claimsSubmission: {}, save: jest.fn() };
    InsuranceProvider.findById.mockResolvedValue(provider);
    const res = response();

    await updateProviderClaimSettings({
      user: { id: 'admin-1', userType: 'admin' },
      params: { id: 'provider-1' },
      body: {
        commissionRate: '0.09',
        renewalCommissionRate: 0.05,
        claimsSubmission: { method: 'email', email: 'claims@zimnat.co.zw', ccEmails: 'a@zimnat.co.zw, b@zimnat.co.zw' }
      }
    }, res);

    expect(provider.commissionRate).toBe(0.09);
    expect(provider.claimsSubmission).toEqual({
      method: 'email', email: 'claims@zimnat.co.zw', ccEmails: ['a@zimnat.co.zw', 'b@zimnat.co.zw'], apiEndpoint: ''
    });
    expect(provider.save).toHaveBeenCalled();

    const bad = response();
    await updateProviderClaimSettings({ user: { id: 'admin-1' }, params: { id: 'provider-1' }, body: { commissionRate: 10 } }, bad);
    expect(bad.status).toHaveBeenCalledWith(400);
  });
});
