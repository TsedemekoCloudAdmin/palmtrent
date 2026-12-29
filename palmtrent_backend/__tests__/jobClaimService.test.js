jest.mock('../models/Booking', () => ({
  findOneAndUpdate: jest.fn()
}));

const Booking = require('../models/Booking');
const { claimBookingForTransporter } = require('../services/jobClaimService');

function bookingDoc() {
  return { _id: 'booking-1', status: 'finding_transporter', set: jest.fn() };
}

beforeEach(() => {
  jest.clearAllMocks();
});

test('claims an unassigned booking in the status the caller checked', async () => {
  Booking.findOneAndUpdate.mockResolvedValue({ timeline: { transporterAssignedAt: new Date() } });
  const booking = bookingDoc();

  await claimBookingForTransporter(booking, 'transporter-1', { matchedAt: 'now' });

  const [filter, update] = Booking.findOneAndUpdate.mock.calls[0];
  expect(filter).toEqual(expect.objectContaining({ _id: 'booking-1', status: 'finding_transporter' }));
  expect(update.$set).toEqual(expect.objectContaining({ transporter: 'transporter-1', status: 'transporter_assigned', matchedAt: 'now' }));
  expect(booking.transporter).toBe('transporter-1');
  expect(booking.status).toBe('transporter_assigned');
});

test('the losing transporter gets a 409 when someone else claimed first', async () => {
  Booking.findOneAndUpdate.mockResolvedValue(null);

  await expect(claimBookingForTransporter(bookingDoc(), 'transporter-2')).rejects.toMatchObject({
    statusCode: 409,
    code: 'JOB_ALREADY_TAKEN'
  });
});
