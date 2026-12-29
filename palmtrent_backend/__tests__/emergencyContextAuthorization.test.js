jest.mock('../models/Emergency', () => ({
  create: jest.fn()
}));

jest.mock('../models/User', () => ({
  findById: jest.fn()
}));

jest.mock('../models/Booking', () => ({
  findById: jest.fn()
}));

jest.mock('../models/Shipment', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  countDocuments: jest.fn()
}));

jest.mock('../models/Driver', () => ({
  findOne: jest.fn(),
  exists: jest.fn()
}));

jest.mock('../services/notificationService', () => ({
  notifyRole: jest.fn(),
  notifyEmergency: jest.fn(),
  notify: jest.fn()
}));

jest.mock('../controllers/whatsappController', () => ({
  sendSOSAlert: jest.fn().mockResolvedValue()
}));

jest.mock('../utils/sendSMS', () => ({
  sendSMS: jest.fn()
}));

const Emergency = require('../models/Emergency');
const User = require('../models/User');
const Booking = require('../models/Booking');
const Shipment = require('../models/Shipment');
const Driver = require('../models/Driver');
const notificationService = require('../services/notificationService');
const whatsappController = require('../controllers/whatsappController');
const { triggerSOS } = require('../controllers/emergencyController');

function populated(value) {
  return { populate: jest.fn().mockResolvedValue(value) };
}

function shipmentQuery(value) {
  const query = {
    populate: jest.fn(() => query),
    sort: jest.fn().mockResolvedValue(value),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject)
  };
  return query;
}

function response() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn()
  };
}

function emergencyRecord(overrides = {}) {
  return {
    _id: { toString: () => 'emergency-1' },
    emergencyType: 'hijacking',
    severity: 'high',
    location: { address: 'Beitbridge Road', coordinates: [30.0, -20.0] },
    notifications: [],
    emergencyContactsNotified: [],
    status: 'triggered',
    save: jest.fn().mockResolvedValue(),
    ...overrides
  };
}

describe('emergencyController SOS booking context', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    notificationService.notifyRole.mockResolvedValue([{ status: 'fulfilled', value: {} }]);
    notificationService.notifyEmergency.mockResolvedValue({});
    Driver.findOne.mockReturnValue({ sort: jest.fn().mockResolvedValue(null) });
    Driver.exists.mockResolvedValue(null);
    Shipment.countDocuments.mockResolvedValue(0);
    Emergency.create.mockImplementation(async (data) => emergencyRecord(data));
  });

  test('ignores a booking the caller is not a party to but still raises the SOS', async () => {
    const intruder = {
      _id: { toString: () => 'intruder-1' },
      fullName: 'Not A Party',
      phone: '+263770000000',
      userType: 'shipper',
      emergencyContacts: []
    };
    User.findById.mockResolvedValue(intruder);
    Booking.findById.mockReturnValue(populated({
      _id: 'booking-victim',
      shipper: { _id: 'victim-shipper', phone: '+263771111111' },
      transporter: { _id: 'victim-transporter', phone: '+263772222222' }
    }));
    const res = response();

    await triggerSOS({
      user: { id: 'intruder-1' },
      body: { emergencyType: 'hijacking', bookingId: 'booking-victim', location: { address: 'Beitbridge Road' } }
    }, res);

    expect(Emergency.create).toHaveBeenCalledWith(expect.objectContaining({
      triggeredBy: 'intruder-1',
      booking: undefined,
      shipment: undefined
    }));
    expect(notificationService.notifyEmergency).not.toHaveBeenCalled();
    expect(whatsappController.sendSOSAlert).not.toHaveBeenCalled();
    // Support is still alerted - an emergency is never blocked.
    expect(notificationService.notifyRole).toHaveBeenCalledWith(
      'admin', 'emergency_alert', 'SOS: hijacking', expect.any(String), expect.any(Object)
    );
    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('ignores a shipment the caller is not a party to', async () => {
    const intruder = { _id: 'intruder-2', userType: 'driver', emergencyContacts: [] };
    User.findById.mockResolvedValue(intruder);
    Shipment.findById.mockReturnValue(shipmentQuery({
      _id: 'shipment-victim',
      booking: 'booking-victim',
      assignedDriver: 'driver-profile-other',
      shipper: { _id: 'victim-shipper' },
      transporter: { _id: 'victim-transporter' }
    }));
    Driver.exists.mockResolvedValue(null);
    Booking.findById.mockReturnValue(populated({
      _id: 'booking-victim',
      corporateAccount: 'corp-victim',
      shipper: { _id: 'victim-shipper' },
      transporter: { _id: 'victim-transporter' }
    }));
    const res = response();

    await triggerSOS({
      user: { id: 'intruder-2' },
      body: { emergencyType: 'hijacking', shipmentId: 'shipment-victim' }
    }, res);

    expect(Driver.exists).toHaveBeenCalledWith({ _id: 'driver-profile-other', user: 'intruder-2' });
    expect(Emergency.create).toHaveBeenCalledWith(expect.objectContaining({ shipment: undefined, booking: undefined }));
    expect(notificationService.notifyEmergency).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('accepts a booking for a member of its corporate account', async () => {
    const member = { _id: 'member-1', userType: 'corporate', corporateAccount: 'corp-1', emergencyContacts: [] };
    User.findById.mockResolvedValue(member);
    Booking.findById.mockReturnValue(populated({
      _id: 'booking-corp',
      corporateAccount: 'corp-1',
      shipper: { _id: 'corp-admin' },
      transporter: { _id: 'transporter-9', phone: '+263773333333' }
    }));
    Shipment.findOne.mockReturnValue(shipmentQuery(null));
    const res = response();

    await triggerSOS({
      user: { id: 'member-1' },
      body: { emergencyType: 'hijacking', bookingId: 'booking-corp' }
    }, res);

    expect(Emergency.create).toHaveBeenCalledWith(expect.objectContaining({ booking: 'booking-corp' }));
    expect(notificationService.notifyEmergency).toHaveBeenCalledWith('transporter-9', expect.any(Object));
  });

  test('owner-driver transporter without booking context notifies the shipper of their active shipment', async () => {
    const transporter = { _id: 'owner-driver-1', userType: 'transporter', fullName: 'Owner Driver', emergencyContacts: [] };
    User.findById.mockResolvedValue(transporter);
    Shipment.countDocuments.mockResolvedValue(1);
    const activeShipment = {
      _id: 'shipment-active',
      booking: 'booking-active',
      shipper: { _id: 'shipper-7', phone: '+263774444444' },
      transporter: { _id: 'owner-driver-1' }
    };
    Shipment.findOne.mockReturnValue(shipmentQuery(activeShipment));
    Booking.findById.mockReturnValue(populated({
      _id: 'booking-active',
      shipper: { _id: 'shipper-7', phone: '+263774444444' },
      transporter: { _id: 'owner-driver-1' }
    }));
    const res = response();

    await triggerSOS({
      user: { id: 'owner-driver-1' },
      body: { emergencyType: 'hijacking' }
    }, res);

    expect(Shipment.findOne).toHaveBeenCalledWith(expect.objectContaining({ transporter: 'owner-driver-1' }));
    expect(Emergency.create).toHaveBeenCalledWith(expect.objectContaining({
      booking: 'booking-active',
      shipment: 'shipment-active'
    }));
    expect(notificationService.notifyEmergency).toHaveBeenCalledWith('shipper-7', expect.any(Object));
    expect(whatsappController.sendSOSAlert).toHaveBeenCalledWith(expect.any(Object), ['+263774444444']);
  });

  test('fleet transporter with several active shipments does not guess a booking', async () => {
    User.findById.mockResolvedValue({ _id: 'fleet-1', userType: 'transporter', emergencyContacts: [] });
    Shipment.countDocuments.mockResolvedValue(3);
    const res = response();

    await triggerSOS({ user: { id: 'fleet-1' }, body: { emergencyType: 'hijacking' } }, res);

    expect(Shipment.findOne).not.toHaveBeenCalled();
    expect(notificationService.notifyEmergency).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
  });
});
