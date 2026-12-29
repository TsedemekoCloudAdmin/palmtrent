jest.mock('../models/User', () => ({
  findById: jest.fn()
}));

jest.mock('../models/Vehicle', () => ({
  findById: jest.fn()
}));

jest.mock('../services/notificationService', () => ({
  notify: jest.fn().mockResolvedValue({ success: true })
}));

jest.mock('../services/auditService', () => ({
  recordAudit: jest.fn()
}));

const User = require('../models/User');
const Vehicle = require('../models/Vehicle');
const notificationService = require('../services/notificationService');
const { verifyUser, verifyVehicle } = require('../controllers/adminController');
const {
  getMissingVerificationDocuments,
  getUserVerificationIssues,
  getVehicleDocumentGaps
} = require('../services/flowControlService');

const nextYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);

function response() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn()
  };
}

function completeTransporterVerification(overrides = {}) {
  return {
    status: 'pending',
    driverLicense: { number: 'DL123', expiryDate: nextYear, classes: ['2'] },
    documents: ['national_id_front', 'national_id_back', 'driver_license_front', 'selfie', 'proof_of_address', 'police_clearance']
      .map(type => ({ _id: `${type}-id`, type, url: `/uploads/verification/${type}.jpg` })),
    ...overrides
  };
}

function transporterUser(verification) {
  return {
    _id: 'transporter-1',
    userType: 'transporter',
    roles: ['transporter'],
    verification,
    save: jest.fn().mockResolvedValue(undefined)
  };
}

function completeVehicle(overrides = {}) {
  return {
    _id: 'vehicle-1',
    owner: 'transporter-1',
    registrationNumber: 'ABC1234',
    status: 'available',
    verification: { status: 'pending' },
    insurance: { document: '/uploads/documents/insurance.jpg', expiryDate: nextYear },
    documents: {
      registration: { document: '/uploads/documents/bluebook.jpg' },
      license: { document: '/uploads/documents/zinara.jpg', expiryDate: nextYear },
      roadworthyCertificate: { document: '/uploads/documents/vid.jpg', expiryDate: nextYear }
    },
    photos: ['front', 'back', 'leftSide', 'rightSide', 'cargoArea']
      .map(type => ({ type, url: `/uploads/vehicles/${type}.jpg`, uploadedAt: new Date() })),
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('mandatory transporter documents', () => {
  test('lists every missing document and licence detail', () => {
    const missing = getMissingVerificationDocuments({
      userType: 'transporter',
      verification: {
        documents: [{ type: 'national_id_front', url: '/a.jpg' }, { type: 'selfie', url: '/b.jpg' }],
        driverLicense: { number: 'DL1' }
      }
    });

    expect(missing).toEqual([
      'National ID (back) or passport',
      "Driver's licence (front)",
      'Proof of address',
      'Police clearance certificate',
      'Driver licence expiry date',
      'Driver licence class'
    ]);
  });

  test('a passport stands in for both sides of the national ID; shippers need nothing', () => {
    const verification = completeTransporterVerification();
    verification.documents = verification.documents
      .filter(doc => !doc.type.startsWith('national_id'))
      .concat({ type: 'passport', url: '/passport.jpg' });

    expect(getMissingVerificationDocuments({ userType: 'transporter', verification })).toEqual([]);
    expect(getMissingVerificationDocuments({ userType: 'shipper', verification: {} })).toEqual([]);
  });

  test('vehicle gaps include the Blue Book, insurance certificate and side photos', () => {
    const gaps = getVehicleDocumentGaps(completeVehicle({
      insurance: { expiryDate: nextYear },
      documents: { license: { document: '/z.jpg', expiryDate: yesterday } },
      photos: [{ type: 'front', url: '/front.jpg' }, { type: 'left', url: '/left.jpg' }]
    }));

    expect(gaps).toEqual([
      'Vehicle registration book (Blue Book)',
      'Current VID roadworthy certificate',
      'Current ZINARA licence',
      'Current insurance certificate',
      'Vehicle photo: Back',
      'Vehicle photo: Right side',
      'Vehicle photo: Cargo area'
    ]);
    expect(getVehicleDocumentGaps(completeVehicle())).toEqual([]);
  });
});

describe('licence class enforcement', () => {
  const approved = { status: 'active', isVerified: true, verification: { status: 'approved' } };

  test('transporters must record licence expiry and class', () => {
    const issues = getUserVerificationIssues({ ...approved, verification: { status: 'approved', driverLicense: {} } }, 'transporter');
    expect(issues).toEqual(expect.arrayContaining(['Driver licence expiry date is missing', 'Driver licence class is missing']));
  });

  test('trucks require a Class 2 or higher licence, light vehicles do not', () => {
    const user = {
      ...approved,
      verification: { status: 'approved', driverLicense: { expiryDate: nextYear, classes: ['4'] } }
    };

    expect(getUserVerificationIssues(user, 'transporter', { vehicles: [{ category: 'truck' }] }))
      .toEqual([expect.stringContaining('Class 2 or higher')]);
    expect(getUserVerificationIssues(user, 'transporter', { vehicles: [{ category: 'bakkie' }] })).toEqual([]);

    user.verification.driverLicense.classes = ['Class 2', '4'];
    expect(getUserVerificationIssues(user, 'transporter', { vehicles: [{ category: 'tractor' }] })).toEqual([]);
  });
});

describe('adminController.verifyUser', () => {
  test('refuses approval and lists the missing mandatory documents', async () => {
    const user = transporterUser(completeTransporterVerification({
      documents: [{ _id: 'doc-1', type: 'national_id_front', url: '/id.jpg' }]
    }));
    User.findById.mockResolvedValue(user);
    const res = response();

    await verifyUser({ params: { id: 'transporter-1' }, body: { status: 'approved' }, user: { _id: 'admin-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      missingDocuments: expect.arrayContaining(['Selfie', 'Proof of address', 'Police clearance certificate'])
    }));
    expect(user.save).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  test('requires a reason to reject, then records it and notifies the user', async () => {
    const user = transporterUser(completeTransporterVerification());
    User.findById.mockResolvedValue(user);

    const missingReason = response();
    await verifyUser({ params: { id: 'transporter-1' }, body: { status: 'rejected' }, user: { _id: 'admin-1' } }, missingReason);
    expect(missingReason.status).toHaveBeenCalledWith(400);
    expect(user.save).not.toHaveBeenCalled();

    const res = response();
    await verifyUser({
      params: { id: 'transporter-1' },
      body: { status: 'rejected', rejectionReason: 'Licence photo is blurred' },
      user: { _id: 'admin-1' }
    }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(user.verification).toEqual(expect.objectContaining({
      status: 'rejected',
      isVerified: false,
      rejectionReason: 'Licence photo is blurred',
      rejectedAt: expect.any(Date)
    }));
    expect(notificationService.notify).toHaveBeenCalledWith(
      'transporter-1',
      'system_message',
      'Verification not approved',
      expect.stringContaining('Licence photo is blurred'),
      expect.any(Object)
    );
  });

  test('approves a complete application and notifies the user', async () => {
    const user = transporterUser(completeTransporterVerification());
    User.findById.mockResolvedValue(user);
    const res = response();

    await verifyUser({ params: { id: 'transporter-1' }, body: { status: 'approved' }, user: { _id: 'admin-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(user.isVerified).toBe(true);
    expect(user.verification.status).toBe('approved');
    expect(notificationService.notify).toHaveBeenCalledWith(
      'transporter-1', 'system_message', 'Verification approved', expect.any(String), expect.any(Object)
    );
  });
});

describe('adminController.verifyVehicle', () => {
  test('refuses approval while mandatory vehicle documents are missing', async () => {
    const vehicle = completeVehicle({ documents: {}, photos: [] });
    Vehicle.findById.mockResolvedValue(vehicle);
    const res = response();

    await verifyVehicle({ params: { id: 'vehicle-1' }, body: { status: 'approved' }, user: { _id: 'admin-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      missingDocuments: expect.arrayContaining(['Vehicle registration book (Blue Book)', 'Vehicle photo: Cargo area'])
    }));
    expect(vehicle.save).not.toHaveBeenCalled();
  });

  test('approves a fully documented vehicle and notifies the owner', async () => {
    const vehicle = completeVehicle();
    Vehicle.findById.mockResolvedValue(vehicle);
    const res = response();

    await verifyVehicle({ params: { id: 'vehicle-1' }, body: { status: 'approved' }, user: { _id: 'admin-1' } }, res);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(vehicle.verification.status).toBe('approved');
    expect(notificationService.notify).toHaveBeenCalledWith(
      'transporter-1', 'system_message', 'Vehicle approved', expect.stringContaining('ABC1234'), expect.any(Object)
    );
  });

  test('rejecting a vehicle requires a reason', async () => {
    Vehicle.findById.mockResolvedValue(completeVehicle());
    const res = response();

    await verifyVehicle({ params: { id: 'vehicle-1' }, body: { status: 'rejected' }, user: { _id: 'admin-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });
});
