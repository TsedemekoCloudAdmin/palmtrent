jest.mock('jsonwebtoken', () => ({ verify: jest.fn() }));
jest.mock('../models/User', () => ({ findById: jest.fn() }));
jest.mock('../models/Booking', () => ({ findById: jest.fn() }));
jest.mock('../models/Shipment', () => ({ findOne: jest.fn(), exists: jest.fn() }));
jest.mock('../models/Driver', () => ({ findOne: jest.fn() }));
jest.mock('../models/Payment', () => ({ create: jest.fn() }));
jest.mock('../services/chatService', () => ({}));
jest.mock('../services/notificationService', () => ({}));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/paymentService', () => ({
  getGatewayForMethod: jest.fn(method => (method === 'cash_agent' ? 'cash' : 'openapi_africa'))
}));
jest.mock('../services/cashCommissionService', () => ({
  CASH_COLLECTION_METHODS: ['cash_on_delivery'],
  isCashCollectionBooking: jest.fn(() => true),
  commissionDueFor: jest.fn().mockResolvedValue(15),
  broadcastCashBooking: jest.fn()
}));

const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Booking = require('../models/Booking');
const Shipment = require('../models/Shipment');
const Payment = require('../models/Payment');
const { setupSocketHandler } = require('../socket/socketHandler');
const { payBookingCommission } = require('../controllers/bookingsController');

const selectable = value => ({ select: jest.fn().mockResolvedValue(value) });

// Minimal socket.io stand-in that records middleware, handlers and emits
function fakeServer() {
  const emitted = [];
  const io = {
    middleware: null,
    connection: null,
    use(fn) { this.middleware = fn; },
    on(event, fn) { if (event === 'connection') this.connection = fn; },
    to(room) { return { emit: (event, payload) => emitted.push({ room, event, payload }) }; }
  };
  setupSocketHandler(io);
  return { io, emitted };
}

function connectSocket(io, user) {
  const handlers = {};
  const socketEmits = [];
  const rooms = new Set();
  const socket = {
    user,
    data: {},
    rooms,
    join: room => rooms.add(room),
    leave: room => rooms.delete(room),
    on: (event, fn) => { handlers[event] = fn; },
    emit: (event, payload) => socketEmits.push({ event, payload }),
    to: room => ({ emit: (event, payload) => socketEmits.push({ room, event, payload, broadcast: true }) })
  };
  io.connection(socket);
  return { socket, handlers, socketEmits };
}

beforeEach(() => jest.clearAllMocks());

describe('socket authentication', () => {
  function authenticate() {
    const { io } = fakeServer();
    return new Promise(resolve => {
      io.middleware({ handshake: { auth: { token: 't' }, query: {} } }, resolve);
    });
  }

  test('refuses a suspended account', async () => {
    jwt.verify.mockReturnValue({ id: 'u1', iat: Math.floor(Date.now() / 1000) });
    User.findById.mockReturnValue(selectable({ _id: 'u1', status: 'suspended' }));

    expect(await authenticate()).toBeInstanceOf(Error);
  });

  test('refuses a token issued before the password was changed', async () => {
    jwt.verify.mockReturnValue({ id: 'u1', iat: Math.floor(Date.now() / 1000) - 3600 });
    User.findById.mockReturnValue(selectable({ _id: 'u1', status: 'active', passwordChangedAt: new Date() }));

    expect(await authenticate()).toBeInstanceOf(Error);
  });

  test('lets an active user with a current token connect', async () => {
    jwt.verify.mockReturnValue({ id: 'u1', iat: Math.floor(Date.now() / 1000) });
    User.findById.mockReturnValue(selectable({ _id: 'u1', status: 'active' }));

    expect(await authenticate()).toBeUndefined();
  });
});

describe('socket events trust only what the server can check', () => {
  const BOOKING_ID = '64b7f9f9f9f9f9f9f9f9f901';
  const stranger = { _id: { toString: () => 'stranger-1' }, userType: 'transporter', fullName: 'S' };

  test('typing into a chat the socket never joined goes nowhere', () => {
    const { io } = fakeServer();
    const { handlers, socketEmits } = connectSocket(io, stranger);

    handlers['chat:typing']({ bookingId: BOOKING_ID, isTyping: true });

    expect(socketEmits.filter(item => item.broadcast)).toHaveLength(0);
  });

  test('SOS for someone else\'s booking reaches admins but not that booking\'s parties', async () => {
    const { io, emitted } = fakeServer();
    const { handlers } = connectSocket(io, stranger);
    Booking.findById.mockReturnValue(selectable({ _id: BOOKING_ID, user: 'shipper-1', shipper: 'shipper-1', transporter: 'transporter-1' }));

    await handlers['sos:trigger']({ bookingId: BOOKING_ID, latitude: -17.8, longitude: 31 });

    expect(emitted.map(item => item.room)).toEqual(['role:admin']);
  });

  test('a transporter cannot push location into another transporter\'s shipment', async () => {
    const { io, emitted } = fakeServer();
    const { handlers, socketEmits } = connectSocket(io, stranger);
    const query = value => ({ select: jest.fn().mockResolvedValue(value) });
    Booking.findOne = jest.fn().mockReturnValue(query({ _id: BOOKING_ID, bookingReference: 'PT-1', shipper: 'shipper-1', transporter: 'transporter-1' }));
    Shipment.findOne.mockReturnValue(query({ _id: 'shipment-1', bookingReference: 'PT-1', shipper: 'shipper-1', transporter: 'transporter-1' }));
    Shipment.updateOne = jest.fn();

    await handlers['location:update']({ bookingId: BOOKING_ID, latitude: -17.8, longitude: 31 });

    expect(socketEmits[0].event).toBe('error');
    expect(Shipment.updateOne).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
  });
});

test('pricing config changes need a platform admin, not just authorize(admin)', () => {
  const router = require('../routes/bookings');
  const { requirePlatformAdmin } = require('../middleware/auth');
  const layer = router.stack.find(item => item.route?.path === '/update-pricing-config');
  const handlers = layer.route.stack.map(item => item.handle);
  expect(handlers).toContain(requirePlatformAdmin);
});

test('commission remittance creates a pending payment with paymentMethod and gateway', async () => {
  const booking = {
    _id: 'booking-1',
    transporter: 'transporter-1',
    pricing: { currency: 'USD' },
    commission: { status: 'pending', amount: 15 },
    save: jest.fn().mockResolvedValue(undefined)
  };
  Booking.findById.mockResolvedValue(booking);
  Payment.create.mockImplementation(async doc => ({ ...doc, paymentReference: 'PAY-1' }));
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

  await payBookingCommission({
    params: { id: 'booking-1' },
    body: { paymentMethod: 'cash_agent' },
    user: { id: 'transporter-1', _id: 'transporter-1', userType: 'transporter', phone: '0771' }
  }, res);

  expect(res.status).toHaveBeenCalledWith(201);
  const created = Payment.create.mock.calls[0][0];
  expect(created).toEqual(expect.objectContaining({
    paymentMethod: 'cash_agent',
    gateway: 'cash',
    status: 'pending',
    amount: 15
  }));
  expect(created.method).toBeUndefined();
  expect(booking.commission.paymentReference).toBe('PAY-1');
});

test('only the transporter who did the job remits its commission', async () => {
  Booking.findById.mockResolvedValue({ _id: 'booking-1', commission: {}, save: jest.fn() });
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

  await payBookingCommission({
    params: { id: 'booking-1' },
    body: {},
    user: { id: 'transporter-9', userType: 'transporter' }
  }, res);

  expect(res.status).toHaveBeenCalledWith(403);
});
