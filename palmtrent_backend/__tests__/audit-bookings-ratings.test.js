jest.mock('../models/Booking', () => ({ findById: jest.fn() }));
jest.mock('../models/User', () => ({ findByIdAndUpdate: jest.fn() }));

const Booking = require('../models/Booking');
const Rating = require('../models/Rating');
const { flagRating, getBookingRatings } = require('../controllers/ratingController');

const BOOKING_ID = '64b7f9f9f9f9f9f9f9f9f901';
const SHIPPER_ID = '64b7f9f9f9f9f9f9f9f9f902';
const TRANSPORTER_ID = '64b7f9f9f9f9f9f9f9f9f903';
const STRANGER_ID = '64b7f9f9f9f9f9f9f9f9f904';

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function deliveredBooking(extra = {}) {
  return {
    _id: BOOKING_ID,
    user: SHIPPER_ID,
    shipper: SHIPPER_ID,
    transporter: TRANSPORTER_ID,
    status: 'delivered',
    timeline: { deliveredAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
    ...extra
  };
}

beforeEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(Rating, 'findOne').mockResolvedValue(null);
});

describe('Rating.canRate', () => {
  test('opens once the booking is delivered (completion waits on escrow)', async () => {
    Booking.findById.mockResolvedValue(deliveredBooking());

    await expect(Rating.canRate(BOOKING_ID, SHIPPER_ID)).resolves.toEqual({ canRate: true, role: 'shipper' });
    await expect(Rating.canRate(BOOKING_ID, TRANSPORTER_ID)).resolves.toEqual({ canRate: true, role: 'transporter' });
  });

  test('refuses people who are not on the booking', async () => {
    Booking.findById.mockResolvedValue(deliveredBooking());

    const result = await Rating.canRate(BOOKING_ID, STRANGER_ID);

    expect(result.canRate).toBe(false);
  });

  test('refuses before delivery and after the 48h window', async () => {
    Booking.findById.mockResolvedValueOnce(deliveredBooking({ status: 'in_transit' }));
    expect((await Rating.canRate(BOOKING_ID, SHIPPER_ID)).canRate).toBe(false);

    Booking.findById.mockResolvedValueOnce(deliveredBooking({
      timeline: { deliveredAt: new Date(Date.now() - 72 * 60 * 60 * 1000) }
    }));
    expect((await Rating.canRate(BOOKING_ID, SHIPPER_ID)).reason).toContain('expired');
  });

  test('an invalid booking id is not a crash', async () => {
    await expect(Rating.canRate('not-an-id', SHIPPER_ID)).resolves.toEqual({ canRate: false, reason: 'Booking not found' });
  });
});

describe('flagRating', () => {
  function storedRating() {
    return {
      _id: '64b7f9f9f9f9f9f9f9f9f905',
      rater: { user: SHIPPER_ID },
      ratee: { user: TRANSPORTER_ID },
      visibility: 'visible',
      save: jest.fn().mockResolvedValue(undefined)
    };
  }

  test('someone outside the booking cannot flag it', async () => {
    const rating = storedRating();
    jest.spyOn(Rating, 'findById').mockResolvedValue(rating);
    const res = response();

    await flagRating({ params: { ratingId: rating._id }, body: { reason: 'x' }, user: { id: STRANGER_ID, userType: 'shipper' } }, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(rating.save).not.toHaveBeenCalled();
  });

  test('the rated user flagging a review queues it but does not hide it', async () => {
    const rating = storedRating();
    jest.spyOn(Rating, 'findById').mockResolvedValue(rating);
    const res = response();

    await flagRating({ params: { ratingId: rating._id }, body: { reason: 'unfair' }, user: { id: TRANSPORTER_ID, userType: 'transporter' } }, res);

    expect(rating.flagged.isFlagged).toBe(true);
    expect(rating.visibility).toBe('visible');
    expect(rating.save).toHaveBeenCalled();
  });
});

test('booking ratings are private to the booking parties', async () => {
  Booking.findById.mockReturnValue({ select: jest.fn().mockResolvedValue(deliveredBooking()) });
  const res = response();

  await getBookingRatings({ params: { bookingId: BOOKING_ID }, user: { id: STRANGER_ID, userType: 'shipper' } }, res);

  expect(res.status).toHaveBeenCalledWith(403);
});
