jest.mock('../models/Shipment', () => ({
  findById: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  updateMany: jest.fn()
}));
jest.mock('../models/Booking', () => ({
  find: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn()
}));
jest.mock('../models/Escrow', () => ({ find: jest.fn() }));
jest.mock('../models/Vehicle', () => ({ updateMany: jest.fn() }));
jest.mock('../services/notificationService', () => ({
  notifyShipmentStatus: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));

const Shipment = require('../models/Shipment');
const Booking = require('../models/Booking');
const Escrow = require('../models/Escrow');
const Vehicle = require('../models/Vehicle');
const { updateStatus, createShipment, updateLocation } = require('../controllers/shipmentsController');
const { completeSettledBookings } = require('../services/shipmentMaintenanceService');
const {
  assertBookingTransition,
  bookingStatusesLeadingTo,
  releaseIdleVehicles
} = require('../services/flowControlService');

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

const transporter = { id: 'transporter-1', _id: 'transporter-1', userType: 'transporter' };

function shipmentAt(status) {
  return {
    _id: 'shipment-1',
    bookingReference: 'PT-1',
    transporter: 'transporter-1',
    status,
    schedule: {},
    statusHistory: [],
    tracking: [],
    save: jest.fn().mockResolvedValue(undefined)
  };
}

beforeEach(() => jest.clearAllMocks());

describe('PUT /shipments/:id/status', () => {
  test.each(['cancelled', 'completed'])('cannot set %s directly', async (status) => {
    const shipment = shipmentAt('assigned');
    Shipment.findById.mockResolvedValue(shipment);
    const res = response();

    await updateStatus({ params: { id: 'shipment-1' }, body: { status }, user: transporter }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(shipment.save).not.toHaveBeenCalled();
  });

  test('moves the booking forward with its shipment', async () => {
    const shipment = shipmentAt('assigned');
    Shipment.findById.mockResolvedValue(shipment);
    const res = response();

    await updateStatus({ params: { id: 'shipment-1' }, body: { status: 'en_route_pickup' }, user: transporter }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const [filter, update] = Booking.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ bookingReference: 'PT-1', status: { $in: ['transporter_assigned', 'confirmed'] } });
    expect(update.status).toBe('en_route_pickup');
  });

  test('an illegal jump is a 409', async () => {
    Shipment.findById.mockResolvedValue(shipmentAt('assigned'));
    const res = response();

    await updateStatus({ params: { id: 'shipment-1' }, body: { status: 'arrived_delivery' }, user: transporter }, res);

    expect(res.status).toHaveBeenCalledWith(409);
  });
});

test('only staff can create free-form shipments', async () => {
  const res = response();

  await createShipment({ body: { status: 'completed', transporterEarnings: 9999 }, user: { _id: 'u1', userType: 'shipper' } }, res);

  expect(res.status).toHaveBeenCalledWith(403);
  expect(Shipment.create).not.toHaveBeenCalled();
});

test('location updates need real coordinates', async () => {
  const res = response();

  await updateLocation({ params: { id: 'shipment-1' }, body: { latitude: 'abc', longitude: 31 }, user: transporter }, res);

  expect(res.status).toHaveBeenCalledWith(400);
  expect(Shipment.findById).not.toHaveBeenCalled();
});

describe('completeSettledBookings', () => {
  const now = new Date('2026-12-29T12:00:00Z');
  const bookingsQuery = rows => ({
    select: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockResolvedValue(rows)
  });

  test('completes released escrow bookings and old cash bookings, not ones still in their grace period', async () => {
    Booking.find.mockReturnValue(bookingsQuery([
      { _id: 'b-released', status: 'delivered', bookingReference: 'PT-R' },
      { _id: 'b-held', status: 'delivered', bookingReference: 'PT-H' },
      { _id: 'b-cash-old', status: 'delivered', bookingReference: 'PT-C', timeline: { deliveredAt: new Date('2026-12-27T12:00:00Z') } },
      { _id: 'b-cash-new', status: 'delivered', bookingReference: 'PT-N', timeline: { deliveredAt: new Date('2026-12-29T10:00:00Z') } }
    ]));
    Escrow.find.mockReturnValue({ select: jest.fn().mockResolvedValue([
      { booking: 'b-released', status: 'released' },
      { booking: 'b-held', status: 'pending_release' }
    ]) });
    Booking.updateOne.mockResolvedValue({ modifiedCount: 1 });

    const results = await completeSettledBookings({ now });

    expect(results.map(result => result.bookingReference)).toEqual(['PT-R', 'PT-C']);
    expect(Booking.updateOne).toHaveBeenCalledWith(
      { _id: 'b-released', status: 'delivered' },
      { $set: { status: 'completed', 'timeline.completedAt': now } }
    );
    expect(Shipment.updateMany).toHaveBeenCalledWith(
      { booking: 'b-released', status: 'delivered' },
      { $set: { status: 'completed', completedAt: now, 'timeline.completedAt': now } }
    );
  });
});

describe('flowControlService helpers', () => {
  test('status transition errors carry a 409', () => {
    expect(() => assertBookingTransition('in_transit', 'cancelled')).toThrow(expect.objectContaining({ statusCode: 409 }));
  });

  test('bookings never move backwards or out of a final state', () => {
    expect(bookingStatusesLeadingTo('en_route_pickup')).toEqual(['transporter_assigned', 'confirmed']);
    expect(bookingStatusesLeadingTo('delivered')).not.toContain('cancelled');
    expect(bookingStatusesLeadingTo('picked_up')).not.toContain('in_transit');
  });

  test('vehicles still on another trip stay in use', async () => {
    Shipment.find.mockReturnValue({ select: jest.fn().mockResolvedValue([{ vehicle: 'vehicle-2' }]) });

    const idle = await releaseIdleVehicles(['vehicle-1', 'vehicle-2']);

    expect(idle).toEqual(['vehicle-1']);
    expect(Vehicle.updateMany).toHaveBeenCalledWith({ _id: { $in: ['vehicle-1'] }, status: 'in_use' }, { status: 'available' });
  });
});
