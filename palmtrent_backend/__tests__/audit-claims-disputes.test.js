jest.mock('../models/InsuranceClaim', () => {
  const InsuranceClaim = jest.fn();
  InsuranceClaim.findOne = jest.fn();
  InsuranceClaim.findById = jest.fn();
  return InsuranceClaim;
});

jest.mock('../models/Booking', () => ({
  findById: jest.fn()
}));

jest.mock('../services/auditService', () => ({
  recordAudit: jest.fn()
}));

jest.mock('../services/escrowService', () => ({
  raiseDispute: jest.fn(),
  getEscrowByBooking: jest.fn(),
  resolveDispute: jest.fn()
}));

jest.mock('../services/notificationService', () => ({
  notify: jest.fn(() => Promise.resolve())
}));

jest.mock('../services/insurerClaimService', () => ({
  submitToInsurer: jest.fn(),
  resolvePolicy: jest.fn(),
  resolveProvider: jest.fn()
}));

const InsuranceClaim = require('../models/InsuranceClaim');
const Booking = require('../models/Booking');
const escrowService = require('../services/escrowService');
const notificationService = require('../services/notificationService');
const {
  withdrawClaim,
  applyClaimStatusUpdate,
  submitClaim
} = require('../controllers/claimsController');

const adminReq = { user: { id: 'admin-1', userType: 'admin' } };

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function dispute(overrides = {}) {
  return {
    _id: 'dispute-1',
    claimReference: 'DSP-1',
    booking: 'booking-1',
    status: 'submitted',
    claimant: { user: { toString: () => 'shipper-1' }, role: 'shipper' },
    respondent: { user: 'transporter-1', role: 'transporter' },
    timeline: {},
    sla: {},
    settlement: {},
    statusHistory: [],
    metadata: {
      caseType: 'platform_dispute',
      previousBookingStatus: 'in_transit',
      escrowHold: { status: 'held' }
    },
    save: jest.fn().mockResolvedValue(),
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  InsuranceClaim.findOne.mockResolvedValue(null);
});

describe('withdrawing a platform dispute', () => {
  test('hands the escrow back to the normal flow and un-freezes the booking', async () => {
    const claim = dispute();
    const booking = { _id: 'booking-1', status: 'disputed', save: jest.fn().mockResolvedValue() };
    InsuranceClaim.findById.mockResolvedValue(claim);
    Booking.findById.mockResolvedValue(booking);
    escrowService.getEscrowByBooking.mockResolvedValue({ _id: 'escrow-1', status: 'disputed' });
    escrowService.resolveDispute.mockResolvedValue({ _id: 'escrow-1', status: 'pending_release', releaseConditions: {} });
    const res = response();

    await withdrawClaim({ params: { claimId: 'dispute-1' }, user: { id: 'shipper-1' } }, res);

    expect(claim.status).toBe('withdrawn');
    expect(escrowService.resolveDispute).toHaveBeenCalledWith('escrow-1', expect.stringContaining('withdrawn'), 'transporter');
    expect(claim.metadata.escrowRelease.status).toBe('released_to_normal_flow');
    expect(booking.status).toBe('in_transit');
    expect(booking.save).toHaveBeenCalled();
    expect(notificationService.notify).toHaveBeenCalledWith(
      'transporter-1', 'claim_update', 'Dispute withdrawn', expect.any(String), expect.any(Object)
    );
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('cannot withdraw once a partial ruling has been made', async () => {
    InsuranceClaim.findById.mockResolvedValue(dispute({ status: 'partially_approved' }));
    const res = response();

    await withdrawClaim({ params: { claimId: 'dispute-1' }, user: { id: 'shipper-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(escrowService.resolveDispute).not.toHaveBeenCalled();
  });
});

describe('dispute status transitions', () => {
  test('a closed dispute cannot be reopened', async () => {
    const claim = dispute({ status: 'closed' });
    await expect(applyClaimStatusUpdate(claim, { status: 'under_review' }, adminReq))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(claim.save).not.toHaveBeenCalled();
  });

  test('a ruled dispute cannot be ruled again', async () => {
    const claim = dispute({ status: 'rejected' });
    await expect(applyClaimStatusUpdate(claim, {
      status: 'approved',
      escrowResolution: { resolution: 'Changed mind', resolvedInFavorOf: 'shipper' }
    }, adminReq)).rejects.toMatchObject({ statusCode: 409 });
    expect(escrowService.resolveDispute).not.toHaveBeenCalled();
  });

  test('a ruling on a dispute holding escrow must settle the escrow', async () => {
    const claim = dispute({ status: 'under_review' });
    await expect(applyClaimStatusUpdate(claim, { status: 'approved' }, adminReq))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(claim.save).not.toHaveBeenCalled();
  });

  test('requires a status', async () => {
    await expect(applyClaimStatusUpdate(dispute(), {}, adminReq)).rejects.toMatchObject({ statusCode: 400 });
  });

  test('closing an open dispute without a ruling releases its escrow hold', async () => {
    const claim = dispute({ status: 'under_review' });
    Booking.findById.mockResolvedValue({ _id: 'booking-1', status: 'disputed', save: jest.fn() });
    escrowService.getEscrowByBooking.mockResolvedValue({ _id: 'escrow-1', status: 'disputed' });
    escrowService.resolveDispute.mockResolvedValue({ _id: 'escrow-1', status: 'pending_release', releaseConditions: {} });

    await applyClaimStatusUpdate(claim, { status: 'closed' }, adminReq);

    expect(claim.status).toBe('closed');
    expect(escrowService.resolveDispute).toHaveBeenCalledWith('escrow-1', expect.stringContaining('closed without a ruling'), 'transporter');
  });

  test('a ruling restores the booking status the dispute froze', async () => {
    const claim = dispute({ status: 'under_review' });
    const booking = { _id: 'booking-1', status: 'disputed', save: jest.fn().mockResolvedValue() };
    Booking.findById.mockResolvedValue(booking);
    escrowService.getEscrowByBooking.mockResolvedValue({ _id: 'escrow-1', status: 'disputed' });
    escrowService.resolveDispute.mockResolvedValue({ _id: 'escrow-1', status: 'pending_release' });

    await applyClaimStatusUpdate(claim, {
      status: 'rejected',
      rejection: { reason: 'No evidence of damage' },
      escrowResolution: { resolution: 'No evidence of damage', resolvedInFavorOf: 'transporter' }
    }, adminReq);

    expect(booking.status).toBe('in_transit');
  });
});

describe('insurance claim SLA', () => {
  test('SLA deadlines are measured from submission, not from the draft', async () => {
    const claim = {
      _id: 'claim-1',
      claimReference: 'CLM-1',
      booking: 'booking-1',
      status: 'draft',
      claimant: { user: { toString: () => 'shipper-1' } },
      documents: [{ type: 'photo_damage', url: '/api/v1/uploads/claims/shipper-1-a.jpg' }],
      timeline: {},
      metadata: { caseType: 'insurance_claim' },
      setSLADeadlines: jest.fn(),
      save: jest.fn().mockResolvedValue()
    };
    InsuranceClaim.findById.mockResolvedValue(claim);
    Booking.findById.mockResolvedValue({ _id: 'booking-1' });
    escrowService.raiseDispute.mockResolvedValue({ _id: 'escrow-1', escrowReference: 'ESC-1' });
    const res = response();

    await submitClaim({ params: { claimId: 'claim-1' }, user: { id: 'shipper-1' } }, res);

    expect(claim.status).toBe('submitted');
    expect(claim.setSLADeadlines).toHaveBeenCalled();
  });
});
