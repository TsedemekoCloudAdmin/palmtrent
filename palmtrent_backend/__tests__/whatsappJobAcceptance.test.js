jest.mock('../services/whatsappService', () => ({
  verifyWebhookSignature: jest.fn(),
  parseWebhookMessage: jest.fn(),
  markAsRead: jest.fn(),
  recordInboundMessage: jest.fn(),
  loadSession: jest.fn(),
  sendTextMessage: jest.fn(),
  clearSession: jest.fn(),
  updateSession: jest.fn(),
  getTransporterEarnings: jest.fn()
}));

jest.mock('../models/User', () => ({ findOne: jest.fn() }));
jest.mock('../models/Booking', () => ({ findById: jest.fn() }));
jest.mock('../models/Shipment', () => ({ create: jest.fn() }));
jest.mock('../models/Escrow', () => ({ findOne: jest.fn() }));
jest.mock('../models/CargoType', () => ({}));
jest.mock('../models/VehicleType', () => ({}));
jest.mock('../services/pricingService', () => ({}));
jest.mock('../services/monetizationService', () => ({}));
jest.mock('../services/paymentService', () => ({}));
jest.mock('../services/openApiAfricaService', () => ({}));
jest.mock('../services/distanceService', () => ({}));
jest.mock('../services/matchingService', () => ({
  bookingBelongsToUser: jest.fn(() => false),
  recordTransporterOfferResponse: jest.fn()
}));
jest.mock('../services/notificationService', () => ({ notifyTransporterAssigned: jest.fn() }));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/escrowService', () => ({ assignTransporter: jest.fn() }));
jest.mock('../services/jobClaimService', () => ({ claimBookingForTransporter: jest.fn() }));
jest.mock('../services/cashCommissionService', () => ({
  isCashCollectionBooking: jest.fn(booking => booking.payment?.method === 'cash_on_delivery')
}));
jest.mock('../services/flowControlService', () => ({
  assertTransporterEligible: jest.fn(),
  isPaymentConfirmed: jest.fn(() => false),
  assertBookingTransition: jest.fn(),
  findAssignableVehicle: jest.fn(),
  assertLicenceCoversVehicles: jest.fn()
}));

const whatsappService = require('../services/whatsappService');
const User = require('../models/User');
const Booking = require('../models/Booking');
const Shipment = require('../models/Shipment');
const Escrow = require('../models/Escrow');
const escrowService = require('../services/escrowService');
const { claimBookingForTransporter } = require('../services/jobClaimService');
const flowControl = require('../services/flowControlService');
const { handleWebhook } = require('../controllers/whatsappController');

const transporter = { _id: 'transporter-1', userType: 'transporter', fullName: 'T' };

function cashBooking() {
  return {
    _id: 'booking-1',
    bookingReference: 'PT-1',
    status: 'finding_transporter',
    payment: { method: 'cash_on_delivery' },
    route: { pickup: { address: 'Harare', date: new Date() }, delivery: { address: 'Bulawayo' } },
    save: jest.fn().mockResolvedValue(undefined)
  };
}

async function tapAccept() {
  whatsappService.parseWebhookMessage.mockReturnValue({
    messageId: 'wamid-1',
    from: '263771234567',
    timestamp: new Date(),
    buttonReply: { id: 'accept_booking-1', title: 'Accept' }
  });
  User.findOne.mockResolvedValue(transporter);
  await handleWebhook({ rawBody: '{}', body: {}, get: () => 'sig' }, { sendStatus: jest.fn() });
}

beforeEach(() => {
  jest.clearAllMocks();
  whatsappService.verifyWebhookSignature.mockResolvedValue(true);
  whatsappService.loadSession.mockResolvedValue({ state: 'IDLE', context: {} });
  whatsappService.sendTextMessage.mockResolvedValue({ success: true });
  flowControl.assertTransporterEligible.mockResolvedValue(transporter);
  flowControl.findAssignableVehicle.mockResolvedValue({ _id: 'vehicle-1', assignedDriver: 'driver-1' });
});

test('accepting on WhatsApp applies the app rules and links the escrow', async () => {
  Booking.findById.mockResolvedValue(cashBooking());
  Shipment.create.mockResolvedValue({ _id: 'shipment-1' });
  Escrow.findOne.mockResolvedValue({ _id: 'escrow-1' });

  await tapAccept();

  expect(flowControl.findAssignableVehicle).toHaveBeenCalledWith('transporter-1');
  expect(flowControl.assertLicenceCoversVehicles).toHaveBeenCalledWith(transporter, [expect.objectContaining({ _id: 'vehicle-1' })]);
  expect(claimBookingForTransporter).toHaveBeenCalledWith(expect.objectContaining({ _id: 'booking-1' }), 'transporter-1', expect.any(Object));
  expect(Shipment.create).toHaveBeenCalledWith(expect.objectContaining({ vehicle: 'vehicle-1', assignedDriver: 'driver-1' }));
  expect(escrowService.assignTransporter).toHaveBeenCalledWith('escrow-1', 'transporter-1');
});

test('the transporter is told why when a rule blocks the job', async () => {
  Booking.findById.mockResolvedValue(cashBooking());
  const error = new Error('USD 40.00 commission is overdue on PT-0; pay it to accept new jobs');
  error.statusCode = 403;
  flowControl.assertTransporterEligible.mockRejectedValue(error);

  await tapAccept();

  expect(claimBookingForTransporter).not.toHaveBeenCalled();
  expect(whatsappService.sendTextMessage).toHaveBeenLastCalledWith('263771234567', error.message);
});
