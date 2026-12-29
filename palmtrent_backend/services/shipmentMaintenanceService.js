const Booking = require('../models/Booking');
const Shipment = require('../models/Shipment');

async function backfillShipmentBookingLinks() {
  const shipments = await Shipment.find({
    booking: { $exists: false },
    bookingReference: { $exists: true, $nin: [null, ''] }
  });
  const results = [];

  for (const shipment of shipments) {
    try {
      const booking = await Booking.findOne({ bookingReference: shipment.bookingReference })
        .select('_id bookingReference');

      if (!booking) {
        results.push({
          shipmentId: shipment._id,
          bookingReference: shipment.bookingReference,
          status: 'booking_not_found'
        });
        continue;
      }

      shipment.booking = booking._id;
      await shipment.save();
      await Booking.updateOne(
        { _id: booking._id },
        { $addToSet: { shipments: shipment._id } }
      );

      results.push({
        shipmentId: shipment._id,
        bookingId: booking._id,
        bookingReference: shipment.bookingReference,
        status: 'linked'
      });
    } catch (error) {
      results.push({
        shipmentId: shipment._id,
        bookingReference: shipment.bookingReference,
        status: 'failed',
        error: error.message
      });
    }
  }

  return results;
}

// Delivered bookings without escrow (cash, corporate account) complete once the
// same 24h window an escrow grace period gives for disputes has passed.
const NO_ESCROW_COMPLETION_HOURS = 24;
const ESCROW_SETTLED_STATUSES = ['released', 'refunded', 'partially_refunded'];

/**
 * Move delivered bookings (and their delivered shipments) to 'completed' once
 * they are settled: the escrow was released (or refunded after a ruling), or,
 * with no escrow, the dispute window after delivery has passed. Completed
 * shipments are what transporter earnings and trip counts are built from.
 */
async function completeSettledBookings({ now = new Date(), limit = 200 } = {}) {
  const Escrow = require('../models/Escrow');
  const bookings = await Booking.find({ status: { $in: ['delivered', 'disputed'] } })
    .select('_id bookingReference status timeline updatedAt')
    .sort({ updatedAt: 1 })
    .limit(limit);
  const results = [];
  if (!bookings.length) return results;

  const escrows = await Escrow.find({ booking: { $in: bookings.map(booking => booking._id) } })
    .select('booking status');
  const escrowByBooking = new Map(escrows.map(escrow => [escrow.booking.toString(), escrow]));
  const cutoff = new Date(now.getTime() - NO_ESCROW_COMPLETION_HOURS * 60 * 60 * 1000);

  for (const booking of bookings) {
    const escrow = escrowByBooking.get(booking._id.toString());
    const deliveredAt = booking.timeline?.deliveredAt || booking.updatedAt;
    // A disputed booking completes only once its ruling paid the transporter out
    const settled = booking.status === 'disputed'
      ? escrow?.status === 'released'
      : escrow
        ? ESCROW_SETTLED_STATUSES.includes(escrow.status)
        : Boolean(deliveredAt && new Date(deliveredAt) <= cutoff);
    if (!settled) continue;

    try {
      const updated = await Booking.updateOne(
        { _id: booking._id, status: booking.status },
        { $set: { status: 'completed', 'timeline.completedAt': now } }
      );
      if (!updated.modifiedCount) continue;
      await Shipment.updateMany(
        { booking: booking._id, status: 'delivered' },
        { $set: { status: 'completed', completedAt: now, 'timeline.completedAt': now } }
      );
      results.push({ bookingId: booking._id, bookingReference: booking.bookingReference, status: 'completed' });
    } catch (error) {
      results.push({ bookingId: booking._id, bookingReference: booking.bookingReference, status: 'failed', error: error.message });
    }
  }

  return results;
}

module.exports = {
  backfillShipmentBookingLinks,
  completeSettledBookings
};
