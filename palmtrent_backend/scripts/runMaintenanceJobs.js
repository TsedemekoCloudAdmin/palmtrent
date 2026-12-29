require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/database');
const documentExpiryService = require('../services/documentExpiryService');
const escrowService = require('../services/escrowService');
const shipmentMaintenanceService = require('../services/shipmentMaintenanceService');
const corporateReportService = require('../services/corporateReportService');
const corporateInvoiceService = require('../services/corporateInvoiceService');
const ecocashOpenApiService = require('../services/ecocashOpenApiService');
const paymentReconciliationService = require('../services/paymentReconciliationService');
const paymentService = require('../services/paymentService');
const offerCascadeService = require('../services/offerCascadeService');
const { runJobSet } = require('../services/jobRunnerService');

const requestedTasks = process.argv
  .slice(2)
  .map(task => task.trim().toLowerCase())
  .filter(Boolean);
// expire-payments runs last so reconciliation can confirm late payments first.
// corporate-invoices bills the previous month once per account (safe to run
// daily or late); corporate-invoice-reminders handles due and overdue invoices.
// offers moves job offers on to the next transporters; it also needs its own
// 5-minute schedule because offer windows are 30 minutes.
const defaultTasks = ['offers', 'escrow', 'complete-bookings', 'payouts', 'documents', 'shipments', 'corporate-reports', 'corporate-invoices', 'corporate-invoice-reminders', 'payments', 'ecocash-agent', 'expire-payments'];

const runMaintenanceJobs = async () => {
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is required to run maintenance jobs');
  }

  await connectDB();

  const jobMap = {
    escrow: () => escrowService.processScheduledReleases(),
    payouts: () => escrowService.backfillReleasedEscrowPayouts(),
    documents: () => documentExpiryService.checkAllDocuments(),
    shipments: () => shipmentMaintenanceService.backfillShipmentBookingLinks(),
    // Delivered bookings complete once escrow is released (unlocks ratings and earnings)
    'complete-bookings': () => shipmentMaintenanceService.completeSettledBookings(),
    'corporate-reports': () => corporateReportService.processDueSchedules(),
    'corporate-invoices': () => corporateInvoiceService.runMonthEndInvoicing(),
    'corporate-invoice-reminders': () => corporateInvoiceService.processInvoiceReminders(),
    payments: () => paymentReconciliationService.reconcileAllPendingPayments(),
    'openapi-payments': () => paymentReconciliationService.reconcilePendingOpenApiPayments(),
    'ecocash-agent': () => ecocashOpenApiService.reconcilePendingCashAgentPayments(),
    'expire-payments': () => paymentService.expireOverduePayments(),
    offers: () => offerCascadeService.processDueOffers()
  };

  const taskList = requestedTasks.length > 0 ? requestedTasks : defaultTasks;
  const results = await runJobSet(jobMap, taskList, { continueOnError: true });

  console.log(JSON.stringify({
    success: true,
    tasks: taskList,
    results
  }, null, 2));
};

runMaintenanceJobs()
  .catch((error) => {
    console.error('Maintenance jobs failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
