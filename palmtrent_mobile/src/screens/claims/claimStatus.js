// Plain-language wording for claim and dispute statuses. Both are InsuranceClaim
// records: platform disputes (metadata.caseType 'platform_dispute') are settled by
// Palmtrent through escrow; insurance claims are reviewed by Palmtrent, then
// decided and paid by the insurer.

export const TONES = {
  action: { color: '#c2410c', bg: '#ffedd5', icon: 'priority-high' },
  progress: { color: '#1d4ed8', bg: '#dbeafe', icon: 'hourglass-top' },
  insurer: { color: '#6d28d9', bg: '#ede9fe', icon: 'shield' },
  success: { color: '#15803d', bg: '#dcfce7', icon: 'check-circle' },
  negative: { color: '#b91c1c', bg: '#fee2e2', icon: 'cancel' },
  neutral: { color: '#475569', bg: '#f1f5f9', icon: 'remove-circle-outline' }
};

export const CLOSED_STATUSES = ['paid', 'closed', 'withdrawn', 'rejected', 'insurer_rejected'];

export const isDispute = (claim) => (claim?.caseType || claim?.metadata?.caseType) === 'platform_dispute';

const INSURANCE_STATUS = {
  draft: { label: 'Draft', tone: 'neutral', next: 'Add photos of the damage and submit the claim so Palmtrent can review it.' },
  submitted: { label: 'Received', tone: 'progress', next: 'Palmtrent will check your claim and evidence before sending it to the insurer.' },
  under_review: { label: 'Palmtrent reviewing', tone: 'progress', next: 'Palmtrent is checking your claim and evidence. If anything is missing we will ask you here.' },
  additional_info_required: { label: 'More info needed', tone: 'action', next: 'Palmtrent needs more information before it can send your claim to the insurer. Reply below or attach photos or documents.' },
  approved_for_submission: { label: 'Approved by Palmtrent', tone: 'progress', next: 'Your claim passed Palmtrent review and is being sent to the insurer.' },
  submitted_to_insurer: { label: 'With insurer', tone: 'insurer', next: 'The insurer is assessing your claim. They decide the amount and pay you directly. We will tell you as soon as they decide.' },
  insurer_approved: { label: 'Insurer approved', tone: 'success', next: 'The insurer approved your claim. Payment comes directly from the insurer; we will confirm here once it is paid.' },
  insurer_partially_approved: { label: 'Insurer partly approved', tone: 'success', next: 'The insurer approved part of your claim. Payment of the approved amount comes directly from the insurer.' },
  insurer_rejected: { label: 'Insurer rejected', tone: 'negative', next: 'The insurer did not accept this claim. See their reason below. Message Palmtrent if you have questions.' },
  rejected: { label: 'Not sent to insurer', tone: 'negative', next: 'Palmtrent did not send this claim to the insurer. See the reason below. Message us if you think this is wrong.' },
  paid: { label: 'Paid by insurer', tone: 'success', next: 'The insurer has paid this claim. It is now closed.' },
  approved: { label: 'Approved', tone: 'success', next: 'This claim was approved.' },
  partially_approved: { label: 'Partly approved', tone: 'success', next: 'Part of this claim was approved.' },
  closed: { label: 'Closed', tone: 'neutral', next: 'This claim is closed.' },
  withdrawn: { label: 'Withdrawn', tone: 'neutral', next: 'This claim was withdrawn and will not be processed.' }
};

const DISPUTE_STATUS = {
  draft: { label: 'Draft', tone: 'neutral', next: 'Finish and submit the dispute.' },
  submitted: { label: 'Received', tone: 'progress', next: 'The Palmtrent dispute desk will review the case, usually within 24 hours. Payment for the job is on hold until it is settled.' },
  under_review: { label: 'Being reviewed', tone: 'progress', next: 'The dispute desk is reviewing both sides. Payment for the job stays on hold until a decision.' },
  additional_info_required: { label: 'More info needed', tone: 'action', next: 'The dispute desk needs more information. Reply below or attach photos or documents.' },
  approved: { label: 'Decided: upheld', tone: 'success', next: 'The dispute desk upheld the dispute. The held payment is settled as shown below.' },
  partially_approved: { label: 'Decided: partly upheld', tone: 'success', next: 'The dispute desk partly upheld the dispute. The held payment is shared as shown below.' },
  rejected: { label: 'Decided: not upheld', tone: 'negative', next: 'The dispute desk did not uphold the dispute. See the outcome below.' },
  paid: { label: 'Settled and paid', tone: 'success', next: 'Palmtrent has paid out the settlement. This case is closed.' },
  closed: { label: 'Closed', tone: 'neutral', next: 'This dispute is closed.' },
  withdrawn: { label: 'Withdrawn', tone: 'neutral', next: 'This dispute was withdrawn.' }
};

const RESPONDENT_NEXT = {
  submitted: 'A dispute was filed about this job. The Palmtrent dispute desk will review it and may ask for your side. You can reply below.',
  under_review: 'The dispute desk is reviewing the case. You can add your side or evidence below.',
  additional_info_required: 'The dispute desk asked for more information. If the request is for you, reply below.',
  submitted_to_insurer: 'The claim is with the insurer, who decides and pays. You do not need to do anything unless Palmtrent contacts you.'
};

export const statusInfo = (claim) => {
  const table = isDispute(claim) ? DISPUTE_STATUS : INSURANCE_STATUS;
  const status = claim?.status;
  const entry = table[status] || {
    label: String(status || 'Unknown').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()),
    tone: 'neutral',
    next: ''
  };
  const respondent = claim?.viewerRole === 'respondent';
  return {
    ...entry,
    ...TONES[entry.tone],
    next: (respondent && RESPONDENT_NEXT[status]) || entry.next
  };
};

// Whether the viewer is expected to act (reply or upload)
export const needsReply = (claim) => (
  claim?.status === 'additional_info_required' && (isDispute(claim) || claim?.viewerRole !== 'respondent')
);

// Progress steps for the stepper on the detail screen
const INSURANCE_STEPS = [
  { key: 'received', label: 'Received', statuses: ['draft', 'submitted'] },
  { key: 'review', label: 'Palmtrent review', statuses: ['under_review', 'additional_info_required', 'rejected', 'approved_for_submission'] },
  { key: 'insurer', label: 'With insurer', statuses: ['submitted_to_insurer'] },
  { key: 'decision', label: 'Insurer decision', statuses: ['insurer_approved', 'insurer_partially_approved', 'insurer_rejected'] },
  { key: 'paid', label: 'Paid', statuses: ['paid'] }
];

const DISPUTE_STEPS = [
  { key: 'received', label: 'Received', statuses: ['draft', 'submitted'] },
  { key: 'review', label: 'Review', statuses: ['under_review', 'additional_info_required'] },
  { key: 'decision', label: 'Decision', statuses: ['approved', 'partially_approved', 'rejected'] },
  { key: 'settled', label: 'Settled', statuses: ['paid', 'closed'] }
];

export const progressSteps = (claim) => {
  const steps = isDispute(claim) ? DISPUTE_STEPS : INSURANCE_STEPS;
  const index = steps.findIndex((step) => step.statuses.includes(claim?.status));
  return { steps, current: index };
};

export const formatMoney = (amount, currency = 'USD') => {
  const value = Number(amount);
  if (!Number.isFinite(value)) return '';
  return `${currency} ${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

export const formatDate = (value, withTime = false) => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const day = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  if (!withTime) return day;
  return `${day}, ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
};

export const caseTitle = (claim) => {
  if (isDispute(claim)) {
    const category = claim?.metadata?.category;
    return category ? `Dispute: ${String(category).replace(/_/g, ' ')}` : 'Dispute';
  }
  const incident = claim?.incident?.type;
  return incident ? `Insurance claim: ${String(incident).replace(/_/g, ' ')}` : 'Insurance claim';
};

export const bookingReference = (claim) => (
  claim?.booking?.bookingReference || ''
);

// Headline amount: paid > approved > claimed
export const headlineAmount = (claim) => {
  const payment = claim?.insurer?.payment;
  if (payment?.amount) return { label: isDispute(claim) ? 'Paid' : 'Paid by insurer', value: formatMoney(payment.amount, payment.currency || 'USD') };
  const approved = claim?.insurer?.decision?.approvedAmount || claim?.settlement?.approvedAmount;
  if (approved) return { label: 'Approved', value: formatMoney(approved) };
  if (claim?.cargo?.claimedValue) return { label: 'Claimed', value: formatMoney(claim.cargo.claimedValue) };
  return null;
};
