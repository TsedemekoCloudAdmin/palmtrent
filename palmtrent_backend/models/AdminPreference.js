const mongoose = require('mongoose');

const adminPreferenceSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true,
    index: true
  },
  platformSettings: {
    platformCommissionRate: { type: Number, default: 15 },
    minimumBookingAmount: { type: Number, default: 50 },
    autoCancelTimeoutHours: { type: Number, default: 24 }
  },
  // How this admin receives admin alerts (failed pre-trip checks, safety
  // alerts, overdue corporate invoices, failed courier deliveries). In-app and
  // push alerts are always sent.
  notifications: {
    email: { type: Boolean, default: true },
    // Off unless the admin turns it on: texts cost money. (The old "sms" and
    // "whatsapp" flags were saved as true without anyone choosing them and were
    // never used, so they are left alone and ignored.)
    smsAlerts: { type: Boolean, default: false },
    sms: { type: Boolean },
    whatsapp: { type: Boolean }
  }
}, {
  timestamps: true
});

module.exports = mongoose.model('AdminPreference', adminPreferenceSchema);
