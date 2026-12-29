jest.mock('../models/Escrow', () => {
  const Escrow = jest.fn();
  Escrow.findById = jest.fn();
  Escrow.findOne = jest.fn();
  return Escrow;
});

jest.mock('../models/Payment', () => ({
  findById: jest.fn()
}));

jest.mock('../models/Booking', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn()
}));

jest.mock('../services/monetizationService', () => ({
  calculateShipmentFees: jest.fn(),
  recordLedgerEntryOnce: jest.fn(),
  createPayoutOnce: jest.fn()
}));

const Escrow = require('../models/Escrow');
const Booking = require('../models/Booking');
const monetizationService = require('../services/monetizationService');
const escrowService = require('../services/escrowService');

// Simulates the escrow collection: every findById returns a fresh copy of the
// stored document and save() writes it back, so unsaved changes are lost.
function escrowStore(initial) {
  const store = { current: JSON.parse(JSON.stringify(initial)) };
  const load = () => {
    const doc = JSON.parse(JSON.stringify(store.current));
    doc.canRelease = () => false;
    doc.save = jest.fn(async function save() {
      const { canRelease, save: ignored, ...data } = this;
      store.current = JSON.parse(JSON.stringify(data));
    });
    return doc;
  };
  Escrow.findById.mockImplementation(() => {
    const query = {
      populate: jest.fn(() => query),
      then: (resolve, reject) => Promise.resolve(load()).then(resolve, reject)
    };
    return query;
  });
  return store;
}

function disputedEscrow() {
  return {
    _id: 'escrow-1',
    escrowReference: 'ESC-1',
    booking: 'booking-1',
    amount: 100,
    platformFee: 10,
    transporterPayout: 90,
    currency: 'USD',
    status: 'disputed',
    transporter: 'transporter-1',
    shipper: 'shipper-1',
    releaseConditions: { deliveryConfirmed: false, gracePeriodExpired: false, noActiveDispute: false },
    dispute: { status: 'pending', reason: 'cargo_damage' }
  };
}

describe('escrowService resolveDispute', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Booking.findByIdAndUpdate.mockResolvedValue({});
    monetizationService.recordLedgerEntryOnce.mockResolvedValue({});
    monetizationService.createPayoutOnce.mockResolvedValue({ _id: 'payout-1', amount: 60, currency: 'USD' });
  });

  test('split refunds the shipper share and releases the remainder to the transporter', async () => {
    const store = escrowStore(disputedEscrow());

    const result = await escrowService.resolveDispute('escrow-1', 'Shared fault', 'split', 30);

    expect(result.status).toBe('released');
    expect(store.current.status).toBe('released');
    expect(store.current.refund.amount).toBe(30);
    expect(store.current.transporterPayout).toBe(60);
    expect(store.current.releaseConditions.noActiveDispute).toBe(true);
    expect(store.current.dispute).toEqual(expect.objectContaining({
      status: 'resolved_split',
      resolution: 'Shared fault'
    }));
    expect(monetizationService.createPayoutOnce).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: 'transporter-1' }),
      expect.objectContaining({ amount: 60, recipient: 'transporter-1' })
    );
    expect(monetizationService.recordLedgerEntryOnce).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'refund' }),
      expect.objectContaining({ amount: 30, user: 'shipper-1' })
    );
  });

  test('shipper resolution persists the dispute decision alongside the refund', async () => {
    const store = escrowStore(disputedEscrow());

    const result = await escrowService.resolveDispute('escrow-1', 'Cargo destroyed', 'shipper');

    expect(result.status).toBe('refunded');
    expect(store.current.status).toBe('refunded');
    expect(store.current.dispute).toEqual(expect.objectContaining({
      status: 'resolved_shipper',
      resolution: 'Cargo destroyed'
    }));
    expect(store.current.refund.amount).toBe(100);
    expect(monetizationService.createPayoutOnce).not.toHaveBeenCalled();
  });

  test('transporter resolution makes the escrow releasable', async () => {
    const store = escrowStore(disputedEscrow());

    await escrowService.resolveDispute('escrow-1', 'Claim unfounded', 'transporter');

    expect(store.current.status).toBe('pending_release');
    expect(store.current.releaseConditions.noActiveDispute).toBe(true);
    expect(store.current.dispute.status).toBe('resolved_transporter');
  });

  test('rejects a split without a usable percentage before moving money', async () => {
    const store = escrowStore(disputedEscrow());

    await expect(escrowService.resolveDispute('escrow-1', 'Shared', 'split', 0))
      .rejects.toThrow('splitPercentage');

    expect(store.current.status).toBe('disputed');
    expect(monetizationService.recordLedgerEntryOnce).not.toHaveBeenCalled();
  });
});
