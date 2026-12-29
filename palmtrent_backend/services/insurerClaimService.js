// services/insurerClaimService.js
//
// Palmtrent reviews insurance claims and hands approved ones to the insurer,
// who decides and pays. This service assembles the claim package the insurer
// receives (claim form, evidence, POD, GPS/trip data, police report, driver
// statement) and delivers it. Email is the live channel; deliverByApi is the
// integration point for insurers that later expose a claims API.
const Booking = require('../models/Booking');
const Shipment = require('../models/Shipment');
const InsurancePolicy = require('../models/InsurancePolicy');
const InsuranceProvider = require('../models/InsuranceProvider');
const podService = require('./podService');
const storageService = require('./storageService');
const notificationService = require('./notificationService');

const PACKAGE_VERSION = 1;
const MAX_TRACK_POINTS = 200;
// S3/R2 presigned URLs are capped at 7 days.
const EVIDENCE_LINK_TTL_SECONDS = 7 * 24 * 60 * 60;
// Insurer decision target when the product has no claimProcessingDays (doc: complex cases 5-7 days).
const DEFAULT_INSURER_DECISION_DAYS = 7;

const toId = (value) => (value?._id || value)?.toString?.();
const pointToLatLng = (point) => {
  const [lng, lat] = point?.coordinates || [];
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
};

// Evenly samples a GPS trail down to `max` points, always keeping both ends.
function sampleTrack(points, max = MAX_TRACK_POINTS) {
  if (points.length <= max) return points;
  const step = (points.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, index) => points[Math.round(index * step)]);
}

function publicUrl(url) {
  if (!url || /^https?:\/\//i.test(url)) return url;
  const base = String(process.env.API_PUBLIC_URL || process.env.API_BASE_URL || '').replace(/\/$/, '');
  return base ? `${base}${url.startsWith('/') ? '' : '/'}${url}` : url;
}

// Object-storage evidence gets a time-limited signed link the insurer can open.
// Local uploads stay behind Palmtrent login, so they are flagged for follow-up.
async function evidenceLink(document) {
  if (document.storageKey && document.storageProvider && document.storageProvider !== 'local') {
    try {
      const signed = await storageService.getSignedDownloadUrl(document.storageKey, EVIDENCE_LINK_TTL_SECONDS);
      if (signed?.provider !== 'local' && signed?.url) {
        return { url: signed.url, access: 'signed_link', expiresInSeconds: signed.expiresIn };
      }
    } catch (error) {
      console.error('Claim evidence link signing failed:', error.message);
    }
  }
  return { url: publicUrl(document.url), access: 'palmtrent_request' };
}

async function resolveProvider(claim, booking, policy) {
  const providerId = claim.policy?.providerId || policy?.provider;
  if (providerId) {
    const provider = await InsuranceProvider.findById(toId(providerId));
    if (provider) return provider;
  }
  const code = claim.policy?.providerCode || booking?.insurance?.provider;
  return code ? InsuranceProvider.findOne({ code: String(code).toUpperCase() }) : null;
}

async function resolvePolicy(claim, booking) {
  if (claim.policy?.policyId) {
    const policy = await InsurancePolicy.findById(toId(claim.policy.policyId));
    if (policy) return policy;
  }
  const bookingId = toId(booking?._id || claim.booking);
  if (!bookingId) return null;
  const policyNumber = claim.policy?.policyNumber || booking?.insurance?.policyNumber;
  if (policyNumber) {
    const policy = await InsurancePolicy.findOne({ policyNumber });
    if (policy) return policy;
  }
  return InsurancePolicy.findOne({ booking: bookingId, status: { $in: ['issued', 'active', 'expired'] } })
    .sort({ issuedAt: -1 });
}

async function loadPackageSources(claim) {
  const bookingId = toId(claim.booking);
  const booking = bookingId ? await Booking.findById(bookingId) : null;
  const [policy, shipment, pod] = await Promise.all([
    resolvePolicy(claim, booking),
    bookingId ? Shipment.findOne({ booking: bookingId }) : null,
    bookingId ? podService.getPODByBooking(bookingId).catch(() => null) : null
  ]);
  const provider = await resolveProvider(claim, booking, policy);
  return { booking, policy, provider, shipment, pod };
}

function claimProcessingDays(provider, claim) {
  const product = (provider?.products || []).find(item =>
    (claim.policy?.productCode && item.productCode === claim.policy.productCode) ||
    (!claim.policy?.productCode && item.coverageType === claim.policy?.coverageType)
  );
  return Number(product?.claimProcessingDays) || DEFAULT_INSURER_DECISION_DAYS;
}

// Pure: builds the package from already-loaded records. Evidence links are
// resolved by the caller (see buildClaimPackage) so this stays synchronous.
function assemblePackage(claim, sources = {}, options = {}) {
  const { booking, policy, provider, shipment, pod } = sources;
  const documents = options.documents || (claim.documents || []).map(document => ({
    type: document.type,
    name: document.name,
    url: publicUrl(document.url),
    access: 'palmtrent_request',
    uploadedAt: document.uploadedAt
  }));
  const photos = documents.filter(document => String(document.type || '').startsWith('photo'));
  const policeReports = documents.filter(document => document.type === 'police_report');
  const statementDocuments = documents.filter(document => document.type === 'driver_statement');
  const respondentMessages = (claim.communication || [])
    .filter(entry => entry.from === 'respondent' && entry.message)
    .map(entry => ({ message: entry.message, sentAt: entry.sentAt }));

  const trackPoints = (shipment?.tracking || [])
    .map(entry => {
      const position = pointToLatLng(entry.location);
      return position ? { ...position, timestamp: entry.timestamp, event: entry.event, note: entry.note } : null;
    })
    .filter(Boolean);

  const podSummary = pod ? {
    podReference: pod.podReference,
    completedAt: pod.deliveryDetails?.completedAt,
    receivedBy: pod.deliveryDetails?.receivedBy,
    deliveryLocation: pod.deliveryDetails?.location,
    cargoCondition: pod.cargo?.condition,
    conditionNotes: pod.cargo?.conditionNotes,
    photos: (pod.photos || []).map(photo => ({
      type: photo.type, url: publicUrl(photo.url), caption: photo.caption, takenAt: photo.takenAt, coordinates: photo.coordinates
    })),
    receiverSigned: !!pod.signatures?.receiver?.image,
    transporterSigned: !!pod.signatures?.transporter?.image,
    verification: pod.verification,
    pdfUrl: publicUrl(pod.pdfUrl)
  } : shipment?.proofOfDelivery?.receivedAt || shipment?.deliveryDetails?.confirmedAt ? {
    completedAt: shipment.proofOfDelivery?.receivedAt || shipment.deliveryDetails?.confirmedAt,
    receivedBy: { name: shipment.proofOfDelivery?.receivedBy || shipment.deliveryDetails?.receiverName },
    conditionNotes: shipment.proofOfDelivery?.notes || shipment.deliveryDetails?.notes,
    photos: [...(shipment.proofOfDelivery?.photos || []), ...(shipment.deliveryDetails?.photos || [])]
      .map(url => ({ type: 'cargo_delivered', url: publicUrl(url) })),
    receiverSigned: !!(shipment.proofOfDelivery?.signature || shipment.deliveryDetails?.signature)
  } : null;

  const policeApplicable = ['theft', 'loss'].includes(claim.incident?.type) || !!claim.incident?.reportedToPolice;

  return {
    packageVersion: PACKAGE_VERSION,
    generatedAt: new Date().toISOString(),
    submittedBy: 'Palmtrent (claims facilitator; the insurer decides and pays the claim)',
    claim: {
      reference: claim.claimReference,
      palmtrentClaimId: toId(claim._id),
      insurerClaimReference: claim.insurer?.claimReference,
      incident: {
        type: claim.incident?.type,
        description: claim.incident?.description,
        dateOccurred: claim.incident?.dateOccurred,
        discoveredAt: claim.incident?.discoveredAt,
        location: claim.incident?.locationDescription,
        coordinates: pointToLatLng(claim.incident?.location),
        reportedWithin24Hours: claim.timeline?.reportedWithin24Hours
      },
      cargo: {
        description: claim.cargo?.description,
        declaredValue: claim.cargo?.declaredValue,
        claimedValue: claim.cargo?.claimedValue,
        itemsAffected: (claim.cargo?.itemsAffected || []).map(item => ({
          name: item.name, quantity: item.quantity, unitValue: item.unitValue, totalValue: item.totalValue, condition: item.condition
        }))
      },
      submittedAt: claim.timeline?.submittedAt
    },
    claimant: {
      name: claim.claimant?.name,
      email: claim.claimant?.email,
      phone: claim.claimant?.phone,
      role: claim.claimant?.role
    },
    respondent: claim.respondent?.user ? {
      name: claim.respondent.name,
      email: claim.respondent.email,
      phone: claim.respondent.phone,
      role: claim.respondent.role
    } : null,
    policy: {
      policyNumber: policy?.policyNumber || claim.policy?.policyNumber || booking?.insurance?.policyNumber,
      providerCode: provider?.code || claim.policy?.providerCode,
      providerName: provider?.displayName || claim.policy?.providerName,
      productCode: claim.policy?.productCode,
      productName: claim.policy?.productName,
      coverageType: policy?.coverageType || claim.policy?.coverageType,
      coverageAmount: policy?.coverageAmount ?? booking?.insurance?.coverage,
      coveragePercentage: claim.policy?.coveragePercentage,
      premium: policy?.premium ?? claim.policy?.premium,
      excess: policy?.excess ?? claim.policy?.excess,
      effectiveFrom: policy?.effectiveFrom,
      expiresAt: policy?.expiresAt,
      certificateUrl: publicUrl(policy?.documentUrl)
    },
    booking: booking ? {
      reference: booking.bookingReference,
      status: booking.status,
      cargo: {
        type: booking.cargoDetails?.type,
        description: booking.cargoDetails?.description,
        weight: booking.cargoDetails?.weight,
        value: booking.cargoDetails?.value,
        pickupPhotos: (booking.cargoDetails?.photos || []).map(publicUrl)
      },
      route: {
        pickup: { address: booking.route?.pickup?.address, coordinates: pointToLatLng(booking.route?.pickup?.coordinates), date: booking.route?.pickup?.date },
        delivery: { address: booking.route?.delivery?.address, coordinates: pointToLatLng(booking.route?.delivery?.coordinates), deadline: booking.route?.delivery?.deadline },
        distanceKm: booking.route?.distance
      },
      pickupDate: booking.pickupDate,
      deliveryDate: booking.deliveryDate,
      vehicleType: booking.vehicleType
    } : null,
    evidence: { photos, documents },
    policeReport: {
      applicable: policeApplicable,
      reported: !!claim.incident?.reportedToPolice,
      reportNumber: claim.incident?.policeReportNumber,
      documents: policeReports
    },
    proofOfDelivery: podSummary,
    trip: shipment ? {
      status: shipment.status,
      actualPickupTime: shipment.schedule?.actualPickupTime || shipment.pickupDetails?.confirmedAt,
      actualDeliveryTime: shipment.schedule?.actualDeliveryTime || shipment.deliveryDetails?.confirmedAt,
      pickupEvidence: {
        photos: (shipment.pickupDetails?.photos || []).map(publicUrl),
        notes: shipment.pickupDetails?.notes,
        confirmedAt: shipment.pickupDetails?.confirmedAt
      },
      statusHistory: (shipment.statusHistory || []).map(entry => ({ status: entry.status, timestamp: entry.timestamp, notes: entry.notes })),
      gpsTrack: {
        totalPoints: trackPoints.length,
        first: trackPoints[0] || null,
        last: trackPoints[trackPoints.length - 1] || null,
        points: sampleTrack(trackPoints)
      }
    } : null,
    driverStatement: {
      messages: respondentMessages,
      documents: statementDocuments
    },
    palmtrentReview: {
      reviewedAt: claim.review?.reviewedAt,
      notes: claim.review?.notes
    },
    checklist: {
      claimForm: true,
      photos: photos.length > 0,
      proofOfDelivery: !!podSummary,
      gpsTrack: trackPoints.length > 0,
      policeReport: policeApplicable ? (policeReports.length > 0 || !!claim.incident?.policeReportNumber) : 'not_applicable',
      driverStatement: respondentMessages.length > 0 || statementDocuments.length > 0
    }
  };
}

async function buildClaimPackage(claim, preloaded = null) {
  const sources = preloaded || await loadPackageSources(claim);
  const documents = await Promise.all((claim.documents || []).map(async document => ({
    type: document.type,
    name: document.name,
    ...(await evidenceLink(document)),
    uploadedAt: document.uploadedAt
  })));
  return { claimPackage: assemblePackage(claim, sources, { documents }), sources };
}

function cleanPdfText(value) {
  return String(value ?? '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .slice(0, 110);
}

function packageSummaryLines(claimPackage) {
  const { claim, claimant, policy, booking, proofOfDelivery, trip, policeReport, checklist, evidence } = claimPackage;
  const yesNo = value => (value === 'not_applicable' ? 'n/a' : value ? 'yes' : 'no');
  return [
    `Insurance Claim ${claim.reference}`,
    `Submitted by Palmtrent on ${claimPackage.generatedAt}`,
    '',
    `Policy: ${policy.policyNumber || 'N/A'} (${policy.providerName || policy.providerCode || 'N/A'})`,
    `Coverage: ${policy.coverageType || 'N/A'}, amount ${policy.coverageAmount ?? 'N/A'}, excess ${policy.excess ?? 0}`,
    `Claimant: ${claimant.name || 'N/A'} (${claimant.role}) ${claimant.phone || ''} ${claimant.email || ''}`,
    `Booking: ${booking?.reference || 'N/A'}`,
    `Route: ${booking?.route?.pickup?.address || 'N/A'} -> ${booking?.route?.delivery?.address || 'N/A'}`,
    `Cargo: ${claim.cargo.description || booking?.cargo?.type || 'N/A'}`,
    `Declared value: ${claim.cargo.declaredValue ?? 'N/A'}  Claimed value: ${claim.cargo.claimedValue ?? 'N/A'}`,
    '',
    `Incident: ${claim.incident.type} on ${claim.incident.dateOccurred ? new Date(claim.incident.dateOccurred).toISOString() : 'N/A'}`,
    `Location: ${claim.incident.location || 'N/A'}`,
    `Description: ${claim.incident.description || ''}`,
    `Police report: ${policeReport.reportNumber || (policeReport.applicable ? 'not provided' : 'n/a')}`,
    '',
    `POD: ${proofOfDelivery ? `${proofOfDelivery.podReference || 'recorded'}, condition ${proofOfDelivery.cargoCondition || 'N/A'}` : 'none'}`,
    `GPS track points: ${trip?.gpsTrack?.totalPoints || 0}`,
    `Evidence files: ${evidence.documents.length} (${evidence.photos.length} photos)`,
    '',
    `Checklist - photos: ${yesNo(checklist.photos)}, POD: ${yesNo(checklist.proofOfDelivery)}, GPS: ${yesNo(checklist.gpsTrack)}, police report: ${yesNo(checklist.policeReport)}, driver statement: ${yesNo(checklist.driverStatement)}`,
    '',
    'Full claim data and evidence links are in the attached JSON file.'
  ];
}

// Single-page text PDF, same minimal writer as the POD generator.
function renderPackagePdf(claimPackage) {
  const lines = packageSummaryLines(claimPackage).slice(0, 45);
  const textOps = lines.map((line, index) => {
    const fontSize = index === 0 ? 16 : 9;
    const move = index === 0 ? '50 790 Td' : '0 -15 Td';
    return `/F1 ${fontSize} Tf ${move} (${cleanPdfText(line)}) Tj`;
  }).join('\n');
  const stream = `BT\n${textOps}\nET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach(offset => { pdf += `${String(offset).padStart(10, '0')} 00000 n \n`; });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf, 'utf8');
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
));

function renderPackageEmail(claimPackage, { resend = false } = {}) {
  const lines = packageSummaryLines(claimPackage);
  const links = claimPackage.evidence.documents
    .filter(document => document.url)
    .map(document => `<li>${escapeHtml(document.type)}: <a href="${escapeHtml(document.url)}">${escapeHtml(document.name || document.url)}</a>${document.access === 'palmtrent_request' ? ' (request from Palmtrent)' : ''}</li>`)
    .join('');
  const subject = `${resend ? '[Resent] ' : ''}Insurance claim ${claimPackage.claim.reference} - policy ${claimPackage.policy.policyNumber || 'N/A'}`;
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 640px;">
      <h2 style="color: #0C2D48;">${escapeHtml(lines[0])}</h2>
      <p>Palmtrent has reviewed this claim and submits it for your decision. Please reply with your claim reference, decision and payment details.</p>
      <pre style="white-space: pre-wrap; font-size: 13px;">${escapeHtml(lines.slice(1).join('\n'))}</pre>
      ${links ? `<h3>Evidence</h3><ul>${links}</ul>` : ''}
    </div>
  `;
  return { subject, html, text: `${lines.join('\n')}\n` };
}

function claimsChannel(provider) {
  const settings = provider?.claimsSubmission || {};
  return {
    method: settings.method || 'email',
    email: settings.email || provider?.contactInfo?.claimsEmail,
    ccEmails: (settings.ccEmails || []).filter(Boolean),
    apiEndpoint: settings.apiEndpoint
  };
}

async function deliverByEmail(claimPackage, provider, options = {}) {
  const channel = claimsChannel(provider);
  if (!channel.email) {
    return { method: 'email', status: 'failed', error: 'Insurer has no claims email configured' };
  }
  const { subject, html, text } = renderPackageEmail(claimPackage, options);
  const reference = claimPackage.claim.reference;
  try {
    const result = await notificationService.sendEmail({
      to: [channel.email, ...channel.ccEmails].join(', '),
      subject,
      html,
      text,
      attachments: [
        { filename: `${reference}-claim.json`, content: JSON.stringify(claimPackage, null, 2), contentType: 'application/json' },
        { filename: `${reference}-summary.pdf`, content: renderPackagePdf(claimPackage), contentType: 'application/pdf' }
      ]
    });
    if (!result?.success) {
      return { method: 'email', recipient: channel.email, status: 'failed', error: result?.reason || 'Email was not sent' };
    }
    return { method: 'email', recipient: channel.email, status: 'sent', messageId: result.messageId };
  } catch (error) {
    return { method: 'email', recipient: channel.email, status: 'failed', error: error.message };
  }
}

// Integration point for insurer claims APIs. No insurer exposes one yet, so
// this reports 'not_supported' and the caller falls back to email. Implement
// per insurer here (POST the package, return { status: 'sent', insurerReference }).
async function deliverByApi(claimPackage, provider) {
  const channel = claimsChannel(provider);
  return {
    method: 'api',
    recipient: channel.apiEndpoint,
    status: 'not_supported',
    error: 'Insurer claims API integration is not implemented yet'
  };
}

// Builds the package, delivers it and records the attempt on the claim
// (unsaved). Returns the submission entry; status 'sent' means delivered.
async function submitToInsurer(claim, { actorId, resend = false } = {}) {
  const { claimPackage, sources } = await buildClaimPackage(claim);
  const { provider } = sources;
  if (!provider) {
    const submission = { method: 'none', status: 'failed', error: 'No insurer is linked to this claim', sentAt: new Date(), sentBy: actorId, resend };
    recordSubmission(claim, submission, claimPackage, provider);
    return submission;
  }

  let result = null;
  if (claimsChannel(provider).method === 'api' && claimsChannel(provider).apiEndpoint) {
    result = await deliverByApi(claimPackage, provider);
  }
  if (!result || result.status !== 'sent') {
    const apiResult = result;
    result = await deliverByEmail(claimPackage, provider, { resend });
    if (apiResult) result.fallbackFrom = `api: ${apiResult.error || apiResult.status}`;
  }

  const submission = { ...result, sentAt: new Date(), sentBy: actorId, resend, packageVersion: PACKAGE_VERSION };
  recordSubmission(claim, submission, claimPackage, provider, claimProcessingDays(provider, claim));
  return submission;
}

// Assigns field by field so Mongoose nested paths are marked modified.
function recordSubmission(claim, submission, claimPackage, provider, decisionDays) {
  if (!claim.insurer) claim.insurer = {};
  if (!claim.sla) claim.sla = {};
  const insurer = claim.insurer;
  insurer.submissions = [...(insurer.submissions || []), submission];
  insurer.lastSubmissionStatus = submission.status;
  insurer.package = claimPackage;
  if (provider) {
    insurer.provider = provider._id;
    insurer.providerCode = provider.code;
    insurer.providerName = provider.displayName;
  }
  if (submission.status === 'sent' && !insurer.submittedAt) {
    insurer.submittedAt = submission.sentAt;
    claim.sla.insurerDecisionDue = new Date(
      submission.sentAt.getTime() + (decisionDays || DEFAULT_INSURER_DECISION_DAYS) * 24 * 60 * 60 * 1000
    );
  }
}

module.exports = {
  PACKAGE_VERSION,
  assemblePackage,
  buildClaimPackage,
  loadPackageSources,
  resolveProvider,
  resolvePolicy,
  renderPackagePdf,
  renderPackageEmail,
  deliverByEmail,
  deliverByApi,
  submitToInsurer,
  claimsChannel
};
