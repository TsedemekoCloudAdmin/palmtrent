jest.mock('express-validator', () => ({
  validationResult: jest.fn(() => ({ isEmpty: () => true, array: () => [] }))
}));
jest.mock('../models/PricingConfig', () => ({}));
jest.mock('../models/User', () => ({}));
jest.mock('../models/Booking', () => ({ findById: jest.fn() }));
jest.mock('../models/Shipment', () => ({
  find: jest.fn(),
  updateMany: jest.fn().mockResolvedValue({})
}));
jest.mock('../models/Escrow', () => ({ findOne: jest.fn() }));
jest.mock('../services/escrowService', () => ({
  processRefund: jest.fn(async (id, amount) => ({ status: 'refunded', refund: { amount } })),
  cancelAfterMatch: jest.fn(async () => ({ status: 'partially_refunded', refund: { amount: 80 } }))
}));
jest.mock('../services/notificationService', () => ({ notify: jest.fn() }));
jest.mock('../services/matchingService', () => ({ findAndNotifyTransporters: jest.fn() }));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/pricingService', () => ({ getActivePricingConfig: jest.fn() }));
jest.mock('../services/distanceService', () => ({}));
jest.mock('../controllers/whatsappController', () => ({}));
jest.mock('../services/flowControlService', () => ({
  ...jest.requireActual('../services/flowControlService'),
  releaseCorporateCredit: jest.fn(),
  releaseIdleVehicles: jest.fn().mockResolvedValue([])
}));

const Booking = require('../models/Booking');
const Shipment = require('../models/Shipment');
const Escrow = require('../models/Escrow');
const escrowService = require('../services/escrowService');
const matchingService = require('../services/matchingService');
const { releaseCorporateCredit, releaseIdleVehicles } = require('../services/flowControlService');
const { cancelBooking, getBookingCommission } = require('../controllers/bookingsController');

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function bookingAt(status, extra = {}) {
  return {
    _id: 'booking-1',
    bookingReference: 'PT-1',
    user: 'shipper-1',
    shipper: 'shipper-1',
    status,
    totalAmount: 100,
    payment: { method: 'ecocash' },
    save: jest.fn().mockResolvedValue(undefined),
    ...extra
  };
}

const shipper = { id: 'shipper-1', _id: 'shipper-1', userType: 'shipper' };
const transporter = { id: 'transporter-1', _id: 'transporter-1', userType: 'transporter' };
const selectChain = value => ({ select: jest.fn().mockResolvedValue(value) });

beforeEach(() => {
  jest.clearAllMocks();
  Shipment.find.mockReturnValue(selectChain([{ vehicle: 'vehicle-1' }]));
  Escrow.findOne.mockResolvedValue({ _id: 'escrow-1', status: 'held', amount: 100 });
});

test('a shipper cancelling before a transporter is assigned gets a full escrow refund', async () => {
  const booking = bookingAt('finding_transporter');
  Booking.findById.mockResolvedValue(booking);
  const res = response();

  await cancelBooking({ params: { id: 'booking-1' }, body: { reason: 'Changed plans' }, user: shipper }, res);

  expect(res.status).toHaveBeenCalledWith(200);
  expect(booking.status).toBe('cancelled');
  expect(escrowService.processRefund).toHaveBeenCalledWith('escrow-1', 100, 'Changed plans');
  expect(Shipment.updateMany).toHaveBeenCalledWith(
    { booking: 'booking-1', status: { $nin: ['delivered', 'completed', 'cancelled'] } },
    expect.objectContaining({ status: 'cancelled' })
  );
  expect(releaseIdleVehicles).toHaveBeenCalledWith(['vehicle-1']);
  // Credit is only released when the booking was billed to the corporate account
  expect(releaseCorporateCredit).not.toHaveBeenCalled();
});

test('cancelling after assignment keeps the late cancellation fee', async () => {
  const booking = bookingAt('transporter_assigned', { transporter: 'transporter-1' });
  Booking.findById.mockResolvedValue(booking);
  const res = response();

  await cancelBooking({ params: { id: 'booking-1' }, body: {}, user: shipper }, res);

  expect(res.status).toHaveBeenCalledWith(200);
  expect(escrowService.cancelAfterMatch).toHaveBeenCalledWith('booking-1', 20, 0.5);
  expect(escrowService.processRefund).not.toHaveBeenCalled();
});

test('the late cancellation fee and transporter share come from admin settings', async () => {
  require('../services/pricingService').getActivePricingConfig
    .mockResolvedValueOnce({ cancellation: { lateFeeRate: 0.3, transporterShare: 0.25 } });
  Booking.findById.mockResolvedValue(bookingAt('transporter_assigned', { transporter: 'transporter-1' }));

  await cancelBooking({ params: { id: 'booking-1' }, body: {}, user: shipper }, response());

  expect(escrowService.cancelAfterMatch).toHaveBeenCalledWith('booking-1', 30, 0.25);
});

test('corporate-billed bookings release their reserved credit', async () => {
  const booking = bookingAt('finding_transporter', { corporateAccount: 'corp-1', payment: { method: 'corporate' } });
  Booking.findById.mockResolvedValue(booking);
  Escrow.findOne.mockResolvedValue(null);
  const res = response();

  await cancelBooking({ params: { id: 'booking-1' }, body: {}, user: shipper }, res);

  expect(releaseCorporateCredit).toHaveBeenCalledWith('corp-1', 100);
});

test('loaded cargo cannot be cancelled and the answer is a 409', async () => {
  const booking = bookingAt('in_transit', { transporter: 'transporter-1' });
  Booking.findById.mockResolvedValue(booking);
  const res = response();

  await cancelBooking({ params: { id: 'booking-1' }, body: {}, user: shipper }, res);

  expect(res.status).toHaveBeenCalledWith(409);
  expect(booking.save).not.toHaveBeenCalled();
});

test('a transporter backing out re-offers the booking instead of cancelling it', async () => {
  const booking = bookingAt('transporter_assigned', { transporter: 'transporter-1', declines: [] });
  Booking.findById.mockResolvedValue(booking);
  const res = response();

  await cancelBooking({ params: { id: 'booking-1' }, body: { reason: 'Truck broke down' }, user: transporter }, res);

  expect(res.status).toHaveBeenCalledWith(200);
  expect(booking.status).toBe('finding_transporter');
  expect(booking.transporter).toBeUndefined();
  expect(booking.declines[0]).toEqual(expect.objectContaining({ transporter: 'transporter-1' }));
  expect(Shipment.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({ booking: 'booking-1' }),
    expect.objectContaining({
      $set: { status: 'payment_confirmed' },
      $unset: { transporter: 1, vehicle: 1, assignedDriver: 1 }
    })
  );
  expect(releaseIdleVehicles).toHaveBeenCalledWith(['vehicle-1']);
  expect(matchingService.findAndNotifyTransporters).toHaveBeenCalledWith('booking-1');
  expect(escrowService.processRefund).not.toHaveBeenCalled();
});

test('commission details are only shown to the booking parties', async () => {
  Booking.findById.mockReturnValue(selectChain(bookingAt('delivered', { transporter: 'transporter-1' })));
  const res = response();

  await getBookingCommission({ params: { id: 'booking-1' }, user: { id: 'transporter-2', userType: 'transporter' } }, res);

  expect(res.status).toHaveBeenCalledWith(403);
});
