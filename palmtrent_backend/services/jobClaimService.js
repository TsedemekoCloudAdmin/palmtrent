const Booking = require('../models/Booking');

/**
 * Assign a transporter to a booking only if it is still unassigned and in the
 * status the caller checked. The conditional update makes acceptance
 * first-come-first-served: when two transporters accept at the same moment,
 * exactly one write matches and the other gets a 409.
 */
async function claimBookingForTransporter(booking, transporterId, extraFields = {}) {
  const assignedAt = new Date();
  const claimed = await Booking.findOneAndUpdate(
    {
      _id: booking._id,
      status: booking.status,
      $or: [{ transporter: null }, { transporter: { $exists: false } }]
    },
    {
      $set: {
        transporter: transporterId,
        status: 'transporter_assigned',
        'timeline.transporterAssignedAt': assignedAt,
        ...extraFields
      }
    },
    { new: true }
  );

  if (!claimed) {
    const error = new Error('This job has already been taken by another transporter.');
    error.statusCode = 409;
    error.code = 'JOB_ALREADY_TAKEN';
    throw error;
  }

  // Keep the caller's document in step so later reads see the assignment
  booking.transporter = transporterId;
  booking.status = 'transporter_assigned';
  booking.timeline = claimed.timeline;
  Object.entries(extraFields).forEach(([key, value]) => booking.set(key, value));
  return claimed;
}

module.exports = { claimBookingForTransporter };
