const mongoose = require('mongoose');
const BookingTemplate = require('../models/BookingTemplate');

// Booking templates for repeat routes.
//
// Scope: a corporate team member (the route middleware has loaded
// req.corporateAccount) sees the templates of the whole corporate account; any
// other shipper sees only the templates they created. Templates outside the
// caller's scope are reported as not found rather than forbidden.
//
// Within a corporate account every member, viewers included, can list and use
// templates. Creating one needs the create_bookings permission (or the admin /
// manager role), and only the creator or a corporate admin/manager may rename,
// edit or delete it.
//
// Templates never carry prices or dates. Only the whitelisted fields below are
// read from the request, so a client cannot smuggle a quote into a template.

const MAX_TEMPLATES_PER_SCOPE = 100;
const MANAGER_ROLES = ['admin', 'manager'];

const getUserId = (req) => String(req.user._id || req.user.id);

const getScope = (req) => {
  const corporateAccountId = req.corporateAccount?._id || null;
  return {
    corporateAccountId,
    role: req.corporateRole || null,
    permissions: req.corporatePermissions || []
  };
};

// Mongo filter that limits a query to the caller's templates.
const scopeFilter = (req) => {
  const { corporateAccountId } = getScope(req);
  if (corporateAccountId) return { corporateAccount: corporateAccountId };
  return { owner: getUserId(req), corporateAccount: null };
};

const canCreate = (req) => {
  const { corporateAccountId, role, permissions } = getScope(req);
  if (!corporateAccountId) return true;
  return MANAGER_ROLES.includes(role) || permissions.includes('create_bookings');
};

const canManage = (req, template) => {
  const ownerId = String(template.owner?._id || template.owner);
  if (ownerId === getUserId(req)) return true;
  const { corporateAccountId, role } = getScope(req);
  return Boolean(corporateAccountId) && MANAGER_ROLES.includes(role);
};

const serialize = (req, template) => {
  const data = typeof template.toObject === 'function' ? template.toObject() : { ...template };
  delete data.nameKey;
  delete data.__v;
  data.canEdit = canManage(req, template);
  data.shared = Boolean(data.corporateAccount);
  return data;
};

// ---- validation ----

const isBlank = (value) => value === undefined || value === null || value === '';

const cleanString = (value, field, max, errors) => {
  if (isBlank(value)) return '';
  if (typeof value !== 'string' && typeof value !== 'number') {
    errors.push(`${field} must be text`);
    return '';
  }
  const text = String(value).trim();
  if (text.length > max) errors.push(`${field} cannot exceed ${max} characters`);
  return text.slice(0, max);
};

const cleanNumber = (value, field, errors, { max = 1e9 } = {}) => {
  if (isBlank(value)) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > max) {
    errors.push(`${field} must be a number between 0 and ${max}`);
    return null;
  }
  return number;
};

const cleanCoordinates = (value, field, errors) => {
  if (!value || typeof value !== 'object') return undefined;
  const latitude = Number(value.latitude ?? value.lat);
  const longitude = Number(value.longitude ?? value.lng);
  if (isBlank(value.latitude ?? value.lat) || isBlank(value.longitude ?? value.lng)) return undefined;
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    errors.push(`${field} coordinates are invalid`);
    return undefined;
  }
  // [0, 0] is the "unknown" placeholder used elsewhere; do not store it as a point.
  if (latitude === 0 && longitude === 0) return undefined;
  return { latitude, longitude };
};

const cleanLocation = (value, field, errors) => {
  if (!value || typeof value !== 'object') {
    errors.push(`${field} address is required`);
    return undefined;
  }
  const address = cleanString(value.address, `${field} address`, 300, errors);
  if (!address) errors.push(`${field} address is required`);
  const location = {
    address,
    city: cleanString(value.city, `${field} city`, 100, errors),
    contactName: cleanString(value.contactName, `${field} contact name`, 100, errors),
    contactPhone: cleanString(value.contactPhone, `${field} contact phone`, 30, errors)
  };
  const coordinates = cleanCoordinates(value.coordinates, field, errors);
  if (coordinates) location.coordinates = coordinates;
  return location;
};

/**
 * Build the stored fields from a request body. With `partial`, only the
 * sections present in the body are returned (used by update/rename).
 */
const buildTemplateFields = (body = {}, { partial = false } = {}) => {
  const errors = [];
  const fields = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  if (!partial || has('name')) {
    const name = cleanString(body.name, 'name', 80, errors);
    if (!name) errors.push('name is required');
    fields.name = name;
    fields.nameKey = name.toLowerCase();
  }

  if (!partial || has('pickup')) fields.pickup = cleanLocation(body.pickup, 'pickup', errors);
  if (!partial || has('delivery')) fields.delivery = cleanLocation(body.delivery, 'delivery', errors);

  if (has('cargo') || !partial) {
    const cargo = body.cargo && typeof body.cargo === 'object' ? body.cargo : {};
    const weightUnit = isBlank(cargo.weightUnit) ? 'kg' : String(cargo.weightUnit);
    if (!BookingTemplate.WEIGHT_UNITS.includes(weightUnit)) {
      errors.push(`cargo weightUnit must be one of ${BookingTemplate.WEIGHT_UNITS.join(', ')}`);
    }
    fields.cargo = {
      type: cleanString(cargo.type, 'cargo type', 100, errors),
      typeId: cleanString(cargo.typeId, 'cargo typeId', 64, errors),
      weight: cleanNumber(cargo.weight, 'cargo weight', errors),
      weightUnit: BookingTemplate.WEIGHT_UNITS.includes(weightUnit) ? weightUnit : 'kg',
      value: cleanNumber(cargo.value, 'cargo value', errors),
      description: cleanString(cargo.description, 'cargo description', 500, errors)
    };
  }

  if (has('specialInstructions') || !partial) {
    fields.specialInstructions = cleanString(body.specialInstructions, 'specialInstructions', 1000, errors);
  }

  if (has('vehicle') || !partial) {
    const vehicle = body.vehicle && typeof body.vehicle === 'object' ? body.vehicle : {};
    fields.vehicle = {
      vehicleType: cleanString(vehicle.vehicleType, 'vehicleType', 100, errors),
      trailerType: cleanString(vehicle.trailerType, 'trailerType', 100, errors)
    };
  }

  if (has('insurance') || !partial) {
    const insurance = body.insurance && typeof body.insurance === 'object' ? body.insurance : {};
    fields.insurance = {
      required: insurance.required === true || insurance.required === 'true',
      optionId: cleanString(insurance.optionId, 'insurance optionId', 64, errors),
      optionName: cleanString(insurance.optionName, 'insurance optionName', 150, errors),
      coverageType: cleanString(insurance.coverageType, 'insurance coverageType', 50, errors)
    };
  }

  if (has('preferredPaymentMethod') || !partial) {
    const method = isBlank(body.preferredPaymentMethod) ? '' : String(body.preferredPaymentMethod);
    if (method && !BookingTemplate.PAYMENT_METHODS.includes(method)) {
      errors.push('preferredPaymentMethod is not a supported payment method');
    }
    fields.preferredPaymentMethod = BookingTemplate.PAYMENT_METHODS.includes(method) ? method : '';
  }

  return { fields, errors };
};

const findInScope = async (req) => {
  if (!mongoose.isValidObjectId(req.params.id)) return null;
  return BookingTemplate.findOne({ _id: req.params.id, ...scopeFilter(req) });
};

const nameTaken = async (req, nameKey, excludeId = null) => {
  const filter = { ...scopeFilter(req), nameKey };
  if (excludeId) filter._id = { $ne: excludeId };
  return Boolean(await BookingTemplate.findOne(filter));
};

const notFound = (res) => res.status(404).json({ success: false, message: 'Template not found' });

// ---- handlers ----

// GET /api/v1/booking-templates
exports.listTemplates = async (req, res) => {
  try {
    const templates = await BookingTemplate.find(scopeFilter(req))
      .populate('owner', 'fullName')
      .sort({ lastUsedAt: -1, updatedAt: -1 })
      .limit(MAX_TEMPLATES_PER_SCOPE);

    res.json({
      success: true,
      data: templates.map(template => serialize(req, template)),
      meta: { shared: Boolean(getScope(req).corporateAccountId), canCreate: canCreate(req) }
    });
  } catch (error) {
    console.error('List booking templates error:', error);
    res.status(500).json({ success: false, message: 'Failed to load templates' });
  }
};

// GET /api/v1/booking-templates/:id
exports.getTemplate = async (req, res) => {
  try {
    const template = await findInScope(req);
    if (!template) return notFound(res);
    res.json({ success: true, data: serialize(req, template) });
  } catch (error) {
    console.error('Get booking template error:', error);
    res.status(500).json({ success: false, message: 'Failed to load template' });
  }
};

// POST /api/v1/booking-templates
exports.createTemplate = async (req, res) => {
  try {
    if (!canCreate(req)) {
      return res.status(403).json({
        success: false,
        message: 'Your corporate role cannot create booking templates'
      });
    }

    const { fields, errors } = buildTemplateFields(req.body);
    if (errors.length) {
      return res.status(400).json({ success: false, message: errors[0], errors });
    }

    const scope = scopeFilter(req);
    const count = await BookingTemplate.countDocuments(scope);
    if (count >= MAX_TEMPLATES_PER_SCOPE) {
      return res.status(400).json({
        success: false,
        message: `You can keep up to ${MAX_TEMPLATES_PER_SCOPE} templates. Delete one you no longer use first.`
      });
    }
    if (await nameTaken(req, fields.nameKey)) {
      return res.status(409).json({ success: false, message: 'A template with this name already exists' });
    }

    const template = await BookingTemplate.create({
      ...fields,
      owner: getUserId(req),
      corporateAccount: getScope(req).corporateAccountId,
      updatedBy: getUserId(req)
    });

    res.status(201).json({ success: true, data: serialize(req, template) });
  } catch (error) {
    if (error.name === 'ValidationError') {
      return res.status(400).json({ success: false, message: error.message });
    }
    console.error('Create booking template error:', error);
    res.status(500).json({ success: false, message: 'Failed to save template' });
  }
};

// PUT /api/v1/booking-templates/:id
exports.updateTemplate = async (req, res) => {
  try {
    const template = await findInScope(req);
    if (!template) return notFound(res);
    if (!canManage(req, template)) {
      return res.status(403).json({
        success: false,
        message: 'Only the creator or a corporate admin/manager can change this template'
      });
    }

    const { fields, errors } = buildTemplateFields(req.body, { partial: true });
    if (errors.length) {
      return res.status(400).json({ success: false, message: errors[0], errors });
    }
    if (!Object.keys(fields).length) {
      return res.status(400).json({ success: false, message: 'Nothing to update' });
    }
    if (fields.nameKey && fields.nameKey !== template.nameKey &&
        await nameTaken(req, fields.nameKey, template._id)) {
      return res.status(409).json({ success: false, message: 'A template with this name already exists' });
    }

    template.set({ ...fields, updatedBy: getUserId(req) });
    await template.save();

    res.json({ success: true, data: serialize(req, template) });
  } catch (error) {
    if (error.name === 'ValidationError') {
      return res.status(400).json({ success: false, message: error.message });
    }
    console.error('Update booking template error:', error);
    res.status(500).json({ success: false, message: 'Failed to update template' });
  }
};

// DELETE /api/v1/booking-templates/:id
exports.deleteTemplate = async (req, res) => {
  try {
    const template = await findInScope(req);
    if (!template) return notFound(res);
    if (!canManage(req, template)) {
      return res.status(403).json({
        success: false,
        message: 'Only the creator or a corporate admin/manager can delete this template'
      });
    }

    await BookingTemplate.deleteOne({ _id: template._id });
    res.json({ success: true, message: 'Template deleted' });
  } catch (error) {
    console.error('Delete booking template error:', error);
    res.status(500).json({ success: false, message: 'Failed to delete template' });
  }
};

// POST /api/v1/booking-templates/:id/use
// Records that a booking form was prefilled from the template and returns it.
// The booking itself is still created and priced through the normal flow.
exports.useTemplate = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return notFound(res);
    const template = await BookingTemplate.findOneAndUpdate(
      { _id: req.params.id, ...scopeFilter(req) },
      { $inc: { usageCount: 1 }, $set: { lastUsedAt: new Date() } },
      { new: true }
    );
    if (!template) return notFound(res);
    res.json({ success: true, data: serialize(req, template) });
  } catch (error) {
    console.error('Use booking template error:', error);
    res.status(500).json({ success: false, message: 'Failed to load template' });
  }
};

exports.buildTemplateFields = buildTemplateFields;
