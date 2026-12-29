jest.mock('../services/whatsappService', () => ({
  verifyWebhookSignature: jest.fn(),
  parseWebhookMessage: jest.fn(),
  claimInboundMessage: jest.fn(),
  markAsRead: jest.fn(),
  recordInboundMessage: jest.fn(),
  loadSession: jest.fn(),
  sendTextMessage: jest.fn(),
  sendButtonsMessage: jest.fn(),
  sendListMessage: jest.fn(),
  sendLocationRequest: jest.fn(),
  clearSession: jest.fn(),
  updateSession: jest.fn(),
  getTransporterEarnings: jest.fn()
}));

jest.mock('../models/User', () => ({ findOne: jest.fn(), create: jest.fn() }));
jest.mock('../models/Booking', () => ({ findById: jest.fn(), findOne: jest.fn(), find: jest.fn() }));
jest.mock('../models/CargoType', () => ({ find: jest.fn() }));
jest.mock('../models/VehicleType', () => ({}));
jest.mock('../models/Shipment', () => ({}));
jest.mock('../services/pricingService', () => ({ calculatePricing: jest.fn() }));
jest.mock('../services/monetizationService', () => ({}));
jest.mock('../services/paymentService', () => ({}));
jest.mock('../services/openApiAfricaService', () => ({}));
jest.mock('../services/distanceService', () => ({ calculateDistance: jest.fn() }));
jest.mock('../services/matchingService', () => ({}));
jest.mock('../services/notificationService', () => ({}));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));

const whatsappService = require('../services/whatsappService');
const User = require('../models/User');
const Booking = require('../models/Booking');
const CargoType = require('../models/CargoType');
const pricingService = require('../services/pricingService');
const distanceService = require('../services/distanceService');
const { handleWebhook } = require('../controllers/whatsappController');

const FROM = '263771234567';

async function deliver(message, { user = null, session = { state: 'IDLE', context: {} } } = {}) {
  whatsappService.parseWebhookMessage.mockReturnValue({ messageId: 'wamid-1', from: FROM, timestamp: new Date(), ...message });
  whatsappService.loadSession.mockResolvedValue(session);
  User.findOne.mockResolvedValue(user);
  const res = { sendStatus: jest.fn(), headersSent: false };
  await handleWebhook({ rawBody: '{}', body: {}, get: () => 'sig' }, res);
  return res;
}

const sentTexts = () => whatsappService.sendTextMessage.mock.calls.map(([, text]) => text);

beforeEach(() => {
  jest.clearAllMocks();
  whatsappService.verifyWebhookSignature.mockResolvedValue(true);
  whatsappService.claimInboundMessage.mockResolvedValue(true);
  whatsappService.sendTextMessage.mockResolvedValue({ success: true });
});

describe('WhatsApp webhook robustness', () => {
  test('a message Meta re-delivers is not processed again', async () => {
    whatsappService.claimInboundMessage.mockResolvedValue(false);
    const res = await deliver({ text: 'menu' });

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(whatsappService.loadSession).not.toHaveBeenCalled();
    expect(whatsappService.sendButtonsMessage).not.toHaveBeenCalled();
  });

  test('a failure before the early 200 still answers the request', async () => {
    whatsappService.verifyWebhookSignature.mockRejectedValue(new Error('settings unavailable'));
    const res = { sendStatus: jest.fn(), headersSent: false };
    await handleWebhook({ rawBody: '{}', body: {}, get: () => 'sig' }, res);
    expect(res.sendStatus).toHaveBeenCalledWith(500);
  });
});

describe('WhatsApp conversation state machine', () => {
  test('"cancel" mid-booking ends the flow instead of becoming the pickup address', async () => {
    await deliver({ text: 'Cancel' }, { session: { state: 'BOOKING_PICKUP_LOCATION', context: { weight: 50 } } });

    expect(whatsappService.clearSession).toHaveBeenCalledWith(FROM);
    expect(whatsappService.updateSession).not.toHaveBeenCalledWith(FROM, 'BOOKING_DELIVERY_LOCATION', expect.anything());
    expect(sentTexts()[0]).toMatch(/cancelled/i);
  });

  test('"menu" mid-booking returns to the main menu', async () => {
    await deliver({ text: 'menu' }, { session: { state: 'BOOKING_DELIVERY_LOCATION', context: {} } });
    expect(whatsappService.updateSession).toHaveBeenCalledWith(FROM, 'AWAITING_ACTION');
    expect(whatsappService.sendButtonsMessage).toHaveBeenCalled();
  });

  test('the cargo list is built from the cargo types (which have no isActive flag) with defaults when empty', async () => {
    const chain = { sort: jest.fn().mockReturnThis(), limit: jest.fn().mockResolvedValue([]) };
    CargoType.find.mockReturnValue(chain);

    await deliver({ text: 'book' });

    expect(CargoType.find).toHaveBeenCalledWith({});
    const sections = whatsappService.sendListMessage.mock.calls[0][3];
    expect(sections[0].rows.length).toBeGreaterThan(0);
  });
});

describe('WhatsApp booking pricing', () => {
  const ctx = () => ({
    cargoType: 'general',
    cargoTypeName: 'General Goods',
    weight: 2500,
    pickup: { latitude: -17.83, longitude: 31.05, address: 'Harare' },
    delivery: { address: '12 Main Street, Bulawayo' }
  });

  test('prices on the real road distance and the server pricing engine', async () => {
    distanceService.calculateDistance.mockResolvedValue({ distance: 440, source: 'google' });
    pricingService.calculatePricing.mockResolvedValue({ totals: { total: 612, transporterTotal: 500, platformTotal: 112 } });
    const session = { state: 'BOOKING_PICKUP_DATE', context: ctx() };

    await deliver({ listReply: { id: 'date_tomorrow', title: 'Tomorrow' } }, { session });

    // Location objects, not four loose numbers (which always produced the 200 km default)
    expect(distanceService.calculateDistance).toHaveBeenCalledWith(
      { address: 'Harare', lat: -17.83, lng: 31.05 },
      { address: '12 Main Street, Bulawayo', lat: undefined, lng: undefined }
    );
    // The engine reads route.distance; a top-level distance priced every trip at the minimum
    const pricingInput = pricingService.calculatePricing.mock.calls[0][0];
    expect(pricingInput.route.distance).toBe(440);
    expect(pricingInput.vehicleType).toBe('3ton');
    expect(whatsappService.updateSession).toHaveBeenCalledWith(FROM, 'BOOKING_CONFIRM',
      expect.objectContaining({ distance: 440, price: 612 }));
    expect(whatsappService.sendButtonsMessage.mock.calls[0][1]).toContain('$612.00');
  });

  test('a placeholder distance is not used to quote a price', async () => {
    distanceService.calculateDistance.mockResolvedValue({ distance: 200, source: 'estimated' });
    const session = { state: 'BOOKING_PICKUP_DATE', context: ctx() };

    await deliver({ listReply: { id: 'date_today', title: 'Today' } }, { session });

    expect(pricingService.calculatePricing).not.toHaveBeenCalled();
    expect(whatsappService.updateSession).toHaveBeenCalledWith(FROM, 'BOOKING_PICKUP_LOCATION', expect.anything());
    expect(sentTexts()[0]).toMatch(/could not work out the route/);
  });

  test('a stale "Confirm Booking" tap does not create a booking', async () => {
    await deliver({ buttonReply: { id: 'confirm_booking', title: 'Confirm Booking' } },
      { user: { _id: 'user-1' }, session: { state: 'IDLE', context: {} } });

    expect(User.create).not.toHaveBeenCalled();
    expect(sentTexts()[0]).toMatch(/expired/);
  });
});

describe('WhatsApp tracking by typed reference', () => {
  const booking = {
    _id: '64b7f0c2a1b2c3d4e5f60718',
    bookingReference: 'PT-2026-123456',
    status: 'in_transit',
    shipper: 'owner-1',
    transporter: { _id: 'transporter-1', fullName: 'Trans Porter', phone: '+263779999999' },
    route: { pickup: { address: 'Harare' }, delivery: { address: 'Bulawayo' } }
  };

  test('someone else\'s booking is not revealed', async () => {
    Booking.findOne.mockReturnValue({ populate: jest.fn().mockResolvedValue(booking) });
    await deliver({ text: 'PT-2026-123456' }, { user: { _id: 'stranger' }, session: { state: 'TRACKING_BOOKING_ID', context: {} } });

    const text = sentTexts()[0];
    expect(text).toMatch(/not found/);
    expect(text).not.toContain('+263779999999');
  });

  test('the shipper still gets the status', async () => {
    Booking.findOne.mockReturnValue({ populate: jest.fn().mockResolvedValue(booking) });
    await deliver({ text: 'pt-2026-123456' }, { user: { _id: 'owner-1' }, session: { state: 'TRACKING_BOOKING_ID', context: {} } });
    expect(sentTexts()[0]).toContain('Booking Status');
  });

  test('a 24-character reference that is not an ObjectId does not throw a CastError', async () => {
    Booking.findOne.mockReturnValue({ populate: jest.fn().mockResolvedValue(null) });
    await deliver({ text: 'PTXXXXXXXXXXXXXXXXXXXXXX' }, { user: { _id: 'owner-1' }, session: { state: 'TRACKING_BOOKING_ID', context: {} } });

    const query = Booking.findOne.mock.calls[0][0];
    expect(query.$or.some(clause => '_id' in clause)).toBe(false);
  });
});

describe('whatsappService.claimInboundMessage', () => {
  test('accepts a message id once and refuses a re-delivery', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../models/WhatsappSession', () => ({ updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }) }));
      jest.doMock('../services/integrationSettingsService', () => ({ getIntegrationConfig: jest.fn().mockResolvedValue({}) }));
      const service = jest.requireActual('../services/whatsappService');
      const WhatsappSession = require('../models/WhatsappSession');
      await expect(service.claimInboundMessage(FROM, 'wamid-A')).resolves.toBe(true);
      await expect(service.claimInboundMessage(FROM, 'wamid-A')).resolves.toBe(false);
      expect(WhatsappSession.updateOne).toHaveBeenCalledTimes(1);
      // Another instance already stored the id: the guarded upsert collides
      WhatsappSession.updateOne.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }));
      await expect(service.claimInboundMessage(FROM, 'wamid-B')).resolves.toBe(false);
    });
  });
});
