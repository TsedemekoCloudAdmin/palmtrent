const Booking = require('../models/Booking');
const InsurancePolicy = require('../models/InsurancePolicy');
const InsuranceProvider = require('../models/InsuranceProvider');
const { recordAudit } = require('../services/auditService');
const monetizationService = require('../services/monetizationService');
const { isPlatformAdministrator } = require('../utils/platformAccess');

// Fallbacks when a provider has no rate set (insurance doc: 8-10% new, 5% renewals)
const DEFAULT_COMMISSION_RATES = { new: 0.10, renewal: 0.05 };

function commissionRateFor(provider, type) {
  const configured = type === 'renewal' ? provider?.renewalCommissionRate : provider?.commissionRate;
  const rate = Number(configured);
  return configured !== undefined && configured !== null && Number.isFinite(rate) && rate >= 0 && rate <= 1
    ? rate
    : DEFAULT_COMMISSION_RATES[type];
}

// Books Palmtrent's referral commission on the premium (Palmtrent collects the
// premium with the booking and remits the net to the insurer). Idempotent per
// policy; failures are logged so they never block issuing cover.
async function recordReferralCommission(policy, provider, type) {
  try {
    const rate = commissionRateFor(provider, type);
    const amount = Math.round(Number(policy.premium || 0) * rate * 100) / 100;
    if (!(amount > 0)) return null;

    const entry = await monetizationService.recordLedgerEntryOnce(
      { category: 'commission', 'metadata.type': 'insurance_referral', 'metadata.policy': policy._id },
      {
        sourceType: 'booking',
        sourceId: policy.booking,
        user: policy.holder,
        direction: 'credit',
        category: 'commission',
        amount,
        currency: 'USD',
        status: 'posted',
        metadata: {
          type: 'insurance_referral',
          commissionType: type,
          policy: policy._id,
          policyNumber: policy.policyNumber,
          renewalOf: policy.renewalOf,
          provider: provider?._id,
          providerCode: provider?.code,
          premium: Number(policy.premium || 0),
          rate
        }
      }
    );

    policy.commission = { type, rate, amount, ledgerEntry: entry?._id, recordedAt: new Date() };
    await policy.save();
    return entry;
  } catch (error) {
    console.error('Insurance referral commission not recorded:', error.message);
    return null;
  }
}

exports.recordReferralCommission = recordReferralCommission;
exports.commissionRateFor = commissionRateFor;

const LIVE_POLICY_STATUSES = ['draft', 'issued', 'active'];
const MAX_RENEWAL_DAYS = 365;

exports.issuePolicy = async (req, res) => {
  try {
    const { bookingId, providerId, coverageType = 'standard', premium, excess, documentUrl } = req.body;
    const booking = await Booking.findById(bookingId);
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

    const isOwner = booking.user?.toString() === req.user.id || booking.shipper?.toString() === req.user.id;
    if (!isOwner && !isPlatformAdministrator(req.user)) {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }

    // One live policy per booking: a second issue would double the premium
    // and book a second referral commission.
    const livePolicy = await InsurancePolicy.findOne({
      booking: booking._id,
      status: { $in: LIVE_POLICY_STATUSES }
    });
    if (livePolicy) {
      return res.status(409).json({
        success: false,
        message: 'This booking already has an active insurance policy',
        data: { policyId: livePolicy._id, policyNumber: livePolicy.policyNumber }
      });
    }

    const provider = providerId ? await InsuranceProvider.findById(providerId) : null;
    const cargoValue = booking.cargoDetails?.value || 0;

    // Premium and excess are priced by the server; only admins may override them
    const isAdmin = isPlatformAdministrator(req.user);
    const quote = provider ? provider.getQuote(cargoValue, booking.cargoDetails?.type || 'general', coverageType) : null;
    if (provider && !quote && !isAdmin) {
      return res.status(400).json({ success: false, message: 'This provider does not cover this cargo.' });
    }
    const pricedPremium = Number(quote?.premium ?? booking.insurance?.premium ?? 0);
    const pricedExcess = Number(quote?.excess ?? 0);

    // Cover runs from pickup to delivery; 30 days when the delivery date is unknown
    const effectiveFrom = booking.pickupDate ? new Date(booking.pickupDate) : new Date();
    const expiresAt = booking.deliveryDate ? new Date(booking.deliveryDate) : new Date(effectiveFrom);
    if (!booking.deliveryDate || expiresAt <= effectiveFrom) {
      expiresAt.setTime(effectiveFrom.getTime());
      expiresAt.setDate(expiresAt.getDate() + 30);
    }

    const policy = await InsurancePolicy.create({
      booking: booking._id,
      provider: provider?._id,
      holder: booking.user || booking.shipper,
      status: 'issued',
      coverageType,
      cargoValue,
      coverageAmount: Number(quote?.coverageAmount ?? cargoValue),
      premium: isAdmin && premium !== undefined ? Number(premium) : pricedPremium,
      excess: isAdmin && excess !== undefined ? Number(excess) : pricedExcess,
      effectiveFrom,
      expiresAt,
      documentUrl,
      issuedBy: req.user.id,
      issuedAt: new Date()
    });

    booking.insurance = {
      ...booking.insurance,
      required: true,
      provider: provider?.code || booking.insurance?.provider,
      coverage: cargoValue,
      premium: policy.premium,
      policyNumber: policy.policyNumber
    };
    await booking.save();

    await recordReferralCommission(policy, provider, 'new');

    await recordAudit({
      actor: req.user,
      action: 'insurance.policy_issued',
      entityType: 'InsurancePolicy',
      entityId: policy._id,
      entityRef: policy.policyNumber,
      req
    });

    res.status(201).json({ success: true, message: 'Policy issued', data: policy });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to issue policy', error: error.message });
  }
};

exports.renewPolicy = async (req, res) => {
  try {
    const current = await InsurancePolicy.findById(req.params.id);
    if (!current) return res.status(404).json({ success: false, message: 'Policy not found' });
    if (current.holder.toString() !== req.user.id && !isPlatformAdministrator(req.user)) {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }

    // A policy is renewed once; renewing a renewed/cancelled one would issue
    // duplicate cover and book duplicate commission.
    if (['renewed', 'cancelled', 'draft'].includes(current.status)) {
      return res.status(409).json({ success: false, message: `A ${current.status} policy cannot be renewed` });
    }

    // Premium is priced by Palmtrent: only admins may override it on renewal
    const isAdmin = isPlatformAdministrator(req.user);
    const requestedPremium = Number(req.body.premium);
    const premium = isAdmin && req.body.premium !== undefined && Number.isFinite(requestedPremium) && requestedPremium >= 0
      ? requestedPremium
      : Number(current.premium || 0);
    const requestedDays = Number.parseInt(req.body.days, 10);
    const days = Number.isFinite(requestedDays) && requestedDays > 0 ? Math.min(requestedDays, MAX_RENEWAL_DAYS) : 30;

    const effectiveFrom = new Date();
    const expiresAt = new Date(effectiveFrom);
    expiresAt.setDate(expiresAt.getDate() + days);

    const renewal = await InsurancePolicy.create({
      ...current.toObject(),
      _id: undefined,
      policyNumber: undefined,
      status: 'issued',
      premium,
      effectiveFrom,
      expiresAt,
      renewalOf: current._id,
      issuedBy: req.user.id,
      issuedAt: new Date(),
      commission: undefined
    });

    current.status = 'renewed';
    await current.save();

    const provider = current.provider ? await InsuranceProvider.findById(current.provider) : null;
    await recordReferralCommission(renewal, provider, 'renewal');

    res.status(201).json({ success: true, message: 'Policy renewed', data: renewal });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to renew policy', error: error.message });
  }
};

exports.getMyPolicies = async (req, res) => {
  try {
    const query = isPlatformAdministrator(req.user) ? {} : { holder: req.user.id };
    const policies = await InsurancePolicy.find(query).populate('booking', 'bookingReference').sort({ createdAt: -1 });
    res.json({ success: true, data: policies });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch policies', error: error.message });
  }
};

// Admin: commission rates and the claims channel Palmtrent submits packages to.
// The general provider editor (routes/admin.js) leaves these fields untouched.
exports.updateProviderClaimSettings = async (req, res) => {
  try {
    const provider = await InsuranceProvider.findById(req.params.id);
    if (!provider) return res.status(404).json({ success: false, message: 'Insurance provider not found' });

    const { commissionRate, renewalCommissionRate, claimsSubmission } = req.body;
    for (const [field, value] of [['commissionRate', commissionRate], ['renewalCommissionRate', renewalCommissionRate]]) {
      if (value === undefined || value === '') continue;
      const rate = Number(value);
      if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
        return res.status(400).json({ success: false, message: `${field} must be a fraction between 0 and 1 (e.g. 0.10 for 10%)` });
      }
      provider[field] = rate;
    }

    if (claimsSubmission) {
      const method = claimsSubmission.method || provider.claimsSubmission?.method || 'email';
      if (!['email', 'api'].includes(method)) {
        return res.status(400).json({ success: false, message: 'Claims submission method must be email or api' });
      }
      const ccEmails = Array.isArray(claimsSubmission.ccEmails)
        ? claimsSubmission.ccEmails
        : String(claimsSubmission.ccEmails || '').split(',');
      provider.claimsSubmission = {
        method,
        email: String(claimsSubmission.email || '').trim(),
        ccEmails: ccEmails.map(email => String(email).trim()).filter(Boolean),
        apiEndpoint: String(claimsSubmission.apiEndpoint || '').trim()
      };
    }

    await provider.save();

    await recordAudit({
      actor: req.user,
      action: 'insurance.provider_claim_settings_updated',
      entityType: 'InsuranceProvider',
      entityId: provider._id,
      entityRef: provider.code,
      after: {
        commissionRate: provider.commissionRate,
        renewalCommissionRate: provider.renewalCommissionRate,
        claimsSubmission: provider.claimsSubmission
      },
      req
    });

    res.json({ success: true, message: 'Insurer settings updated', data: provider });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to update insurer settings', error: error.message });
  }
};
