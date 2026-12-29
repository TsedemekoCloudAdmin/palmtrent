jest.mock('../models/CrossBorderDestination', () => ({ findOne: jest.fn(), find: jest.fn(), updateOne: jest.fn() }));
jest.mock('../models/Booking', () => ({ findById: jest.fn(), find: jest.fn() }));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));

const CrossBorderDestination = require('../models/CrossBorderDestination');
const Booking = require('../models/Booking');
const { requirePlatformAdmin } = require('../middleware/auth');
const crossBorderRouter = require('../routes/crossBorder');
const {
  uploadBookingDocument,
  getMyCrossBorderBookings,
  updateBorderStatus,
  buildCrossBorderRecord
} = require('../controllers/crossBorderController');

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

const shipper = { id: 'shipper-1', _id: 'shipper-1', userType: 'shipper' };

beforeEach(() => jest.clearAllMocks());

describe('cross-border admin routes', () => {
  const adminPaths = [
    ['patch', '/bookings/:bookingId/documents/:documentId/review'],
    ['patch', '/border-status/:countryCode/:borderPostName'],
    ['post', '/seed'],
    ['get', '/admin/destinations'],
    ['patch', '/admin/destinations/:countryCode']
  ];

  test.each(adminPaths)('%s %s needs a platform administrator, not just authorize(admin)', (method, path) => {
    const layer = crossBorderRouter.stack.find(entry => entry.route?.path === path && entry.route.methods[method]);
    expect(layer).toBeDefined();
    const handlers = layer.route.stack.map(entry => entry.handle);
    expect(handlers).toContain(requirePlatformAdmin);
  });

  test('a clerk (aliased to admin) is refused, an administrator is let through', () => {
    const clerkRes = response();
    const clerkNext = jest.fn();
    requirePlatformAdmin({ user: { userType: 'admin', platformRole: 'clerk' } }, clerkRes, clerkNext);
    expect(clerkNext).not.toHaveBeenCalled();
    expect(clerkRes.status).toHaveBeenCalledWith(403);

    const adminNext = jest.fn();
    requirePlatformAdmin({ user: { userType: 'admin', platformRole: 'admin' } }, response(), adminNext);
    expect(adminNext).toHaveBeenCalled();
  });
});

describe('cross-border documents', () => {
  function booking() {
    return {
      _id: 'booking-xb',
      shipper: 'shipper-1',
      crossBorder: { enabled: true, requiredDocumentList: [], documents: [] },
      save: jest.fn().mockResolvedValue()
    };
  }

  test('someone else\'s private upload cannot be attached (it would become readable)', async () => {
    const xb = booking();
    Booking.findById.mockResolvedValue(xb);
    const res = response();
    await uploadBookingDocument({
      user: shipper,
      params: { bookingId: 'booking-xb' },
      body: { type: 'commercialInvoice', url: '/api/v1/uploads/documents/other-user-123-invoice.pdf' }
    }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(xb.save).not.toHaveBeenCalled();
  });

  test('documents passed at booking creation are filtered the same way', () => {
    const record = buildCrossBorderRecord({
      destination: { countryCode: 'ZA', countryName: 'South Africa', requiredDocuments: [] },
      borderPost: { name: 'Beitbridge' },
      details: {
        documents: [
          { type: 'commercialInvoice', url: '/uploads/documents/shipper-1-invoice.pdf' },
          { type: 'packingList', url: '/uploads/documents/victim-9-list.pdf' }
        ]
      }
    }, {}, shipper);
    expect(record.documents.map(doc => doc.type)).toEqual(['commercialInvoice']);
  });
});

describe('cross-border lists and status', () => {
  test('my bookings populates the vehicles that exist on the schema', async () => {
    const chain = { populate: jest.fn().mockReturnThis(), sort: jest.fn().mockResolvedValue([]) };
    Booking.find.mockReturnValue(chain);
    const res = response();
    await getMyCrossBorderBookings({ user: shipper, query: {} }, res);
    expect(chain.populate).toHaveBeenCalledWith('transporter', 'fullName phone');
    expect(chain.populate).toHaveBeenCalledWith('vehicles.vehicle');
    expect(chain.populate).not.toHaveBeenCalledWith('vehicle');
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('an unknown border status is a 400', async () => {
    CrossBorderDestination.findOne.mockResolvedValue({
      borderPosts: [{ name: 'Beitbridge', currentStatus: 'open' }],
      save: jest.fn()
    });
    const res = response();
    await updateBorderStatus({ params: { countryCode: 'za', borderPostName: 'beitbridge' }, body: { currentStatus: 'shut' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });
});
