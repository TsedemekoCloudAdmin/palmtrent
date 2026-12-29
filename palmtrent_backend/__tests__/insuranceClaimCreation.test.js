jest.mock('../models/InsuranceClaim', () => {
  const InsuranceClaim = jest.fn();
  InsuranceClaim.findOne = jest.fn();
  InsuranceClaim.findById = jest.fn();
  return InsuranceClaim;
});

jest.mock('../models/Booking', () => ({
  findById: jest.fn()
}));

jest.mock('../services/auditService', () => ({
  recordAudit: jest.fn()
}));

jest.mock('../services/escrowService', () => ({
  raiseDispute: jest.fn()
}));

jest.mock('../services/notificationService', () => ({
  notify: jest.fn(() => Promise.resolve())
}));

jest.mock('../services/insurerClaimService', () => ({
  submitToInsurer: jest.fn(),
  resolvePolicy: jest.fn(),
  resolveProvider: jest.fn()
}));

const InsuranceClaim = require('../models/InsuranceClaim');
const Booking = require('../models/Booking');
const escrowService = require('../services/escrowService');
const notificationService = require('../services/notificationService');
const insurerClaimService = require('../services/insurerClaimService');
const { createClaim, submitClaim } = require('../controllers/claimsController');

const SHIPPER = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const TRANSPORTER = 'aaaaaaaaaaaaaaaaaaaaaaa2';
const STRANGER = 'aaaaaaaaaaaaaaaaaaaaaaa3';
const OWN_PHOTO = `/api/v1/uploads/claims/${SHIPPER}-1700000000-abc.jpg`;

function response() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn()
  };
}

function bookingQuery(value) {
  const query = {
    populate: jest.fn(() => query),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject)
  };
  return query;
}

function insuredBooking(overrides = {}) {
  return {
    _id: 'booking-1',
    bookingReference: 'PT-100',
    status: 'delivered',
    user: { _id: SHIPPER, fullName: 'Sam Shipper' },
    shipper: SHIPPER,
    transporter: { _id: TRANSPORTER, fullName: 'Tino Transport' },
    cargoDetails: { description: 'Electronics', value: 10000 },
    insurance: { required: true, provider: 'ZIMNAT', coverage: 8000, premium: 150, policyNumber: 'POL-1' },
    ...overrides
  };
}

function validBody(overrides = {}) {
  return {
    incidentType: 'damage',
    incidentDescription: 'Two boxes of laptops were crushed in transit.',
    incidentDate: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    locationDescription: 'Harare to Bulawayo road, near Kwekwe',
    itemsAffected: [{ name: 'Laptop', quantity: 2, unitValue: 750 }],
    claimedValue: 1500,
    documents: [{ type: 'photo_damage', name: 'damage.jpg', url: OWN_PHOTO }],
    declarationAccepted: true,
    submit: true,
    ...overrides
  };
}

function request(body, userId = SHIPPER) {
  return {
    params: { bookingId: 'booking-1' },
    user: { id: userId, fullName: 'Sam Shipper', email: 'sam@example.com', phone: '+263771111111' },
    body
  };
}

let savedClaims;

beforeEach(() => {
  jest.clearAllMocks();
  savedClaims = [];
  InsuranceClaim.mockImplementation(function InsuranceClaimDoc(data) {
    Object.assign(this, data, {
      _id: 'claim-1',
      claimReference: 'CLM-1',
      timeline: { ...(data.timeline || {}) },
      sla: {},
      checkReportingTimeline: jest.fn(),
      setSLADeadlines: jest.fn(),
      save: jest.fn(() => {
        savedClaims.push(this);
        return Promise.resolve(this);
      })
    });
  });
  InsuranceClaim.findOne.mockResolvedValue(null);
  Booking.findById.mockImplementation(() => bookingQuery(insuredBooking()));
  insurerClaimService.resolvePolicy.mockResolvedValue(null);
  insurerClaimService.resolveProvider.mockResolvedValue(null);
  escrowService.raiseDispute.mockResolvedValue({ _id: 'escrow-1', escrowReference: 'ESC-1' });
});

describe('createClaim', () => {
  test('files and submits a valid claim with the caller\'s own photo and holds escrow', async () => {
    const res = response();
    await createClaim(request(validBody()), res);

    expect(res.status).toHaveBeenCalledWith(201);
    const claim = savedClaims[0];
    expect(claim.status).toBe('submitted');
    expect(claim.timeline.submittedAt).toBeInstanceOf(Date);
    expect(claim.incident).toMatchObject({ type: 'damage', locationDescription: 'Harare to Bulawayo road, near Kwekwe' });
    expect(claim.cargo.claimedValue).toBe(1500);
    expect(claim.cargo.itemsAffected).toEqual([
      expect.objectContaining({ name: 'Laptop', quantity: 2, unitValue: 750, totalValue: 1500 })
    ]);
    expect(claim.documents).toEqual([
      expect.objectContaining({ type: 'photo_damage', name: 'damage.jpg', url: OWN_PHOTO })
    ]);
    expect(claim.claimant).toMatchObject({ user: SHIPPER, role: 'shipper' });
    expect(claim.metadata).toMatchObject({ caseType: 'insurance_claim', coverageLimit: 8000, declaration: { accepted: true } });
    expect(escrowService.raiseDispute).toHaveBeenCalledWith('booking-1', SHIPPER, 'damage', expect.any(String));
    expect(claim.metadata.escrowHold).toMatchObject({ status: 'held', escrow: 'escrow-1' });
    expect(notificationService.notify).toHaveBeenCalledWith(SHIPPER, 'claim_update', 'Insurance claim received', expect.any(String), expect.any(Object));
    expect(res.json.mock.calls[0][0].data).toMatchObject({ claimId: 'claim-1', status: 'submitted' });
  });

  test('without submit the claim stays a draft and escrow is not touched', async () => {
    const res = response();
    await createClaim(request(validBody({ submit: undefined, declarationAccepted: undefined, documents: [] })), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(savedClaims[0].status).toBe('draft');
    expect(escrowService.raiseDispute).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  test('rejects a claimed amount above the booking cover', async () => {
    const res = response();
    await createClaim(request(validBody({ claimedValue: 9000 })), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].message).toMatch(/more than this booking's insurance cover of USD 8000\.00/);
    expect(savedClaims).toHaveLength(0);
  });

  test('caps at the issued policy cover when one exists', async () => {
    insurerClaimService.resolvePolicy.mockResolvedValue({ _id: 'policy-1', policyNumber: 'POL-1', coverageAmount: 1000 });
    const res = response();
    await createClaim(request(validBody({ claimedValue: 1500 })), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].data).toEqual({ coverageLimit: 1000 });
  });

  test('falls back to the declared cargo value when no cover amount is recorded', async () => {
    Booking.findById.mockImplementation(() => bookingQuery(insuredBooking({
      insurance: { required: true, coverage: 0 },
      cargoDetails: { value: 1200 }
    })));
    const res = response();
    await createClaim(request(validBody({ claimedValue: 1500 })), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].data).toEqual({ coverageLimit: 1200 });
  });

  test('defaults the claimed amount to the itemised total', async () => {
    const res = response();
    await createClaim(request(validBody({ claimedValue: undefined })), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(savedClaims[0].cargo.claimedValue).toBe(1500);
  });

  test.each([
    ['another user\'s upload', `/api/v1/uploads/claims/${TRANSPORTER}-1700000000-abc.jpg`],
    ['a file outside /uploads/claims', `/api/v1/uploads/documents/${SHIPPER}-1700000000-abc.jpg`],
    ['an external URL', 'https://evil.example.com/photo.jpg']
  ])('refuses evidence that is %s', async (label, url) => {
    const res = response();
    await createClaim(request(validBody({ documents: [{ type: 'photo_damage', url }] })), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].message).toMatch(/uploads\/claims/);
    expect(savedClaims).toHaveLength(0);
  });

  test('requires a police report number for theft', async () => {
    const res = response();
    await createClaim(request(validBody({ incidentType: 'theft', policeReportNumber: '  ' })), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].message).toMatch(/police report number/i);

    const ok = response();
    await createClaim(request(validBody({ incidentType: 'theft', policeReportNumber: 'ZRP-123/26' })), ok);
    expect(ok.status).toHaveBeenCalledWith(201);
    expect(savedClaims[0].incident).toMatchObject({ reportedToPolice: true, policeReportNumber: 'ZRP-123/26' });
  });

  test.each([
    ['an unknown incident type', { incidentType: 'fraud' }, /what happened/],
    ['a short description', { incidentDescription: 'bad' }, /Describe what happened/],
    ['a missing incident date', { incidentDate: undefined }, /date and time/],
    ['a future incident date', { incidentDate: new Date(Date.now() + 86400000).toISOString() }, /future/],
    ['no declaration', { declarationAccepted: false }, /declaration/],
    ['no photo when submitting', { documents: [{ type: 'invoice', url: OWN_PHOTO }] }, /photo is required/],
    ['a zero claimed amount', { claimedValue: 0, itemsAffected: [] }, /amount you are claiming/],
    ['an item without a name', { itemsAffected: [{ quantity: 1, unitValue: 10 }] }, /Item 1/],
    ['a negative item value', { itemsAffected: [{ name: 'Box', quantity: 1, unitValue: -5 }] }, /Item 1/]
  ])('rejects %s', async (label, overrides, message) => {
    const res = response();
    await createClaim(request(validBody(overrides)), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].message).toMatch(message);
    expect(savedClaims).toHaveLength(0);
  });

  test('refuses bookings without insurance and before pickup', async () => {
    Booking.findById.mockImplementation(() => bookingQuery(insuredBooking({ insurance: { required: false } })));
    const uninsured = response();
    await createClaim(request(validBody()), uninsured);
    expect(uninsured.status).toHaveBeenCalledWith(400);
    expect(uninsured.json.mock.calls[0][0].message).toMatch(/does not have insurance/);

    Booking.findById.mockImplementation(() => bookingQuery(insuredBooking({ status: 'finding_transporter' })));
    const early = response();
    await createClaim(request(validBody()), early);
    expect(early.status).toHaveBeenCalledWith(400);
    expect(early.json.mock.calls[0][0].message).toMatch(/starts at pickup/);
    expect(savedClaims).toHaveLength(0);
  });

  test('only booking parties can file, and the transporter files as transporter', async () => {
    const stranger = response();
    await createClaim(request(validBody({ documents: [], submit: false }), STRANGER), stranger);
    expect(stranger.status).toHaveBeenCalledWith(403);

    const transporterPhoto = `/api/v1/uploads/claims/${TRANSPORTER}-1700000000-def.jpg`;
    const res = response();
    await createClaim(request(validBody({ documents: [{ type: 'photo_damage', url: transporterPhoto }] }), TRANSPORTER), res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(savedClaims[0].claimant.role).toBe('transporter');
    expect(savedClaims[0].respondent).toMatchObject({ role: 'shipper' });
  });

  test('returns the existing claim when one is already open', async () => {
    InsuranceClaim.findOne.mockResolvedValue({ _id: 'claim-0', claimReference: 'CLM-0' });
    const res = response();
    await createClaim(request(validBody()), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0]).toMatchObject({
      message: 'A claim has already been filed for this booking',
      data: { claimId: 'claim-0', claimReference: 'CLM-0' }
    });
  });
});

describe('submitClaim', () => {
  test('submits a draft with a photo and holds escrow', async () => {
    const claim = {
      _id: 'claim-1',
      claimReference: 'CLM-1',
      booking: 'booking-1',
      status: 'draft',
      claimant: { user: SHIPPER },
      incident: { type: 'damage', description: 'Crushed' },
      documents: [{ type: 'photo_damage', url: OWN_PHOTO }, { url: 'no-type' }],
      timeline: {},
      metadata: { caseType: 'insurance_claim' },
      save: jest.fn(() => Promise.resolve())
    };
    InsuranceClaim.findById.mockResolvedValue(claim);
    Booking.findById.mockResolvedValue({ _id: 'booking-1' });
    const res = response();

    await submitClaim({ params: { claimId: 'claim-1' }, user: { id: SHIPPER } }, res);

    expect(claim.status).toBe('submitted');
    expect(claim.metadata.escrowHold).toMatchObject({ status: 'held' });
    expect(claim.save).toHaveBeenCalled();
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, data: { status: 'submitted' } });
  });
});

describe('createClaim location and documents', () => {
  test('stores the GPS position of the incident as a point', async () => {
    const res = response();
    await createClaim(request(validBody({ locationCoordinates: { latitude: -18.9201, longitude: 29.8139 } })), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(savedClaims[0].incident.location).toEqual({ type: 'Point', coordinates: [29.8139, -18.9201] });
  });

  test('rejects coordinates that are not a real position', async () => {
    const res = response();
    await createClaim(request(validBody({ locationCoordinates: { latitude: 120, longitude: 29.8 } })), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(savedClaims).toHaveLength(0);
  });

  test('accepts the claimant\'s own PDF invoice alongside the photos', async () => {
    const pdf = OWN_PHOTO.replace(/\.[a-z]+$/i, '.pdf');
    const res = response();
    await createClaim(request(validBody({
      documents: [
        { type: 'photo_damage', name: 'damage.jpg', url: OWN_PHOTO },
        { type: 'invoice', name: 'invoice.pdf', url: pdf }
      ]
    })), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(savedClaims[0].documents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'invoice', name: 'invoice.pdf', url: pdf })
    ]));
  });
});
