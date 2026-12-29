jest.mock('../models/Payment', () => ({
  find: jest.fn(),
  findOne: jest.fn()
}));

jest.mock('../models/Booking', () => ({
  updateOne: jest.fn()
}));

jest.mock('../services/escrowService', () => ({}));
jest.mock('../services/monetizationService', () => ({}));

const Payment = require('../models/Payment');
const Booking = require('../models/Booking');
const paymentService = require('../services/paymentService');

beforeEach(() => {
  jest.clearAllMocks();
});

test('cancels overdue booking payments and the unpaid bookings behind them', async () => {
  const now = new Date('2026-12-29T12:00:00Z');
  Payment.find.mockReturnValue({
    select: jest.fn().mockResolvedValue([
      { paymentReference: 'PAY-1', booking: 'booking-1' },
      { paymentReference: 'PAY-2', booking: 'booking-2' }
    ])
  });
  const updateStatus = jest.spyOn(paymentService, 'updatePaymentStatus').mockResolvedValue({});
  Booking.updateOne
    .mockResolvedValueOnce({ modifiedCount: 1 })
    .mockResolvedValueOnce({ modifiedCount: 0 }); // already moved on, left alone

  const result = await paymentService.expireOverduePayments(now);

  expect(Payment.find).toHaveBeenCalledWith(expect.objectContaining({
    status: { $in: ['pending', 'initiated'] },
    expiresAt: { $lt: now },
    'metadata.purpose': { $ne: 'commission' }
  }));
  expect(updateStatus).toHaveBeenCalledWith('PAY-1', 'cancelled', { expiredAt: now });
  expect(Booking.updateOne).toHaveBeenCalledWith(
    { _id: 'booking-1', status: 'pending_payment' },
    expect.objectContaining({ status: 'cancelled', 'cancellation.cancelled': true })
  );
  expect(result).toEqual({ checked: 2, bookingsCancelled: 1 });
});
