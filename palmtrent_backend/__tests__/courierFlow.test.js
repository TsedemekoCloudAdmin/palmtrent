jest.mock('../models/CourierShipment', () => ({ findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../models/Booking', () => ({ create: jest.fn(), findOne: jest.fn(), findById: jest.fn() }));
jest.mock('../models/Escrow', () => ({ create: jest.fn() }));
jest.mock('../models/Payment', () => ({ create: jest.fn() }));
jest.mock('../models/PricingConfig', () => ({ findOne: jest.fn() }));
jest.mock('../models/Depot', () => ({}));
jest.mock('../models/User', () => ({ findOne: jest.fn() }));
jest.mock('../services/notificationService', () => ({
  notify: jest.fn().mockResolvedValue(undefined),
  notifyRole: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../utils/sendSMS', () => ({ sendSMS: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/matchingService', () => ({ findAndNotifyTransporters: jest.fn().mockResolvedValue({}) }));

const CourierShipment = require('../models/CourierShipment');
const Booking = require('../models/Booking');
const Escrow = require('../models/Escrow');
const Payment = require('../models/Payment');
const PricingConfig = require('../models/PricingConfig');
const notificationService = require('../services/notificationService');
const courierService = require('../services/courierService');
const courierController = require('../controllers/courierController');

const clerk = { id: 'clerk-1', _id: 'clerk-1', userType: 'clerk' };

function rates(courier) {
  PricingConfig.findOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(courier ? { courier } : null) }) });
}

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn(), headersSent: false };
}

function parcel(overrides = {}) {
  return {
    _id: 'parcel-1',
    reference: 'CR-ABC',
    status: 'in_transit',
    deliveryPreference: 'delivery',
    destinationName: 'Bulawayo Depot',
    destinationDepot: { name: 'Bulawayo Depot', city: 'Bulawayo', address: 'Renkini', coordinates: { latitude: -20.15, longitude: 28.58 } },
    deliveryAddress: { address: '12 Main St', city: 'Bulawayo' },
    sender: { name: 'Sam', phone: '+263771', user: 'sender-1' },
    recipient: { name: 'Rita', phone: '+263772' },
    totalWeight: 4,
    pricing: { amount: 20, currency: 'USD', paymentStatus: 'unpaid' },
    statusHistory: [],
    save: jest.fn().mockResolvedValue(undefined),
    populate: jest.fn().mockResolvedValue(undefined),
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  rates(null);
  Booking.findOne.mockResolvedValue(null);
});

describe('courier pricing', () => {
  test('uses the rates set on the platform', async () => {
    rates({ baseFee: 3, ratePerKg: 1, deliverySurcharge: 4 });
    const quote = await courierService.quoteCourier({ totalWeight: 2.2, deliveryPreference: 'delivery' });
    expect(quote).toMatchObject({ billableWeight: 3, weightCharge: 3, deliverySurcharge: 4, amount: 10 });
  });

  test('falls back to the defaults when nothing is configured', async () => {
    const quote = await courierService.quoteCourier({ totalWeight: 0, deliveryPreference: 'collection' });
    expect(quote.amount).toBe(2.5);
  });
});

describe('last-mile delivery job', () => {
  test('creates a valid, funded job from the destination depot', async () => {
    const booking = { _id: 'booking-1', totalAmount: 8, pricing: { currency: 'USD' }, save: jest.fn() };
    Booking.create.mockResolvedValue(booking);
    Payment.create.mockResolvedValue({ _id: 'payment-1', currency: 'USD' });
    Escrow.create.mockResolvedValue({ _id: 'escrow-1' });
    const shipment = parcel();

    await courierService.createLastMileJob(shipment, 'clerk-1');

    const data = Booking.create.mock.calls[0][0];
    expect(data).toMatchObject({
      serviceType: 'courier_delivery',
      courierShipment: 'parcel-1',
      payment: { status: 'confirmed', method: 'courier_prepaid' },
      totalAmount: 8 // 40% of USD 20, the default share
    });
    expect(data.route.pickup.coordinates).toEqual({ type: 'Point', coordinates: [28.58, -20.15] });
    expect(Escrow.create).toHaveBeenCalledWith(expect.objectContaining({ booking: 'booking-1', transporterPayout: 8, platformFee: 0, status: 'held' }));
    expect(booking.escrow).toBe('escrow-1');
    expect(shipment.deliveryBooking).toBe('booking-1');
  });

  test('a retry reuses the job created by an earlier, partly failed attempt', async () => {
    const existing = { _id: 'booking-1', totalAmount: 8, escrow: 'escrow-1', pricing: {}, save: jest.fn() };
    Booking.findOne.mockResolvedValue(existing);

    await courierService.createLastMileJob(parcel(), 'clerk-1');

    expect(Booking.create).not.toHaveBeenCalled();
    expect(Escrow.create).not.toHaveBeenCalled();
  });

  test('a delivery job failure on arrival is reported, not swallowed', async () => {
    const shipment = parcel();
    CourierShipment.findById.mockResolvedValue(shipment);
    Booking.create.mockRejectedValue(new Error('validation failed'));
    const res = response();

    await courierController.markArrived({ params: { id: 'parcel-1' }, user: clerk, body: {} }, res);

    expect(shipment.status).toBe('awaiting_delivery');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ warning: expect.stringContaining('validation failed') }));
    expect(notificationService.notifyRole).toHaveBeenCalledWith('admin', 'system_message', 'Courier delivery job failed', expect.any(String), expect.any(Object));
  });
});

describe('delivery updates', () => {
  test('the parcel goes out for delivery when a transporter takes the job, then delivered', async () => {
    const shipment = parcel({ status: 'awaiting_delivery' });
    CourierShipment.findById.mockResolvedValue(shipment);

    await courierService.syncCourierFromBooking({ status: 'transporter_assigned', serviceType: 'courier_delivery', courierShipment: 'parcel-1' });
    expect(shipment.status).toBe('out_for_delivery');

    await courierService.syncCourierFromBooking({ status: 'delivered', serviceType: 'courier_delivery', courierShipment: 'parcel-1' });
    expect(shipment.status).toBe('delivered');
    expect(notificationService.notify).toHaveBeenCalledWith('sender-1', 'courier_update', 'Delivered', expect.any(String), expect.any(Object));
  });
});

describe('payment at the depot', () => {
  test('a clerk can record payment taken after booking in', async () => {
    const shipment = parcel({ status: 'awaiting_collection' });
    CourierShipment.findById.mockResolvedValue(shipment);
    const res = response();

    await courierController.recordPayment({ params: { id: 'parcel-1' }, user: clerk, body: { paymentMethod: 'ecocash', paymentReference: 'MP1' } }, res);

    expect(shipment.pricing).toMatchObject({ paymentStatus: 'paid', paymentMethod: 'ecocash', paymentReference: 'MP1', receivedBy: 'clerk-1' });
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('unpaid goods are not released at collection', async () => {
    const shipment = parcel({ status: 'awaiting_collection', deliveryPreference: 'collection' });
    CourierShipment.findById.mockResolvedValue(shipment);
    const res = response();

    await courierController.markCollected({ params: { id: 'parcel-1' }, user: clerk, body: { name: 'Rita', idNumber: '63-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(402);
    expect(shipment.status).toBe('awaiting_collection');
  });

  test('payment can be taken at the counter during collection', async () => {
    const shipment = parcel({ status: 'awaiting_collection', deliveryPreference: 'collection' });
    CourierShipment.findById.mockResolvedValue(shipment);
    const res = response();

    await courierController.markCollected({ params: { id: 'parcel-1' }, user: clerk, body: { name: 'Rita', idNumber: '63-1', paymentReceived: true } }, res);

    expect(shipment.pricing.paymentStatus).toBe('paid');
    expect(shipment.status).toBe('delivered');
  });
});
