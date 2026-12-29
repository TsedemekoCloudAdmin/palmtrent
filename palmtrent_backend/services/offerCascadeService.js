// services/offerCascadeService.js
// Moves job offers on to the next transporters (how it works §3.1 Step 3):
// each batch has offers.windowMinutes to respond, then the next batch of
// eligible, not-yet-offered transporters is alerted. A round also ends early
// once everyone in it has declined. After offers.shipperNoticeHours with no
// transporter the shipper is told once, with the doc's suggestions. Any
// eligible transporter can still claim the job from Available Jobs meanwhile.

const Booking = require('../models/Booking');
const PricingConfig = require('../models/PricingConfig');
const matchingService = require('./matchingService');
const notificationService = require('./notificationService');
const { assertBookingReadyForMatching } = require('./flowControlService');
const { recordAudit } = require('./auditService');

const DEFAULT_OFFER_SETTINGS = {
  windowMinutes: 30,
  batchSize: 10,
  shipperNoticeHours: 2
};

// Shipper suggestions when nobody has accepted (how it works §3.1 Step 3)
const NO_TRANSPORTER_SUGGESTIONS = [
  'Increase price',
  'Change pickup time',
  'Split into multiple smaller loads',
  'Try again later (peak times)'
];

const UNASSIGNED_QUERY = { $or: [{ transporter: null }, { transporter: { $exists: false } }] };

function positiveNumber(value, fallback, { allowZero = false } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return number > 0 || (allowZero && number === 0) ? number : fallback;
}

async function getOfferSettings() {
  let offers = {};
  try {
    const config = await PricingConfig.findOne({ active: true }).select('offers').lean();
    offers = config?.offers || {};
  } catch (error) {
    console.error('Offer settings lookup failed, using defaults:', error.message);
  }

  return {
    windowMinutes: positiveNumber(offers.windowMinutes, DEFAULT_OFFER_SETTINGS.windowMinutes),
    batchSize: Math.floor(positiveNumber(offers.batchSize, DEFAULT_OFFER_SETTINGS.batchSize)),
    shipperNoticeHours: positiveNumber(offers.shipperNoticeHours, DEFAULT_OFFER_SETTINGS.shipperNoticeHours, { allowZero: true })
  };
}

function idOf(value) {
  return (value?._id || value)?.toString?.();
}

function currentRoundOffers(booking) {
  const round = Number(booking.matchResults?.round || 0);
  return (booking.matchResults?.topMatches || []).filter(match => Number(match.round || 0) === round);
}

/**
 * True when the current round alerted someone and every one of them declined.
 */
function allCurrentRoundDeclined(booking) {
  const offered = currentRoundOffers(booking).map(match => idOf(match.transporter)).filter(Boolean);
  if (!offered.length) return false;
  const declined = new Set((booking.declines || []).map(decline => idOf(decline.transporter)).filter(Boolean));
  return offered.every(id => declined.has(id));
}

function isRoundDue(booking, now = new Date()) {
  const expiresAt = booking.matchResults?.expiresAt;
  if (!expiresAt) return false;
  return new Date(expiresAt) <= now || allCurrentRoundDeclined(booking);
}

function isWaitingForTransporter(booking) {
  return booking?.status === 'finding_transporter' && !booking.transporter;
}

/**
 * Claim the next round with one conditional update on round + expiresAt, so
 * when several runners (or a decline and the cron) see the same due round,
 * exactly one of them alerts the next batch. Returns the new round or null.
 */
async function claimNextRound(booking, settings, now = new Date()) {
  const round = Number(booking.matchResults?.round || 0);
  const claimed = await Booking.updateOne(
    {
      _id: booking._id,
      status: 'finding_transporter',
      ...UNASSIGNED_QUERY,
      'matchResults.round': round || { $in: [null, 0] },
      'matchResults.expiresAt': booking.matchResults.expiresAt
    },
    {
      $set: {
        'matchResults.round': round + 1,
        'matchResults.roundStartedAt': now,
        'matchResults.expiresAt': new Date(now.getTime() + settings.windowMinutes * 60 * 1000)
      }
    }
  );
  return claimed.modifiedCount ? round + 1 : null;
}

/**
 * Alert the next batch for a booking whose round is due. Eligibility is run
 * again now; if nobody new is eligible the round still advances, so the next
 * expiry tries again. Returns { round, notified } or null when not claimed.
 */
async function advanceRound(booking, settings, now = new Date()) {
  const round = await claimNextRound(booking, settings, now);
  if (!round) return null;

  const fresh = await Booking.findById(booking._id);
  if (!isWaitingForTransporter(fresh)) return { round, notified: 0 };

  try {
    await assertBookingReadyForMatching(fresh);
  } catch (error) {
    console.error(`Offer cascade skipped booking ${fresh.bookingReference}:`, error.message);
    return { round, notified: 0 };
  }

  const { eligibleCount, batch } = await matchingService.selectNextOfferBatch(fresh, settings.batchSize);

  // Record the batch before alerting, guarded by the round we claimed: a
  // crash can then miss an alert but never repeat one
  const recorded = await Booking.updateOne(
    { _id: fresh._id, 'matchResults.round': round },
    {
      $push: { 'matchResults.topMatches': { $each: matchingService.buildOfferEntries(batch, round, now) } },
      $inc: { 'matchResults.notifiedCount': batch.length },
      $set: { 'matchResults.totalEligible': eligibleCount }
    }
  );
  if (!recorded.modifiedCount || !batch.length) return { round, notified: 0 };

  await matchingService.notifyTransporterBatch(fresh, batch);

  await recordAudit({
    action: 'booking.offer_round',
    entityType: 'Booking',
    entityId: fresh._id,
    entityRef: fresh.bookingReference,
    after: { round, eligibleCount, notifiedCount: batch.length }
  });

  return { round, notified: batch.length };
}

/**
 * Tell the shipper once that no transporter has accepted yet. The booking
 * stays open; the doc gives suggestions rather than cancelling.
 */
async function maybeNotifyShipper(booking, settings, now = new Date()) {
  // 0 hours turns the notice off
  if (!settings.shipperNoticeHours || booking.matchResults?.shipperNotifiedAt) return false;
  const startedAt = booking.matchResults?.startedAt || booking.paymentConfirmedAt || booking.createdAt;
  if (!startedAt) return false;
  if (new Date(startedAt).getTime() + settings.shipperNoticeHours * 60 * 60 * 1000 > now.getTime()) return false;

  const shipperId = idOf(booking.shipper) || idOf(booking.user);
  if (!shipperId) return false;

  const claimed = await Booking.updateOne(
    {
      _id: booking._id,
      status: 'finding_transporter',
      ...UNASSIGNED_QUERY,
      'matchResults.shipperNotifiedAt': { $exists: false }
    },
    { $set: { 'matchResults.shipperNotifiedAt': now } }
  );
  if (!claimed.modifiedCount) return false;

  const reference = booking.bookingReference || booking._id.toString();
  try {
    await notificationService.notify(
      shipperId,
      'system_message',
      'No transporter found yet',
      `No transporter has accepted ${reference} yet. Suggestions: increase the price, change the pickup time, split it into smaller loads, or try again later. We are still offering it to transporters.`,
      {
        bookingId: booking._id.toString(),
        type: 'no_transporter_found',
        suggestions: NO_TRANSPORTER_SUGGESTIONS
      }
    );
  } catch (error) {
    console.error('No-transporter shipper notice failed:', error.message);
  }
  return true;
}

/**
 * Maintenance task: send due shipper notices and move every due round on.
 * Safe to run often and from several instances.
 */
async function processDueOffers({ now = new Date() } = {}) {
  const settings = await getOfferSettings();
  const bookings = await Booking.find({
    status: 'finding_transporter',
    ...UNASSIGNED_QUERY,
    'matchResults.expiresAt': { $exists: true }
  })
    .select('status transporter shipper user bookingReference matchResults declines paymentConfirmedAt createdAt')
    .lean();

  const summary = { checked: bookings.length, advanced: 0, alerted: 0, shipperNotified: 0, failed: 0 };

  for (const booking of bookings) {
    try {
      if (await maybeNotifyShipper(booking, settings, now)) summary.shipperNotified += 1;
      if (!isRoundDue(booking, now)) continue;
      const result = await advanceRound(booking, settings, now);
      if (result) {
        summary.advanced += 1;
        summary.alerted += result.notified;
      }
    } catch (error) {
      summary.failed += 1;
      console.error(`Offer cascade failed for booking ${booking.bookingReference || booking._id}:`, error);
    }
  }

  return summary;
}

/**
 * Called after a decline: when everyone in the current round has declined,
 * move on now instead of waiting for the window to expire.
 */
async function advanceIfAllDeclined(bookingId, { now = new Date() } = {}) {
  const booking = await Booking.findById(bookingId)
    .select('status transporter matchResults declines bookingReference')
    .lean();
  if (!isWaitingForTransporter(booking) || !booking.matchResults?.expiresAt) return null;
  if (!allCurrentRoundDeclined(booking)) return null;

  const settings = await getOfferSettings();
  return advanceRound(booking, settings, now);
}

module.exports = {
  DEFAULT_OFFER_SETTINGS,
  NO_TRANSPORTER_SUGGESTIONS,
  getOfferSettings,
  allCurrentRoundDeclined,
  isRoundDue,
  claimNextRound,
  advanceRound,
  maybeNotifyShipper,
  processDueOffers,
  advanceIfAllDeclined
};
