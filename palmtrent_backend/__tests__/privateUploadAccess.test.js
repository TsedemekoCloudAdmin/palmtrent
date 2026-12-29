jest.mock('../models/InsuranceClaim', () => ({ findOne: jest.fn() }));
jest.mock('../models/Booking', () => ({ exists: jest.fn() }));
jest.mock('../models/Shipment', () => ({ findOne: jest.fn() }));
jest.mock('../services/podService', () => ({ canReadPDFUpload: jest.fn() }));

const InsuranceClaim = require('../models/InsuranceClaim');
const { canAccessPrivateUpload } = require('../services/privateUploadAccessService');

function claimWithFile() {
  return {
    claimant: { user: 'shipper-1' },
    booking: { user: 'shipper-1', shipper: 'shipper-1', transporter: 'transporter-1' }
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  InsuranceClaim.findOne.mockReturnValue({ populate: jest.fn().mockResolvedValue(claimWithFile()) });
});

test('the claimant can open their claim evidence', async () => {
  await expect(canAccessPrivateUpload({ _id: 'shipper-1', userType: 'shipper' }, 'claims', 'shipper-1-photo.jpg')).resolves.toBe(true);
});

test('the other party on the booking cannot open the claimant evidence', async () => {
  await expect(canAccessPrivateUpload({ _id: 'transporter-1', userType: 'transporter' }, 'claims', 'shipper-1-photo.jpg')).resolves.toBe(false);
});

test('uploaders can open their own files and Palmtrent staff can open any claim file', async () => {
  await expect(canAccessPrivateUpload({ _id: 'transporter-1', userType: 'transporter' }, 'claims', 'transporter-1-reply.jpg')).resolves.toBe(true);
  await expect(canAccessPrivateUpload({ _id: 'admin-1', userType: 'admin' }, 'claims', 'shipper-1-photo.jpg')).resolves.toBe(true);
});
