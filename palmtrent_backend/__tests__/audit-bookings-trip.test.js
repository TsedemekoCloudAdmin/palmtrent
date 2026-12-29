jest.mock('../models/Shipment', () => ({
  findById: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  countDocuments: jest.fn()
}));
jest.mock('../models/Booking', () => ({
  findById: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn()
}));
jest.mock('../models/Vehicle', () => ({
  find: jest.fn(),
  updateMany: jest.fn()
}));
jest.mock('../models/Escrow', () => ({ findOne: jest.fn() }));
jest.mock('../models/User', () => ({}));
jest.mock('../models/Rental', () => ({ find: jest.fn(), updateMany: jest.fn() }));

jest.mock('../services/escrowService', () => ({
  confirmDelivery: jest.fn(),
  assignTransporter: jest.fn()
}));
jest.mock('../services/notificationService', () => ({
  notify: jest.fn(),
  notifyDeliveryCompleted: jest.fn(),
  notifyTransporterAssigned: jest.fn()
}));
jest.mock('../controllers/whatsappController', () => ({ sendBookingStatusUpdate: jest.fn() }));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/tractorTrailerMatchingService', () => ({}));
jest.mock('../services/monetizationService', () => ({}));
jest.mock('../services/shipmentEvidenceService', () => ({
  validateShipmentEvidence: jest.fn(() => ({ valid: true, photos: ['/p1.jpg'], signature: '/sig.jpg' }))
}));
jest.mock('../services/podService', () => ({ ensurePDFFromShipment: jest.fn().mockResolvedValue(null) }));
jest.mock('../services/matchingService', () => ({
  bookingBelongsToUser: jest.fn(() => false),
  recordTransporterOfferResponse: jest.fn()
}));
jest.mock('../services/uploadFinalizationService', () => ({}));
jest.mock('../services/courierService', () => ({ syncCourierFromBooking: jest.fn() }));
jest.mock('../services/jobClaimService', () => ({
  claimBookingForTransporter: jest.fn(async (booking, transporterId) => {
    booking.transporter = transporterId;
    booking.status = 'transporter_assigned';
  })
}));
jest.mock('../services/cashCommissionService', () => ({
  isCashCollectionBooking: jest.fn(() => false),
  broadcastablePaymentQuery: jest.fn(() => ({})),
  recordCommissionOwed: jest.fn().mockResolvedValue(null)
}));
jest.mock('../services/flowControlService', () => ({
  ...jest.requireActual('../services/flowControlService'),
  assertTransporterEligible: jest.fn().mockResolvedValue({ verification: { driverLicense: { classes: ['2'] } } }),
  assertVehicleAssignable: jest.fn(async (vehicleId) => ({ _id: vehicleId, category: 'truck' })),
  findAssignableVehicle: jest.fn(),
  assertLicenceCoversVehicles: jest.fn(),
  releaseIdleVehicles: jest.fn().mockResolvedValue([])
}));

const Shipment = require('../models/Shipment');
const Booking = require('../models/Booking');
const Vehicle = require('../models/Vehicle');
const Escrow = require('../models/Escrow');
const escrowService = require('../services/escrowService');
const notificationService = require('../services/notificationService');
const { findAssignableVehicle, releaseIdleVehicles } = require('../services/flowControlService');
const { acceptJob, confirmDelivery, startPickup } = require('../controllers/transporterController');

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

const selectChain = value => ({ select: jest.fn().mockResolvedValue(value) });

beforeEach(() => {
  jest.clearAllMocks();
  Escrow.findOne.mockResolvedValue(null);
});

describe('confirmDelivery on a multi-vehicle booking', () => {
  function deliveringShipment() {
    return {
      _id: 'shipment-1',
      bookingReference: 'PT-MULTI',
      booking: { _id: 'booking-1', bookingReference: 'PT-MULTI' },
      transporter: 'transporter-1',
      vehicle: 'vehicle-1',
      status: 'arrived_delivery',
      save: jest.fn().mockResolvedValue(undefined)
    };
  }
  const request = {
    params: { shipmentId: 'shipment-1' },
    body: { photos: ['/p1.jpg'], signature: '/sig.jpg', receiverName: 'Rudo' },
    user: { id: 'transporter-1', _id: 'transporter-1', userType: 'transporter' }
  };

  test('keeps the booking in transit while another truck is still on the road', async () => {
    const shipment = deliveringShipment();
    Shipment.findById.mockReturnValue({ populate: jest.fn().mockResolvedValue(shipment) });
    Shipment.countDocuments.mockResolvedValue(1);
    const res = response();

    await confirmDelivery(request, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(shipment.status).toBe('delivered');
    expect(Booking.findOneAndUpdate).not.toHaveBeenCalled();
    expect(escrowService.confirmDelivery).not.toHaveBeenCalled();
    expect(notificationService.notifyDeliveryCompleted).not.toHaveBeenCalled();
    // The delivered truck is free for its next job
    expect(releaseIdleVehicles).toHaveBeenCalledWith(['vehicle-1']);
    expect(res.json.mock.calls[0][0].data.remainingShipments).toBe(1);
  });

  test('the last truck delivers the booking and starts the escrow grace period', async () => {
    const shipment = deliveringShipment();
    Shipment.findById.mockReturnValue({ populate: jest.fn().mockResolvedValue(shipment) });
    Shipment.countDocuments.mockResolvedValue(0);
    Booking.findOneAndUpdate.mockResolvedValue({ _id: 'booking-1', bookingReference: 'PT-MULTI', status: 'delivered' });
    const res = response();

    await confirmDelivery(request, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const [filter, update] = Booking.findOneAndUpdate.mock.calls[0];
    expect(filter.status.$in).toEqual(expect.arrayContaining(['in_transit', 'arrived_delivery']));
    expect(filter.status.$in).not.toContain('cancelled');
    expect(update.status).toBe('delivered');
    expect(update['timeline.deliveredAt']).toBeInstanceOf(Date);
    expect(escrowService.confirmDelivery).toHaveBeenCalledWith('booking-1');
    expect(notificationService.notifyDeliveryCompleted).toHaveBeenCalled();
  });

  test('an out-of-order delivery is a 409, not a server error', async () => {
    const shipment = { ...deliveringShipment(), status: 'assigned' };
    Shipment.findById.mockReturnValue({ populate: jest.fn().mockResolvedValue(shipment) });
    const res = response();

    await confirmDelivery(request, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(shipment.save).not.toHaveBeenCalled();
  });
});

describe('startPickup moves the booking forward only', () => {
  test('a second truck starting pickup does not pull the booking back', async () => {
    const shipment = {
      _id: 'shipment-2',
      bookingReference: 'PT-MULTI',
      transporter: 'transporter-1',
      status: 'assigned',
      save: jest.fn().mockResolvedValue(undefined)
    };
    require('../models/Shipment').findOne = jest.fn().mockResolvedValue(shipment);
    Booking.findOneAndUpdate.mockResolvedValue(null);
    const res = response();

    await startPickup({ params: { shipmentId: 'shipment-2' }, user: { id: 'transporter-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const [filter] = Booking.findOneAndUpdate.mock.calls[0];
    expect(filter.status.$in).toEqual(['transporter_assigned', 'confirmed']);
  });
});

describe('acceptJob on a multi-vehicle booking', () => {
  const booking = () => ({
    _id: 'booking-1',
    bookingReference: 'PT-MULTI',
    status: 'finding_transporter',
    paymentStatus: 'confirmed',
    bookingType: 'multiple',
    user: 'shipper-1',
    totalAmount: 1000,
    vehicles: [
      { vehicleType: 'flatbed', weight: 10000 },
      { vehicleType: 'flatbed', weight: 8000 }
    ],
    cargoDetails: { type: 'maize', weight: 18000 },
    route: { pickup: { address: 'Harare' }, delivery: { address: 'Bulawayo' } },
    pricing: { currency: 'USD', totals: { total: 1000, platformTotal: 100, transporterTotal: 900 } }
  });
  const request = body => ({
    params: { jobId: 'booking-1' },
    body,
    user: { id: 'transporter-1', _id: 'transporter-1', userType: 'transporter' }
  });

  test('assigns one vehicle per truck, reuses the payment shipment and splits the money', async () => {
    const paidShipment = {
      _id: 'shipment-paid',
      status: 'payment_confirmed',
      statusHistory: [],
      save: jest.fn().mockResolvedValue(undefined)
    };
    Booking.findById.mockResolvedValue(booking());
    Shipment.find.mockResolvedValue([paidShipment]);
    Shipment.create.mockImplementation(async doc => ({ _id: 'shipment-new', ...doc }));
    Vehicle.find.mockReturnValue(selectChain([{ _id: 'vehicle-2', assignedDriver: 'driver-2' }]));
    findAssignableVehicle.mockResolvedValue({ _id: 'vehicle-2', category: 'truck' });
    const res = response();

    await acceptJob(request({ vehicleAssignments: ['vehicle-1'] }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    // The second truck was picked automatically, skipping the one already chosen
    expect(findAssignableVehicle).toHaveBeenCalledWith('transporter-1', { excludeIds: ['vehicle-1'] });

    expect(paidShipment.status).toBe('assigned');
    expect(paidShipment.vehicle).toBe('vehicle-1');
    expect(paidShipment.transporter).toBe('transporter-1');
    expect(paidShipment.amount).toBe(500);
    expect(paidShipment.transporterEarnings).toBe(450);

    expect(Shipment.create).toHaveBeenCalledTimes(1);
    const created = Shipment.create.mock.calls[0][0];
    expect(created.vehicle).toBe('vehicle-2');
    expect(created.assignedDriver).toBe('driver-2');
    expect(created.amount).toBe(500);
    expect(created.transporterEarnings).toBe(450);
    expect(created.cargoDetails.weight).toBe(8000);

    expect(res.json.mock.calls[0][0].data.shipmentIds).toEqual(['shipment-paid', 'shipment-new']);
    expect(Vehicle.updateMany).toHaveBeenCalledWith({ _id: { $in: ['vehicle-1', 'vehicle-2'] } }, { status: 'in_use' });
  });

  test('refuses the same vehicle for two trucks', async () => {
    Booking.findById.mockResolvedValue(booking());
    const res = response();

    await acceptJob(request({ vehicleAssignments: ['vehicle-1', 'vehicle-1'] }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(require('../services/jobClaimService').claimBookingForTransporter).not.toHaveBeenCalled();
  });
});
