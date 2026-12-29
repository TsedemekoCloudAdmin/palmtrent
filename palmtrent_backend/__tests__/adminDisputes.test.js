jest.mock('../models/InsuranceClaim', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  countDocuments: jest.fn()
}));

jest.mock('../controllers/claimsController', () => ({
  applyClaimStatusUpdate: jest.fn()
}));

const InsuranceClaim = require('../models/InsuranceClaim');
const { applyClaimStatusUpdate } = require('../controllers/claimsController');
const { getDisputes, resolveDispute } = require('../controllers/adminController');

function findQuery(value) {
  const query = {
    populate: jest.fn(() => query),
    sort: jest.fn(() => query),
    skip: jest.fn(() => query),
    limit: jest.fn(() => Promise.resolve(value))
  };
  return query;
}

function response() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn()
  };
}

function platformDispute(overrides = {}) {
  return {
    _id: 'claim-1',
    claimReference: 'CLM-1',
    booking: { _id: 'booking-1', bookingReference: 'BK-1', status: 'disputed' },
    claimant: { user: 'shipper-1', name: 'Sam Shipper', role: 'shipper' },
    respondent: { user: 'transporter-1', name: 'Tina Transporter', role: 'transporter' },
    incident: { type: 'damage', description: 'Cargo arrived damaged' },
    cargo: { claimedValue: 250 },
    status: 'submitted',
    sla: { acknowledgementDue: new Date(Date.now() + 60 * 60 * 1000) },
    metadata: { caseType: 'platform_dispute', category: 'cargo_damage', escrowHold: { status: 'held' } },
    createdAt: new Date('2026-12-01T00:00:00Z'),
    ...overrides
  };
}

describe('adminController disputes desk', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('lists platform dispute claims filed through /claims', async () => {
    InsuranceClaim.find.mockReturnValue(findQuery([platformDispute()]));
    InsuranceClaim.countDocuments.mockResolvedValue(1);
    const res = response();

    await getDisputes({ query: { status: 'open' } }, res);

    expect(InsuranceClaim.find).toHaveBeenCalledWith({
      'metadata.caseType': 'platform_dispute',
      status: { $in: ['submitted'] }
    });
    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.pagination.total).toBe(1);
    expect(body.data).toEqual([expect.objectContaining({
      _id: 'claim-1',
      bookingId: 'booking-1',
      bookingReference: 'BK-1',
      complainant: expect.objectContaining({ name: 'Sam Shipper', role: 'shipper' }),
      respondent: expect.objectContaining({ name: 'Tina Transporter', role: 'transporter' }),
      category: 'cargo_damage',
      status: 'open',
      amount: 250,
      description: 'Cargo arrived damaged',
      escrowStatus: 'held'
    })]);
  });

  test('lists every platform dispute when no status filter is given', async () => {
    InsuranceClaim.find.mockReturnValue(findQuery([platformDispute({ status: 'under_review' })]));
    InsuranceClaim.countDocuments.mockResolvedValue(1);
    const res = response();

    await getDisputes({ query: {} }, res);

    expect(InsuranceClaim.find).toHaveBeenCalledWith({ 'metadata.caseType': 'platform_dispute' });
    expect(res.json.mock.calls[0][0].data[0].status).toBe('investigating');
  });

  test('resolves a partial decision through the claim workflow with an escrow split', async () => {
    const claim = platformDispute();
    InsuranceClaim.findOne.mockResolvedValue(claim);
    applyClaimStatusUpdate.mockResolvedValue(claim);
    const req = {
      params: { id: 'claim-1' },
      body: { resolution: 'Partial resolution: shared fault', outcome: 'partial', splitPercentage: 40 },
      user: { _id: 'admin-1', userType: 'admin' }
    };
    const res = response();

    await resolveDispute(req, res);

    expect(InsuranceClaim.findOne).toHaveBeenCalledWith({
      _id: 'claim-1',
      'metadata.caseType': 'platform_dispute'
    });
    expect(applyClaimStatusUpdate).toHaveBeenCalledWith(
      claim,
      expect.objectContaining({
        status: 'partially_approved',
        escrowResolution: {
          resolution: 'Partial resolution: shared fault',
          resolvedInFavorOf: 'split',
          splitPercentage: 40
        }
      }),
      req,
      expect.objectContaining({ escrowOptional: true })
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('ruling for the respondent settles escrow in the respondent role', async () => {
    const claim = platformDispute();
    InsuranceClaim.findOne.mockResolvedValue(claim);
    applyClaimStatusUpdate.mockResolvedValue(claim);
    const res = response();

    await resolveDispute({
      params: { id: 'claim-1' },
      body: { resolution: 'Claim not supported', outcome: 'favor_respondent' },
      user: { _id: 'admin-1', userType: 'admin' }
    }, res);

    expect(applyClaimStatusUpdate).toHaveBeenCalledWith(
      claim,
      expect.objectContaining({
        status: 'rejected',
        escrowResolution: expect.objectContaining({ resolvedInFavorOf: 'transporter' })
      }),
      expect.anything(),
      expect.anything()
    );
  });

  test('refuses to resolve without an outcome', async () => {
    InsuranceClaim.findOne.mockResolvedValue(platformDispute());
    const res = response();

    await resolveDispute({
      params: { id: 'claim-1' },
      body: { resolution: 'Done' },
      user: { _id: 'admin-1', userType: 'admin' }
    }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(applyClaimStatusUpdate).not.toHaveBeenCalled();
  });
});
