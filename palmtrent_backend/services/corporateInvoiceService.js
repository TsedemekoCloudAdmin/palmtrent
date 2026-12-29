// services/corporateInvoiceService.js
//
// Month-end consolidated invoicing for corporate accounts ("How it works" §4.4):
// corporate-credit bookings accumulate through the month, one invoice per
// account is issued after month end, and unpaid invoices go through reminders,
// late fees, booking restriction and suspension.
const Booking = require('../models/Booking');
const CorporateAccount = require('../models/CorporateAccount');
const Invoice = require('../models/Invoice');
const notificationService = require('./notificationService');
const { recordAudit } = require('./auditService');

const DAY_MS = 24 * 60 * 60 * 1000;

// Only delivered work is billed, and only bookings put on the account's credit
// (payment method 'corporate'); bookings paid by mobile money or card are
// already settled. Disputed bookings wait until the dispute resolves back to
// completed (or cancelled, which releases the credit instead).
const BILLABLE_BOOKING_STATUSES = ['delivered', 'completed'];
const UNPAID_INVOICE_STATUSES = ['sent', 'overdue'];

// Platform defaults taken from §4.4. Day thresholds count from the invoice due
// date, so on Net 30 they land on the document's day 25 / 35 / 45 / 60 / 90.
// Each value can be changed platform-wide with the matching environment
// variable, or per account by Palmtrent finance (CorporateAccount.invoicing).
const INVOICING_DEFAULTS = {
  taxRate: 0,
  reminderDaysBeforeDue: 5,
  lateFeeRatePerMonth: 0.02,
  lateFeeCapRate: 0,
  restrictAfterDaysOverdue: 5,
  suspendAfterDaysOverdue: 15,
  legalAfterDaysOverdue: 30,
  terminationAfterDaysOverdue: 60,
  earlyPaymentDiscountRate: 0.02,
  earlyPaymentDiscountDays: 10
};

const INVOICING_ENV_KEYS = {
  taxRate: 'CORPORATE_INVOICE_TAX_RATE',
  reminderDaysBeforeDue: 'CORPORATE_INVOICE_REMINDER_DAYS',
  lateFeeRatePerMonth: 'CORPORATE_INVOICE_LATE_FEE_RATE',
  lateFeeCapRate: 'CORPORATE_INVOICE_LATE_FEE_CAP_RATE',
  restrictAfterDaysOverdue: 'CORPORATE_INVOICE_RESTRICT_DAYS',
  suspendAfterDaysOverdue: 'CORPORATE_INVOICE_SUSPEND_DAYS',
  legalAfterDaysOverdue: 'CORPORATE_INVOICE_LEGAL_DAYS',
  terminationAfterDaysOverdue: 'CORPORATE_INVOICE_TERMINATION_DAYS',
  earlyPaymentDiscountRate: 'CORPORATE_INVOICE_EARLY_DISCOUNT_RATE',
  earlyPaymentDiscountDays: 'CORPORATE_INVOICE_EARLY_DISCOUNT_DAYS'
};

const RATE_SETTINGS = ['taxRate', 'lateFeeRatePerMonth', 'lateFeeCapRate', 'earlyPaymentDiscountRate'];

// Reminder steps in escalation order; the job records each one on the invoice
// so it fires once, and a late run only messages the customer about the most
// severe step it reached.
const DUNNING_STEPS = ['pre_due', 'due', 'late_fee', 'restricted', 'suspended', 'legal_review', 'termination_review'];

// toFixed first so binary float noise (157.575 * 100 = 15757.4999...) rounds as written.
const round2 = (value) => Math.round(Number(((Number(value) || 0) * 100).toFixed(6))) / 100;

const toSetting = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
};

function resolveInvoicingSettings(account) {
  const overrides = account?.invoicing || {};
  return Object.keys(INVOICING_DEFAULTS).reduce((settings, key) => {
    const own = toSetting(overrides[key]);
    const platform = toSetting(process.env[INVOICING_ENV_KEYS[key]]);
    settings[key] = own ?? platform ?? INVOICING_DEFAULTS[key];
    return settings;
  }, {});
}

function getPaymentTermDays(paymentTerms) {
  if (paymentTerms === 'immediate') return 0;
  const match = /^net_(\d+)$/.exec(String(paymentTerms || ''));
  return match ? Number(match[1]) : 15;
}

// The calendar month before `now` (server local time). `cutoff` is exclusive.
function getBillingPeriod(now = new Date()) {
  const cutoff = new Date(now.getFullYear(), now.getMonth(), 1);
  const start = new Date(cutoff.getFullYear(), cutoff.getMonth() - 1, 1);
  return {
    key: `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}`,
    start,
    end: new Date(cutoff.getTime() - 1),
    cutoff
  };
}

const bookingAmount = (booking) =>
  round2(booking.totalAmount || booking.pricing?.totals?.total || booking.pricing?.total || 0);

const addDays = (date, days) => new Date(date.getTime() + days * DAY_MS);

const formatMoney = (amount, currency = 'USD') => `${currency} ${round2(amount).toFixed(2)}`;

const formatDay = (date) => (date ? new Date(date).toDateString() : 'N/A');

const percent = (rate) => `${round2(Number(rate || 0) * 100)}%`;

// Uninvoiced billable bookings last touched before the cutoff. updatedAt is at
// or after delivery, so anything delivered after month end waits for the next
// invoice. Bookings already on a live invoice are excluded twice over: by the
// corporateInvoice stamp and by the invoices' own line items (in case a run
// stopped between creating the invoice and stamping its bookings).
async function findBillableBookings(corporateAccountId, cutoff) {
  const invoicedIds = await Invoice.distinct('items.booking', {
    corporateAccount: corporateAccountId,
    status: { $ne: 'cancelled' }
  });

  const query = {
    corporateAccount: corporateAccountId,
    status: { $in: BILLABLE_BOOKING_STATUSES },
    'payment.method': 'corporate',
    corporateInvoice: { $exists: false },
    updatedAt: { $lt: cutoff }
  };
  if (invoicedIds.length) query._id = { $nin: invoicedIds };

  return Booking.find(query).sort({ createdAt: 1 });
}

function buildInvoiceDraft(account, bookings, { now, settings }) {
  const items = bookings.map((booking) => {
    const amount = bookingAmount(booking);
    const from = booking.route?.pickup?.city || booking.origin || booking.route?.pickup?.address || 'Pickup';
    const to = booking.route?.delivery?.city || booking.destination || booking.route?.delivery?.address || 'Delivery';
    return {
      booking: booking._id,
      date: booking.createdAt,
      description: `${from} to ${to}`,
      bookingReference: booking.bookingReference,
      shipmentId: booking.shipments?.[0]?.toString(),
      quantity: 1,
      unitPrice: amount,
      amount
    };
  });

  const subtotal = round2(items.reduce((sum, item) => sum + item.amount, 0));
  const taxAmount = round2(subtotal * settings.taxRate);
  const dueDate = addDays(now, getPaymentTermDays(account.paymentTerms));

  let earlyPayment;
  if (settings.earlyPaymentDiscountRate > 0 && settings.earlyPaymentDiscountDays > 0) {
    const deadline = addDays(now, settings.earlyPaymentDiscountDays);
    earlyPayment = {
      rate: settings.earlyPaymentDiscountRate,
      deadline: deadline > dueDate ? dueDate : deadline
    };
  }

  return {
    items,
    subtotal,
    taxRate: settings.taxRate,
    taxAmount,
    total: round2(subtotal + taxAmount),
    creditAmount: subtotal,
    dueDate,
    earlyPayment,
    currency: bookings[0]?.pricing?.currency || 'USD'
  };
}

async function markBookingsInvoiced(invoice) {
  const ids = (invoice.items || []).map(item => item.booking).filter(Boolean);
  if (!ids.length) return;
  // corporateInvoice is not on the Booking schema, hence strict: false.
  await Booking.updateMany(
    { _id: { $in: ids } },
    { $set: { corporateInvoice: invoice._id, corporateInvoicedAt: invoice.issuedAt || new Date() } },
    { strict: false }
  );
}

// Lets cancelled-invoice bookings be billed again on the next invoice.
async function releaseInvoiceBookings(invoice) {
  const ids = (invoice.items || []).map(item => item.booking).filter(Boolean);
  if (!ids.length) return;
  await Booking.updateMany(
    { _id: { $in: ids }, corporateInvoice: invoice._id },
    { $unset: { corporateInvoice: 1, corporateInvoicedAt: 1 } },
    { strict: false }
  );
}

// Consolidates an account's uninvoiced bookings into one invoice. Month-end
// invoices are keyed by account + month (unique index), so a repeat or
// overlapping run finds the existing invoice instead of creating another.
async function invoiceAccount(account, options = {}) {
  const now = options.now || new Date();
  const source = options.source || 'month_end';
  const period = options.period || getBillingPeriod(now);
  const settings = resolveInvoicingSettings(account);

  if (source === 'month_end') {
    const existing = await Invoice.findOne({
      corporateAccount: account._id,
      source: 'month_end',
      periodKey: period.key
    });
    if (existing) {
      await markBookingsInvoiced(existing);
      return { status: 'exists', invoice: existing };
    }
  }

  const bookings = await findBillableBookings(account._id, period.cutoff);
  if (!bookings.length) return { status: 'empty' };

  const draft = buildInvoiceDraft(account, bookings, { now, settings });
  const issue = options.issue !== false;

  let invoice;
  try {
    invoice = await Invoice.create({
      ...draft,
      invoiceNumber: source === 'month_end'
        ? `INV-${period.key.replace('-', '')}-${String(account._id).slice(-6).toUpperCase()}`
        : undefined,
      corporateAccount: account._id,
      source,
      periodKey: source === 'month_end' ? period.key : undefined,
      billingPeriod: { start: period.start, end: period.end },
      paymentTerms: account.paymentTerms,
      issuedAt: issue ? now : undefined,
      sentAt: issue ? now : undefined,
      status: issue ? 'sent' : 'draft',
      reminders: issue ? [{ kind: 'issued', sentAt: now }] : [],
      generatedBy: options.generatedBy,
      notes: options.notes
    });
  } catch (error) {
    if (error.code === 11000 && source === 'month_end') return { status: 'exists' };
    throw error;
  }

  await markBookingsInvoiced(invoice);

  await recordAudit({
    actor: options.actor || options.generatedBy,
    action: 'corporate.invoice_generated',
    entityType: 'Invoice',
    entityId: invoice._id,
    entityRef: invoice.invoiceNumber,
    after: { source, periodKey: invoice.periodKey, total: invoice.total, itemCount: draft.items.length }
  });

  if (issue) await deliverInvoice(invoice, account, 'issued');

  return { status: 'created', invoice };
}

async function runMonthEndInvoicing(now = new Date()) {
  const period = getBillingPeriod(now);
  // Suspended accounts still owe for what was delivered.
  const accounts = await CorporateAccount.find({ status: { $in: ['active', 'suspended'] } });
  const results = [];

  for (const account of accounts) {
    if (account.invoicing?.enabled === false) {
      results.push({ corporateAccount: account._id, status: 'disabled' });
      continue;
    }
    try {
      const result = await invoiceAccount(account, { now, period });
      results.push({
        corporateAccount: account._id,
        status: result.status,
        invoiceNumber: result.invoice?.invoiceNumber,
        total: result.status === 'created' ? result.invoice.total : undefined
      });
    } catch (error) {
      results.push({ corporateAccount: account._id, status: 'failed', error: error.message });
    }
  }

  const count = (status) => results.filter(result => result.status === status).length;
  return {
    period: period.key,
    accounts: accounts.length,
    created: count('created'),
    existing: count('exists'),
    empty: count('empty'),
    failed: count('failed'),
    results
  };
}

// Discount for paying early, using the terms printed on the invoice. Lost once
// a late fee has been charged.
function getAmountDue(invoice, now = new Date()) {
  const total = round2(invoice.total || 0);
  const early = invoice.earlyPayment;
  if (early?.rate > 0 && early.deadline && now <= new Date(early.deadline) && !(invoice.lateFee > 0)) {
    const discountAmount = round2(total * early.rate);
    return { amountDue: round2(total - discountAmount), discountAmount, earlyPaymentApplies: true };
  }
  return { amountDue: total, discountAmount: 0, earlyPaymentApplies: false };
}

function computeLateFee(invoice, settings, now = new Date()) {
  const daysOverdue = (now.getTime() - new Date(invoice.dueDate).getTime()) / DAY_MS;
  if (!(daysOverdue > 0) || !(settings.lateFeeRatePerMonth > 0)) return { months: 0, fee: 0 };
  const base = round2((invoice.subtotal || 0) + (invoice.taxAmount || 0));
  const months = Math.ceil(daysOverdue / 30);
  let fee = round2(base * settings.lateFeeRatePerMonth * months);
  if (settings.lateFeeCapRate > 0) fee = Math.min(fee, round2(base * settings.lateFeeCapRate));
  return { months, fee };
}

async function getInvoiceRecipients(account) {
  const userIds = new Set();
  if (account.user) userIds.add(String(account.user._id || account.user));
  (account.settings?.allowedUsers || [])
    .filter(member => member.role === 'admin' && member.user)
    .forEach(member => userIds.add(String(member.user._id || member.user)));

  return {
    userIds: [...userIds],
    email: account.billingContact?.email || account.contactPerson?.email || null
  };
}

function buildMessage(kind, invoice, extra = {}) {
  const number = invoice.invoiceNumber;
  const currency = invoice.currency || 'USD';
  const total = formatMoney(invoice.total, currency);
  const due = formatDay(invoice.dueDate);
  switch (kind) {
    case 'issued': {
      const early = invoice.earlyPayment?.rate > 0
        ? ` Pay by ${formatDay(invoice.earlyPayment.deadline)} for a ${percent(invoice.earlyPayment.rate)} early-payment discount.`
        : '';
      return { title: `New invoice ${number}`, body: `Your Palmtrent invoice for ${total} is ready and due on ${due}.${early}` };
    }
    case 'pre_due':
      return { title: `Invoice ${number} due soon`, body: `Invoice ${number} for ${total} is due on ${due}. Pay on time to avoid late fees.` };
    case 'due':
      return { title: `Invoice ${number} is due`, body: `Invoice ${number} for ${total} is due today. Late fees apply after the due date.` };
    case 'late_fee':
      return { title: `Invoice ${number} is overdue`, body: `A late fee of ${formatMoney(invoice.lateFee, currency)} has been added. Invoice ${number} now totals ${total}.` };
    case 'restricted':
      return { title: 'New bookings paused', body: `Invoice ${number} is overdue, so new bookings are paused until it is paid (${total}).` };
    case 'suspended':
      return { title: 'Corporate account suspended', body: `Your corporate account is suspended because invoice ${number} (${total}) is still unpaid.` };
    case 'legal_review':
      return { title: `Final notice: invoice ${number}`, body: `Invoice ${number} (${total}) is seriously overdue and has been referred for collection. Contact Palmtrent finance to settle it.` };
    default:
      return { title: `Invoice ${number} update`, body: extra.body || `Invoice ${number} is now ${invoice.status}.` };
  }
}

// In-app/push notification to the account owner and corporate admins, plus an
// email to the billing contact. Delivery problems never fail the billing job.
async function deliverInvoice(invoice, account, kind = 'issued', extra = {}) {
  const { title, body } = buildMessage(kind, invoice, extra);
  const recipients = await getInvoiceRecipients(account);
  const data = {
    invoiceId: String(invoice._id),
    invoiceNumber: invoice.invoiceNumber,
    status: invoice.status,
    kind
  };

  await Promise.allSettled(recipients.userIds.map(userId =>
    notificationService.notify(userId, 'corporate_invoice', title, body, data)
  ));

  if (recipients.email) {
    try {
      await notificationService.sendEmail({
        to: recipients.email,
        subject: `Palmtrent: ${title}`,
        text: body,
        html: kind === 'issued'
          ? renderInvoiceHtml(invoice, account)
          : `<div style="font-family: Arial, sans-serif; color: #1f2937;"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(body)}</p></div>`
      });
    } catch (error) {
      console.error('Corporate invoice email error:', error.message);
    }
  }

  return { title, recipients: recipients.userIds.length, emailed: Boolean(recipients.email) };
}

async function notifyPalmtrentFinance(invoice, account, kind) {
  const label = kind === 'termination_review' ? 'contract termination review' : 'legal/collection review';
  const title = `Corporate invoice ${invoice.invoiceNumber} needs ${label}`;
  const body = `${account.companyName || 'A corporate account'} has not paid ${formatMoney(invoice.total, invoice.currency)} due ${formatDay(invoice.dueDate)}.`;
  try {
    await notificationService.notifyRole('admin', 'corporate_invoice', title, body, {
      invoiceId: String(invoice._id),
      invoiceNumber: invoice.invoiceNumber,
      corporateAccountId: String(account._id),
      status: invoice.status,
      kind
    });
  } catch (error) {
    console.error('Corporate invoice admin alert error:', error.message);
  }
}

// Works out which reminder/enforcement steps an unpaid invoice has reached and
// applies the new ones. Safe to run repeatedly and after missed days.
async function applyDunning(invoice, account, now = new Date()) {
  const settings = resolveInvoicingSettings(account);
  const daysOverdue = (now.getTime() - new Date(invoice.dueDate).getTime()) / DAY_MS;
  const done = new Set((invoice.reminders || []).map(reminder => reminder.kind));
  const reached = [];

  if (daysOverdue < 0 && -daysOverdue <= settings.reminderDaysBeforeDue) reached.push('pre_due');
  if (daysOverdue >= 0) reached.push('due');

  let lateFeeChanged = false;
  if (daysOverdue > 0) {
    if (invoice.status !== 'overdue') invoice.status = 'overdue';
    const { months, fee } = computeLateFee(invoice, settings, now);
    if (months > (invoice.lateFeeMonths || 0) && fee !== round2(invoice.lateFee || 0)) {
      invoice.lateFee = fee;
      invoice.lateFeeMonths = months;
      invoice.total = round2((invoice.subtotal || 0) + (invoice.taxAmount || 0) + fee);
      lateFeeChanged = true;
    } else if (months > (invoice.lateFeeMonths || 0)) {
      invoice.lateFeeMonths = months;
    }
    if (daysOverdue >= settings.restrictAfterDaysOverdue) reached.push('restricted');
    if (daysOverdue >= settings.suspendAfterDaysOverdue) reached.push('suspended');
    if (daysOverdue >= settings.legalAfterDaysOverdue) reached.push('legal_review');
    if (daysOverdue >= settings.terminationAfterDaysOverdue) reached.push('termination_review');
  }

  const newSteps = reached.filter(kind => !done.has(kind));
  if (lateFeeChanged) newSteps.push('late_fee');
  if (!newSteps.length && !invoice.isModified?.('status')) return { invoice: invoice._id, steps: [] };

  // Record the steps before acting so a crash mid-way never repeats a message.
  newSteps.forEach(kind => invoice.reminders.push({ kind: kind === 'late_fee' ? `late_fee_${invoice.lateFeeMonths}` : kind, sentAt: now }));
  await invoice.save();

  if (newSteps.includes('restricted') && !account.billingHold?.active) {
    await CorporateAccount.updateOne(
      { _id: account._id },
      { $set: {
        'billingHold.active': true,
        'billingHold.reason': `Invoice ${invoice.invoiceNumber} is overdue. New bookings are paused until it is paid.`,
        'billingHold.invoice': invoice._id,
        'billingHold.since': now
      } }
    );
    account.billingHold = { ...(account.billingHold?.toObject?.() || account.billingHold || {}), active: true };
  }

  if (newSteps.includes('suspended') && account.status === 'active') {
    await CorporateAccount.updateOne(
      { _id: account._id, status: 'active' },
      { $set: { status: 'suspended', 'billingHold.suspendedForNonPayment': true } }
    );
    account.status = 'suspended';
  }

  const customerStep = [...DUNNING_STEPS].reverse()
    .find(kind => kind !== 'termination_review' && newSteps.includes(kind));
  if (customerStep) await deliverInvoice(invoice, account, customerStep);

  for (const kind of ['legal_review', 'termination_review']) {
    if (newSteps.includes(kind)) await notifyPalmtrentFinance(invoice, account, kind);
  }

  return { invoice: invoice._id, invoiceNumber: invoice.invoiceNumber, steps: newSteps };
}

async function processInvoiceReminders(now = new Date()) {
  const invoices = await Invoice.find({
    status: { $in: UNPAID_INVOICE_STATUSES },
    dueDate: { $ne: null }
  }).sort({ dueDate: 1 });

  const accounts = new Map();
  const results = [];
  for (const invoice of invoices) {
    try {
      const accountId = String(invoice.corporateAccount);
      if (!accounts.has(accountId)) accounts.set(accountId, await CorporateAccount.findById(invoice.corporateAccount));
      const account = accounts.get(accountId);
      if (!account) continue;
      const result = await applyDunning(invoice, account, now);
      if (result.steps.length) results.push(result);
    } catch (error) {
      results.push({ invoice: invoice._id, error: error.message });
    }
  }

  return {
    checked: invoices.length,
    actioned: results.filter(result => !result.error).length,
    failed: results.filter(result => result.error).length,
    results
  };
}

async function findRestrictingInvoice(account, now = new Date()) {
  const settings = resolveInvoicingSettings(account);
  return Invoice.findOne({
    corporateAccount: account._id,
    status: { $in: UNPAID_INVOICE_STATUSES },
    dueDate: { $lte: new Date(now.getTime() - settings.restrictAfterDaysOverdue * DAY_MS) }
  });
}

// Checked by flowControlService.assertCorporateCanBook. Looks at the invoices
// directly as well as the hold flag, so enforcement does not wait for the job.
async function getBookingRestriction(account, now = new Date()) {
  if (account.billingHold?.active) {
    return {
      restricted: true,
      reason: account.billingHold.reason || 'Corporate account has an overdue invoice. New bookings are paused until it is paid.'
    };
  }
  const overdue = await findRestrictingInvoice(account, now);
  if (overdue) {
    return {
      restricted: true,
      reason: `Invoice ${overdue.invoiceNumber} is overdue. New bookings are paused until it is paid.`
    };
  }
  return { restricted: false };
}

// After a payment or cancellation: lift the hold (and a non-payment
// suspension) once no invoice is overdue past the restriction threshold.
async function refreshBillingHold(corporateAccountId, now = new Date()) {
  const account = await CorporateAccount.findById(corporateAccountId);
  if (!account) return { cleared: false };
  if (await findRestrictingInvoice(account, now)) return { cleared: false };

  const wasSuspended = account.status === 'suspended' && account.billingHold?.suspendedForNonPayment;
  if (!account.billingHold?.active && !wasSuspended) return { cleared: false };

  const update = {
    $set: { 'billingHold.active': false, 'billingHold.suspendedForNonPayment': false },
    $unset: { 'billingHold.reason': 1, 'billingHold.invoice': 1, 'billingHold.since': 1 }
  };
  if (wasSuspended) update.$set.status = 'active';
  await CorporateAccount.updateOne({ _id: account._id }, update);
  return { cleared: true, reactivated: Boolean(wasSuspended) };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderInvoiceHtml(invoice, account) {
  const settings = resolveInvoicingSettings(account);
  const currency = invoice.currency || 'USD';
  const money = (amount) => escapeHtml(formatMoney(amount, currency));
  const period = invoice.billingPeriod?.start
    ? new Date(invoice.billingPeriod.start).toLocaleString('en-GB', { month: 'long', year: 'numeric' })
    : 'N/A';
  const rows = (invoice.items || []).map(item => `<tr><td>${escapeHtml(item.date ? new Date(item.date).toLocaleDateString('en-GB') : '')}</td><td>${escapeHtml(item.bookingReference || '')}</td><td>${escapeHtml(item.description || '')}</td><td class="num">${money(item.amount)}</td></tr>`).join('');
  const { amountDue, discountAmount, earlyPaymentApplies } = getAmountDue(invoice);
  const lines = [
    `<tr><td>Subtotal (${(invoice.items || []).length} deliveries)</td><td class="num">${money(invoice.subtotal)}</td></tr>`,
    invoice.taxAmount ? `<tr><td>Tax (${escapeHtml(percent(invoice.taxRate))})</td><td class="num">${money(invoice.taxAmount)}</td></tr>` : '',
    invoice.lateFee ? `<tr><td>Late fee</td><td class="num">${money(invoice.lateFee)}</td></tr>` : '',
    invoice.discountAmount ? `<tr><td>Early-payment discount</td><td class="num">-${money(invoice.discountAmount)}</td></tr>` : '',
    `<tr class="grand"><td>Total due</td><td class="num">${money(invoice.total)}</td></tr>`
  ].join('');
  const early = earlyPaymentApplies && invoice.status !== 'paid'
    ? `<p>Pay by ${escapeHtml(formatDay(invoice.earlyPayment.deadline))} to receive a ${escapeHtml(percent(invoice.earlyPayment.rate))} discount (${money(discountAmount)}): pay ${money(amountDue)}.</p>`
    : '';
  const late = settings.lateFeeRatePerMonth > 0
    ? `<p>Late payment: ${escapeHtml(percent(settings.lateFeeRatePerMonth))} per month after the due date. New bookings are paused ${settings.restrictAfterDaysOverdue} days after the due date.</p>`
    : '';
  const payments = (invoice.payments || []).map(payment => `<li>${escapeHtml(formatDay(payment.paidAt))}: ${money(payment.amount)} via ${escapeHtml(String(payment.method || '').replace(/_/g, ' '))}${payment.reference ? ` (ref ${escapeHtml(payment.reference)})` : ''}</li>`).join('');

  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(invoice.invoiceNumber)}</title><style>body{font-family:Arial,sans-serif;padding:32px;color:#111;max-width:900px;margin:0 auto}h1{color:#0C2D48;margin-bottom:4px}table{width:100%;border-collapse:collapse;margin-top:16px}td,th{border:1px solid #ddd;padding:8px;text-align:left}.num{text-align:right}.meta td{border:none;padding:2px 8px 2px 0}.totals{width:50%;margin-left:auto}.grand td{font-weight:bold;font-size:1.1em}.print{margin-top:24px}@media print{.print{display:none}body{padding:0}}</style></head><body>`
    + `<h1>Palmtrent</h1><h2>Monthly Invoice</h2>`
    + `<table class="meta"><tr><td><strong>Client:</strong> ${escapeHtml(account?.companyName || '')}</td><td><strong>Invoice:</strong> ${escapeHtml(invoice.invoiceNumber)}</td></tr>`
    + `<tr><td><strong>Account:</strong> ${escapeHtml(String(account?._id || invoice.corporateAccount || ''))}</td><td><strong>Status:</strong> ${escapeHtml(invoice.status)}</td></tr>`
    + `<tr><td><strong>Period:</strong> ${escapeHtml(period)}</td><td><strong>Invoice date:</strong> ${escapeHtml(formatDay(invoice.issuedAt || invoice.createdAt))}</td></tr>`
    + `<tr><td><strong>Payment terms:</strong> ${escapeHtml(String(invoice.paymentTerms || account?.paymentTerms || '').replace('net_', 'Net ').replace('immediate', 'Immediate'))}</td><td><strong>Due date:</strong> ${escapeHtml(formatDay(invoice.dueDate))}</td></tr></table>`
    + `<h3>Detailed breakdown</h3><table><thead><tr><th>Date</th><th>Job ID</th><th>Route</th><th class="num">Amount</th></tr></thead><tbody>${rows}</tbody></table>`
    + `<table class="totals">${lines}</table>${early}${late}`
    + (payments ? `<h3>Payments</h3><ul>${payments}</ul>` : '')
    + `<button class="print" onclick="window.print()">Print</button></body></html>`;
}

module.exports = {
  INVOICING_DEFAULTS,
  INVOICING_ENV_KEYS,
  RATE_SETTINGS,
  BILLABLE_BOOKING_STATUSES,
  resolveInvoicingSettings,
  getPaymentTermDays,
  getBillingPeriod,
  findBillableBookings,
  buildInvoiceDraft,
  markBookingsInvoiced,
  releaseInvoiceBookings,
  invoiceAccount,
  runMonthEndInvoicing,
  getAmountDue,
  computeLateFee,
  deliverInvoice,
  applyDunning,
  processInvoiceReminders,
  getBookingRestriction,
  refreshBillingHold,
  renderInvoiceHtml
};
