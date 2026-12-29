jest.mock('../models/Rental', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  distinct: jest.fn()
}));
jest.mock('../models/Vehicle', () => ({ findById: jest.fn(), findOne: jest.fn(), findByIdAndUpdate: jest.fn() }));
jest.mock('../models/Trailer', () => ({ findById: jest.fn(), findOne: jest.fn(), findByIdAndUpdate: jest.fn() }));
jest.mock('../models/VehicleType', () => ({}));
jest.mock('../models/User', () => ({}));
jest.mock('../models/Driver', () => ({}));
jest.mock('../models/Payment', () => ({ findOne: jest.fn() }));
jest.mock('../services/rentalPaymentService', () => ({
  confirmRentalPayment: jest.fn(),
  refreshRentalPaymentStatus: jest.fn(),
  settleRental: jest.fn()
}));
jest.mock('../services/monetizationService', () => ({
  calculateRentalSettlement: jest.fn().mockResolvedValue({ platformFee: 0 })
}));
jest.mock('../services/flowControlService', () => ({
  assertRentalOwnerCanList: jest.fn(),
  getUsableRentalOwnerIds: jest.fn().mockResolvedValue([])
}));

const Rental = require('../models/Rental');
const Vehicle = require('../models/Vehicle');
const Payment = require('../models/Payment');
const rentalPaymentService = require('../services/rentalPaymentService');
const {
  confirmRentalPayment,
  confirmReturn,
  cancelRentalRequest,
  createRentalRequest
} = require('../controllers/rentalController');

const response = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis()
});

describe('audit: rental payment confirmation', () => {
  beforeEach(() => jest.clearAllMocks());

  test('a renter cannot mark a rental paid without the gateway confirming it', async () => {
    Payment.findOne.mockResolvedValue({ paymentReference: 'PAY-1', rental: 'rental-1', status: 'pending' });
    Rental.findById.mockResolvedValue({ _id: 'rental-1', owner: 'owner-1', renter: 'renter-1' });
    rentalPaymentService.refreshRentalPaymentStatus.mockResolvedValue({ status: 'pending' });
    const res = response();

    await confirmRentalPayment({ user: { id: 'renter-1', _id: 'renter-1', userType: 'shipper' }, body: { paymentReference: 'PAY-1' } }, res);

    expect(rentalPaymentService.confirmRentalPayment).not.toHaveBeenCalled();
    expect(rentalPaymentService.refreshRentalPaymentStatus).toHaveBeenCalledWith('PAY-1');
    expect(res.status).toHaveBeenCalledWith(409);
  });

  test('a stranger cannot confirm someone else\'s rental payment', async () => {
    Payment.findOne.mockResolvedValue({ paymentReference: 'PAY-1', rental: 'rental-1', status: 'pending' });
    Rental.findById.mockResolvedValue({ _id: 'rental-1', owner: 'owner-1', renter: 'renter-1' });
    const res = response();

    await confirmRentalPayment({ user: { id: 'other', _id: 'other', userType: 'shipper' }, body: { paymentReference: 'PAY-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(rentalPaymentService.confirmRentalPayment).not.toHaveBeenCalled();
  });

  test('a Palmtrent admin can still confirm by hand', async () => {
    Payment.findOne.mockResolvedValue({ paymentReference: 'PAY-1', rental: 'rental-1', status: 'pending' });
    Rental.findById.mockResolvedValue({ _id: 'rental-1', owner: 'owner-1', renter: 'renter-1' });
    rentalPaymentService.confirmRentalPayment.mockResolvedValue({ _id: 'rental-1', status: 'confirmed' });
    const res = response();

    await confirmRentalPayment({ user: { id: 'admin-1', _id: 'admin-1', userType: 'admin' }, body: { paymentReference: 'PAY-1' } }, res);

    expect(rentalPaymentService.confirmRentalPayment).toHaveBeenCalledWith('PAY-1', expect.objectContaining({ source: 'manual_confirmation' }));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });
});

describe('audit: rental return', () => {
  beforeEach(() => jest.clearAllMocks());

  test('only the owner side can confirm a return, and negative fees are ignored', async () => {
    const rental = {
      _id: 'rental-1',
      itemType: 'vehicle',
      vehicle: 'vehicle-1',
      status: 'active',
      return: {},
      rentalPeriod: {},
      pricing: { subtotal: 100, deposit: 50, platformFee: 5, total: 155 },
      statusHistory: [],
      save: jest.fn().mockResolvedValue()
    };
    Rental.findOne.mockResolvedValue(rental);
    const res = response();

    await confirmReturn({
      params: { id: 'rental-1' },
      user: { id: 'owner-1', _id: 'owner-1' },
      body: { damageFees: -100, lateFees: 'abc', cleaningFees: 10 }
    }, res);

    const query = Rental.findOne.mock.calls[0][0];
    expect(query.$or).toBeUndefined();
    expect(String(query.owner)).toBe('owner-1');
    expect(rental.pricing.damageFees).toBe(0);
    expect(rental.pricing.lateFees).toBe(0);
    expect(rental.pricing.total).toBe(165);
    expect(rentalPaymentService.settleRental).toHaveBeenCalledWith(rental);
  });
});

describe('audit: renter cancellation', () => {
  beforeEach(() => jest.clearAllMocks());

  test('an unpaid request can be withdrawn by the renter', async () => {
    const rental = {
      status: 'approved',
      payment: { totalPaid: 0, rentalPayment: { status: 'pending' } },
      statusHistory: [],
      save: jest.fn().mockResolvedValue()
    };
    Rental.findOne.mockResolvedValue(rental);
    const res = response();

    await cancelRentalRequest({ params: { id: 'rental-1' }, user: { id: 'renter-1' }, body: {} }, res);

    expect(Rental.findOne).toHaveBeenCalledWith(expect.objectContaining({ renter: 'renter-1' }));
    expect(rental.status).toBe('cancelled');
    expect(rental.save).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('a paid rental cannot be self-cancelled', async () => {
    const rental = {
      status: 'payment_pending',
      payment: { totalPaid: 120, rentalPayment: { status: 'paid' } },
      statusHistory: [],
      save: jest.fn()
    };
    Rental.findOne.mockResolvedValue(rental);
    const res = response();

    await cancelRentalRequest({ params: { id: 'rental-1' }, user: { id: 'renter-1' }, body: {} }, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(rental.save).not.toHaveBeenCalled();
  });
});

describe('audit: expired documents block rentals', () => {
  beforeEach(() => jest.clearAllMocks());

  test('a vehicle with lapsed insurance cannot be requested', async () => {
    Vehicle.findById.mockResolvedValue({
      _id: 'vehicle-1',
      owner: 'owner-1',
      status: 'available',
      rentalSettings: { availableForRental: true, dailyRate: 50 },
      insurance: { expiryDate: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) }
    });
    const res = response();

    await createRentalRequest({
      user: { id: 'renter-1' },
      body: {
        itemType: 'vehicle',
        itemId: 'vehicle-1',
        startDate: new Date(Date.now() + 86400000).toISOString(),
        endDate: new Date(Date.now() + 3 * 86400000).toISOString()
      }
    }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('insurance')
    }));
  });
});
