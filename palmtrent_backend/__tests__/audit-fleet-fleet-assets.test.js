jest.mock('../models/Trailer', () => ({ findById: jest.fn(), findByIdAndUpdate: jest.fn(), create: jest.fn() }));
jest.mock('../models/Rental', () => ({ findOne: jest.fn(), find: jest.fn() }));
jest.mock('../models/TrailerType', () => ({ findOneAndUpdate: jest.fn() }));
jest.mock('../models/Vehicle', () => ({ findById: jest.fn(), findByIdAndUpdate: jest.fn(), findByIdAndDelete: jest.fn() }));
jest.mock('../models/Driver', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn()
}));
jest.mock('../models/Shipment', () => ({ findOne: jest.fn(), updateMany: jest.fn() }));
jest.mock('../models/VehicleMake', () => ({}));
jest.mock('../models/VehicleModel', () => ({}));
jest.mock('../models/VehicleType', () => ({}));
jest.mock('../models/Subscription', () => ({}));
jest.mock('../models/User', () => ({ findOne: jest.fn(), findById: jest.fn() }));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/uploadFinalizationService', () => ({ finalizeUploadedFile: jest.fn() }));
jest.mock('../utils/sendSMS', () => ({ sendSMS: jest.fn() }));
jest.mock('../services/flowControlService', () => ({
  assertDriverAssignable: jest.fn(),
  assertRentalOwnerCanList: jest.fn(),
  getRentalOwnerSubscriptionIssues: jest.fn().mockResolvedValue([]),
  getUsableRentalOwnerIds: jest.fn().mockResolvedValue([])
}));

const Trailer = require('../models/Trailer');
const Rental = require('../models/Rental');
const Vehicle = require('../models/Vehicle');
const Driver = require('../models/Driver');
const Shipment = require('../models/Shipment');
const User = require('../models/User');
const { deleteTrailer, updateTrailer } = require('../controllers/trailerController');
const { updateVehicle, deleteVehicle } = require('../controllers/vehicleController');
const {
  updateDriver,
  deleteDriver,
  createDriver,
  inviteDriverToApp,
  updateDriverStatus
} = require('../controllers/driverController');

const response = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis()
});

const chain = (value) => ({ select: jest.fn().mockResolvedValue(value), populate: jest.fn().mockResolvedValue(value) });

const owner = { id: 'owner-1', _id: 'owner-1', userType: 'trailer_owner' };

describe('audit: trailers', () => {
  beforeEach(() => jest.clearAllMocks());

  test('an asset with an upcoming paid booking cannot be deleted', async () => {
    const trailer = { _id: 'trailer-1', owner: 'owner-1', status: 'available', deleteOne: jest.fn() };
    Trailer.findById.mockResolvedValue(trailer);
    Rental.findOne.mockReturnValue(chain({ _id: 'rental-1', status: 'confirmed' }));
    const res = response();

    await deleteTrailer({ params: { id: 'trailer-1' }, user: owner }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(trailer.deleteOne).not.toHaveBeenCalled();
  });

  test('updating a trailer cannot hand it to another owner or detach its rental', async () => {
    Trailer.findById.mockResolvedValue({ _id: 'trailer-1', owner: 'owner-1', status: 'available' });
    Trailer.findByIdAndUpdate.mockReturnValue({ populate: jest.fn().mockResolvedValue({ _id: 'trailer-1' }) });
    const res = response();

    await updateTrailer({
      params: { id: 'trailer-1' },
      user: owner,
      body: { owner: 'someone-else', currentRental: null, rating: { average: 5 }, description: 'Clean' }
    }, res);

    const payload = Trailer.findByIdAndUpdate.mock.calls[0][1];
    expect(payload.owner).toBeUndefined();
    expect('currentRental' in payload).toBe(false);
    expect(payload.rating).toBeUndefined();
    expect(payload.description).toBe('Clean');
  });

  test('a trailer on hire cannot be set available through the generic update', async () => {
    Trailer.findById.mockResolvedValue({ _id: 'trailer-1', owner: 'owner-1', status: 'rented', currentRental: 'rental-1' });
    const res = response();

    await updateTrailer({ params: { id: 'trailer-1' }, user: owner, body: { status: 'available' } }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(Trailer.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

describe('audit: vehicles', () => {
  beforeEach(() => jest.clearAllMocks());

  test('an owner cannot approve their own vehicle through update', async () => {
    Vehicle.findById.mockResolvedValue({ _id: 'vehicle-1', owner: 'owner-1', status: 'available' });
    Vehicle.findByIdAndUpdate.mockReturnValue({ populate: jest.fn().mockResolvedValue({ _id: 'vehicle-1', registrationNumber: 'ABC' }) });
    const res = response();

    await updateVehicle({
      params: { id: 'vehicle-1' },
      path: '/vehicle-1',
      user: owner,
      body: {
        make: '64b000000000000000000001',
        model: '64b000000000000000000002',
        vehicleType: '64b000000000000000000003',
        verification: { status: 'approved' },
        owner: 'someone-else',
        assignedDriver: '64b000000000000000000009',
        color: 'white'
      }
    }, res);

    const payload = Vehicle.findByIdAndUpdate.mock.calls[0][1];
    expect(payload.verification).toBeUndefined();
    expect(payload.owner).toBeUndefined();
    expect(payload.assignedDriver).toBeUndefined();
    expect(payload.color).toBe('white');
  });

  test('deleting a vehicle frees its driver and is blocked on active shipments', async () => {
    Vehicle.findById.mockResolvedValue({ _id: 'vehicle-1', owner: 'owner-1', assignedDriver: 'driver-1' });
    Rental.findOne.mockResolvedValue(null);
    Shipment.findOne.mockReturnValueOnce(chain({ _id: 'ship-1', bookingReference: 'BK-1' }));
    let res = response();
    await deleteVehicle({ params: { id: 'vehicle-1' }, user: owner }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(Vehicle.findByIdAndDelete).not.toHaveBeenCalled();

    Shipment.findOne.mockReturnValueOnce(chain(null));
    res = response();
    await deleteVehicle({ params: { id: 'vehicle-1' }, user: owner }, res);
    expect(Vehicle.findByIdAndDelete).toHaveBeenCalledWith('vehicle-1');
    expect(Driver.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'driver-1', assignedVehicle: 'vehicle-1' },
      { $unset: { assignedVehicle: 1 }, 'availability.isAvailable': true }
    );
  });
});

describe('audit: drivers', () => {
  beforeEach(() => jest.clearAllMocks());

  test('a linked driver cannot edit or delete the fleet roster record', async () => {
    const driver = { _id: 'driver-1', owner: 'owner-1', user: 'driver-user' };
    Driver.findById.mockResolvedValue(driver);
    const driverUser = { id: 'driver-user', _id: 'driver-user', userType: 'driver' };

    let res = response();
    await updateDriver({ params: { id: 'driver-1' }, user: driverUser, body: { owner: 'driver-user' } }, res);
    expect(res.status).toHaveBeenCalledWith(403);

    res = response();
    await deleteDriver({ params: { id: 'driver-1' }, user: driverUser }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(Driver.findByIdAndDelete).not.toHaveBeenCalled();
  });

  test('owner updates cannot reassign ownership, login or marketplace exposure', async () => {
    Driver.findById.mockResolvedValue({ _id: 'driver-1', owner: 'owner-1' });
    Driver.findByIdAndUpdate.mockResolvedValue({ _id: 'driver-1' });
    const res = response();

    await updateDriver({
      params: { id: 'driver-1' },
      user: owner,
      body: { owner: 'x', user: 'y', profileType: 'marketplace', marketplace: { visible: true }, notes: 'ok' }
    }, res);

    expect(Driver.findByIdAndUpdate).toHaveBeenCalledWith('driver-1', { notes: 'ok' }, expect.any(Object));
  });

  test('a driver on an active shipment cannot be removed', async () => {
    Driver.findById.mockResolvedValue({ _id: 'driver-1', owner: 'owner-1' });
    Shipment.findOne.mockReturnValue(chain({ _id: 'ship-1' }));
    const res = response();

    await deleteDriver({ params: { id: 'driver-1' }, user: owner }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(Driver.findByIdAndDelete).not.toHaveBeenCalled();
  });

  test('the same driver cannot be added twice to a roster', async () => {
    Driver.findOne.mockReturnValue(chain({ _id: 'driver-1' }));
    const res = response();

    await createDriver({
      user: owner,
      body: { fullName: 'T Moyo', phone: '0771234567', licenseNumber: 'L1', licenseClass: 'code_10', licenseExpiry: '2030-01-01' }
    }, res);

    expect(res.status).toHaveBeenCalledWith(409);
  });

  test('a login already linked to another fleet driver record is not linked again', async () => {
    const driver = { _id: 'driver-2', owner: 'owner-1', phone: '+263771234567', save: jest.fn() };
    Driver.findById.mockResolvedValue(driver);
    User.findOne.mockResolvedValue({ _id: 'user-7', roles: ['driver'], save: jest.fn() });
    Driver.findOne.mockReturnValue(chain({ _id: 'driver-1', owner: 'owner-9' }));
    const res = response();

    await inviteDriverToApp({ params: { id: 'driver-2' }, user: owner }, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(driver.save).not.toHaveBeenCalled();
  });

  test('driver status is validated and a driver cannot lift their own suspension', async () => {
    let res = response();
    await updateDriverStatus({ params: { id: 'driver-1' }, user: owner, body: { status: 'nonsense' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);

    const driver = { _id: 'driver-1', owner: 'owner-1', user: 'driver-user', status: 'suspended', availability: {}, save: jest.fn() };
    Driver.findById.mockResolvedValue(driver);
    res = response();
    await updateDriverStatus({
      params: { id: 'driver-1' },
      user: { id: 'driver-user', _id: 'driver-user', userType: 'driver' },
      body: { status: 'available' }
    }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(driver.save).not.toHaveBeenCalled();
  });
});

describe('audit: trailer model', () => {
  test('trailer permits store objects, not strings', () => {
    jest.isolateModules(() => {
      jest.unmock('../models/Trailer');
      const RealTrailer = jest.requireActual('../models/Trailer');
      const permits = RealTrailer.schema.path('documents.permits');
      expect(permits.schema.path('type').instance).toBe('String');
      expect(permits.schema.path('expiryDate').instance).toBe('Date');
    });
  });
});
