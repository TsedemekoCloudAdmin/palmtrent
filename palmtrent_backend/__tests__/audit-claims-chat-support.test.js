jest.mock('../models/Booking', () => ({
  findById: jest.fn(),
  findOne: jest.fn()
}));
jest.mock('../models/ChatMessage', () => ({
  create: jest.fn(),
  countDocuments: jest.fn(),
  find: jest.fn()
}));
jest.mock('../models/Driver', () => ({ findOne: jest.fn() }));
jest.mock('../models/Shipment', () => ({ findOne: jest.fn() }));
jest.mock('../models/SupportTicket', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
  countDocuments: jest.fn()
}));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/notificationService', () => ({
  notify: jest.fn(() => Promise.resolve()),
  notifyRole: jest.fn(() => Promise.resolve([]))
}));

const Booking = require('../models/Booking');
const ChatMessage = require('../models/ChatMessage');
const SupportTicket = require('../models/SupportTicket');
const notificationService = require('../services/notificationService');
const chatService = require('../services/chatService');
const { getTicket, addReply, getMyTickets } = require('../controllers/supportController');

const BOOKING_ID = '64b000000000000000000001';
const shipper = { id: 'shipper-1', userType: 'shipper' };

function bookingQuery(value) {
  return { select: jest.fn().mockResolvedValue(value) };
}

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

beforeEach(() => {
  jest.clearAllMocks();
  Booking.findById.mockReturnValue(bookingQuery({ _id: BOOKING_ID, shipper: 'shipper-1', transporter: 'transporter-1' }));
});

describe('booking chat', () => {
  test('rate-limits a participant who floods the conversation', async () => {
    ChatMessage.countDocuments.mockResolvedValue(chatService.RATE_LIMIT_MAX_MESSAGES);

    await expect(chatService.sendMessage({ bookingId: BOOKING_ID, user: shipper, message: 'hello' }))
      .rejects.toMatchObject({ statusCode: 429 });
    expect(ChatMessage.create).not.toHaveBeenCalled();
  });

  test('rejects over-long and non-string messages with 400', async () => {
    await expect(chatService.sendMessage({ bookingId: BOOKING_ID, user: shipper, message: 'x'.repeat(1001) }))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(chatService.sendMessage({ bookingId: BOOKING_ID, user: shipper, message: { $ne: 1 } }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(ChatMessage.create).not.toHaveBeenCalled();
  });

  test('outsiders still cannot post', async () => {
    await expect(chatService.sendMessage({
      bookingId: BOOKING_ID,
      user: { id: 'stranger', userType: 'shipper' },
      message: 'hi'
    })).rejects.toMatchObject({ statusCode: 403 });
  });

  test('an invalid "before" cursor is a 400, not a database cast error', async () => {
    await expect(chatService.listMessages({ bookingId: BOOKING_ID, user: shipper, before: 'yesterday-ish' }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(ChatMessage.find).not.toHaveBeenCalled();
  });

  test('every user type can be stored as a chat sender role', () => {
    const ChatMessageModel = jest.requireActual('../models/ChatMessage');
    const roles = ChatMessageModel.schema.path('senderRole').enumValues;
    ['rental_owner', 'roadside_provider', 'clerk', 'driver'].forEach(role => expect(roles).toContain(role));
  });
});

describe('support tickets', () => {
  function ticket(overrides = {}) {
    const data = {
      _id: 'ticket-1',
      ticketReference: 'SUP-1',
      requester: 'shipper-1',
      status: 'open',
      assignedTo: 'admin-9',
      conversation: [
        { message: 'My payment failed', internal: false },
        { message: 'User has 3 chargebacks - watch', internal: true }
      ],
      ...overrides
    };
    return {
      ...data,
      save: jest.fn().mockResolvedValue(),
      toObject() { return { ...data, conversation: [...this.conversation] }; }
    };
  }

  function populated(value) {
    const query = { populate: jest.fn(() => query), then: (resolve, reject) => Promise.resolve(value).then(resolve, reject) };
    return query;
  }

  test('the requester never sees internal staff notes', async () => {
    SupportTicket.findById.mockReturnValue(populated(ticket()));
    const res = response();

    await getTicket({ params: { id: 'ticket-1' }, user: shipper }, res);

    const data = res.json.mock.calls[0][0].data;
    expect(data.conversation).toHaveLength(1);
    expect(data.conversation[0].internal).toBe(false);
    expect(data.assignedTo).toBeUndefined();
  });

  test('admins still see internal notes', async () => {
    SupportTicket.findById.mockReturnValue(populated(ticket()));
    const res = response();

    await getTicket({ params: { id: 'ticket-1' }, user: { id: 'admin-1', userType: 'admin' } }, res);

    expect(res.json.mock.calls[0][0].data.conversation).toHaveLength(2);
  });

  test('ticket lists strip internal notes for requesters and cap the page size', async () => {
    const chain = {
      populate: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([ticket()])
    };
    SupportTicket.find.mockReturnValue(chain);
    SupportTicket.countDocuments.mockResolvedValue(1);
    const res = response();

    await getMyTickets({ query: { limit: '5000' }, user: shipper }, res);

    expect(chain.limit).toHaveBeenCalledWith(100);
    expect(res.json.mock.calls[0][0].data[0].conversation).toHaveLength(1);
  });

  test('an internal note does not change the status the requester sees and sends no notification', async () => {
    const doc = ticket({ status: 'open' });
    SupportTicket.findById.mockResolvedValue(doc);
    const res = response();

    await addReply({
      params: { id: 'ticket-1' },
      body: { message: 'Escalating to finance', internal: true },
      user: { id: 'admin-1', userType: 'admin' }
    }, res);

    expect(doc.status).toBe('open');
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  test('a public staff reply notifies the requester', async () => {
    const doc = ticket({ status: 'open' });
    SupportTicket.findById.mockResolvedValue(doc);
    const res = response();

    await addReply({
      params: { id: 'ticket-1' },
      body: { message: 'We have refunded you' },
      user: { id: 'admin-1', userType: 'admin' }
    }, res);

    expect(doc.status).toBe('pending');
    expect(notificationService.notify).toHaveBeenCalledWith(
      'shipper-1', 'system_message', 'Support replied', expect.stringContaining('SUP-1'), expect.any(Object)
    );
  });
});
