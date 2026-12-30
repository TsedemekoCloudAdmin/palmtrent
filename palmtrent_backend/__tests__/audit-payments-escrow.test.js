jest.mock('../models/Escrow', () => {
  const Escrow = jest.fn();
  Escrow.findById = jest.fn();
  Escrow.findOne = jest.fn();
  Escrow.find = jest.fn();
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

jest.mock('../services/flowControlService', () => ({
  releaseCorporateCredit: jest.fn()
}));

const Escrow = require('../models/Escrow');
const { releaseCorporateCredit } = require('../services/flowControlService');
const Booking = require('../models/Booking');
const monetizationService = require('../services/monetizationService');
const escrowService = require('../services/escrowService');

// Every findById returns a fresh copy of the stored escrow; save() writes it back.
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

function escrow(overrides = {}) {
  return {
    _id: 'escrow-1',
    escrowReference: 'ESC-1',
    booking: 'booking-1',
    amount: 100,
    platformFee: 12,
    transporterPayout: 80,
    currency: 'USD',
    status: 'disputed',
    paymentMethod: 'digital',
    transporter: 'transporter-1',
    shipper: 'shipper-1',
    releaseConditions: { deliveryConfirmed: false, gracePeriodExpired: false, noActiveDispute: false },
    dispute: { status: 'pending' },
    ...overrides
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  Booking.findByIdAndUpdate.mockResolvedValue({});
  monetizationService.recordLedgerEntryOnce.mockResolvedValue({});
  monetizationService.createPayoutOnce.mockImplementation(async (match, data) => ({ _id: 'payout-1', ...data }));
});

describe('escrow partial refunds', () => {
  test('leave the insurer share alone and never pay the transporter more than their share', async () => {
    // 100 = platform 12 + transporter 80 + insurance 8
    const store = escrowStore(escrow());

    await escrowService.processPartialRefund('escrow-1', 30, 'split');

    expect(store.current.refund.amount).toBe(30);
    expect(store.current.transporterPayout).toBe(50);
    expect(store.current.platformFee).toBe(12);
  });

  test('a refund larger than the transporter share comes out of the platform fee, not on top of it', async () => {
    const store = escrowStore(escrow());

    await escrowService.processPartialRefund('escrow-1', 90, 'split');

    expect(store.current.transporterPayout).toBe(0);
    expect(store.current.platformFee).toBe(2);
    const parts = store.current.refund.amount + store.current.transporterPayout + store.current.platformFee;
    expect(parts).toBeLessThanOrEqual(100);
  });

  test('cannot partially refund money that was already released', async () => {
    escrowStore(escrow({ status: 'released' }));

    await expect(escrowService.processPartialRefund('escrow-1', 10, 'late'))
      .rejects.toThrow('released');
    expect(monetizationService.recordLedgerEntryOnce).not.toHaveBeenCalled();
  });
});

describe('escrow full refunds', () => {
  test('refuse to refund an escrow already released to the transporter', async () => {
    const store = escrowStore(escrow({ status: 'released' }));

    await expect(escrowService.processRefund('escrow-1', 100, 'cancel'))
      .rejects.toThrow('released');
    expect(store.current.status).toBe('released');
    expect(Booking.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('a repeated refund request returns the refunded escrow without refunding again', async () => {
    escrowStore(escrow({ status: 'refunded', refund: { amount: 100 } }));

    const result = await escrowService.processRefund('escrow-1', 100, 'again');

    expect(result.status).toBe('refunded');
    expect(Booking.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(monetizationService.recordLedgerEntryOnce).not.toHaveBeenCalled();
  });

  test('cancel-before-match refuses an escrow that is pending release', async () => {
    Escrow.findOne.mockResolvedValue(escrow({ status: 'pending_release', transporter: undefined }));

    await expect(escrowService.cancelBeforeMatch('booking-1')).rejects.toThrow('pending_release');
  });
});

describe('corporate credit on escrow refunds', () => {
  test('a dispute refund of a corporate booking releases its reserved credit once', async () => {
    escrowStore(escrow());
    Booking.findById.mockResolvedValue({
      _id: 'booking-1', status: 'in_transit', corporateAccount: 'corp-1',
      payment: { method: 'corporate' }, totalAmount: 100
    });

    await escrowService.resolveDispute('escrow-1', 'Goods lost', 'shipper');

    expect(releaseCorporateCredit).toHaveBeenCalledTimes(1);
    expect(releaseCorporateCredit).toHaveBeenCalledWith('corp-1', 100);
  });

  test('is not released again when booking cancellation already released it', async () => {
    escrowStore(escrow({ status: 'held' }));
    Booking.findById.mockResolvedValue({
      _id: 'booking-1', status: 'cancelled', corporateAccount: 'corp-1',
      payment: { method: 'corporate' }, totalAmount: 100
    });

    await escrowService.processRefund('escrow-1', 100, 'Booking cancelled');

    expect(releaseCorporateCredit).not.toHaveBeenCalled();
  });

  test('non-corporate refunds leave corporate credit alone', async () => {
    escrowStore(escrow({ status: 'held' }));
    Booking.findById.mockResolvedValue({ _id: 'booking-1', status: 'finding_transporter', payment: { method: 'ecocash' } });

    await escrowService.processRefund('escrow-1', 100, 'cancel');

    expect(releaseCorporateCredit).not.toHaveBeenCalled();
  });
});

describe('late cancellation (after a transporter was matched)', () => {
  test('records the refund in the ledger, keeps the shares within the amount and settles the escrow', async () => {
    const initial = escrow({ status: 'held', platformFee: 10, transporterPayout: 90 });
    const store = escrowStore(initial);
    Escrow.findOne.mockResolvedValue(JSON.parse(JSON.stringify(initial)));

    const result = await escrowService.cancelAfterMatch('booking-1', 20);

    expect(store.current.refund.amount).toBe(80);
    expect(store.current.transporterPayout).toBe(10);
    expect(store.current.platformFee).toBe(10);
    expect(result.status).toBe('released');
    expect(monetizationService.recordLedgerEntryOnce).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'refund' }),
      expect.objectContaining({ amount: 80, user: 'shipper-1' })
    );
    expect(monetizationService.createPayoutOnce).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amount: 10 })
    );
  });
});

describe('late cancellation split set by admin', () => {
  test('the fee is shared between transporter and platform; nothing is kept for cover', async () => {
    const initial = escrow({ status: 'held', platformFee: 10, transporterPayout: 85 });
    const store = escrowStore(initial);
    Escrow.findOne.mockResolvedValue(JSON.parse(JSON.stringify(initial)));

    await escrowService.cancelAfterMatch('booking-1', 20, 0.25);

    // 20% of 100 kept: 5 to the transporter, 15 to Palmtrent, 80 back to the shipper
    expect(store.current.refund.amount).toBe(80);
    expect(store.current.transporterPayout).toBe(5);
    expect(store.current.platformFee).toBe(15);
    expect(monetizationService.createPayoutOnce).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amount: 5 })
    );
  });

  test('with no transporter on the escrow the whole fee stays with the platform', async () => {
    const initial = escrow({ status: 'held', platformFee: 10, transporterPayout: 90, transporter: null });
    const store = escrowStore(initial);
    Escrow.findOne.mockResolvedValue(JSON.parse(JSON.stringify(initial)));

    await escrowService.cancelAfterMatch('booking-1', 20, 0.5);

    expect(store.current.transporterPayout).toBe(0);
    expect(store.current.platformFee).toBe(20);
  });
});

describe('escrow release', () => {
  test('is refused when no transporter is assigned, instead of marking money released with no payout', async () => {
    const store = escrowStore(escrow({ status: 'pending_release', transporter: undefined }));

    await expect(escrowService.releaseFunds('escrow-1')).rejects.toThrow('no transporter');
    expect(store.current.status).toBe('pending_release');
  });

  test('does not pay out a cash-on-delivery job the transporter already collected', async () => {
    const store = escrowStore(escrow({ status: 'pending_release', paymentMethod: 'cash_on_delivery' }));

    await escrowService.releaseFunds('escrow-1');

    expect(store.current.status).toBe('released');
    expect(monetizationService.createPayoutOnce).not.toHaveBeenCalled();
  });

  test('pays out a digitally paid job once released', async () => {
    escrowStore(escrow({ status: 'pending_release' }));

    await escrowService.releaseFunds('escrow-1');

    expect(monetizationService.createPayoutOnce).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: 'transporter-1' }),
      expect.objectContaining({ amount: 80 })
    );
  });
});
