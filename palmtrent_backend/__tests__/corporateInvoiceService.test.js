jest.mock('../models/Booking', () => ({
  find: jest.fn(),
  updateMany: jest.fn()
}));

jest.mock('../models/Invoice', () => ({
  distinct: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn()
}));

jest.mock('../models/CorporateAccount', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  updateOne: jest.fn()
}));

jest.mock('../services/notificationService', () => ({
  notify: jest.fn(),
  sendEmail: jest.fn(),
  notifyRole: jest.fn()
}));

jest.mock('../services/auditService', () => ({
  recordAudit: jest.fn()
}));

const Booking = require('../models/Booking');
const Invoice = require('../models/Invoice');
const CorporateAccount = require('../models/CorporateAccount');
const notificationService = require('../services/notificationService');
const service = require('../services/corporateInvoiceService');

const DAY_MS = 24 * 60 * 60 * 1000;
// 1 January 2027, 03:00 local: the run that bills December 2026.
const RUN_AT = new Date(2027, 0, 1, 3, 0, 0);

function makeAccount(overrides = {}) {
  return {
    _id: 'aaaaaaaaaaaaaaaaaacorp01',
    companyName: 'ABC Manufacturing Ltd',
    status: 'active',
    paymentTerms: 'net_30',
    user: 'owner-1',
    billingContact: { email: 'finance@abc.co.zw' },
    settings: {
      allowedUsers: [
        { user: 'owner-1', role: 'admin' },
        { user: 'finance-2', role: 'admin' },
        { user: 'viewer-3', role: 'viewer' }
      ]
    },
    invoicing: {},
    billingHold: { active: false },
    ...overrides
  };
}

function makeBooking(id, amount, overrides = {}) {
  return {
    _id: id,
    bookingReference: `PT-2026-${id}`,
    status: 'completed',
    totalAmount: amount,
    payment: { method: 'corporate' },
    route: { pickup: { city: 'Harare' }, delivery: { city: 'Bulawayo' } },
    createdAt: new Date(2026, 11, 3),
    updatedAt: new Date(2026, 11, 5),
    ...overrides
  };
}

function mockBookingFind(bookings) {
  const sort = jest.fn().mockResolvedValue(bookings);
  Booking.find.mockReturnValue({ sort });
  return sort;
}

function makeInvoice(overrides = {}) {
  return {
    _id: 'inv-1',
    invoiceNumber: 'INV-202612-CORP01',
    corporateAccount: 'aaaaaaaaaaaaaaaaaacorp01',
    status: 'sent',
    subtotal: 1000,
    taxAmount: 0,
    lateFee: 0,
    lateFeeMonths: 0,
    total: 1000,
    currency: 'USD',
    issuedAt: new Date(2027, 0, 1),
    dueDate: new Date(2027, 0, 31),
    reminders: [{ kind: 'issued', sentAt: new Date(2027, 0, 1) }],
    save: jest.fn().mockResolvedValue(),
    ...overrides
  };
}

describe('corporateInvoiceService month-end consolidation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Invoice.distinct.mockResolvedValue([]);
    Invoice.findOne.mockResolvedValue(null);
    Invoice.create.mockImplementation(async (data) => ({ _id: 'new-invoice', ...data }));
    Booking.updateMany.mockResolvedValue({});
    notificationService.notify.mockResolvedValue({});
    notificationService.sendEmail.mockResolvedValue({ success: true });
  });

  test('billing period is the previous calendar month', () => {
    const period = service.getBillingPeriod(RUN_AT);
    expect(period.key).toBe('2026-12');
    expect(period.start).toEqual(new Date(2026, 11, 1));
    expect(period.cutoff).toEqual(new Date(2027, 0, 1));
    expect(period.end.getTime()).toBe(new Date(2027, 0, 1).getTime() - 1);
  });

  test('consolidates delivered corporate-credit bookings into one invoice with terms-based due date', async () => {
    const account = makeAccount({ invoicing: { taxRate: 0.15 } });
    mockBookingFind([
      makeBooking('b1', 420),
      makeBooking('b2', 350.5, { status: 'delivered' }),
      makeBooking('b3', 280, { totalAmount: 0, pricing: { totals: { total: 280 } } })
    ]);
    Invoice.distinct.mockResolvedValue(['already-billed']);

    const result = await service.invoiceAccount(account, { now: RUN_AT });

    expect(result.status).toBe('created');
    const query = Booking.find.mock.calls[0][0];
    expect(query).toEqual(expect.objectContaining({
      corporateAccount: account._id,
      status: { $in: ['delivered', 'completed'] },
      'payment.method': 'corporate',
      corporateInvoice: { $exists: false },
      updatedAt: { $lt: new Date(2027, 0, 1) },
      _id: { $nin: ['already-billed'] }
    }));

    const created = Invoice.create.mock.calls[0][0];
    expect(created.items).toHaveLength(3);
    expect(created.items.map(item => item.booking)).toEqual(['b1', 'b2', 'b3']);
    expect(created.items[0]).toEqual(expect.objectContaining({
      bookingReference: 'PT-2026-b1',
      description: 'Harare to Bulawayo',
      amount: 420
    }));
    expect(created.subtotal).toBe(1050.5);
    expect(created.taxAmount).toBe(157.58);
    expect(created.total).toBe(1208.08);
    expect(created.creditAmount).toBe(1050.5);
    expect(created.source).toBe('month_end');
    expect(created.periodKey).toBe('2026-12');
    expect(created.invoiceNumber).toBe('INV-202612-CORP01');
    expect(created.status).toBe('sent');
    expect(created.issuedAt).toEqual(RUN_AT);
    expect(created.dueDate).toEqual(new Date(RUN_AT.getTime() + 30 * DAY_MS));
    expect(created.earlyPayment).toEqual({ rate: 0.02, deadline: new Date(RUN_AT.getTime() + 10 * DAY_MS) });

    expect(Booking.updateMany).toHaveBeenCalledWith(
      { _id: { $in: ['b1', 'b2', 'b3'] } },
      { $set: { corporateInvoice: 'new-invoice', corporateInvoicedAt: RUN_AT } },
      { strict: false }
    );
  });

  test('delivers the issued invoice to the owner, corporate admins and the billing contact', async () => {
    mockBookingFind([makeBooking('b1', 500)]);

    await service.invoiceAccount(makeAccount(), { now: RUN_AT });

    const notified = notificationService.notify.mock.calls.map(call => call[0]);
    expect(notified).toEqual(['owner-1', 'finance-2']);
    expect(notificationService.notify.mock.calls[0][1]).toBe('corporate_invoice');
    expect(notificationService.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'finance@abc.co.zw',
      html: expect.stringContaining('INV-202612-CORP01')
    }));
  });

  test('due date follows the account payment terms', async () => {
    mockBookingFind([makeBooking('b1', 100)]);
    await service.invoiceAccount(makeAccount({ paymentTerms: 'net_60' }), { now: RUN_AT });
    expect(Invoice.create.mock.calls[0][0].dueDate).toEqual(new Date(RUN_AT.getTime() + 60 * DAY_MS));
    expect(service.getPaymentTermDays('immediate')).toBe(0);
  });

  test('creates nothing when there is nothing to bill', async () => {
    mockBookingFind([]);
    const result = await service.invoiceAccount(makeAccount(), { now: RUN_AT });
    expect(result.status).toBe('empty');
    expect(Invoice.create).not.toHaveBeenCalled();
  });

  test('a second run in the same month finds the existing invoice and creates nothing', async () => {
    const existing = { _id: 'inv-existing', invoiceNumber: 'INV-202612-CORP01', items: [{ booking: 'b1' }] };
    Invoice.findOne.mockResolvedValue(existing);

    const result = await service.invoiceAccount(makeAccount(), { now: new Date(2027, 0, 9) });

    expect(result).toEqual({ status: 'exists', invoice: existing });
    expect(Invoice.findOne).toHaveBeenCalledWith({
      corporateAccount: 'aaaaaaaaaaaaaaaaaacorp01',
      source: 'month_end',
      periodKey: '2026-12'
    });
    expect(Booking.find).not.toHaveBeenCalled();
    expect(Invoice.create).not.toHaveBeenCalled();
    expect(notificationService.notify).not.toHaveBeenCalled();
    // Re-stamps the bookings in case the first run stopped before doing so.
    expect(Booking.updateMany).toHaveBeenCalledWith(
      { _id: { $in: ['b1'] } },
      expect.any(Object),
      { strict: false }
    );
  });

  test('an overlapping run that loses the unique-index race reports exists', async () => {
    mockBookingFind([makeBooking('b1', 100)]);
    Invoice.create.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));

    const result = await service.invoiceAccount(makeAccount(), { now: RUN_AT });

    expect(result.status).toBe('exists');
    expect(notificationService.notify).not.toHaveBeenCalled();
  });

  test('runMonthEndInvoicing is idempotent across repeated runs', async () => {
    const account = makeAccount();
    CorporateAccount.find.mockResolvedValue([account, makeAccount({ _id: 'off', invoicing: { enabled: false } })]);
    mockBookingFind([makeBooking('b1', 250)]);
    let stored = null;
    Invoice.findOne.mockImplementation(async () => stored);
    Invoice.create.mockImplementation(async (data) => {
      stored = { _id: 'inv-1', ...data };
      return stored;
    });

    const first = await service.runMonthEndInvoicing(RUN_AT);
    const second = await service.runMonthEndInvoicing(new Date(2027, 0, 2));

    expect(CorporateAccount.find).toHaveBeenCalledWith({ status: { $in: ['active', 'suspended'] } });
    expect(first).toEqual(expect.objectContaining({ period: '2026-12', created: 1, existing: 0 }));
    expect(first.results.find(row => row.corporateAccount === 'off').status).toBe('disabled');
    expect(second).toEqual(expect.objectContaining({ period: '2026-12', created: 0, existing: 1 }));
    expect(Invoice.create).toHaveBeenCalledTimes(1);
  });
});

describe('corporateInvoiceService reminders and overdue enforcement', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    CorporateAccount.updateOne.mockResolvedValue({});
    notificationService.notify.mockResolvedValue({});
    notificationService.sendEmail.mockResolvedValue({ success: true });
    notificationService.notifyRole.mockResolvedValue([]);
  });

  test('sends a reminder before the due date once', async () => {
    const invoice = makeInvoice();
    const account = makeAccount();
    const now = new Date(2027, 0, 27);

    const first = await service.applyDunning(invoice, account, now);
    const second = await service.applyDunning(invoice, account, new Date(2027, 0, 28));

    expect(first.steps).toEqual(['pre_due']);
    expect(second.steps).toEqual([]);
    expect(invoice.status).toBe('sent');
    expect(notificationService.notify).toHaveBeenCalledTimes(2); // owner + finance admin, once
    expect(notificationService.notify.mock.calls[0][2]).toContain('due soon');
  });

  test('past the restriction threshold: overdue, late fee, booking hold, notified once', async () => {
    const invoice = makeInvoice();
    const account = makeAccount();
    const now = new Date(2027, 1, 6); // 6 days after the 31 Jan due date

    const result = await service.applyDunning(invoice, account, now);

    expect(result.steps).toEqual(['due', 'restricted', 'late_fee']);
    expect(invoice.status).toBe('overdue');
    expect(invoice.lateFee).toBe(20);
    expect(invoice.total).toBe(1020);
    expect(invoice.save).toHaveBeenCalled();
    expect(CorporateAccount.updateOne).toHaveBeenCalledWith(
      { _id: account._id },
      { $set: expect.objectContaining({ 'billingHold.active': true, 'billingHold.invoice': 'inv-1' }) }
    );
    expect(CorporateAccount.updateOne).not.toHaveBeenCalledWith(
      expect.anything(),
      { $set: expect.objectContaining({ status: 'suspended' }) }
    );
    // One message per recipient, for the most severe step only.
    expect(notificationService.notify).toHaveBeenCalledTimes(2);
    expect(notificationService.notify.mock.calls[0][2]).toBe('New bookings paused');

    notificationService.notify.mockClear();
    const again = await service.applyDunning(invoice, account, new Date(2027, 1, 7));
    expect(again.steps).toEqual([]);
    expect(notificationService.notify).not.toHaveBeenCalled();
    expect(invoice.lateFee).toBe(20);
  });

  test('a late run past the suspension threshold suspends the account', async () => {
    const invoice = makeInvoice();
    const account = makeAccount();

    const result = await service.applyDunning(invoice, account, new Date(2027, 1, 16)); // 16 days overdue

    expect(result.steps).toEqual(expect.arrayContaining(['restricted', 'suspended']));
    expect(CorporateAccount.updateOne).toHaveBeenCalledWith(
      { _id: account._id, status: 'active' },
      { $set: { status: 'suspended', 'billingHold.suspendedForNonPayment': true } }
    );
    expect(notificationService.notify).toHaveBeenCalledTimes(2);
    expect(notificationService.notify.mock.calls[0][2]).toBe('Corporate account suspended');
    expect(notificationService.notifyRole).not.toHaveBeenCalled();
  });

  test('late fee accrues per month and legal review is flagged to Palmtrent admins', async () => {
    const invoice = makeInvoice();
    const result = await service.applyDunning(invoice, makeAccount(), new Date(2027, 2, 5)); // 33 days overdue

    expect(result.steps).toContain('legal_review');
    expect(invoice.lateFeeMonths).toBe(2);
    expect(invoice.lateFee).toBe(40);
    expect(notificationService.notifyRole).toHaveBeenCalledWith(
      'admin', 'corporate_invoice', expect.stringContaining('legal'), expect.any(String), expect.any(Object)
    );
  });

  test('thresholds and rates come from the account settings when set', async () => {
    const invoice = makeInvoice();
    const account = makeAccount({ invoicing: { restrictAfterDaysOverdue: 10, lateFeeRatePerMonth: 0.05 } });

    const result = await service.applyDunning(invoice, account, new Date(2027, 1, 6));

    expect(result.steps).not.toContain('restricted');
    expect(invoice.lateFee).toBe(50);
  });

  test('early-payment discount applies inside the window and is lost after a late fee', () => {
    const invoice = makeInvoice({ total: 16500, earlyPayment: { rate: 0.02, deadline: new Date(2027, 0, 11) } });
    expect(service.getAmountDue(invoice, new Date(2027, 0, 5))).toEqual({
      amountDue: 16170, discountAmount: 330, earlyPaymentApplies: true
    });
    expect(service.getAmountDue(invoice, new Date(2027, 0, 12)).amountDue).toBe(16500);
    expect(service.getAmountDue({ ...invoice, lateFee: 10 }, new Date(2027, 0, 5)).discountAmount).toBe(0);
  });
});

describe('corporate booking restriction', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Invoice.findOne.mockResolvedValue(null);
  });

  test('a billing hold blocks new bookings', async () => {
    const result = await service.getBookingRestriction(makeAccount({ billingHold: { active: true, reason: 'Invoice X is overdue.' } }));
    expect(result).toEqual({ restricted: true, reason: 'Invoice X is overdue.' });
  });

  test('an invoice overdue past the threshold blocks bookings before the job has run', async () => {
    Invoice.findOne.mockResolvedValue({ invoiceNumber: 'INV-202612-CORP01' });
    const now = new Date(2027, 1, 10);

    const result = await service.getBookingRestriction(makeAccount(), now);

    expect(result.restricted).toBe(true);
    expect(result.reason).toContain('INV-202612-CORP01');
    expect(Invoice.findOne).toHaveBeenCalledWith({
      corporateAccount: 'aaaaaaaaaaaaaaaaaacorp01',
      status: { $in: ['sent', 'overdue'] },
      dueDate: { $lte: new Date(now.getTime() - 5 * DAY_MS) }
    });
  });

  test('assertCorporateCanBook rejects a restricted account', async () => {
    const { assertCorporateCanBook } = require('../services/flowControlService');
    CorporateAccount.findOne.mockResolvedValue(makeAccount({ creditLimit: 5000, currentBalance: 0 }));
    Invoice.findOne.mockResolvedValue({ invoiceNumber: 'INV-202612-CORP01' });

    await expect(assertCorporateCanBook({ _id: 'owner-1', userType: 'corporate' }, 100))
      .rejects.toThrow('Invoice INV-202612-CORP01 is overdue');
  });

  test('assertCorporateCanBook explains a non-payment suspension', async () => {
    const { assertCorporateCanBook } = require('../services/flowControlService');
    CorporateAccount.findOne.mockResolvedValue(makeAccount({
      status: 'suspended',
      billingHold: { active: true, suspendedForNonPayment: true }
    }));

    await expect(assertCorporateCanBook({ _id: 'owner-1', userType: 'corporate' }, 100))
      .rejects.toThrow('suspended for an unpaid invoice');
  });

  test('assertCorporateCanBook allows an account in good standing', async () => {
    const { assertCorporateCanBook } = require('../services/flowControlService');
    const account = makeAccount({ creditLimit: 5000, currentBalance: 0 });
    CorporateAccount.findOne.mockResolvedValue(account);

    await expect(assertCorporateCanBook({ _id: 'owner-1', userType: 'corporate' }, 100)).resolves.toBe(account);
  });

  test('settling the last overdue invoice lifts the hold and a non-payment suspension', async () => {
    CorporateAccount.findById.mockResolvedValue(makeAccount({
      status: 'suspended',
      billingHold: { active: true, suspendedForNonPayment: true }
    }));
    CorporateAccount.updateOne.mockResolvedValue({});

    const result = await service.refreshBillingHold('aaaaaaaaaaaaaaaaaacorp01');

    expect(result).toEqual({ cleared: true, reactivated: true });
    expect(CorporateAccount.updateOne).toHaveBeenCalledWith(
      { _id: 'aaaaaaaaaaaaaaaaaacorp01' },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'active', 'billingHold.active': false }) })
    );
  });
});
