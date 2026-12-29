jest.mock('express-validator', () => ({
  validationResult: jest.fn(() => ({
    isEmpty: () => true,
    array: () => []
  }))
}));

jest.mock('../models/PricingConfig', () => ({}));
jest.mock('../models/Shipment', () => ({}));
jest.mock('../models/User', () => ({}));
jest.mock('../models/Booking', () => ({
  create: jest.fn(),
  findById: jest.fn()
}));
jest.mock('../models/CrossBorderDestination', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({})
}));

jest.mock('../services/pricingService', () => ({
  calculatePricing: jest.fn()
}));
jest.mock('../services/distanceService', () => ({
  calculateDistance: jest.fn().mockResolvedValue({ distance: 1000, duration: 720, source: 'test' })
}));
jest.mock('../services/googleMapsService', () => ({
  geocode: jest.fn().mockResolvedValue({ success: false })
}));
jest.mock('../controllers/whatsappController', () => ({}));
jest.mock('../services/auditService', () => ({
  recordAudit: jest.fn()
}));
jest.mock('../services/flowControlService', () => ({
  assertBookingTransition: jest.fn(),
  assertBookingReadyForMatching: jest.fn(),
  assertCorporateCanBook: jest.fn(),
  reserveCorporateCredit: jest.fn(),
  releaseCorporateCredit: jest.fn()
}));
jest.mock('../services/paymentService', () => ({
  createPayment: jest.fn()
}));

const Booking = require('../models/Booking');
const CrossBorderDestination = require('../models/CrossBorderDestination');
const pricingService = require('../services/pricingService');
const paymentService = require('../services/paymentService');
const { assertCorporateCanBook } = require('../services/flowControlService');
const { createBookingWithPayment } = require('../controllers/bookingsController');
const { createCrossBorderBooking, uploadBookingDocument } = require('../controllers/crossBorderController');

const southAfrica = {
  _id: 'dest-za',
  countryCode: 'ZA',
  countryName: 'South Africa',
  tradeAgreement: 'SADC',
  borderPosts: [
    { name: 'Beitbridge', currentStatus: 'open' },
    { name: 'Groblersbrug', currentStatus: 'closed' }
  ],
  requiredDocuments: [
    { name: 'Commercial Invoice', required: true },
    { name: 'Packing List', required: true },
    { name: 'Certificate of Origin', required: true },
    { name: 'Phytosanitary Certificate', required: false }
  ],
  pricing: { crossBorderSurcharge: 50, documentationHandling: 30, yellowCardInsurance: 50 }
};

const serverQuote = {
  breakdown: {
    insurance: 0,
    crossBorderFees: { baseSurcharge: 50, documentationFee: 30, insurancePremium: 50, total: 130, platformTotal: 80, source: 'destination' }
  },
  totals: { total: 1046, transporterTotal: 800, platformTotal: 196, insuranceTotal: 50 }
};

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function crossBorderBody(crossBorder = {}) {
  return {
    pickupLocation: 'Harare',
    deliveryLocation: 'Johannesburg, South Africa',
    pickupDate: '2026-01-05',
    pickupTimeWindow: '05:00',
    cargoType: 'Manufacturing equipment',
    weight: 5000,
    cargoValue: 50000,
    paymentMethod: 'ecocash',
    isCrossBorder: true,
    amount: 1,
    pricing: { totals: { total: 1 } },
    crossBorder: {
      destinationCountry: 'ZA',
      borderPost: 'Beitbridge',
      documentChecklist: { commercialInvoice: true, packingList: true, certificateOrigin: true },
      cargoDeclaration: { hsCode: '84798990', description: 'Industrial mixer', declaredValue: 50000, countryOfOrigin: 'Zimbabwe' },
      preferences: { preferredCrossingTime: '06:00-10:00', customsBroker: 'Pre-arranged' },
      ...crossBorder
    }
  };
}

const user = { id: 'shipper-1', _id: 'shipper-1', userType: 'shipper' };

beforeEach(() => {
  jest.clearAllMocks();
  assertCorporateCanBook.mockResolvedValue(null);
  CrossBorderDestination.findOne.mockResolvedValue(southAfrica);
  pricingService.calculatePricing.mockResolvedValue(serverQuote);
  Booking.create.mockImplementation(async data => ({ _id: 'booking-xb', ...data }));
  paymentService.createPayment.mockResolvedValue({ _id: 'payment-xb', paymentReference: 'PAY-XB', paymentMethod: 'ecocash', amount: 1046 });
});

describe('create-with-payment cross-border mapping', () => {
  test('saves destination, border post, declaration and checklist, priced on the server', async () => {
    const res = response();

    await createBookingWithPayment({ user, body: crossBorderBody() }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(CrossBorderDestination.findOne).toHaveBeenCalledWith({ countryCode: 'ZA', isActive: true });
    expect(pricingService.calculatePricing).toHaveBeenCalledWith(expect.objectContaining({
      isCrossBorder: true,
      crossBorder: expect.objectContaining({ enabled: true, destinationCountry: 'ZA', borderPost: 'Beitbridge' })
    }));

    const saved = Booking.create.mock.calls[0][0];
    expect(saved.totalAmount).toBe(1046);
    expect(saved.crossBorder).toEqual(expect.objectContaining({
      enabled: true,
      destinationCountry: 'ZA',
      destinationCountryName: 'South Africa',
      borderPost: 'Beitbridge',
      tradeAgreement: 'SADC',
      yellowCardRequired: true,
      requiredDocuments: {
        commercialInvoice: true,
        packingList: true,
        certificateOrigin: true,
        cargoManifest: false
      }
    }));
    expect(saved.crossBorder.requiredDocumentList).toEqual([
      expect.objectContaining({ key: 'commercialInvoice', required: true, confirmed: true }),
      expect.objectContaining({ key: 'packingList', required: true, confirmed: true }),
      expect.objectContaining({ key: 'certificateOrigin', required: true, confirmed: true }),
      expect.objectContaining({ key: 'phytosanitaryCertificate', required: false, confirmed: false })
    ]);
    expect(saved.crossBorder.cargoDeclaration).toEqual(expect.objectContaining({
      hsCode: '84798990',
      declaredValue: 50000,
      countryOfOrigin: 'Zimbabwe'
    }));
    expect(saved.crossBorder.pricing).toEqual(expect.objectContaining({
      borderSurcharge: 50,
      documentationFee: 30,
      yellowCardPremium: 50,
      platformReceives: 80,
      insurerReceives: 50
    }));
    expect(paymentService.createPayment).toHaveBeenCalledWith('booking-xb', 1046, 'ecocash', {});
    expect(CrossBorderDestination.updateOne).toHaveBeenCalledWith({ _id: 'dest-za' }, { $inc: { popularityScore: 1 } });
  });

  test('defaults to the first open border post when none is chosen', async () => {
    const res = response();

    await createBookingWithPayment({ user, body: crossBorderBody({ borderPost: undefined }) }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(Booking.create.mock.calls[0][0].crossBorder.borderPost).toBe('Beitbridge');
  });

  test.each([
    ['an unknown or inactive country', () => CrossBorderDestination.findOne.mockResolvedValue(null), {}, /not available/],
    ['a missing country', () => {}, { destinationCountry: '' }, /destination country/],
    ['a border post of another country', () => {}, { borderPost: 'Plumtree' }, /not a border post/],
    ['a closed border post', () => {}, { borderPost: 'Groblersbrug' }, /closed/]
  ])('rejects %s before pricing or creating anything', async (label, arrange, crossBorder, message) => {
    arrange();
    const res = response();

    await createBookingWithPayment({ user, body: crossBorderBody(crossBorder) }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, message: expect.stringMatching(message) }));
    expect(pricingService.calculatePricing).not.toHaveBeenCalled();
    expect(Booking.create).not.toHaveBeenCalled();
  });

  test('ignores a client-supplied crossBorderSelection on domestic bookings', async () => {
    const res = response();
    const body = {
      ...crossBorderBody(),
      isCrossBorder: false,
      crossBorder: undefined,
      crossBorderSelection: { destination: southAfrica, borderPost: { name: 'Fake' }, details: {} }
    };

    await createBookingWithPayment({ user, body }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(Booking.create.mock.calls[0][0].crossBorder).toEqual({ enabled: false });
    expect(pricingService.calculatePricing).toHaveBeenCalledWith(expect.objectContaining({ isCrossBorder: false }));
  });

  test('POST /cross-border/bookings delegates to create-with-payment', async () => {
    const res = response();

    await createCrossBorderBooking({
      user,
      body: {
        destinationCountry: 'za',
        borderPost: 'Beitbridge',
        pickupLocation: { address: 'Harare' },
        deliveryLocation: { address: 'Johannesburg' },
        scheduledDate: '2026-01-05',
        pickupTimeWindow: '05:00',
        cargoDetails: { type: 'Machinery', weight: 4000, value: 50000, hsCode: '84798990' },
        paymentMethod: 'ecocash'
      }
    }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    const saved = Booking.create.mock.calls[0][0];
    expect(saved.crossBorder.destinationCountry).toBe('ZA');
    expect(saved.crossBorder.cargoDeclaration.hsCode).toBe('84798990');
    expect(saved.route.pickup.address).toBe('Harare');
    expect(paymentService.createPayment).toHaveBeenCalledWith('booking-xb', 1046, 'ecocash', {});
  });
});

describe('cross-border document upload', () => {
  function bookingWithDocuments(documents) {
    const list = [...documents];
    return {
      _id: 'booking-xb',
      shipper: 'shipper-1',
      user: 'shipper-1',
      crossBorder: {
        enabled: true,
        requiredDocumentList: [{ key: 'commercialInvoice', name: 'Commercial Invoice', required: true }],
        documents: list
      },
      save: jest.fn().mockResolvedValue()
    };
  }

  test('stores the uploaded file against the checklist key', async () => {
    const booking = bookingWithDocuments([]);
    Booking.findById.mockResolvedValue(booking);
    const res = response();

    await uploadBookingDocument({
      user,
      params: { bookingId: 'booking-xb' },
      body: { type: 'commercialInvoice', url: '/api/v1/uploads/documents/shipper-1-file.jpg' }
    }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(booking.crossBorder.documents).toEqual([expect.objectContaining({
      type: 'commercialInvoice',
      name: 'Commercial Invoice',
      url: '/api/v1/uploads/documents/shipper-1-file.jpg',
      status: 'uploaded'
    })]);
  });

  test('a re-upload replaces a rejected copy', async () => {
    const rejected = { type: 'commercialInvoice', name: 'Commercial Invoice', url: 'old', status: 'rejected', notes: 'Blurry' };
    const booking = bookingWithDocuments([rejected]);
    Booking.findById.mockResolvedValue(booking);
    const res = response();

    await uploadBookingDocument({
      user,
      params: { bookingId: 'booking-xb' },
      body: { type: 'commercialInvoice', url: 'new' }
    }, res);

    expect(booking.crossBorder.documents).toHaveLength(1);
    expect(rejected).toEqual(expect.objectContaining({ url: 'new', status: 'uploaded', notes: undefined }));
  });

  test('requires a file URL', async () => {
    const res = response();

    await uploadBookingDocument({ user, params: { bookingId: 'booking-xb' }, body: { type: 'commercialInvoice' } }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(Booking.findById).not.toHaveBeenCalled();
  });
});
