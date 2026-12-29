jest.mock('../models/Vehicle', () => ({ find: jest.fn() }));
jest.mock('../models/Trailer', () => ({ find: jest.fn() }));
jest.mock('../models/User', () => ({}));
jest.mock('../services/notificationService', () => ({
  createNotification: jest.fn().mockResolvedValue({}),
  sendPushNotification: jest.fn(),
  sendEmail: jest.fn().mockResolvedValue({})
}));
jest.mock('../models/Booking', () => ({}));
jest.mock('../models/Shipment', () => ({}));
jest.mock('../models/Rating', () => ({ getUserRating: jest.fn() }));

const Trailer = require('../models/Trailer');
const User = require('../models/User');
const notificationService = require('../services/notificationService');
const documentExpiryService = require('../services/documentExpiryService');
const { getFavoriteTransporters } = require('../controllers/shipperController');

const DAY = 24 * 60 * 60 * 1000;
const daysFromToday = (days) => {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  return new Date(date.getTime() + days * DAY);
};

describe('audit: document expiry alerts', () => {
  beforeEach(() => jest.clearAllMocks());

  const owner = { _id: 'owner-1', email: 'owner@example.com' };
  const asset = { _id: 'vehicle-1' };

  test('an expired document is not re-alerted on every daily run', async () => {
    const results = [];
    for (const days of [-1, -2, -3, -6, -7, -8, -14]) {
      results.push(Boolean(await documentExpiryService.processDocumentExpiry(owner, asset, 'vehicle', 'Insurance', daysFromToday(days), 'ABC')));
    }
    expect(results).toEqual([true, false, false, false, true, false, true]);
  });

  test('threshold days before expiry still alert, and urgent ones go out as push', async () => {
    const alert = await documentExpiryService.processDocumentExpiry(owner, asset, 'vehicle', 'Insurance', daysFromToday(3), 'ABC');
    expect(alert).toEqual(expect.objectContaining({ daysUntilExpiry: 3, alertLevel: 'urgent' }));
    expect(notificationService.createNotification).toHaveBeenCalledWith(expect.objectContaining({ priority: 'high' }));
    // The broken direct push call (non-existent pushToken field) is gone.
    expect(notificationService.sendPushNotification).not.toHaveBeenCalled();

    expect(await documentExpiryService.processDocumentExpiry(owner, asset, 'vehicle', 'Insurance', daysFromToday(5), 'ABC')).toBeNull();
  });

  test('trailer licence (registration) and permit expiries are checked', async () => {
    Trailer.find.mockReturnValue({
      populate: jest.fn().mockResolvedValue([{
        _id: 'trailer-1',
        registrationNumber: 'TR-1',
        owner,
        documents: {
          registration: { expiryDate: daysFromToday(7) },
          permits: [{ type: 'Cross-border', expiryDate: daysFromToday(1) }]
        }
      }])
    });

    const results = await documentExpiryService.checkTrailerDocuments();

    expect(results.alertsSent).toBe(2);
    expect(results.expiring.map(alert => alert.documentType)).toEqual(['License Disc', 'Cross-border Permit']);
  });
});

describe('audit: shipper favourites', () => {
  test('favourite transporters do not expose identity documents', async () => {
    const populate = jest.fn().mockResolvedValue({ favoriteTransporters: [] });
    User.findById = jest.fn().mockReturnValue({ populate });
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };

    await getFavoriteTransporters({ user: { id: 'shipper-1' } }, res);

    const fields = populate.mock.calls[0][1].split(' ');
    expect(fields).not.toContain('verification');
    expect(fields).toContain('verification.status');
  });
});
