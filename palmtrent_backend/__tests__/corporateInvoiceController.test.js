jest.mock('../models/User', () => ({}));
jest.mock('../models/Booking', () => ({}));
jest.mock('../models/CorporateReportSchedule', () => ({}));
jest.mock('../models/Invoice', () => ({
  findById: jest.fn(),
  findOne: jest.fn()
}));
jest.mock('../models/CorporateAccount', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn()
}));
jest.mock('../services/auditService', () => ({
  recordAudit: jest.fn()
}));
jest.mock('../services/uploadFinalizationService', () => ({
  finalizeUploadedFile: jest.fn()
}));
jest.mock('../services/corporateInvoiceService', () => ({
  getAmountDue: jest.fn(),
  releaseInvoiceBookings: jest.fn(),
  refreshBillingHold: jest.fn(),
  deliverInvoice: jest.fn(),
  resolveInvoicingSettings: jest.fn(),
  getPaymentTermDays: jest.fn()
}));

const Invoice = require('../models/Invoice');
const CorporateAccount = require('../models/CorporateAccount');
const corporateInvoiceService = require('../services/corporateInvoiceService');
const { updateInvoiceStatus } = require('../controllers/corporateController');

function response() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn()
  };
}

function makeInvoice(overrides = {}) {
  return {
    _id: 'inv-1',
    invoiceNumber: 'INV-202612-CORP01',
    corporateAccount: 'corp-1',
    status: 'overdue',
    total: 1000,
    creditAmount: 980,
    payments: [],
    reminders: [],
    save: jest.fn().mockResolvedValue(),
    ...overrides
  };
}

describe('corporateController invoice settlement', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    corporateInvoiceService.getAmountDue.mockReturnValue({ amountDue: 1000, discountAmount: 0, earlyPaymentApplies: false });
    corporateInvoiceService.refreshBillingHold.mockResolvedValue({ cleared: true });
  });

  test('admin payment releases the reserved credit and lifts the billing hold', async () => {
    const invoice = makeInvoice();
    Invoice.findById.mockResolvedValue(invoice);
    CorporateAccount.findById.mockResolvedValue({ _id: 'corp-1' });
    const res = response();

    await updateInvoiceStatus({
      user: { _id: 'admin-1', id: 'admin-1', userType: 'admin' },
      params: { id: 'inv-1' },
      body: { status: 'paid', paymentReference: 'BANK-123' }
    }, res);

    expect(invoice.status).toBe('paid');
    expect(invoice.amountPaid).toBe(1000);
    expect(invoice.payments[0]).toEqual(expect.objectContaining({ amount: 1000, reference: 'BANK-123', method: 'bank_transfer' }));
    expect(CorporateAccount.findByIdAndUpdate).toHaveBeenCalledWith('corp-1', { $inc: { currentBalance: -980 } });
    expect(corporateInvoiceService.refreshBillingHold).toHaveBeenCalledWith('corp-1', expect.any(Date));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('admin payment inside the early window records the discount', async () => {
    const invoice = makeInvoice({ status: 'sent', total: 16500, creditAmount: 16500 });
    Invoice.findById.mockResolvedValue(invoice);
    CorporateAccount.findById.mockResolvedValue({ _id: 'corp-1' });
    corporateInvoiceService.getAmountDue.mockReturnValue({ amountDue: 16170, discountAmount: 330, earlyPaymentApplies: true });

    await updateInvoiceStatus({
      user: { _id: 'admin-1', userType: 'admin' },
      params: { id: 'inv-1' },
      body: { status: 'paid' }
    }, response());

    expect(invoice.discountAmount).toBe(330);
    expect(invoice.amountPaid).toBe(16170);
    expect(CorporateAccount.findByIdAndUpdate).toHaveBeenCalledWith('corp-1', { $inc: { currentBalance: -16500 } });
  });

  test('cancelling releases the bookings for re-billing', async () => {
    const invoice = makeInvoice({ status: 'sent' });
    Invoice.findById.mockResolvedValue(invoice);
    CorporateAccount.findById.mockResolvedValue({ _id: 'corp-1' });

    await updateInvoiceStatus({
      user: { _id: 'admin-1', userType: 'admin' },
      params: { id: 'inv-1' },
      body: { status: 'cancelled' }
    }, response());

    expect(corporateInvoiceService.releaseInvoiceBookings).toHaveBeenCalledWith(invoice);
    expect(CorporateAccount.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('corporate managers cannot move an overdue invoice back to draft', async () => {
    const invoice = makeInvoice();
    CorporateAccount.findOne.mockResolvedValue({ _id: 'corp-1' });
    Invoice.findOne.mockResolvedValue(invoice);
    const res = response();

    await updateInvoiceStatus({
      user: { _id: 'manager-1', id: 'manager-1', userType: 'corporate' },
      params: { id: 'inv-1' },
      body: { status: 'draft' }
    }, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(invoice.save).not.toHaveBeenCalled();
    expect(invoice.status).toBe('overdue');
  });

  test('corporate managers still cannot mark invoices paid', async () => {
    CorporateAccount.findOne.mockResolvedValue({ _id: 'corp-1' });
    Invoice.findOne.mockResolvedValue(makeInvoice());
    const res = response();

    await updateInvoiceStatus({
      user: { _id: 'manager-1', id: 'manager-1', userType: 'corporate' },
      params: { id: 'inv-1' },
      body: { status: 'paid' }
    }, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Only Palmtrent finance can mark invoices paid or cancelled.'
    }));
  });
});
