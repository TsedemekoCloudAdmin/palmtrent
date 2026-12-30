// Cross-border document compliance for one booking: which required documents
// are still missing or were rejected. Used by the compliance endpoint and, when
// admin turns it on (Settings > Pricing > Cross-border), to block pickup.

// Booking.crossBorder.requiredDocuments only has flags for these four documents
const LEGACY_REQUIRED_FLAGS = ['commercialInvoice', 'packingList', 'certificateOrigin', 'cargoManifest'];

function getCrossBorderCompliance(booking) {
  const crossBorder = booking?.crossBorder || {};
  // Destination checklist captured at booking; older bookings only have the flags
  const checklist = crossBorder.requiredDocumentList || [];
  const legacyFlags = crossBorder.requiredDocuments || {};
  const required = checklist.length
    ? checklist.filter(doc => doc.required).map(doc => doc.key)
    : LEGACY_REQUIRED_FLAGS.filter(flag => legacyFlags[flag] === true);
  const documents = crossBorder.documents || [];
  const uploadedTypes = new Set(documents.filter(doc => ['uploaded', 'verified'].includes(doc.status)).map(doc => doc.type));
  const missing = required.filter(type => !uploadedTypes.has(type));
  // A rejected copy only blocks while no newer copy of that type is uploaded
  const rejected = documents.filter(doc => doc.status === 'rejected' && !uploadedTypes.has(doc.type));
  const verifiedCount = documents.filter(doc => doc.status === 'verified').length;

  return {
    ready: missing.length === 0 && rejected.length === 0,
    required,
    missing,
    rejected,
    verifiedCount,
    documents
  };
}

function documentLabel(booking, key) {
  const entry = (booking?.crossBorder?.requiredDocumentList || []).find(doc => doc.key === key);
  return entry?.name || key;
}

async function requiresDocumentsBeforePickup() {
  try {
    const pricingService = require('./pricingService');
    const config = await pricingService.getActivePricingConfig();
    return config?.crossBorder?.requireDocumentsBeforePickup === true;
  } catch (error) {
    console.error('Cross-border pickup setting unavailable:', error.message);
    return false;
  }
}

// Throws a 403 (code CROSS_BORDER_DOCUMENTS_REQUIRED) when the setting is on and
// the booking's documents are not all uploaded. Domestic bookings always pass.
async function assertCrossBorderDocumentsReady(booking) {
  if (!booking?.crossBorder?.enabled) return;
  if (!(await requiresDocumentsBeforePickup())) return;

  const compliance = getCrossBorderCompliance(booking);
  if (compliance.ready) return;

  const problems = [];
  if (compliance.missing.length) {
    problems.push(`not uploaded: ${compliance.missing.map(key => documentLabel(booking, key)).join(', ')}`);
  }
  if (compliance.rejected.length) {
    problems.push(`rejected: ${compliance.rejected.map(doc => doc.name || documentLabel(booking, doc.type)).join(', ')}`);
  }
  const error = new Error(`This cross-border trip cannot be picked up until its documents are in order (${problems.join('; ')}). Ask the shipper to upload them in the app.`);
  error.statusCode = 403;
  error.code = 'CROSS_BORDER_DOCUMENTS_REQUIRED';
  error.details = { missing: compliance.missing, rejected: compliance.rejected.map(doc => doc.type) };
  throw error;
}

module.exports = {
  LEGACY_REQUIRED_FLAGS,
  getCrossBorderCompliance,
  requiresDocumentsBeforePickup,
  assertCrossBorderDocumentsReady
};
