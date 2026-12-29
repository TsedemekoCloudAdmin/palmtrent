jest.mock('../models/InsuranceClaim', () => {
  const InsuranceClaim = jest.fn();
  InsuranceClaim.findOne = jest.fn();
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
  notify: jest.fn()
}));

jest.mock('../services/uploadFinalizationService', () => ({
  finalizeUploadedFiles: jest.fn().mockResolvedValue([])
}));

const InsuranceClaim = require('../models/InsuranceClaim');
const Booking = require('../models/Booking');
const escrowService = require('../services/escrowService');
const notificationService = require('../services/notificationService');
const { createDispute } = require('../controllers/claimsController');

function queryResult(value) {
  const query = {
    populate: jest.fn(() => query),
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject)
  };
  return query;
}

function response() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn()
  };
}

function bookingWithStatus(status) {
  return {
    _id: 'booking-1',
    bookingReference: 'BK-1',
    status,
    user: { _id: 'shipper-1', fullName: 'Sam Shipper' },
    shipper: { _id: 'shipper-1', fullName: 'Sam Shipper' },
    transporter: { _id: 'transporter-1', fullName: 'Tina Transporter' },
    save: jest.fn().mockResolvedValue()
  };
}

function disputeRequest(userId) {
  return {
    user: { id: userId, fullName: 'Filer', email: 'filer@example.com' },
    body: {
      bookingId: 'booking-1',
      category: 'cargo_damage',
      description: 'Cargo arrived damaged'
    },
    files: []
  };
}

describe('claimsController createDispute booking status handling', () => {
  let savedClaim;

  beforeEach(() => {
    jest.clearAllMocks();
    InsuranceClaim.findOne.mockResolvedValue(null);
    InsuranceClaim.mockImplementation(data => {
      savedClaim = {
        ...data,
        _id: 'claim-1',
        claimReference: 'CLM-1',
        setSLADeadlines: jest.fn(),
        save: jest.fn().mockResolvedValue()
      };
      return savedClaim;
    });
    escrowService.raiseDispute.mockResolvedValue({ _id: 'escrow-1', escrowReference: 'ESC-1' });
    notificationService.notify.mockResolvedValue({});
  });

  test('accepts a dispute on a completed booking without changing its status', async () => {
    const booking = bookingWithStatus('completed');
    Booking.findById.mockReturnValue(queryResult(booking));
    const res = response();

    await createDispute(disputeRequest('shipper-1'), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(savedClaim.save).toHaveBeenCalled();
    expect(booking.status).toBe('completed');
    expect(booking.save).not.toHaveBeenCalled();
  });

  test('moves a delivered booking to disputed', async () => {
    const booking = bookingWithStatus('delivered');
    Booking.findById.mockReturnValue(queryResult(booking));
    const res = response();

    await createDispute(disputeRequest('shipper-1'), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(booking.status).toBe('disputed');
    expect(booking.save).toHaveBeenCalled();
  });

  test('rejects an undisputable booking before holding escrow or saving a claim', async () => {
    const booking = bookingWithStatus('cancelled');
    Booking.findById.mockReturnValue(queryResult(booking));
    const res = response();

    await createDispute(disputeRequest('shipper-1'), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(InsuranceClaim).not.toHaveBeenCalled();
    expect(escrowService.raiseDispute).not.toHaveBeenCalled();
    expect(booking.save).not.toHaveBeenCalled();
  });

  test('lets the transporter file against the shipper and notifies the shipper', async () => {
    const booking = bookingWithStatus('in_transit');
    Booking.findById.mockReturnValue(queryResult(booking));
    const res = response();

    await createDispute(disputeRequest('transporter-1'), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(savedClaim.claimant.role).toBe('transporter');
    expect(savedClaim.respondent).toEqual(expect.objectContaining({ user: 'shipper-1', role: 'shipper' }));
    expect(notificationService.notify).toHaveBeenCalledTimes(1);
    expect(notificationService.notify).toHaveBeenCalledWith(
      'shipper-1',
      'claim_update',
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ claimId: 'claim-1' })
    );
  });

  test('a notification failure does not fail the request', async () => {
    Booking.findById.mockReturnValue(queryResult(bookingWithStatus('delivered')));
    notificationService.notify.mockRejectedValue(new Error('push down'));
    const res = response();
    jest.spyOn(console, 'error').mockImplementation(() => {});

    await createDispute(disputeRequest('shipper-1'), res);

    expect(res.status).toHaveBeenCalledWith(201);
    console.error.mockRestore();
  });
});
