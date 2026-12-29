// services/courierService.js
// Shared bus-parcel (courier) logic: platform pricing, notifications, the
// last-mile delivery job and keeping a parcel in step with that job.
const CourierShipment = require('../models/CourierShipment');
const Booking = require('../models/Booking');
const Escrow = require('../models/Escrow');
const Payment = require('../models/Payment');
const PricingConfig = require('../models/PricingConfig');
const notificationService = require('./notificationService');
const { sendSMS } = require('../utils/sendSMS');

const DEFAULT_RATES = {
  baseFee: 2,
  ratePerKg: 0.5,
  deliverySurcharge: 3,
  lastMileShare: 0.4,
  lastMileMinimum: 5,
  payForwardDepositRate: 0.5
};

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

// Courier rates are set on the platform (Settings > Pricing > Bus parcels)
async function getCourierRates() {
  const config = await PricingConfig.findOne({ active: true }).select('courier').lean();
  const configured = config?.courier || {};
  return Object.fromEntries(Object.entries(DEFAULT_RATES).map(([key, fallback]) => {
    const value = Number(configured[key]);
    return [key, Number.isFinite(value) && value >= 0 ? value : fallback];
  }));
}

// Charge = base handling fee + per-kg rate x billable weight (rounded up, min 1kg),
// plus a surcharge when last-mile delivery is required.
async function quoteCourier({ totalWeight = 0, deliveryPreference = 'collection' } = {}) {
  const rates = await getCourierRates();
  const billableWeight = Math.max(1, Math.ceil(Number(totalWeight) || 0));
  const weightCharge = round2(billableWeight * rates.ratePerKg);
  const deliverySurcharge = deliveryPreference === 'delivery' ? rates.deliverySurcharge : 0;
  const amount = round2(rates.baseFee + weightCharge + deliverySurcharge);
  return {
    currency: 'USD',
    baseFee: rates.baseFee,
    ratePerKg: rates.ratePerKg,
    billableWeight,
    weightCharge,
    deliverySurcharge,
    amount,
    payForwardDepositRate: Math.min(1, rates.payForwardDepositRate),
    payForwardDeposit: payForwardDepositFor(amount, rates)
  };
}

// Deposit the sender pays at hand-in when the recipient pays the balance on collection
function payForwardDepositFor(amount, rates) {
  return round2(Number(amount || 0) * Math.min(1, Math.max(0, rates.payForwardDepositRate)));
}

// What is still owed on a parcel
function balanceDueOf(shipment) {
  // Nothing more is collected on a cancelled parcel (money taken is refunded instead)
  if (shipment?.status === 'cancelled') return 0;
  const pricing = shipment?.pricing || {};
  const paid = pricing.paymentStatus === 'paid' && !pricing.amountPaid ? Number(pricing.amount || 0) : Number(pricing.amountPaid || 0);
  return Math.max(0, round2(Number(pricing.amount || 0) - paid));
}

// Counter staff type numbers as 0771..., 263771... or +263 77 ...; accounts and
// the SMS gateway use E.164 (+263771...). Anything else is returned trimmed.
function normalizePhone(phone) {
  if (phone == null) return phone;
  const raw = String(phone).trim();
  const digits = raw.replace(/\D/g, '');
  if (/^263\d{9}$/.test(digits)) return `+${digits}`;
  if (/^0\d{9}$/.test(digits)) return `+263${digits.slice(1)}`;
  if (/^7\d{8}$/.test(digits)) return `+263${digits}`;
  if (raw.startsWith('+') && digits) return `+${digits}`;
  return raw;
}

function pushHistory(shipment, status, userId, note, location) {
  shipment.statusHistory.push({ status, by: userId, note, location, at: new Date() });
}

// In-app + push to the sender and any shared users; SMS to everyone without the app.
async function notifyCourierParties(shipment, title, body, extraData = {}) {
  const data = { reference: shipment.reference, courierShipmentId: String(shipment._id), ...extraData };

  const appUserIds = new Set();
  if (shipment.sender?.user) appUserIds.add(String(shipment.sender.user));
  (shipment.sharedWith || []).forEach(id => appUserIds.add(String(id)));

  await Promise.allSettled([...appUserIds].map(id =>
    notificationService.notify(id, 'courier_update', title, body, data)
  ));

  // Normalised so "0771..." and "+263771..." are one recipient (one SMS) and in
  // the format the SMS gateway accepts
  const phones = new Set();
  [shipment.sender?.phone, shipment.recipient?.phone].forEach(p => p && phones.add(normalizePhone(p)));
  (shipment.alternateContacts || []).forEach(c => c?.phone && phones.add(normalizePhone(c.phone)));
  await Promise.allSettled([...phones].map(phone =>
    sendSMS(phone, `PalmTrent ${shipment.reference}: ${body}`)
  ));
}

const toGeoPoint = (coordinates) => {
  const latitude = Number(coordinates?.latitude);
  const longitude = Number(coordinates?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || (latitude === 0 && longitude === 0)) return undefined;
  return { type: 'Point', coordinates: [longitude, latitude] };
};

/**
 * Create the last-mile delivery job (depot -> recipient address) and offer it to
 * transporters. The courier fee was taken at the origin depot, so the transporter's
 * share is held in escrow from the start and paid out through the normal release
 * after delivery. Throws if the job cannot be created, so the caller can report it.
 */
async function createLastMileJob(shipment, agentId) {
  if (shipment.deliveryBooking) return Booking.findById(shipment.deliveryBooking);

  await shipment.populate?.('destinationDepot');
  const rates = await getCourierRates();
  const ownerId = shipment.sender?.user || agentId;
  const lastMileFee = round2(Math.max(rates.lastMileMinimum, (shipment.pricing?.amount || 0) * rates.lastMileShare));
  const depot = shipment.destinationDepot && typeof shipment.destinationDepot === 'object' ? shipment.destinationDepot : null;

  // A retry after a partial failure reuses the job already created
  const existing = await Booking.findOne({ courierShipment: shipment._id, serviceType: 'courier_delivery' });
  const booking = existing || await Booking.create({
    bookingReference: `${shipment.reference}-D`,
    user: ownerId,
    shipper: ownerId,
    serviceType: 'courier_delivery',
    courierShipment: shipment._id,
    route: {
      pickup: {
        address: depot?.address ? `${shipment.destinationName}, ${depot.address}` : (shipment.destinationName || 'PalmTrent Depot'),
        city: depot?.city,
        coordinates: toGeoPoint(depot?.coordinates),
        date: new Date()
      },
      delivery: {
        address: shipment.deliveryAddress?.address,
        city: shipment.deliveryAddress?.city,
        coordinates: toGeoPoint(shipment.deliveryAddress?.coordinates)
      }
    },
    origin: shipment.destinationName || 'PalmTrent Depot',
    destination: shipment.deliveryAddress?.address,
    pickupDate: new Date(),
    cargoDetails: {
      type: 'Courier parcel',
      weight: shipment.totalWeight,
      description: `Last-mile delivery of courier shipment ${shipment.reference}`
    },
    pricing: {
      breakdown: { platformFee: 0, transporterCommission: 0, transporterEarnings: lastMileFee, transporterGrossEarnings: lastMileFee },
      totals: { subtotal: lastMileFee, total: lastMileFee, transporterTotal: lastMileFee, platformTotal: 0, insuranceTotal: 0 },
      currency: shipment.pricing?.currency || 'USD'
    },
    totalAmount: lastMileFee,
    paymentStatus: 'confirmed',
    paymentConfirmedAt: new Date(),
    payment: { status: 'confirmed', method: 'courier_prepaid' },
    status: 'finding_transporter'
  });

  // Fund the transporter's share so it is released like any other job
  if (!booking.escrow) {
    const payout = Number(booking.totalAmount || lastMileFee);
    const payment = await Payment.create({
      booking: booking._id,
      amount: payout,
      currency: booking.pricing?.currency || 'USD',
      paymentMethod: 'courier_prepaid',
      status: 'confirmed',
      confirmedAt: new Date(),
      metadata: { purpose: 'courier_last_mile', courierShipment: String(shipment._id), courierReference: shipment.reference }
    });
    const escrow = await Escrow.create({
      booking: booking._id,
      payment: payment._id,
      amount: payout,
      platformFee: 0,
      transporterPayout: payout,
      currency: payment.currency,
      commissionRate: 0,
      paymentMethod: 'courier_prepaid',
      shipper: ownerId,
      status: 'held',
      heldAt: new Date()
    });
    booking.escrow = escrow._id;
    booking.paymentStatus = 'escrowed';
    await booking.save();
  }

  shipment.deliveryBooking = booking._id;
  await shipment.save();

  // The job is on the available-jobs board either way; alerts are best-effort
  try {
    await require('./matchingService').findAndNotifyTransporters(booking._id);
  } catch (matchError) {
    console.error('Courier last-mile broadcast notify error:', matchError.message);
  }
  return booking;
}

/**
 * Reflect the last-mile job onto the parcel: "out for delivery" once a transporter
 * has it, "delivered" once they deliver. Safe to call repeatedly.
 */
async function syncCourierFromBooking(bookingOrId) {
  const booking = bookingOrId?.status
    ? bookingOrId
    : await Booking.findById(bookingOrId).select('status serviceType courierShipment');
  if (!booking || booking.serviceType !== 'courier_delivery' || !booking.courierShipment) return null;

  const shipment = await CourierShipment.findById(booking.courierShipment);
  if (!shipment || ['delivered', 'cancelled'].includes(shipment.status)) return shipment;

  const assigned = ['transporter_assigned', 'matched', 'confirmed', 'en_route_pickup', 'pickup_started', 'picked_up', 'in_progress', 'in_transit', 'arrived_delivery'];
  if (assigned.includes(booking.status) && shipment.status === 'awaiting_delivery') {
    shipment.status = 'out_for_delivery';
    pushHistory(shipment, 'out_for_delivery', null, 'Transporter assigned for last-mile delivery');
    await shipment.save();
    await notifyCourierParties(shipment, 'Out for delivery', `Your shipment ${shipment.reference} is out for delivery.`);
  } else if (['delivered', 'completed'].includes(booking.status) && ['awaiting_delivery', 'out_for_delivery'].includes(shipment.status)) {
    shipment.status = 'delivered';
    pushHistory(shipment, 'delivered', null, 'Last-mile delivery completed');
    await shipment.save();
    await notifyCourierParties(shipment, 'Delivered', `Your shipment ${shipment.reference} has been delivered.`);
  }
  return shipment;
}

module.exports = {
  DEFAULT_RATES,
  getCourierRates,
  quoteCourier,
  payForwardDepositFor,
  balanceDueOf,
  round2,
  normalizePhone,
  pushHistory,
  notifyCourierParties,
  createLastMileJob,
  syncCourierFromBooking
};
