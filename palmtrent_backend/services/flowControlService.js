const Booking = require('../models/Booking');
const CorporateAccount = require('../models/CorporateAccount');
const Driver = require('../models/Driver');
const Subscription = require('../models/Subscription');
const Vehicle = require('../models/Vehicle');

const RENTAL_OWNER_AUDIENCES = ['transporter', 'trailer_owner'];
const USABLE_SUBSCRIPTION_PAYMENT_STATUSES = ['paid', 'waived', 'not_required'];

const bookingTransitions = {
  draft: ['pending_payment', 'cancelled'],
  pending_payment: ['payment_confirmed', 'cancelled'],
  payment_confirmed: ['finding_transporter', 'cancelled'],
  pending: ['pending_payment', 'finding_transporter', 'cancelled'],
  finding_transporter: ['transporter_assigned', 'matched', 'cancelled'],
  matched: ['transporter_assigned', 'cancelled'],
  transporter_assigned: ['confirmed', 'en_route_pickup', 'cancelled', 'disputed'],
  confirmed: ['en_route_pickup', 'cancelled', 'disputed'],
  en_route_pickup: ['pickup_started', 'picked_up', 'cancelled', 'disputed'],
  pickup_started: ['picked_up', 'cancelled', 'disputed'],
  picked_up: ['in_progress', 'in_transit', 'disputed'],
  in_progress: ['in_transit', 'arrived_delivery', 'disputed'],
  in_transit: ['arrived_delivery', 'delivered', 'disputed'],
  arrived_delivery: ['delivered', 'disputed'],
  delivered: ['completed', 'disputed'],
  completed: [],
  disputed: ['completed', 'cancelled'],
  cancelled: []
};

const shipmentTransitions = {
  pending_payment: ['payment_confirmed', 'cancelled'],
  payment_confirmed: ['assigned', 'cancelled'],
  assigned: ['en_route_pickup', 'cancelled', 'incident'],
  matched: ['assigned', 'cancelled'],
  en_route_pickup: ['picked_up', 'cancelled', 'incident'],
  picked_up: ['in_transit', 'incident'],
  in_transit: ['arrived_delivery', 'delivered', 'incident'],
  arrived_delivery: ['delivered', 'incident'],
  delivered: ['completed', 'incident'],
  completed: [],
  cancelled: [],
  incident: ['in_transit', 'delivered', 'cancelled']
};

function isPaymentConfirmed(booking) {
  return ['confirmed', 'escrowed', 'released'].includes(booking?.paymentStatus) ||
    ['confirmed', 'escrowed', 'released'].includes(booking?.payment?.status) ||
    Boolean(booking?.paymentConfirmedAt);
}

function assertTransition(map, currentStatus, nextStatus, entityName) {
  if (currentStatus === nextStatus) return;
  const allowed = map[currentStatus] || [];
  if (!allowed.includes(nextStatus)) {
    const error = new Error(`Invalid ${entityName} status transition from '${currentStatus}' to '${nextStatus}'`);
    error.statusCode = 409;
    error.code = 'INVALID_STATUS_TRANSITION';
    throw error;
  }
}

// Trip progress of an assigned booking, in order
const BOOKING_TRIP_PROGRESS = [
  'transporter_assigned', 'confirmed', 'en_route_pickup', 'pickup_started', 'picked_up',
  'in_progress', 'in_transit', 'arrived_delivery', 'delivered', 'completed'
];

// Assigned-booking statuses earlier in the trip than nextStatus. Shipment steps
// update their booking only from these, so a booking only ever moves forward: on
// a multi-vehicle booking the second truck starting pickup must not pull the
// booking back from 'picked_up' to 'en_route_pickup', and a cancelled or
// disputed booking is never revived by a late shipment update.
function bookingStatusesLeadingTo(nextStatus) {
  const index = BOOKING_TRIP_PROGRESS.indexOf(nextStatus);
  return index > 0 ? BOOKING_TRIP_PROGRESS.slice(0, index) : [];
}

function createRequestError(message, statusCode = 400, code) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
}

function assertBookingTransition(currentStatus, nextStatus) {
  assertTransition(bookingTransitions, currentStatus, nextStatus, 'booking');
}

function assertShipmentTransition(currentStatus, nextStatus) {
  assertTransition(shipmentTransitions, currentStatus, nextStatus, 'shipment');
}

// Zimbabwe Class 1/2 licences (and the SADC C/EC codes on foreign licences) cover
// heavy goods vehicles; trucks and truck tractors need one of these.
const COMMERCIAL_LICENCE_CLASSES = ['1', '2', 'c', 'c1', 'ce', 'ec', 'ec1', 'code_10', 'code_14'];
const COMMERCIAL_VEHICLE_CATEGORIES = ['truck', 'tractor'];
const ACTIVE_VEHICLE_SHIPMENT_STATUSES = ['assigned', 'en_route_pickup', 'picked_up', 'in_transit', 'arrived_delivery'];

// Mandatory transporter documents (Verification spec 10.2). Each entry is met by any of its types.
const TRANSPORTER_REQUIRED_DOCUMENTS = [
  { label: 'National ID (front) or passport', types: ['national_id_front', 'passport'] },
  { label: 'National ID (back) or passport', types: ['national_id_back', 'passport'] },
  { label: "Driver's licence (front)", types: ['driver_license_front'] },
  { label: 'Selfie', types: ['selfie'] },
  { label: 'Proof of address', types: ['proof_of_address'] },
  { label: 'Police clearance certificate', types: ['police_clearance'] }
];

// Front, back, both sides and the cargo area; legacy AddVehicle keys are accepted as aliases
const REQUIRED_VEHICLE_PHOTOS = [
  { label: 'Front', types: ['front'] },
  { label: 'Back', types: ['back', 'rear'] },
  { label: 'Left side', types: ['leftSide', 'left'] },
  { label: 'Right side', types: ['rightSide', 'right'] },
  { label: 'Cargo area', types: ['cargoArea', 'cargo'] }
];
const VEHICLE_PHOTO_MAX_AGE_DAYS = 183;

function normalizeLicenceClass(value) {
  return String(value || '').trim().toLowerCase().replace(/^class\s*/, '').replace(/^code[\s_]*/, 'code_');
}

function splitLicenceClasses(classes) {
  const values = Array.isArray(classes) ? classes : [classes];
  return values.flatMap(value => String(value || '').split(/[,;/]/)).map(normalizeLicenceClass).filter(Boolean);
}

function hasCommercialLicence(classes) {
  return splitLicenceClasses(classes).some(value => COMMERCIAL_LICENCE_CLASSES.includes(value));
}

function vehicleRequiresCommercialLicence(vehicle) {
  const category = String(vehicle?.category || '').toLowerCase();
  if (COMMERCIAL_VEHICLE_CATEGORIES.includes(category)) return true;
  return !category && /truck|tractor|horse|lorry/i.test(String(vehicle?.vehicleType?.name || ''));
}

function getLicenceClassIssues(classes, vehicles = [], holder = 'Driver') {
  if (!vehicles.some(vehicleRequiresCommercialLicence) || hasCommercialLicence(classes)) return [];
  return [`${holder}: a Class 2 or higher (commercial) licence is required to drive trucks`];
}

function getUserVerificationIssues(user, role = user?.userType, { vehicles = [] } = {}) {
  const status = user?.verification?.status;
  const verified = user?.isVerified || user?.verification?.isVerified || ['approved', 'verified'].includes(status);
  const issues = [];

  if (user?.status && user.status !== 'active') issues.push('User account is not active');
  if (user?.isActive === false) issues.push('User account is inactive');
  if (!verified && ['transporter', 'corporate'].includes(role)) issues.push(`${role} verification is not approved`);
  if (role === 'transporter') {
    const licence = user?.verification?.driverLicense || {};
    if (!licence.expiryDate) issues.push('Driver licence expiry date is missing');
    else if (new Date(licence.expiryDate) < new Date()) issues.push('Driver license has expired');
    if (!splitLicenceClasses(licence.classes).length) issues.push('Driver licence class is missing');
    else issues.push(...getLicenceClassIssues(licence.classes, vehicles));
  }

  return issues;
}

// Mandatory documents/details still missing from a transporter's verification.
// Admin approval and submission both refuse while this list is not empty.
function getMissingVerificationDocuments(user) {
  const isTransporter = user?.userType === 'transporter' || (user?.roles || []).includes('transporter');
  if (!isTransporter) return [];

  const now = new Date();
  const current = (user?.verification?.documents || [])
    .filter(doc => doc?.url && !(doc.expiryDate && new Date(doc.expiryDate) < now));
  const missing = TRANSPORTER_REQUIRED_DOCUMENTS
    .filter(requirement => !requirement.types.some(type => current.some(doc => doc.type === type)))
    .map(requirement => requirement.label);

  const licence = user?.verification?.driverLicense || {};
  if (!licence.number) missing.push('Driver licence number');
  if (!licence.expiryDate) missing.push('Driver licence expiry date');
  else if (new Date(licence.expiryDate) < now) missing.push('Unexpired driver licence');
  if (!splitLicenceClasses(licence.classes).length) missing.push('Driver licence class');

  return missing;
}

// Mandatory vehicle documents and photos (Verification spec 10.2) that are missing or expired
function getVehicleDocumentGaps(vehicle) {
  const now = new Date();
  const docs = vehicle?.documents || {};
  const isCurrent = doc => Boolean(doc?.document && doc.expiryDate && new Date(doc.expiryDate) >= now);
  const missing = [];

  if (!docs.registration?.document) missing.push('Vehicle registration book (Blue Book)');
  if (!isCurrent(docs.roadworthyCertificate)) missing.push('Current VID roadworthy certificate');
  if (!isCurrent(docs.license)) missing.push('Current ZINARA licence');
  if (!isCurrent({ document: vehicle?.insurance?.document, expiryDate: vehicle?.insurance?.expiryDate })) {
    missing.push('Current insurance certificate');
  }

  // Photos must be refreshed every 6 months
  const oldestAllowed = new Date(now.getTime() - VEHICLE_PHOTO_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
  const photoTypes = new Set((vehicle?.photos || [])
    .filter(photo => photo?.url && !(photo.uploadedAt && new Date(photo.uploadedAt) < oldestAllowed))
    .map(photo => photo.type));
  REQUIRED_VEHICLE_PHOTOS.forEach(requirement => {
    if (!requirement.types.some(type => photoTypes.has(type))) missing.push(`Vehicle photo: ${requirement.label}`);
  });

  return missing;
}

function getVehicleComplianceIssues(vehicle) {
  const now = new Date();
  const issues = [];

  if (!vehicle) issues.push('Vehicle was not found');
  if (vehicle && vehicle.status !== 'available') issues.push('Vehicle is not available');
  if (vehicle?.verification?.status && vehicle.verification.status !== 'approved') issues.push('Vehicle verification is not approved');
  if (vehicle && !vehicle.insurance?.expiryDate) issues.push('Vehicle insurance certificate is missing');
  if (vehicle?.insurance?.expiryDate && new Date(vehicle.insurance.expiryDate) < now) issues.push('Vehicle insurance has expired');
  if (vehicle?.documents?.license?.expiryDate && new Date(vehicle.documents.license.expiryDate) < now) issues.push('Vehicle license has expired');
  if (vehicle?.documents?.roadworthyCertificate?.expiryDate && new Date(vehicle.documents.roadworthyCertificate.expiryDate) < now) issues.push('Roadworthy certificate has expired');

  (vehicle?.documents?.permits || []).forEach(permit => {
    if (permit.expiryDate && new Date(permit.expiryDate) < now) {
      issues.push(`${permit.type || 'Vehicle permit'} has expired`);
    }
  });

  return issues;
}

function getDriverComplianceIssues(driver, { vehicle } = {}) {
  const issues = [];
  if (!driver) issues.push('Driver was not found');
  if (driver && !['available', 'active'].includes(driver.status)) issues.push('Driver is not available');
  if (driver?.availability?.isAvailable === false) issues.push('Driver availability is disabled');
  const licenseExpiry = driver?.licenseExpiry || driver?.license?.expiryDate;
  if (licenseExpiry && new Date(licenseExpiry) < new Date()) issues.push('Driver license has expired');
  if (driver && vehicle) issues.push(...getLicenceClassIssues(driver.licenseClass, [vehicle], driver.fullName || 'Driver'));
  return issues;
}

// Vehicle Safety Checklist (Safety spec 11.1). Critical items block the trip when
// they fail; advisory failures are recorded for follow-up. Optional items may be N/A.
const PRE_TRIP_CHECKLIST_VERSION = '2026-12';
const PRE_TRIP_CHECKLIST_MAX_AGE_HOURS = 24;
const PRE_TRIP_CHECKLIST_ITEMS = [
  { key: 'tyres_inflated', section: 'Tires', label: 'All tires properly inflated', critical: true },
  { key: 'tyre_tread', section: 'Tires', label: 'Tread depth adequate', critical: true },
  { key: 'spare_tyre', section: 'Tires', label: 'Spare tire available and inflated', critical: false },
  { key: 'wheel_nuts', section: 'Tires', label: 'Wheel nuts tight', critical: true },
  { key: 'headlights', section: 'Lights', label: 'Headlights working (low & high beam)', critical: true },
  { key: 'brake_lights', section: 'Lights', label: 'Brake lights working', critical: true },
  { key: 'turn_signals', section: 'Lights', label: 'Turn signals working', critical: true },
  { key: 'hazard_lights', section: 'Lights', label: 'Hazard lights working', critical: true },
  { key: 'brake_pedal', section: 'Brakes', label: 'Brake pedal firm (not spongy)', critical: true },
  { key: 'hand_brake', section: 'Brakes', label: 'Hand brake working', critical: true },
  { key: 'brake_noise', section: 'Brakes', label: 'No unusual noises', critical: false },
  { key: 'engine_oil', section: 'Fluids', label: 'Engine oil level OK', critical: true },
  { key: 'coolant', section: 'Fluids', label: 'Coolant level OK', critical: true },
  { key: 'brake_fluid', section: 'Fluids', label: 'Brake fluid level OK', critical: true },
  { key: 'washer_fluid', section: 'Fluids', label: 'Windscreen washer fluid OK', critical: false },
  { key: 'fire_extinguisher', section: 'Safety equipment', label: 'Fire extinguisher (current, accessible)', critical: true },
  { key: 'warning_triangles', section: 'Safety equipment', label: 'Warning triangles (2)', critical: true },
  { key: 'first_aid_kit', section: 'Safety equipment', label: 'First aid kit', critical: false },
  { key: 'hi_vis_vest', section: 'Safety equipment', label: 'High-visibility vest', critical: false },
  { key: 'wheel_chocks', section: 'Safety equipment', label: 'Wheel chocks (if applicable)', critical: false, optional: true },
  { key: 'cargo_clean', section: 'Cargo area', label: 'Clean and dry', critical: false },
  { key: 'cargo_no_protrusions', section: 'Cargo area', label: 'No protruding objects', critical: true },
  { key: 'securing_equipment', section: 'Cargo area', label: 'Securing equipment available (straps, ropes)', critical: true },
  { key: 'tarpaulin', section: 'Cargo area', label: 'Tarpaulin (if needed)', critical: false, optional: true },
  { key: 'doc_driver_licence', section: 'Documents', label: "Driver's license", critical: true },
  { key: 'doc_registration', section: 'Documents', label: 'Vehicle registration', critical: true },
  { key: 'doc_insurance', section: 'Documents', label: 'Insurance certificate', critical: true },
  { key: 'doc_vid', section: 'Documents', label: 'VID certificate', critical: true },
  { key: 'phone_charged', section: 'Phone & GPS', label: 'Phone charged (80%+)', critical: false },
  { key: 'gps_working', section: 'Phone & GPS', label: 'GPS working', critical: true },
  { key: 'emergency_contacts', section: 'Phone & GPS', label: 'Emergency contacts saved', critical: false }
];

function parseChecklistAnswer(value) {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

// Grades a submitted checklist against the template. Labels and criticality always
// come from the template, never from the client.
function evaluatePreTripChecklist(submitted = []) {
  const answers = new Map((Array.isArray(submitted) ? submitted : [])
    .filter(item => item && item.key)
    .map(item => [String(item.key), item]));
  const result = { items: [], missing: [], criticalFailures: [], advisoryFailures: [] };

  PRE_TRIP_CHECKLIST_ITEMS.forEach(template => {
    const answer = answers.get(template.key);
    const notApplicable = Boolean(template.optional && answer?.notApplicable);
    const passed = notApplicable ? undefined : parseChecklistAnswer(answer?.passed);
    if (!notApplicable && passed === undefined) {
      result.missing.push(template.label);
      return;
    }
    if (passed === false) (template.critical ? result.criticalFailures : result.advisoryFailures).push(template.label);
    result.items.push({
      key: template.key,
      label: template.label,
      section: template.section,
      critical: template.critical,
      passed,
      notApplicable,
      notes: answer?.notes ? String(answer.notes).slice(0, 500) : undefined
    });
  });

  result.passed = !result.missing.length && !result.criticalFailures.length;
  return result;
}

// Why a shipment may not be picked up yet: the latest pre-trip checklist for it must
// exist, have no failed critical item, be recent, and cover the shipment's vehicle.
async function getPreTripChecklistIssues(shipment) {
  const SafetyReport = require('../models/SafetyReport');
  const report = await SafetyReport.findOne({ shipment: shipment._id, type: 'pre_trip_checklist' }).sort({ createdAt: -1 });
  if (!report) return ['Complete the pre-trip vehicle safety checklist for this trip before pickup'];

  const issues = [];
  if (!report.preTrip?.passed) {
    const failed = report.preTrip?.criticalFailures || [];
    issues.push(failed.length
      ? `Pre-trip safety checklist failed (${failed.join(', ')}); fix these and submit the checklist again`
      : 'Submit the pre-trip safety checklist again');
  }
  if (report.createdAt && Date.now() - new Date(report.createdAt).getTime() > PRE_TRIP_CHECKLIST_MAX_AGE_HOURS * 60 * 60 * 1000) {
    issues.push(`The pre-trip safety checklist is older than ${PRE_TRIP_CHECKLIST_MAX_AGE_HOURS} hours; complete it again before this trip`);
  }
  if (shipment.vehicle && report.vehicle && report.vehicle.toString() !== shipment.vehicle.toString()) {
    issues.push('The pre-trip safety checklist was completed for a different vehicle');
  }
  return issues;
}

async function assertPreTripChecklistPassed(shipment) {
  const issues = await getPreTripChecklistIssues(shipment);
  if (issues.length) throw createEligibilityError(issues.join('; '), 'PRE_TRIP_CHECKLIST_REQUIRED');
}

function createEligibilityError(message, code = 'TRANSPORTER_INELIGIBLE') {
  const error = new Error(message);
  error.statusCode = 403;
  error.code = code;
  return error;
}

function isSubscriptionUsable(subscription) {
  if (!subscription) return false;
  if (subscription.status !== 'active') return false;

  const paymentStatus = subscription.payment?.status || 'pending';
  if (!USABLE_SUBSCRIPTION_PAYMENT_STATUSES.includes(paymentStatus)) return false;

  if (subscription.currentPeriodEnd && new Date(subscription.currentPeriodEnd) < new Date()) return false;

  return true;
}

async function getActiveUserSubscription(userId, audience = 'transporter') {
  const compatibleAudiences = audience === 'transporter'
    ? ['transporter', 'trailer_owner']
    : [audience];

  return Subscription.findOne({
    user: userId,
    audience: { $in: compatibleAudiences },
    status: 'active'
  }).populate('plan');
}

async function getUsableRentalOwnerIds(ownerIds = null, audiences = RENTAL_OWNER_AUDIENCES) {
  const query = {
    audience: { $in: audiences },
    status: 'active',
    'payment.status': { $in: USABLE_SUBSCRIPTION_PAYMENT_STATUSES },
    $or: [
      { currentPeriodEnd: { $exists: false } },
      { currentPeriodEnd: null },
      { currentPeriodEnd: { $gte: new Date() } }
    ]
  };

  if (Array.isArray(ownerIds)) {
    const uniqueOwnerIds = [...new Set(ownerIds.filter(Boolean).map(id => id.toString()))];
    if (!uniqueOwnerIds.length) return [];
    query.user = { $in: uniqueOwnerIds };
  }

  const subscriptions = await Subscription.find(query).select('user').lean();
  return subscriptions.map(subscription => subscription.user);
}

async function getUsableRentalOwnerIdSet(ownerIds = null, audiences = RENTAL_OWNER_AUDIENCES) {
  const usableOwnerIds = await getUsableRentalOwnerIds(ownerIds, audiences);
  return new Set(usableOwnerIds.map(ownerId => ownerId.toString()));
}

async function getRentalOwnerSubscriptionIssues(ownerId) {
  const usableOwnerIds = await getUsableRentalOwnerIdSet([ownerId]);
  if (usableOwnerIds.has(ownerId.toString())) return [];
  return ['An active paid transporter or trailer owner subscription is required before this asset can be listed for rental'];
}

async function assertRentalOwnerCanList(ownerId) {
  const issues = await getRentalOwnerSubscriptionIssues(ownerId);
  if (issues.length) {
    throw createEligibilityError(issues.join('; '), 'RENTAL_OWNER_SUBSCRIPTION_REQUIRED');
  }
}

async function getSubscriptionEligibilityIssues(userId, audience = 'transporter') {
  const subscription = await getActiveUserSubscription(userId, audience);
  if (isSubscriptionUsable(subscription)) return [];

  if (!subscription) {
    return [`Active ${audience.replace('_', ' ')} subscription is required`];
  }

  const issues = [];
  if (subscription.payment?.status && !['paid', 'waived', 'not_required'].includes(subscription.payment.status)) {
    issues.push('Subscription payment must be confirmed');
  }
  if (subscription.currentPeriodEnd && new Date(subscription.currentPeriodEnd) < new Date()) {
    issues.push('Subscription period has expired');
  }
  if (subscription.status !== 'active') {
    issues.push('Subscription is not active');
  }

  return issues.length ? issues : [`Active ${audience.replace('_', ' ')} subscription is required`];
}

async function assertTransporterEligible(transporterId) {
  const transporter = await require('../models/User').findById(transporterId);
  const issues = getUserVerificationIssues(transporter, 'transporter');
  issues.push(...await getSubscriptionEligibilityIssues(transporterId, 'transporter'));

  // Unpaid cash commission past its grace period blocks new jobs until it is paid
  const overdue = await require('./cashCommissionService').getOverdueCommissions(transporterId);
  if (overdue.length) {
    const owed = overdue.reduce((sum, booking) => sum + Number(booking.commission?.amount || 0), 0);
    issues.push(`USD ${owed.toFixed(2)} commission is overdue on ${overdue.map(b => b.bookingReference).join(', ')}; pay it to accept new jobs`);
  }
  if (issues.length) throw createEligibilityError(`Transporter is not eligible: ${issues.join('; ')}`);
  return transporter;
}

async function assertVehicleAssignable(vehicleId, ownerId) {
  const vehicle = await Vehicle.findById(vehicleId);
  const issues = getVehicleComplianceIssues(vehicle);
  if (vehicle?.owner?.toString() !== ownerId.toString()) issues.push('Vehicle does not belong to this account');

  const activeShipment = await require('../models/Shipment').findOne({
    vehicle: vehicleId,
    status: { $in: ACTIVE_VEHICLE_SHIPMENT_STATUSES }
  }).select('_id bookingReference status');
  if (activeShipment) issues.push(`Vehicle is already assigned to active shipment ${activeShipment.bookingReference}`);

  if (issues.length) throw createRequestError(`Vehicle cannot be assigned: ${issues.join('; ')}`, 400, 'VEHICLE_NOT_ASSIGNABLE');
  return vehicle;
}

// Used when a job is accepted without a vehicle selection: returns the owner's first
// approved, compliant vehicle that is not on another trip, or explains why none qualify.
// excludeIds skips vehicles already picked for other slots of the same job.
async function findAssignableVehicle(ownerId, { excludeIds = [] } = {}) {
  const excluded = new Set(excludeIds.filter(Boolean).map(id => id.toString()));
  const vehicles = (await Vehicle.find({ owner: ownerId }))
    .filter(vehicle => !excluded.has(vehicle._id?.toString()));
  if (!vehicles.length) {
    throw createEligibilityError(
      excluded.size
        ? 'Not enough approved vehicles for every truck this job needs'
        : 'Add a vehicle and get it approved before accepting jobs',
      'VEHICLE_REQUIRED'
    );
  }

  const busyShipments = await require('../models/Shipment').find({
    vehicle: { $in: vehicles.map(vehicle => vehicle._id) },
    status: { $in: ACTIVE_VEHICLE_SHIPMENT_STATUSES }
  }).select('vehicle');
  const busyVehicleIds = new Set(busyShipments.map(shipment => shipment.vehicle?.toString()));

  const reasons = [];
  for (const vehicle of vehicles) {
    const issues = getVehicleComplianceIssues(vehicle);
    if (busyVehicleIds.has(vehicle._id.toString())) issues.push('Vehicle is on another active shipment');
    if (!issues.length) return vehicle;
    reasons.push(`${vehicle.registrationNumber || 'Vehicle'}: ${issues.join(', ')}`);
  }
  throw createEligibilityError(`No approved, compliant vehicle is available for this job (${reasons.join('; ')})`, 'VEHICLE_REQUIRED');
}

// Trucks need a Class 2+ licence: the assigned roster driver's, or the transporter's
// own when nobody is assigned to the vehicle.
async function assertLicenceCoversVehicles(transporter, vehicles = []) {
  const issues = [];
  const selfDriven = vehicles.filter(vehicle => !vehicle?.assignedDriver);
  if (transporter && selfDriven.length) {
    issues.push(...getLicenceClassIssues(transporter.verification?.driverLicense?.classes, selfDriven, 'Your licence'));
  }
  for (const vehicle of vehicles.filter(item => item?.assignedDriver)) {
    const driver = await Driver.findById(vehicle.assignedDriver);
    if (driver) issues.push(...getLicenceClassIssues(driver.licenseClass, [vehicle], driver.fullName || 'The assigned driver'));
  }
  if (issues.length) throw createEligibilityError(`Licence check failed: ${issues.join('; ')}`, 'LICENCE_CLASS_REQUIRED');
}

async function assertDriverAssignable(driverId, ownerId) {
  const driver = await Driver.findById(driverId);
  const issues = getDriverComplianceIssues(driver);
  if (driver?.owner?.toString() !== ownerId.toString()) issues.push('Driver does not belong to this account');
  if (driver?.assignedVehicle) issues.push('Driver is already assigned to a vehicle');
  if (issues.length) throw createRequestError(`Driver cannot be assigned: ${issues.join('; ')}`, 400, 'DRIVER_NOT_ASSIGNABLE');
  return driver;
}

// A vehicle goes 'in_use' when a job is accepted; once it carries no active
// shipment (delivered, cancelled or reassigned) it is available for the next job.
// Vehicles an owner put into maintenance or deactivated are left alone.
async function releaseIdleVehicles(vehicleIds = []) {
  const ids = [...new Set(vehicleIds.filter(Boolean).map(id => (id._id || id).toString()))];
  if (!ids.length) return [];

  const Shipment = require('../models/Shipment');
  const busy = await Shipment.find({
    vehicle: { $in: ids },
    status: { $in: ACTIVE_VEHICLE_SHIPMENT_STATUSES }
  }).select('vehicle');
  const busyIds = new Set(busy.map(shipment => shipment.vehicle?.toString()).filter(Boolean));
  const idle = ids.filter(id => !busyIds.has(id));
  if (idle.length) {
    await Vehicle.updateMany({ _id: { $in: idle }, status: 'in_use' }, { status: 'available' });
  }
  return idle;
}

async function assertBookingReadyForMatching(booking) {
  const isCashCollection = require('./cashCommissionService').isCashCollectionBooking(booking);
  if (!isPaymentConfirmed(booking) && !isCashCollection) {
    throw createRequestError('Payment must be confirmed before matching or broadcasting');
  }
  if (!['payment_confirmed', 'pending', 'finding_transporter'].includes(booking.status)) {
    throw createRequestError(`Booking cannot be matched from status '${booking.status}'`, 409);
  }
}

async function assertCorporateCanBook(user, amount = 0) {
  if (user.userType !== 'corporate' && !user.corporateAccount) return null;

  const account = await CorporateAccount.findOne({
    $or: [
      { _id: user.corporateAccount },
      { user: user._id || user.id },
      { 'settings.allowedUsers.user': user._id || user.id }
    ]
  });

  if (!account) throw createRequestError('Corporate account was not found', 403);
  if (account.status === 'suspended' && account.billingHold?.suspendedForNonPayment) {
    throw createRequestError('Corporate account is suspended for an unpaid invoice. Settle it to resume bookings.', 403);
  }
  if (account.status !== 'active') throw createRequestError('Corporate account must be active before booking shipments', 403);

  // Overdue month-end invoices pause new bookings (How it works §4.4).
  const { getBookingRestriction } = require('./corporateInvoiceService');
  const restriction = await getBookingRestriction(account);
  if (restriction.restricted) throw createRequestError(restriction.reason, 403);

  const maxBookingValue = account.settings?.maxBookingValue || Number.MAX_SAFE_INTEGER;
  if (amount > maxBookingValue) throw createRequestError(`Booking value exceeds corporate max booking value of ${maxBookingValue}`);

  const availableCredit = (account.creditLimit || 0) - (account.currentBalance || 0);
  if (account.preferredPaymentMethod !== 'bank_transfer' && amount > availableCredit) {
    throw createRequestError(`Booking value exceeds available corporate credit of ${availableCredit}`);
  }

  return account;
}

async function reserveCorporateCredit(corporateAccountId, amount) {
  if (!corporateAccountId || !amount) return;
  await CorporateAccount.findByIdAndUpdate(corporateAccountId, { $inc: { currentBalance: amount } });
}

async function releaseCorporateCredit(corporateAccountId, amount) {
  if (!corporateAccountId || !amount) return;
  await CorporateAccount.findByIdAndUpdate(corporateAccountId, { $inc: { currentBalance: -Math.abs(amount) } });
}

module.exports = {
  bookingTransitions,
  shipmentTransitions,
  isPaymentConfirmed,
  assertBookingTransition,
  assertShipmentTransition,
  bookingStatusesLeadingTo,
  releaseIdleVehicles,
  getUserVerificationIssues,
  getMissingVerificationDocuments,
  getVehicleDocumentGaps,
  getVehicleComplianceIssues,
  getDriverComplianceIssues,
  hasCommercialLicence,
  vehicleRequiresCommercialLicence,
  PRE_TRIP_CHECKLIST_ITEMS,
  PRE_TRIP_CHECKLIST_VERSION,
  PRE_TRIP_CHECKLIST_MAX_AGE_HOURS,
  evaluatePreTripChecklist,
  getPreTripChecklistIssues,
  assertPreTripChecklistPassed,
  findAssignableVehicle,
  assertLicenceCoversVehicles,
  getSubscriptionEligibilityIssues,
  getUsableRentalOwnerIds,
  getUsableRentalOwnerIdSet,
  getRentalOwnerSubscriptionIssues,
  isSubscriptionUsable,
  assertTransporterEligible,
  assertRentalOwnerCanList,
  assertVehicleAssignable,
  assertDriverAssignable,
  assertBookingReadyForMatching,
  assertCorporateCanBook,
  reserveCorporateCredit,
  releaseCorporateCredit
};
