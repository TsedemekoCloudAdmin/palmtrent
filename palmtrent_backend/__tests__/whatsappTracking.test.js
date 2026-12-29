jest.mock('../services/whatsappService', () => ({
  verifyWebhookSignature: jest.fn(),
  parseWebhookMessage: jest.fn(),
  claimInboundMessage: jest.fn().mockResolvedValue(true),
  markAsRead: jest.fn(),
  recordInboundMessage: jest.fn(),
  loadSession: jest.fn(),
  sendTextMessage: jest.fn(),
  clearSession: jest.fn(),
  updateSession: jest.fn(),
  getTransporterEarnings: jest.fn()
}));

jest.mock('../models/User', () => ({ findOne: jest.fn() }));
jest.mock('../models/Booking', () => ({ findById: jest.fn(), findOne: jest.fn(), find: jest.fn() }));
jest.mock('../models/CargoType', () => ({}));
jest.mock('../models/VehicleType', () => ({}));
jest.mock('../models/Shipment', () => ({}));
jest.mock('../services/pricingService', () => ({}));
jest.mock('../services/monetizationService', () => ({}));
jest.mock('../services/paymentService', () => ({}));
jest.mock('../services/openApiAfricaService', () => ({}));
jest.mock('../services/distanceService', () => ({}));
jest.mock('../services/matchingService', () => ({}));
jest.mock('../services/notificationService', () => ({}));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));

const whatsappService = require('../services/whatsappService');
const User = require('../models/User');
const Booking = require('../models/Booking');
const { handleWebhook } = require('../controllers/whatsappController');

const BOOKING_ID = '64b7f0c2a1b2c3d4e5f60718';

function populated(value) {
  return { populate: jest.fn().mockResolvedValue(value) };
}

async function sendListReply(id, user) {
  whatsappService.parseWebhookMessage.mockReturnValue({
    messageId: 'wamid-1',
    from: '263771234567',
    timestamp: new Date(),
    listReply: { id, title: 'PT-2026-ABC' }
  });
  User.findOne.mockResolvedValue(user);
  const res = { sendStatus: jest.fn() };
  await handleWebhook({ rawBody: '{}', body: {}, get: () => 'sig' }, res);
  return res;
}

function bookingFor(overrides = {}) {
  return {
    _id: BOOKING_ID,
    bookingReference: 'PT-2026-ABC',
    status: 'in_transit',
    shipper: 'shipper-1',
    transporter: { _id: 'transporter-1', fullName: 'Trans Porter', phone: '+263779999999' },
    route: { pickup: { address: 'Harare' }, delivery: { address: 'Bulawayo' } },
    ...overrides
  };
}

describe('whatsappController tracking list replies', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    whatsappService.verifyWebhookSignature.mockResolvedValue(true);
    whatsappService.loadSession.mockResolvedValue({ state: 'TRACKING_BOOKING_ID', context: {} });
    whatsappService.sendTextMessage.mockResolvedValue({ success: true });
  });

  test('records the inbound message time for the 24h window', async () => {
    Booking.findById.mockReturnValue(populated(bookingFor()));
    await sendListReply(`track_${BOOKING_ID}`, { _id: 'shipper-1' });

    expect(whatsappService.recordInboundMessage).toHaveBeenCalledWith('263771234567', expect.any(Date));
  });

  test('picking one of your bookings from the tracking list returns its status', async () => {
    Booking.findById.mockReturnValue(populated(bookingFor()));

    await sendListReply(`track_${BOOKING_ID}`, { _id: 'shipper-1' });

    expect(Booking.findById).toHaveBeenCalledWith(BOOKING_ID);
    expect(whatsappService.clearSession).toHaveBeenCalledWith('263771234567');
    const [to, message] = whatsappService.sendTextMessage.mock.calls[0];
    expect(to).toBe('263771234567');
    expect(message).toContain('PT-2026-ABC');
    expect(message).toContain('IN TRANSIT');
    expect(message).toContain('Trans Porter');
  });

  test('the transporter on the booking can also track it', async () => {
    Booking.findById.mockReturnValue(populated(bookingFor()));

    await sendListReply(`track_${BOOKING_ID}`, { _id: 'transporter-1' });

    expect(whatsappService.sendTextMessage.mock.calls[0][1]).toContain('Booking Status');
  });

  test('a corporate account member can track the account booking', async () => {
    Booking.findById.mockReturnValue(populated(bookingFor({ shipper: 'corp-admin', corporateAccount: 'corp-1' })));

    await sendListReply(`track_${BOOKING_ID}`, { _id: 'member-1', corporateAccount: 'corp-1' });

    expect(whatsappService.sendTextMessage.mock.calls[0][1]).toContain('Booking Status');
  });

  test('a booking that belongs to someone else is not revealed', async () => {
    Booking.findById.mockReturnValue(populated(bookingFor()));

    await sendListReply(`track_${BOOKING_ID}`, { _id: 'stranger-1' });

    const message = whatsappService.sendTextMessage.mock.calls[0][1];
    expect(message).toContain('could not find that booking on your account');
    expect(message).not.toContain('PT-2026-ABC');
    expect(message).not.toContain('+263779999999');
    expect(whatsappService.clearSession).not.toHaveBeenCalled();
  });

  test('unregistered numbers and malformed ids are rejected without a lookup', async () => {
    await sendListReply('track_not-an-id', { _id: 'shipper-1' });
    expect(Booking.findById).not.toHaveBeenCalled();

    Booking.findById.mockReturnValue(populated(bookingFor()));
    await sendListReply(`track_${BOOKING_ID}`, null);

    for (const [, message] of whatsappService.sendTextMessage.mock.calls) {
      expect(message).toContain('could not find that booking on your account');
    }
  });
});
