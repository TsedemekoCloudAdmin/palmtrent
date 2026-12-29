const mongoose = require('mongoose');

const invoiceSchema = new mongoose.Schema({
  invoiceNumber: {
    type: String,
    required: true,
    unique: true
  },
  corporateAccount: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CorporateAccount',
    required: true
  },
  // 'month_end' invoices come from the consolidated billing job; 'manual' ones
  // are raised by Palmtrent finance for a custom period.
  source: {
    type: String,
    enum: ['manual', 'month_end'],
    default: 'manual'
  },
  // YYYY-MM of the billed month. Unique per account for month-end invoices so a
  // re-run (or two overlapping cron runs) can never bill the same month twice.
  periodKey: String,
  billingPeriod: {
    start: Date,
    end: Date
  },
  issuedAt: Date,
  dueDate: Date,
  paymentTerms: String,
  status: {
    type: String,
    enum: ['draft', 'sent', 'overdue', 'paid', 'cancelled'],
    default: 'draft'
  },
  items: [{
    booking: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking'
    },
    date: Date,
    description: String,
    bookingReference: String,
    shipmentId: String,
    quantity: Number,
    unitPrice: Number,
    amount: Number
  }],
  subtotal: Number,
  taxRate: Number,
  taxAmount: Number,
  lateFee: {
    type: Number,
    default: 0
  },
  lateFeeMonths: {
    type: Number,
    default: 0
  },
  discountAmount: {
    type: Number,
    default: 0
  },
  total: Number,
  // Corporate credit reserved by the invoiced bookings; released from the
  // account's currentBalance when the invoice is paid.
  creditAmount: Number,
  earlyPayment: {
    rate: Number,
    deadline: Date
  },
  currency: {
    type: String,
    default: 'USD'
  },
  amountPaid: {
    type: Number,
    default: 0
  },
  payments: [{
    amount: Number,
    method: String,
    reference: String,
    paidAt: Date
  }],
  // Reminder / enforcement steps already taken, so the daily job sends each once.
  reminders: [{
    kind: String,
    sentAt: Date
  }],
  notes: String,
  generatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  sentAt: Date,
  paidAt: Date,
  cancelledAt: Date
}, {
  timestamps: true
});

invoiceSchema.index({ corporateAccount: 1, createdAt: -1 });
invoiceSchema.index({ status: 1, dueDate: 1 });
invoiceSchema.index(
  { corporateAccount: 1, periodKey: 1 },
  { unique: true, partialFilterExpression: { source: 'month_end' } }
);

// Generate invoice number before validation (invoiceNumber is required)
invoiceSchema.pre('validate', function(next) {
  if (this.isNew && !this.invoiceNumber) {
    const year = new Date().getFullYear();
    const random = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`.toUpperCase();
    this.invoiceNumber = `INV-${year}-${random}`;
  }
  next();
});

module.exports = mongoose.model('Invoice', invoiceSchema);
