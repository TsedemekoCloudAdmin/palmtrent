const mongoose = require('mongoose');

// A booking template keeps the reusable parts of a repeat route so a shipper
// (or a corporate team) can prefill the booking form. It deliberately has no
// price, quote or date fields: every booking made from a template is priced
// fresh by the server at booking time, and the pickup date is always chosen
// for the trip at hand.

const PAYMENT_METHODS = [
  'digital', 'openapi_africa', 'clicknpay', 'ecocash', 'onemoney', 'card', 'bank_transfer',
  'cashViaAgent', 'cash_agent', 'cashOnPickup', 'cash_on_pickup', 'cashOnDelivery', 'cash_on_delivery',
  'corporate'
];
const WEIGHT_UNITS = ['kg', 'tonnes', 'lbs', 'litres', 'units'];

const templateLocationSchema = new mongoose.Schema({
  // Full address exactly as entered/selected, same as Booking.route.*.address
  address: { type: String, required: true, trim: true, maxlength: 300 },
  city: { type: String, trim: true, maxlength: 100, default: '' },
  // Plain lat/lng (not GeoJSON): templates are never queried geographically,
  // and both clients already work in latitude/longitude.
  coordinates: {
    latitude: { type: Number, min: -90, max: 90 },
    longitude: { type: Number, min: -180, max: 180 }
  },
  contactName: { type: String, trim: true, maxlength: 100, default: '' },
  contactPhone: { type: String, trim: true, maxlength: 30, default: '' }
}, { _id: false });

const bookingTemplateSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  // Lower-cased name, used to keep names unique within a scope
  nameKey: { type: String, required: true },

  // The user who created the template. For personal templates this is the
  // only user who can see it.
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  // Set for corporate templates, which are shared with the whole team.
  corporateAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'CorporateAccount', default: null },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

  pickup: { type: templateLocationSchema, required: true },
  delivery: { type: templateLocationSchema, required: true },

  cargo: {
    type: { type: String, trim: true, maxlength: 100, default: '' },
    typeId: { type: String, trim: true, maxlength: 64, default: '' },
    weight: { type: Number, min: 0, default: null },
    weightUnit: { type: String, enum: WEIGHT_UNITS, default: 'kg' },
    value: { type: Number, min: 0, default: null },
    description: { type: String, trim: true, maxlength: 500, default: '' }
  },
  specialInstructions: { type: String, trim: true, maxlength: 1000, default: '' },

  vehicle: {
    vehicleType: { type: String, trim: true, maxlength: 100, default: '' },
    trailerType: { type: String, trim: true, maxlength: 100, default: '' }
  },

  // Preference only. Insurance premiums are quoted at booking time.
  insurance: {
    required: { type: Boolean, default: false },
    optionId: { type: String, trim: true, maxlength: 64, default: '' },
    optionName: { type: String, trim: true, maxlength: 150, default: '' },
    coverageType: { type: String, trim: true, maxlength: 50, default: '' }
  },

  preferredPaymentMethod: { type: String, enum: [...PAYMENT_METHODS, ''], default: '' },

  usageCount: { type: Number, default: 0, min: 0 },
  lastUsedAt: { type: Date, default: null }
}, {
  timestamps: true,
  strict: true
});

bookingTemplateSchema.index({ corporateAccount: 1, updatedAt: -1 });
bookingTemplateSchema.index({ owner: 1, corporateAccount: 1, nameKey: 1 });

bookingTemplateSchema.statics.PAYMENT_METHODS = PAYMENT_METHODS;
bookingTemplateSchema.statics.WEIGHT_UNITS = WEIGHT_UNITS;

module.exports = mongoose.model('BookingTemplate', bookingTemplateSchema);
