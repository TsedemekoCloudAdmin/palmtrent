jest.mock('../models/Emergency', () => ({
  create: jest.fn(),
  findById: jest.fn()
}));
jest.mock('../models/EmergencyResponder', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({})
}));
jest.mock('../models/User', () => ({ findById: jest.fn() }));
jest.mock('../models/Booking', () => ({ findById: jest.fn() }));
jest.mock('../models/Shipment', () => ({ findById: jest.fn() }));
jest.mock('../models/Driver', () => ({ exists: jest.fn().mockResolvedValue(null) }));
jest.mock('../models/Payment', () => ({ create: jest.fn(), findOne: jest.fn() }));
jest.mock('../models/Subscription', () => ({ exists: jest.fn().mockResolvedValue(true) }));
jest.mock('../models/Escrow', () => ({ findOne: jest.fn() }));
jest.mock('../services/notificationService', () => ({
  notifyRole: jest.fn(),
  notify: jest.fn(() => Promise.resolve())
}));
jest.mock('../services/paymentService', () => ({ confirmPayment: jest.fn(), getGatewayForMethod: jest.fn() }));
jest.mock('../utils/sendSMS', () => ({ sendSMS: jest.fn() }));
jest.mock('../services/roadsideQuoteService', () => ({
  calculateRoadsideAssistanceCharge: jest.fn(),
  calculateRoadsideProviderFees: jest.fn().mockResolvedValue({ platformFee: 15, providerEarnings: 85 }),
  buildRoadsideQuote: jest.fn()
}));

const Emergency = require('../models/Emergency');
const EmergencyResponder = require('../models/EmergencyResponder');
const Booking = require('../models/Booking');
const Payment = require('../models/Payment');
const Escrow = require('../models/Escrow');
const {
  getEmergencyStatus,
  acceptRoadsideQuote,
  respondToEmergency,
  createEmergencyPayment,
  cancelEmergency,
  acknowledgeEmergency
} = require('../controllers/emergencyController');

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function chain(value) {
  const query = { populate: jest.fn(() => query), select: jest.fn(() => query), then: (resolve, reject) => Promise.resolve(value).then(resolve, reject) };
  return query;
}

function sos(overrides = {}) {
  return {
    _id: { toString: () => 'sos-1' },
    triggeredBy: 'shipper-1',
    status: 'acknowledged',
    booking: 'booking-1',
    response: { responders: [] },
    timeline: [],
    billing: {},
    save: jest.fn().mockResolvedValue(),
    addTimelineEvent: jest.fn().mockResolvedValue(),
    acknowledge: jest.fn().mockResolvedValue(),
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('reading an SOS', () => {
  test('a user unrelated to the SOS cannot read its phone number and location', async () => {
    Emergency.findById.mockReturnValue(chain(sos()));
    Booking.findById.mockReturnValue(chain({ _id: 'booking-1', shipper: 'shipper-1', transporter: 'transporter-1' }));
    EmergencyResponder.findOne.mockReturnValue(chain(null));
    const res = response();

    await getEmergencyStatus({ params: { id: 'sos-1' }, user: { id: 'stranger', userType: 'shipper' } }, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('the booking counterparty can follow the SOS', async () => {
    Emergency.findById.mockReturnValue(chain(sos()));
    Booking.findById.mockReturnValue(chain({ _id: 'booking-1', shipper: 'shipper-1', transporter: 'transporter-1' }));
    const res = response();

    await getEmergencyStatus({ params: { id: 'sos-1' }, user: { id: 'transporter-1', userType: 'transporter' } }, res);

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });
});

describe('roadside quotes', () => {
  test('a second provider\'s quote cannot be accepted once one is engaged', async () => {
    const emergency = sos({
      response: {
        responders: [
          { responder: 'resp-a', status: 'quote_accepted', quote: { total: 100 } },
          { responder: 'resp-b', status: 'quote_submitted', quote: { total: 80 } }
        ]
      }
    });
    Emergency.findById.mockReturnValue(chain(emergency));
    const res = response();

    await acceptRoadsideQuote({ params: { id: 'sos-1', responderId: 'resp-b' }, user: { id: 'shipper-1', userType: 'shipper' } }, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(emergency.response.responders[1].status).toBe('quote_submitted');
    expect(emergency.save).not.toHaveBeenCalled();
  });

  test('quotes cannot be accepted on a cancelled SOS', async () => {
    const emergency = sos({
      status: 'cancelled',
      response: { responders: [{ responder: 'resp-b', status: 'quote_submitted', quote: { total: 80 } }] }
    });
    Emergency.findById.mockReturnValue(chain(emergency));
    const res = response();

    await acceptRoadsideQuote({ params: { id: 'sos-1', responderId: 'resp-b' }, user: { id: 'shipper-1', userType: 'shipper' } }, res);

    expect(res.status).toHaveBeenCalledWith(409);
  });
});

describe('responder actions', () => {
  function responderDoc() {
    return {
      _id: 'resp-a',
      businessName: 'Tow Co',
      availability: { status: 'available', isAvailable: true },
      stats: { requestsAccepted: 0, requestsCompleted: 0 },
      save: jest.fn().mockResolvedValue()
    };
  }

  test('cannot go on scene without accepting', async () => {
    EmergencyResponder.findOne.mockResolvedValue(responderDoc());
    const emergency = sos({ response: { responders: [{ responder: 'resp-a', status: 'quote_submitted' }] } });
    Emergency.findById.mockResolvedValue(emergency);
    const res = response();

    await respondToEmergency({ params: { id: 'sos-1' }, body: { action: 'on_scene' }, user: { id: 'provider-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(emergency.status).toBe('acknowledged');
  });

  test('cannot act on a closed SOS', async () => {
    EmergencyResponder.findOne.mockResolvedValue(responderDoc());
    Emergency.findById.mockResolvedValue(sos({ status: 'resolved', response: { responders: [{ responder: 'resp-a', status: 'notified' }] } }));
    const res = response();

    await respondToEmergency({ params: { id: 'sos-1' }, body: { action: 'decline' }, user: { id: 'provider-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(409);
  });

  test('declining after the quote was approved voids the unpaid charge', async () => {
    EmergencyResponder.findOne.mockResolvedValue(responderDoc());
    const emergency = sos({
      billing: { amount: 100, paymentStatus: 'pending', paymentReference: 'SOS-1' },
      response: { responders: [{ responder: 'resp-a', status: 'quote_accepted' }] }
    });
    Emergency.findById.mockResolvedValue(emergency);
    const res = response();

    await respondToEmergency({ params: { id: 'sos-1' }, body: { action: 'decline' }, user: { id: 'provider-1' } }, res);

    expect(emergency.response.responders[0].status).toBe('declined');
    expect(emergency.billing.amount).toBe(0);
    expect(emergency.billing.paymentReference).toBeUndefined();
  });

  test('a committed responder cannot silently decline', async () => {
    EmergencyResponder.findOne.mockResolvedValue(responderDoc());
    Emergency.findById.mockResolvedValue(sos({ status: 'responding', response: { responders: [{ responder: 'resp-a', status: 'accepted' }] } }));
    const res = response();

    await respondToEmergency({ params: { id: 'sos-1' }, body: { action: 'decline' }, user: { id: 'provider-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(409);
  });

  test('cancelling the SOS puts the committed responder back online', async () => {
    const emergency = sos({ status: 'responding', response: { responders: [{ responder: 'resp-a', status: 'accepted' }] } });
    Emergency.findById.mockResolvedValue(emergency);
    const res = response();

    await cancelEmergency({ params: { id: 'sos-1' }, body: {}, user: { id: 'shipper-1' } }, res);

    expect(emergency.status).toBe('cancelled');
    expect(EmergencyResponder.updateOne).toHaveBeenCalledWith(
      { _id: 'resp-a', 'availability.status': 'busy' },
      { $set: { 'availability.status': 'available', 'availability.isAvailable': true } }
    );
  });

  test('support cannot re-open a resolved SOS by acknowledging it', async () => {
    const emergency = sos({ status: 'resolved' });
    Emergency.findById.mockResolvedValue(emergency);
    const res = response();

    await acknowledgeEmergency({ params: { id: 'sos-1' }, user: { id: 'admin-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(emergency.acknowledge).not.toHaveBeenCalled();
  });
});

describe('SOS payment', () => {
  test('freight money is never allocated twice for the same SOS', async () => {
    Emergency.findById
      .mockResolvedValueOnce(sos({
        billing: {
          amount: 100,
          paymentStatus: 'pending',
          paymentReference: 'SOS-FRT-1',
          freightAllocation: { amount: 100 }
        }
      }))
      .mockReturnValue(chain(sos()));
    Booking.findById.mockReturnValue(chain({ _id: 'booking-1', transporter: 'transporter-1' }));
    const res = response();

    await createEmergencyPayment({
      params: { id: 'sos-1' },
      body: { paymentSource: 'freight_allocation' },
      user: { id: 'transporter-1', userType: 'transporter' }
    }, res);

    expect(Escrow.findOne).not.toHaveBeenCalled();
    expect(Payment.create).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ paymentRequired: false })
    }));
  });

  test('an open payment for an older quote amount is not reused', async () => {
    Emergency.findById
      .mockResolvedValueOnce(sos({ billing: { amount: 120, paymentStatus: 'pending', paymentReference: 'SOS-OLD' } }))
      .mockReturnValue(chain(sos()));
    Payment.findOne.mockResolvedValue(null);
    Payment.create.mockResolvedValue({ _id: 'pay-2', paymentReference: 'SOS-NEW', amount: 120, currency: 'USD', status: 'pending' });
    const res = response();

    await createEmergencyPayment({ params: { id: 'sos-1' }, body: {}, user: { id: 'shipper-1', userType: 'shipper' } }, res);

    expect(Payment.findOne).toHaveBeenCalledWith(expect.objectContaining({ paymentReference: 'SOS-OLD', amount: 120 }));
    expect(Payment.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 120 }));
  });
});
