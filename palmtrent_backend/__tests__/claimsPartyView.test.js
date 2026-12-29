jest.mock('../models/InsuranceClaim', () => {
  const InsuranceClaim = jest.fn();
  InsuranceClaim.findOne = jest.fn();
  InsuranceClaim.findById = jest.fn();
  InsuranceClaim.find = jest.fn();
  InsuranceClaim.countDocuments = jest.fn();
  return InsuranceClaim;
});

jest.mock('../models/Booking', () => ({
  findById: jest.fn()
}));

jest.mock('../services/auditService', () => ({
  recordAudit: jest.fn()
}));

jest.mock('../services/flowControlService', () => ({
  assertBookingTransition: jest.fn()
}));

jest.mock('../services/escrowService', () => ({
  raiseDispute: jest.fn()
}));

const InsuranceClaim = require('../models/InsuranceClaim');
const {
  getMyClaims,
  getClaim,
  addCommunication,
  uploadDocument,
  toPartyView
} = require('../controllers/claimsController');

const SHIPPER = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const TRANSPORTER = 'aaaaaaaaaaaaaaaaaaaaaaa2';
const STRANGER = 'aaaaaaaaaaaaaaaaaaaaaaa3';

function chain(value) {
  const query = {
    select: jest.fn(() => query),
    populate: jest.fn(() => query),
    sort: jest.fn(() => query),
    skip: jest.fn(() => query),
    limit: jest.fn(() => query),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject)
  };
  return query;
}

function response() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn()
  };
}

function disputeRecord(overrides = {}) {
  return {
    _id: 'claim-1',
    claimReference: 'CLM-1',
    booking: { _id: 'booking-1', bookingReference: 'PT-100', user: SHIPPER, shipper: SHIPPER, transporter: TRANSPORTER },
    claimant: { user: SHIPPER, name: 'Sam Shipper', email: 'sam@example.com', phone: '+263771111111', role: 'shipper' },
    respondent: { user: TRANSPORTER, name: 'Tino Transport', email: 'tino@example.com', phone: '+263772222222', role: 'transporter' },
    incident: { type: 'damage', description: 'Crates crushed', dateOccurred: new Date('2026-12-01'), policeReportNumber: 'ZRP-9' },
    cargo: { claimedValue: 500 },
    status: 'additional_info_required',
    statusHistory: [
      { status: 'submitted', changedAt: new Date('2026-12-01') },
      { status: 'additional_info_required', changedAt: new Date('2026-12-02'), changedBy: 'admin-1', notes: 'Need invoice' }
    ],
    documents: [
      { type: 'photo_damage', name: 'damage.jpg', url: `/api/v1/uploads/claims/${SHIPPER}-evidence-1.jpg`, storageKey: 'k1', storageProvider: 'local' },
      { type: 'other', name: 'pod.jpg', url: `/api/v1/uploads/claims/${TRANSPORTER}-1-abc.jpg` }
    ],
    communication: [
      { from: 'platform', message: 'More information needed: invoice' },
      { from: 'claimant', message: 'Here is the invoice' },
      { from: 'respondent', message: 'The crates were fine at delivery' }
    ],
    review: { decision: 'info_requested', infoRequested: 'invoice', reviewedBy: 'admin-1' },
    assessment: { findings: 'internal findings', assessor: 'admin-1' },
    settlement: { approvedAmount: 250, paidBy: 'admin-1' },
    insurer: {
      providerName: 'Zimnat',
      claimReference: 'ZIM-1',
      package: { evidence: ['secret'] },
      submissions: [{ status: 'sent', recipient: 'claims@zimnat.example' }, { status: 'failed' }],
      decision: { outcome: 'approved', approvedAmount: 250, notes: 'internal', recordedBy: 'admin-1' },
      payment: { amount: 250, reference: 'EFT-1', recordedBy: 'admin-1' }
    },
    metadata: {
      caseType: 'platform_dispute',
      category: 'cargo_damage',
      desiredOutcome: 'compensation',
      escrowHold: { status: 'held', escrow: 'escrow-1', reason: 'internal', heldAt: new Date('2026-12-01') },
      escrowResolution: { status: 'resolved', escrow: 'escrow-1', escrowReference: 'ESC-1', resolvedInFavorOf: 'split', splitPercentage: 60, resolution: 'Shared fault', resolvedAt: new Date('2026-12-05') },
      escrowRelease: { status: 'failed', error: 'stack trace' }
    },
    ...overrides
  };
}

describe('claims party view', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('claimant sees their evidence, Palmtrent messages and the outcome, without internals', () => {
    const view = toPartyView(disputeRecord(), SHIPPER);

    expect(view.viewerRole).toBe('claimant');
    expect(view.caseType).toBe('platform_dispute');
    expect(view.insurer.package).toBeUndefined();
    expect(view.insurer.submissions).toBeUndefined();
    expect(view.insurer.submissionCount).toBe(1);
    expect(view.insurer.decision).toEqual({ outcome: 'approved', approvedAmount: 250 });
    expect(view.insurer.payment).toEqual({ amount: 250, reference: 'EFT-1' });
    expect(view.respondent).toEqual({ user: TRANSPORTER, name: 'Tino Transport', role: 'transporter' });
    expect(view.documents).toEqual([
      { type: 'photo_damage', name: 'damage.jpg', url: `/api/v1/uploads/claims/${SHIPPER}-evidence-1.jpg` }
    ]);
    expect(view.hiddenDocumentCount).toBe(1);
    expect(view.communication.map(entry => entry.from)).toEqual(['platform', 'claimant']);
    expect(view.statusHistory[1]).toEqual(expect.objectContaining({ status: 'additional_info_required', notes: 'Need invoice' }));
    expect(view.statusHistory[1].changedBy).toBeUndefined();
    expect(view.review).toEqual({ decision: 'info_requested', infoRequested: 'invoice' });
    expect(view.metadata).toEqual({
      caseType: 'platform_dispute',
      category: 'cargo_damage',
      desiredOutcome: 'compensation',
      escrowHold: { status: 'held', heldAt: expect.any(Date) },
      escrowResolution: { resolvedInFavorOf: 'split', splitPercentage: 60, resolution: 'Shared fault', resolvedAt: expect.any(Date) }
    });
  });

  test('respondent sees the case and outcome but not the claimant evidence or private details', () => {
    const view = toPartyView(disputeRecord(), TRANSPORTER);

    expect(view.viewerRole).toBe('respondent');
    expect(view.claimant).toEqual({ user: SHIPPER, name: 'Sam Shipper', role: 'shipper' });
    expect(view.documents.map(doc => doc.name)).toEqual(['pod.jpg']);
    expect(view.hiddenDocumentCount).toBe(1);
    expect(view.communication.map(entry => entry.from)).toEqual(['platform', 'respondent']);
    expect(view.review).toBeUndefined();
    expect(view.assessment).toBeUndefined();
    expect(view.metadata.desiredOutcome).toBeUndefined();
    expect(view.metadata.escrowResolution.splitPercentage).toBe(60);
    expect(view.incident.policeReportNumber).toBeUndefined();
    expect(view.incident.description).toBe('Crates crushed');
    expect(view.statusHistory[1].notes).toBeUndefined();
  });

  test('GET /claims/me lists filed and respondent cases with the viewer-specific view', async () => {
    const asClaimant = disputeRecord();
    const asRespondent = disputeRecord({ _id: 'claim-2', claimant: { user: TRANSPORTER, name: 'Tino', role: 'transporter' }, respondent: { user: SHIPPER, name: 'Sam', role: 'shipper' } });
    const query = chain([asClaimant, asRespondent]);
    InsuranceClaim.find.mockReturnValue(query);
    InsuranceClaim.countDocuments.mockResolvedValue(2);
    const res = response();

    await getMyClaims({ user: { id: SHIPPER }, query: { type: 'dispute', limit: '500' } }, res);

    expect(InsuranceClaim.find).toHaveBeenCalledWith({
      $or: [{ 'claimant.user': SHIPPER }, { 'respondent.user': SHIPPER }],
      'metadata.caseType': 'platform_dispute'
    });
    expect(query.select).toHaveBeenCalledWith('-insurer.package');
    expect(query.limit).toHaveBeenCalledWith(50);
    const { claims, pagination } = res.json.mock.calls[0][0].data;
    expect(claims.map(claim => claim.viewerRole)).toEqual(['claimant', 'respondent']);
    expect(claims[1].documents.map(doc => doc.name)).toEqual(['damage.jpg']);
    expect(claims[1].metadata.desiredOutcome).toBeUndefined();
    expect(pagination).toEqual({ page: 1, limit: 50, total: 2, pages: 1 });
  });

  test('GET /claims/me can list only insurance claims the user responds to', async () => {
    InsuranceClaim.find.mockReturnValue(chain([]));
    InsuranceClaim.countDocuments.mockResolvedValue(0);

    await getMyClaims({ user: { id: SHIPPER }, query: { type: 'insurance', role: 'respondent' } }, response());

    expect(InsuranceClaim.find).toHaveBeenCalledWith({
      $or: [{ 'respondent.user': SHIPPER }],
      'metadata.caseType': { $ne: 'platform_dispute' }
    });
  });

  test('GET /claims/:id gives the respondent the restricted view and refuses strangers', async () => {
    InsuranceClaim.findById.mockReturnValue(chain(disputeRecord()));
    const res = response();
    await getClaim({ user: { id: TRANSPORTER }, params: { claimId: 'claim-1' } }, res);
    expect(res.json.mock.calls[0][0].data).toEqual(expect.objectContaining({ viewerRole: 'respondent', hiddenDocumentCount: 1 }));

    InsuranceClaim.findById.mockReturnValue(chain(disputeRecord()));
    const denied = response();
    await getClaim({ user: { id: STRANGER }, params: { claimId: 'claim-1' } }, denied);
    expect(denied.status).toHaveBeenCalledWith(403);
  });

  test('claimant reply with an own upload moves an insurance claim back to review', async () => {
    const claim = disputeRecord({
      metadata: { caseType: 'insurance_claim' },
      timeline: {},
      communication: [],
      save: jest.fn().mockResolvedValue()
    });
    InsuranceClaim.findById.mockResolvedValue(claim);
    const res = response();

    await addCommunication({
      user: { id: SHIPPER },
      params: { claimId: 'claim-1' },
      body: { message: '  Invoice attached ', attachments: [{ name: 'invoice.jpg', url: `http://api.example/api/v1/uploads/claims/${SHIPPER}-5-x.jpg` }] }
    }, res);

    expect(claim.communication[0]).toEqual(expect.objectContaining({
      from: 'claimant',
      message: 'Invoice attached',
      attachments: [{ name: 'invoice.jpg', url: `/api/v1/uploads/claims/${SHIPPER}-5-x.jpg` }]
    }));
    expect(claim.status).toBe('under_review');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: { status: 'under_review' } }));
  });

  test('messages need text or files, and attachments must be the sender\'s own claim uploads', async () => {
    const claim = disputeRecord({ communication: [], save: jest.fn() });
    InsuranceClaim.findById.mockResolvedValue(claim);

    const empty = response();
    await addCommunication({ user: { id: SHIPPER }, params: { claimId: 'claim-1' }, body: { message: '   ' } }, empty);
    expect(empty.status).toHaveBeenCalledWith(400);

    const foreign = response();
    await addCommunication({
      user: { id: SHIPPER },
      params: { claimId: 'claim-1' },
      body: { message: 'see file', attachments: [{ url: `/api/v1/uploads/claims/${TRANSPORTER}-1-abc.jpg` }] }
    }, foreign);
    expect(foreign.status).toHaveBeenCalledWith(400);
    expect(claim.save).not.toHaveBeenCalled();
  });

  test('document upload rejects files the caller did not upload and hides the claimant evidence from respondents', async () => {
    const claim = disputeRecord({ save: jest.fn().mockResolvedValue() });
    InsuranceClaim.findById.mockResolvedValue(claim);

    const stolen = response();
    await uploadDocument({
      user: { id: TRANSPORTER },
      params: { claimId: 'claim-1' },
      body: { documentType: 'other', documentUrl: `/api/v1/uploads/claims/${SHIPPER}-evidence-1.jpg` }
    }, stolen);
    expect(stolen.status).toHaveBeenCalledWith(400);

    const res = response();
    await uploadDocument({
      user: { id: TRANSPORTER },
      params: { claimId: 'claim-1' },
      body: { documentType: 'not-a-type', documentName: 'statement.jpg', documentUrl: `/api/v1/uploads/claims/${TRANSPORTER}-9-z.jpg` }
    }, res);

    expect(claim.documents[claim.documents.length - 1]).toEqual(expect.objectContaining({
      type: 'other',
      name: 'statement.jpg',
      url: `/api/v1/uploads/claims/${TRANSPORTER}-9-z.jpg`
    }));
    const { documents } = res.json.mock.calls[0][0].data;
    expect(documents.map(doc => doc.name)).toEqual(['pod.jpg', 'statement.jpg']);
    // A respondent upload does not answer the claimant's info request
    expect(claim.status).toBe('additional_info_required');
  });
});
