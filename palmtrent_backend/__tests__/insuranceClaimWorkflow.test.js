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
  resolveDispute: jest.fn(),
  processRefund: jest.fn(),
  processPartialRefund: jest.fn()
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
const escrowService = require('../services/escrowService');
const notificationService = require('../services/notificationService');
const insurerClaimService = require('../services/insurerClaimService');
const {
  reviewInsuranceClaim,
  submitInsuranceClaimToInsurer,
  recordInsurerDecision,
  recordInsurerPayment,
  adminUpdateStatus
} = require('../controllers/claimsController');

const req = { user: { id: 'admin-1', userType: 'admin' } };

function insuranceClaim(overrides = {}) {
  return {
    _id: 'claim-1',
    claimReference: 'CLM-1',
    booking: 'booking-1',
    status: 'submitted',
    claimant: { user: 'shipper-1', role: 'shipper' },
    respondent: { user: 'transporter-1', role: 'transporter' },
    cargo: { claimedValue: 500 },
    timeline: {},
    sla: { acknowledgementDue: new Date(Date.now() + 60 * 60 * 1000) },
    insurer: { providerName: 'Zimnat Lion Insurance' },
    settlement: {},
    communication: [],
    metadata: { caseType: 'insurance_claim', escrowHold: { status: 'held', escrow: 'escrow-1' } },
    save: jest.fn(function save() { return Promise.resolve(this); }),
    ...overrides
  };
}

function sentSubmission(claim) {
  return jest.fn(async (target) => {
    const submission = { method: 'email', recipient: 'claims@zimnat.co.zw', status: 'sent', sentAt: new Date() };
    target.insurer.submissions = [...(target.insurer.submissions || []), submission];
    target.insurer.submittedAt = target.insurer.submittedAt || submission.sentAt;
    return submission;
  });
}

function notifiedUsers() {
  return notificationService.notify.mock.calls.map(([userId, type, title]) => ({ userId, type, title }));
}

describe('insurance claim workflow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    InsuranceClaim.findOne.mockResolvedValue(null);
  });

  describe('Palmtrent review', () => {
    test('approving sends the package to the insurer and marks it submitted_to_insurer', async () => {
      const claim = insuranceClaim({ status: 'under_review' });
      insurerClaimService.submitToInsurer.mockImplementation(sentSubmission(claim));

      const { submission } = await reviewInsuranceClaim(claim, { action: 'approve', notes: 'Evidence complete' }, req);

      expect(insurerClaimService.submitToInsurer).toHaveBeenCalledWith(claim, { actorId: 'admin-1', resend: false });
      expect(submission.status).toBe('sent');
      expect(claim.status).toBe('submitted_to_insurer');
      expect(claim.review).toEqual(expect.objectContaining({ decision: 'approved_for_submission', reviewedBy: 'admin-1' }));
      expect(claim.timeline.submittedToInsurerAt).toBeInstanceOf(Date);
      expect(claim.save).toHaveBeenCalledTimes(2);
      expect(notifiedUsers()).toEqual([
        { userId: 'shipper-1', type: 'claim_update', title: 'Claim approved for submission' },
        { userId: 'shipper-1', type: 'claim_update', title: 'Claim sent to your insurer' }
      ]);
      expect(escrowService.resolveDispute).not.toHaveBeenCalled();
    });

    test('a failed delivery keeps the claim approved_for_submission so it can be re-sent', async () => {
      const claim = insuranceClaim();
      insurerClaimService.submitToInsurer.mockResolvedValueOnce({ method: 'email', status: 'failed', error: 'Email provider is not configured' });

      await reviewInsuranceClaim(claim, { action: 'approve' }, req);
      expect(claim.status).toBe('approved_for_submission');

      insurerClaimService.submitToInsurer.mockImplementation(sentSubmission(claim));
      const { submission } = await submitInsuranceClaimToInsurer(claim, req);

      expect(submission.status).toBe('sent');
      expect(claim.status).toBe('submitted_to_insurer');
    });

    test('re-sending after submission records another delivery without changing status', async () => {
      const claim = insuranceClaim({ status: 'submitted_to_insurer' });
      insurerClaimService.submitToInsurer.mockImplementation(sentSubmission(claim));

      await submitInsuranceClaimToInsurer(claim, req);

      expect(insurerClaimService.submitToInsurer).toHaveBeenCalledWith(claim, { actorId: 'admin-1', resend: true });
      expect(claim.status).toBe('submitted_to_insurer');
      expect(notificationService.notify).not.toHaveBeenCalled();
    });

    test('requesting more information notes the request and notifies the claimant', async () => {
      const claim = insuranceClaim();

      await reviewInsuranceClaim(claim, { action: 'request_info', infoRequested: 'Upload the police report' }, req);

      expect(claim.status).toBe('additional_info_required');
      expect(claim.timeline.additionalInfoRequestedAt).toBeInstanceOf(Date);
      expect(claim.communication[0]).toEqual(expect.objectContaining({ from: 'platform' }));
      expect(notifiedUsers()).toEqual([{ userId: 'shipper-1', type: 'claim_update', title: 'More information needed' }]);
    });

    test('rejection requires a reason and returns the escrow to its normal flow', async () => {
      const claim = insuranceClaim({ status: 'under_review' });
      await expect(reviewInsuranceClaim(claim, { action: 'reject' }, req)).rejects.toMatchObject({ statusCode: 400 });

      escrowService.getEscrowByBooking.mockResolvedValue({ _id: 'escrow-1', status: 'disputed' });
      escrowService.resolveDispute.mockResolvedValue({
        _id: 'escrow-1', escrowReference: 'ESC-1', status: 'pending_release', releaseConditions: { deliveryConfirmed: true }
      });

      await reviewInsuranceClaim(claim, { action: 'reject', reason: 'Cargo type excluded by policy' }, req);

      expect(claim.status).toBe('rejected');
      expect(claim.rejection.reason).toBe('Cargo type excluded by policy');
      expect(escrowService.resolveDispute).toHaveBeenCalledWith('escrow-1', expect.stringContaining('rejected'), 'transporter');
      expect(claim.metadata.escrowRelease.status).toBe('released_to_normal_flow');
      expect(insurerClaimService.submitToInsurer).not.toHaveBeenCalled();
    });

    test('rejects out-of-order transitions and platform disputes', async () => {
      await expect(reviewInsuranceClaim(insuranceClaim({ status: 'submitted_to_insurer' }), { action: 'approve' }, req))
        .rejects.toMatchObject({ statusCode: 409 });
      await expect(recordInsurerDecision(insuranceClaim({ status: 'under_review' }), { outcome: 'approved', approvedAmount: 100 }, req))
        .rejects.toMatchObject({ statusCode: 409 });
      await expect(recordInsurerPayment(insuranceClaim({ status: 'submitted_to_insurer' }), { amount: 100, reference: 'R1' }, req))
        .rejects.toMatchObject({ statusCode: 409 });

      const dispute = insuranceClaim({ metadata: { caseType: 'platform_dispute' } });
      await expect(reviewInsuranceClaim(dispute, { action: 'start' }, req)).rejects.toMatchObject({ statusCode: 400 });
    });
  });

  describe('insurer decision', () => {
    test('records a partial approval with the insurer settlement amount', async () => {
      const claim = insuranceClaim({
        status: 'submitted_to_insurer',
        sla: { insurerDecisionDue: new Date(Date.now() + 60 * 60 * 1000) }
      });

      await recordInsurerDecision(claim, { outcome: 'partially_approved', approvedAmount: '320', insurerReference: 'ZIM-CLM-9' }, req);

      expect(claim.status).toBe('insurer_partially_approved');
      expect(claim.insurer.claimReference).toBe('ZIM-CLM-9');
      expect(claim.insurer.decision).toEqual(expect.objectContaining({ outcome: 'partially_approved', approvedAmount: 320, recordedBy: 'admin-1' }));
      expect(claim.settlement.approvedAmount).toBe(320);
      expect(claim.sla.insurerDecisionMet).toBe(true);
      expect(escrowService.resolveDispute).not.toHaveBeenCalled();
      expect(notifiedUsers()).toEqual([{ userId: 'shipper-1', type: 'claim_update', title: 'Insurer approved your claim' }]);
    });

    test('validates the amount and the rejection reason', async () => {
      await expect(recordInsurerDecision(insuranceClaim({ status: 'submitted_to_insurer' }), { outcome: 'approved' }, req))
        .rejects.toMatchObject({ statusCode: 400 });
      await expect(recordInsurerDecision(insuranceClaim({ status: 'submitted_to_insurer' }), { outcome: 'rejected' }, req))
        .rejects.toMatchObject({ statusCode: 400 });
      await expect(recordInsurerDecision(insuranceClaim({ status: 'submitted_to_insurer' }), { outcome: 'maybe' }, req))
        .rejects.toMatchObject({ statusCode: 400 });
    });

    test('an insurer rejection closes the claim and lifts the escrow hold', async () => {
      const claim = insuranceClaim({ status: 'submitted_to_insurer' });
      escrowService.getEscrowByBooking.mockResolvedValue({ _id: 'escrow-1', status: 'disputed' });
      escrowService.resolveDispute.mockResolvedValue({ _id: 'escrow-1', status: 'pending_release', releaseConditions: { deliveryConfirmed: true } });

      await recordInsurerDecision(claim, { outcome: 'rejected', reason: 'Loss outside cover period' }, req);

      expect(claim.status).toBe('insurer_rejected');
      expect(claim.timeline.closedAt).toBeInstanceOf(Date);
      expect(escrowService.resolveDispute).toHaveBeenCalledWith('escrow-1', expect.any(String), 'transporter');
    });
  });

  describe('insurer payment', () => {
    test('closes the claim and releases escrow to the normal flow instead of refunding', async () => {
      const claim = insuranceClaim({ status: 'insurer_approved', insurer: { providerName: 'Zimnat', decision: { approvedAmount: 450 } } });
      escrowService.getEscrowByBooking.mockResolvedValue({ _id: 'escrow-1', status: 'disputed' });
      escrowService.resolveDispute.mockResolvedValue({
        _id: 'escrow-1', escrowReference: 'ESC-1', status: 'pending_release', releaseConditions: { deliveryConfirmed: true }
      });

      await recordInsurerPayment(claim, { amount: 450, reference: 'EFT-778', method: 'bank_transfer', paidAt: '2026-12-20' }, req);

      expect(claim.status).toBe('paid');
      expect(claim.insurer.payment).toEqual(expect.objectContaining({ amount: 450, reference: 'EFT-778', method: 'bank_transfer', recordedBy: 'admin-1' }));
      expect(claim.settlement).toEqual(expect.objectContaining({ netPayment: 450, paymentReference: 'EFT-778' }));
      expect(claim.timeline.closedAt).toBeInstanceOf(Date);
      expect(escrowService.resolveDispute).toHaveBeenCalledWith('escrow-1', expect.stringContaining('Insurer paid'), 'transporter');
      expect(escrowService.processRefund).not.toHaveBeenCalled();
      expect(escrowService.processPartialRefund).not.toHaveBeenCalled();
      expect(claim.metadata.escrowRelease).toEqual(expect.objectContaining({
        status: 'released_to_normal_flow', escrowStatus: 'pending_release', awaitingDeliveryConfirmation: false
      }));
      expect(notifiedUsers().map(entry => entry.userId)).toEqual(['shipper-1', 'transporter-1']);
    });

    test('leaves the escrow disputed while a platform dispute on the booking is open', async () => {
      const claim = insuranceClaim({ status: 'insurer_approved' });
      InsuranceClaim.findOne.mockResolvedValue({ _id: 'dispute-1', claimReference: 'CLM-D', metadata: { caseType: 'platform_dispute' } });

      await recordInsurerPayment(claim, { amount: 200, reference: 'EFT-1' }, req);

      expect(InsuranceClaim.findOne).toHaveBeenCalledWith(expect.objectContaining({ booking: 'booking-1', _id: { $ne: 'claim-1' } }));
      expect(escrowService.getEscrowByBooking).not.toHaveBeenCalled();
      expect(escrowService.resolveDispute).not.toHaveBeenCalled();
      expect(claim.status).toBe('paid');
      expect(claim.metadata.escrowRelease).toEqual(expect.objectContaining({ status: 'deferred', blockingClaimReference: 'CLM-D' }));
    });

    test('skips escrow when the claim never held it', async () => {
      const claim = insuranceClaim({ status: 'insurer_partially_approved', metadata: { caseType: 'insurance_claim', escrowHold: { status: 'not_held' } } });

      await recordInsurerPayment(claim, { amount: 100, reference: 'EFT-2' }, req);

      expect(escrowService.resolveDispute).not.toHaveBeenCalled();
      expect(claim.metadata.escrowRelease.status).toBe('not_applicable');
    });

    test('requires an amount and an insurer payment reference', async () => {
      await expect(recordInsurerPayment(insuranceClaim({ status: 'insurer_approved' }), { amount: 0, reference: 'X' }, req))
        .rejects.toMatchObject({ statusCode: 400 });
      await expect(recordInsurerPayment(insuranceClaim({ status: 'insurer_approved' }), { amount: 50 }, req))
        .rejects.toMatchObject({ statusCode: 400 });
    });
  });

  test('the generic status endpoint refuses Palmtrent settlement of insurance claims', async () => {
    InsuranceClaim.findById.mockResolvedValue(insuranceClaim({ status: 'under_review' }));
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await adminUpdateStatus({
      ...req,
      params: { claimId: 'claim-1' },
      body: { status: 'approved', escrowResolution: { resolution: 'Refund', resolvedInFavorOf: 'shipper' } }
    }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(escrowService.resolveDispute).not.toHaveBeenCalled();
  });
});
