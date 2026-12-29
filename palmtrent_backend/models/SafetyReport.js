const mongoose = require('mongoose');
const { INCIDENT_TYPE_KEYS } = require('../services/incidentReportService');

const safetyReportSchema = new mongoose.Schema({
  reporter: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  booking: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Booking'
  },
  shipment: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Shipment'
  },
  vehicle: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Vehicle'
  },
  driver: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Driver'
  },
  type: {
    type: String,
    enum: ['pre_trip_checklist', 'incident', 'fatigue', 'speed_alert', 'safety_observation'],
    required: true
  },
  severity: {
    type: String,
    enum: ['low', 'medium', 'high', 'critical'],
    default: 'medium'
  },
  status: {
    type: String,
    enum: ['open', 'acknowledged', 'resolved', 'dismissed'],
    default: 'open'
  },
  checklist: [{
    key: String,
    label: String,
    section: String,
    critical: Boolean,
    passed: Boolean,
    notApplicable: Boolean,
    notes: String
  }],
  // Outcome of a pre-trip checklist, evaluated server-side against the template
  preTrip: {
    passed: Boolean,
    criticalFailures: [String],
    advisoryFailures: [String],
    templateVersion: String
  },
  // Incident reports (type 'incident'): what happened, from the fixed list in incidentReportService
  incidentType: {
    type: String,
    enum: INCIDENT_TYPE_KEYS
  },
  // Anonymous reports keep the reporter for admins but hide them from every other viewer
  anonymous: {
    type: Boolean,
    default: false
  },
  occurredAt: Date,
  guidedAnswers: [{
    question: String,
    answer: String
  }],
  supportTicket: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SupportTicket'
  },
  claimGuidance: {
    eligible: Boolean,
    booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
    message: String
  },
  history: [{
    status: String,
    note: String,
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    at: { type: Date, default: Date.now }
  }],
  description: String,
  location: {
    type: { type: String, enum: ['Point'], default: 'Point' },
    coordinates: { type: [Number], default: [0, 0] },
    address: String
  },
  speed: Number,
  fatigue: {
    hoursDriving: Number,
    lastRestAt: Date,
    restRequired: Boolean
  },
  attachments: [String],
  resolution: {
    notes: String, // shared with the reporter as feedback
    internalNotes: String, // admin only
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    resolvedAt: Date
  }
}, {
  timestamps: true
});

safetyReportSchema.index({ reporter: 1, createdAt: -1 });
safetyReportSchema.index({ shipment: 1, type: 1 });
safetyReportSchema.index({ status: 1, severity: 1 });
safetyReportSchema.index({ type: 1, incidentType: 1, createdAt: -1 });

module.exports = mongoose.model('SafetyReport', safetyReportSchema);
