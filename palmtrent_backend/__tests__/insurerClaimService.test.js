jest.mock('../models/Booking', () => ({ findById: jest.fn() }));
jest.mock('../models/Shipment', () => ({ findOne: jest.fn() }));
jest.mock('../models/InsurancePolicy', () => ({ findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../models/InsuranceProvider', () => ({ findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../services/podService', () => ({ getPODByBooking: jest.fn() }));
jest.mock('../services/storageService', () => ({ getSignedDownloadUrl: jest.fn() }));
jest.mock('../services/notificationService', () => ({ sendEmail: jest.fn() }));

const Booking = require('../models/Booking');
const Shipment = require('../models/Shipment');
const InsurancePolicy = require('../models/InsurancePolicy');
const InsuranceProvider = require('../models/InsuranceProvider');
const podService = require('../services/podService');
const storageService = require('../services/storageService');
const notificationService = require('../services/notificationService');
const insurerClaimService = require('../services/insurerClaimService');

const booking = {
  _id: 'booking-1',
  bookingReference: 'BK-100',
  status: 'completed',
  cargoDetails: { type: 'electronics', description: 'Laptops', weight: 200, value: 10000, photos: ['/uploads/cargo/a.jpg'] },
  route: {
    pickup: { address: 'Harare', coordinates: { type: 'Point', coordinates: [31.05, -17.83] } },
    delivery: { address: 'Bulawayo', coordinates: { type: 'Point', coordinates: [28.58, -20.15] } },
    distance: 440
  },
  insurance: { required: true, provider: 'ZIMNAT', coverage: 10000, premium: 150, policyNumber: 'POL-1' }
};
const policy = {
  _id: 'policy-1', policyNumber: 'POL-1', provider: 'provider-1', coverageType: 'standard',
  coverageAmount: 8500, premium: 150, excess: 25, effectiveFrom: new Date('2026-11-02'), expiresAt: new Date('2026-11-03')
};
const provider = {
  _id: 'provider-1', code: 'ZIMNAT', displayName: 'Zimnat Lion Insurance',
  contactInfo: { claimsEmail: 'claims@zimnat.co.zw' },
  claimsSubmission: { method: 'email', ccEmails: ['ops@zimnat.co.zw'] },
  products: [{ productCode: 'ZIM-STD', coverageType: 'standard', claimProcessingDays: 3 }]
};
const shipment = {
  status: 'delivered',
  tracking: [
    { location: { coordinates: [31.05, -17.83] }, timestamp: new Date('2026-11-02T06:00:00Z'), event: 'pickup' },
    { location: { coordinates: [0, 0] }, timestamp: new Date('2026-11-02T08:00:00Z') },
    { location: { coordinates: [28.58, -20.15] }, timestamp: new Date('2026-11-02T18:00:00Z'), event: 'delivered' }
  ],
  statusHistory: [{ status: 'delivered', timestamp: new Date('2026-11-02T18:00:00Z') }],
  pickupDetails: { photos: ['/uploads/pod/p1.jpg'], confirmedAt: new Date('2026-11-02T06:00:00Z') }
};
const pod = {
  podReference: 'POD-1',
  deliveryDetails: { completedAt: new Date('2026-11-02T18:00:00Z'), receivedBy: { name: 'Rudo' } },
  cargo: { condition: 'damaged', conditionNotes: 'Two cartons crushed' },
  photos: [{ type: 'damage', url: '/uploads/pod/d1.jpg' }],
  signatures: { receiver: { image: '/uploads/signatures/r.png' } },
  verification: { gpsVerified: true }
};

function claim(overrides = {}) {
  return {
    _id: 'claim-1',
    claimReference: 'CLM-1',
    booking: 'booking-1',
    status: 'approved_for_submission',
    policy: { providerId: 'provider-1', policyNumber: 'POL-1', coverageType: 'standard', excess: 25 },
    claimant: { user: 'shipper-1', name: 'Sam Shipper', email: 'sam@example.com', phone: '+263771', role: 'shipper' },
    respondent: { user: 'transporter-1', name: 'Tina Transporter', phone: '+263772', role: 'transporter' },
    incident: { type: 'theft', description: 'Two laptops missing', dateOccurred: new Date('2026-11-02T12:00:00Z'), policeReportNumber: 'RRB-55', reportedToPolice: true },
    cargo: { description: 'Laptops', declaredValue: 10000, claimedValue: 2400, itemsAffected: [{ name: 'Laptop', quantity: 2, unitValue: 1200, totalValue: 2400 }] },
    documents: [
      { type: 'photo_damage', name: 'crate.jpg', url: '/api/v1/uploads/claims/u-crate.jpg', storageKey: 'claims/u-crate.jpg', storageProvider: 's3' },
      { type: 'police_report', name: 'report.pdf', url: '/api/v1/uploads/claims/u-report.pdf', storageProvider: 'local' }
    ],
    communication: [
      { from: 'respondent', message: 'Seal was intact at the Kwekwe stop', sentAt: new Date() },
      { from: 'platform', message: 'Thanks' }
    ],
    timeline: { reportedWithin24Hours: true, submittedAt: new Date('2026-11-02T13:00:00Z') },
    sla: {},
    review: { notes: 'Evidence consistent' },
    ...overrides
  };
}

function mockSources() {
  Booking.findById.mockResolvedValue(booking);
  InsurancePolicy.findOne.mockResolvedValue(policy);
  InsuranceProvider.findById.mockResolvedValue(provider);
  Shipment.findOne.mockResolvedValue(shipment);
  podService.getPODByBooking.mockResolvedValue(pod);
  storageService.getSignedDownloadUrl.mockResolvedValue({ url: 'https://s3.example/crate.jpg?sig=1', provider: 's3', expiresIn: 604800 });
}

describe('insurerClaimService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('assembles claim form, policy, evidence, POD, GPS trail, police report and driver statement', () => {
    const claimPackage = insurerClaimService.assemblePackage(claim(), { booking, policy, provider, shipment, pod });

    expect(claimPackage.claim).toEqual(expect.objectContaining({
      reference: 'CLM-1',
      incident: expect.objectContaining({ type: 'theft', reportedWithin24Hours: true }),
      cargo: expect.objectContaining({ claimedValue: 2400, declaredValue: 10000 })
    }));
    expect(claimPackage.policy).toEqual(expect.objectContaining({
      policyNumber: 'POL-1', providerCode: 'ZIMNAT', coverageAmount: 8500, excess: 25
    }));
    expect(claimPackage.booking.route.pickup.coordinates).toEqual({ lat: -17.83, lng: 31.05 });
    expect(claimPackage.evidence.photos).toHaveLength(1);
    expect(claimPackage.policeReport).toEqual(expect.objectContaining({ applicable: true, reportNumber: 'RRB-55' }));
    expect(claimPackage.policeReport.documents).toHaveLength(1);
    expect(claimPackage.proofOfDelivery).toEqual(expect.objectContaining({ podReference: 'POD-1', cargoCondition: 'damaged', receiverSigned: true }));
    // The [0, 0] placeholder point is dropped from the GPS trail
    expect(claimPackage.trip.gpsTrack.totalPoints).toBe(2);
    expect(claimPackage.trip.gpsTrack.last).toEqual(expect.objectContaining({ lat: -20.15, lng: 28.58, event: 'delivered' }));
    expect(claimPackage.driverStatement.messages).toEqual([expect.objectContaining({ message: 'Seal was intact at the Kwekwe stop' })]);
    expect(claimPackage.checklist).toEqual({
      claimForm: true, photos: true, proofOfDelivery: true, gpsTrack: true, policeReport: true, driverStatement: true
    });
  });

  test('flags missing evidence and samples long GPS trails', () => {
    const longTrip = {
      ...shipment,
      tracking: Array.from({ length: 1000 }, (_, index) => ({ location: { coordinates: [30 + index / 1000, -18] }, timestamp: new Date(index) }))
    };
    const claimPackage = insurerClaimService.assemblePackage(
      claim({ documents: [], communication: [], incident: { type: 'damage', description: 'Dented', dateOccurred: new Date() } }),
      { booking, policy, provider, shipment: longTrip, pod: null }
    );

    expect(claimPackage.trip.gpsTrack.totalPoints).toBe(1000);
    expect(claimPackage.trip.gpsTrack.points).toHaveLength(200);
    expect(claimPackage.trip.gpsTrack.points[199]).toEqual(expect.objectContaining({ lng: 30.999 }));
    expect(claimPackage.checklist).toEqual(expect.objectContaining({
      photos: false, proofOfDelivery: false, policeReport: 'not_applicable', driverStatement: false
    }));
  });

  test('emails the package with JSON and PDF attachments and records the delivery', async () => {
    mockSources();
    notificationService.sendEmail.mockResolvedValue({ success: true, messageId: 'msg-1' });
    const target = claim();

    const submission = await insurerClaimService.submitToInsurer(target, { actorId: 'admin-1' });

    expect(submission).toEqual(expect.objectContaining({ method: 'email', status: 'sent', messageId: 'msg-1', recipient: 'claims@zimnat.co.zw' }));
    const email = notificationService.sendEmail.mock.calls[0][0];
    expect(email.to).toBe('claims@zimnat.co.zw, ops@zimnat.co.zw');
    expect(email.subject).toContain('CLM-1');
    expect(email.html).toContain('https://s3.example/crate.jpg?sig=1');
    expect(email.attachments.map(item => item.filename)).toEqual(['CLM-1-claim.json', 'CLM-1-summary.pdf']);
    expect(JSON.parse(email.attachments[0].content).claim.reference).toBe('CLM-1');
    expect(email.attachments[1].content.toString('utf8', 0, 8)).toBe('%PDF-1.4');

    expect(target.insurer.submissions).toHaveLength(1);
    expect(target.insurer).toEqual(expect.objectContaining({ providerCode: 'ZIMNAT', lastSubmissionStatus: 'sent' }));
    expect(target.insurer.package.evidence.documents[0]).toEqual(expect.objectContaining({ access: 'signed_link' }));
    expect(target.insurer.package.evidence.documents[1]).toEqual(expect.objectContaining({ access: 'palmtrent_request' }));
    // Product claimProcessingDays (3) sets the insurer decision target
    expect(target.sla.insurerDecisionDue.getTime() - target.insurer.submittedAt.getTime()).toBe(3 * 24 * 60 * 60 * 1000);
  });

  test('records a failed delivery when the insurer has no claims email', async () => {
    mockSources();
    InsuranceProvider.findById.mockResolvedValue({ ...provider, contactInfo: {}, claimsSubmission: {} });
    const target = claim();

    const submission = await insurerClaimService.submitToInsurer(target, { actorId: 'admin-1' });

    expect(submission.status).toBe('failed');
    expect(notificationService.sendEmail).not.toHaveBeenCalled();
    expect(target.insurer.lastSubmissionStatus).toBe('failed');
    expect(target.insurer.submittedAt).toBeUndefined();
  });

  test('falls back to email while the insurer API integration is not implemented', async () => {
    mockSources();
    InsuranceProvider.findById.mockResolvedValue({
      ...provider,
      claimsSubmission: { method: 'api', apiEndpoint: 'https://api.zimnat.example/claims' }
    });
    notificationService.sendEmail.mockResolvedValue({ success: true, messageId: 'msg-2' });

    const submission = await insurerClaimService.submitToInsurer(claim(), { actorId: 'admin-1' });

    expect(submission).toEqual(expect.objectContaining({ method: 'email', status: 'sent' }));
    expect(submission.fallbackFrom).toContain('api');
  });
});
