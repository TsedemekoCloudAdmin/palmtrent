// services/cashCommissionService.js
// Cash-collection jobs (cash on pickup / delivery): the transporter collects the
// fare from the customer, so Palmtrent's share is owed by the transporter. They
// can accept and complete the job first; the commission falls due once the job is
// delivered, and a transporter with commission overdue past the grace period is
// blocked from new jobs until they pay.
const Booking = require('../models/Booking');
const PricingConfig = require('../models/PricingConfig');
const monetizationService = require('./monetizationService');

// cash_agent is not here: the shipper pays Palmtrent at an agent and the
// transporter is paid out of escrow, so there is nothing for them to remit.
const CASH_COLLECTION_METHODS = ['cash', 'cash_on_pickup', 'cash_on_delivery', 'cashOnPickup', 'cashOnDelivery'];
const DEFAULT_GRACE_HOURS = 48;

function bookingPaymentMethod(booking) {
  return booking?.payment?.method || booking?.paymentMethod;
}

function isCashCollectionBooking(booking) {
  return CASH_COLLECTION_METHODS.includes(bookingPaymentMethod(booking));
}

// Query fragment for bookings transporters may see and accept: paid ones, plus
// cash-collection ones, which are paid to the driver later.
function broadcastablePaymentQuery() {
  return {
    $or: [
      { paymentStatus: { $in: ['confirmed', 'escrowed'] } },
      { 'payment.method': { $in: CASH_COLLECTION_METHODS } }
    ]
  };
}

const commissionAmountFor = (booking) => Number(
  booking?.pricing?.feeAllocation?.platform?.amount ||
  booking?.pricing?.breakdown?.platformFee ||
  booking?.pricing?.totals?.platformTotal ||
  booking?.pricing?.breakdown?.transporterCommission ||
  0
);

// Commission a specific transporter owes, after their plan's commission discount.
async function commissionDueFor(booking, transporterId) {
  const rate = await monetizationService.getSubscriptionCommissionDiscount(transporterId);
  const discount = monetizationService.commissionDiscountAmount(booking, rate);
  return Math.max(0, Math.round((commissionAmountFor(booking) - discount) * 100) / 100);
}

async function getGraceHours() {
  const config = await PricingConfig.findOne({ active: true }).select('cashCommission').lean();
  const hours = Number(config?.cashCommission?.graceHours);
  return Number.isFinite(hours) && hours >= 0 ? hours : DEFAULT_GRACE_HOURS;
}

/**
 * Called when a cash-collection booking is delivered: records what the
 * transporter owes and when it falls due. Returns the commission, or null when
 * nothing is owed.
 */
async function recordCommissionOwed(booking, transporterId, now = new Date()) {
  if (!booking || !isCashCollectionBooking(booking) || booking.commission?.status === 'paid') return null;

  const amount = await commissionDueFor(booking, transporterId);
  if (!(amount > 0)) return null;

  const dueAt = new Date(now.getTime() + (await getGraceHours()) * 60 * 60 * 1000);
  const commission = {
    ...(booking.commission?.toObject ? booking.commission.toObject() : booking.commission || {}),
    required: true,
    amount,
    status: 'pending',
    owedAt: now,
    dueAt
  };
  await Booking.updateOne({ _id: booking._id, 'commission.status': { $ne: 'paid' } }, { $set: { commission } });
  return commission;
}

function overdueCommissionQuery(now = new Date()) {
  return {
    'commission.required': true,
    'commission.status': 'pending',
    'commission.dueAt': { $lt: now }
  };
}

async function getOverdueCommissions(transporterId, now = new Date()) {
  return Booking.find({ transporter: transporterId, ...overdueCommissionQuery(now) })
    .select('bookingReference commission')
    .lean();
}

async function findTransportersWithOverdueCommission(now = new Date()) {
  return Booking.distinct('transporter', overdueCommissionQuery(now));
}

/**
 * Cash-collection bookings have no up-front payment to wait for, so they go
 * straight to transporters once created.
 */
async function broadcastCashBooking(booking) {
  if (!isCashCollectionBooking(booking)) return false;
  const result = await Booking.updateOne(
    { _id: booking._id, status: 'pending_payment' },
    { $set: { status: 'finding_transporter' } }
  );
  if (!result.modifiedCount) return false;
  booking.status = 'finding_transporter';

  const matchingService = require('./matchingService');
  await matchingService.findAndNotifyTransporters(booking._id);
  return true;
}

module.exports = {
  CASH_COLLECTION_METHODS,
  isCashCollectionBooking,
  broadcastablePaymentQuery,
  commissionAmountFor,
  commissionDueFor,
  recordCommissionOwed,
  getOverdueCommissions,
  findTransportersWithOverdueCommission,
  broadcastCashBooking
};
