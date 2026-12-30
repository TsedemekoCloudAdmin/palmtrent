// Corporate team seats. The account owner always holds one seat; every other
// team member holds one more. An account with a usable corporate subscription
// gets its plan's seats (or more, if admin raised the subscription's seats);
// otherwise it gets Settings > Pricing > Corporate teams > Seats without a plan.
const Subscription = require('../models/Subscription');

const USABLE_PAYMENT_STATUSES = ['paid', 'waived', 'not_required'];
const DEFAULT_SEATS_WITHOUT_PLAN = 1;

function isUsable(subscription, now = new Date()) {
  if (!subscription) return false;
  if (subscription.currentPeriodEnd && new Date(subscription.currentPeriodEnd) < now) return false;
  if (subscription.status === 'trialing') {
    return !subscription.trialEndsAt || new Date(subscription.trialEndsAt) >= now;
  }
  if (subscription.status !== 'active') return false;
  return USABLE_PAYMENT_STATUSES.includes(subscription.payment?.status || 'pending');
}

async function findCorporateSubscription(account) {
  const owners = [{ corporateAccount: account._id }];
  if (account.user) owners.push({ user: account.user });
  const subscriptions = await Subscription.find({
    $or: owners,
    audience: 'corporate',
    status: { $in: ['active', 'trialing'] }
  }).sort({ createdAt: -1 }).populate('plan');
  return subscriptions.find(subscription => isUsable(subscription)) || null;
}

async function seatsWithoutPlan() {
  try {
    const pricingService = require('./pricingService');
    const config = await pricingService.getActivePricingConfig();
    const value = Math.floor(Number(config?.corporate?.seatsWithoutPlan));
    return Number.isFinite(value) && value >= 1 ? value : DEFAULT_SEATS_WITHOUT_PLAN;
  } catch (error) {
    console.error('Corporate seat setting unavailable:', error.message);
    return DEFAULT_SEATS_WITHOUT_PLAN;
  }
}

// Ids holding a seat: the owner plus each distinct team member
function seatHolders(account) {
  const holders = new Set();
  if (account.user) holders.add(String(account.user));
  (account.settings?.allowedUsers || []).forEach(member => {
    if (member?.user) holders.add(String(member.user._id || member.user));
  });
  return holders;
}

async function getSeatUsage(account) {
  const subscription = await findCorporateSubscription(account);
  let limit;
  if (subscription) {
    const planSeats = Number(subscription.plan?.limits?.corporateSeats) || 0;
    const subscriptionSeats = Number(subscription.seats?.included) || 0;
    limit = Math.max(1, planSeats, subscriptionSeats);
  } else {
    limit = await seatsWithoutPlan();
  }
  const used = seatHolders(account).size;
  return {
    used,
    limit,
    available: Math.max(0, limit - used),
    plan: subscription ? (subscription.plan?.name || 'Corporate plan') : null,
    subscriptionId: subscription?._id || null
  };
}

// Throws a 403 (code SEAT_LIMIT_REACHED) when adding userId would go over the
// limit. Someone who already holds a seat can always be updated.
async function assertSeatAvailable(account, userId = null) {
  if (userId && seatHolders(account).has(String(userId))) return null;
  const usage = await getSeatUsage(account);
  if (usage.used < usage.limit) return usage;
  const error = new Error(usage.plan
    ? `All ${usage.limit} seats on your ${usage.plan} plan are in use. Remove a team member or ask Palmtrent to add seats.`
    : `Your account has ${usage.limit} seat${usage.limit === 1 ? '' : 's'} without a corporate plan, and ${usage.used === 1 ? 'it is' : 'all are'} in use. Subscribe to a corporate plan to add team members.`);
  error.statusCode = 403;
  error.code = 'SEAT_LIMIT_REACHED';
  error.seats = usage;
  throw error;
}

// Keep the subscription's "seats used" in step with the team, for billing views
async function syncSeatsUsed(account) {
  try {
    const usage = await getSeatUsage(account);
    if (usage.subscriptionId) {
      await Subscription.updateOne({ _id: usage.subscriptionId }, { $set: { 'seats.used': usage.used } });
    }
    return usage;
  } catch (error) {
    console.error('Corporate seat sync failed:', error.message);
    return null;
  }
}

module.exports = {
  getSeatUsage,
  assertSeatAvailable,
  syncSeatsUsed,
  isUsable
};
