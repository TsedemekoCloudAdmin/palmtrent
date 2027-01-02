const mongoose = require('mongoose');
const net = require('net');
const QRCode = require('qrcode');
const CourierShipment = require('../models/CourierShipment');
const Depot = require('../models/Depot');
const Booking = require('../models/Booking');
const User = require('../models/User');
const notificationService = require('../services/notificationService');
const { isPlatformAdministrator } = require('../middleware/auth');
const { sendSMS } = require('../utils/sendSMS');
const {
  quoteCourier,
  getCourierRates,
  payForwardDepositFor,
  balanceDueOf,
  round2,
  normalizePhone,
  pushHistory,
  notifyCourierParties,
  createLastMileJob,
  syncCourierFromBooking
} = require('../services/courierService');

const PUBLIC_TRACKING_BASE = process.env.FRONTEND_URL || 'https://app.palmtrent.com';
const QR_ENDPOINT = process.env.QR_IMAGE_ENDPOINT || 'https://api.qrserver.com/v1/create-qr-code/?size=320x320&data=';

// ---- helpers ---------------------------------------------------------------

function totalWeightOf(items = []) {
  return (items || []).reduce((sum, it) => sum + (Number(it.weight) || 0) * (Number(it.quantity) || 1), 0);
}

// The public tracking page on the web app (labels printed before this used /track/,
// which the web app also serves)
const trackingUrlFor = (reference) => `${PUBLIC_TRACKING_BASE}/tracking/${reference}`;

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Agents (clerks only at their own depot), the sender and users the sender
// shared with may see a shipment
const canViewShipment = (shipment, user) => {
  const uid = String(user.id || user._id);
  return (canAgentManage(user) && !depotAccessError(user, shipment, 'either'))
    || String(shipment.sender?.user || '') === uid
    || (shipment.sharedWith || []).some(id => String(id) === uid);
};

function generateReference() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = Math.floor(Math.random() * 1296).toString(36).toUpperCase().padStart(2, '0');
  return `CR-${stamp}${rand}`;
}

// Generate a QR PNG data URI locally (no external service).
async function generateQrDataUri(text) {
  try {
    return await QRCode.toDataURL(text, { margin: 1, width: 320, errorCorrectionLevel: 'Q' });
  } catch (error) {
    console.error('QR generation error:', error.message);
    return null;
  }
}

// Ensure the shipment has a locally-generated QR; backfill older records.
async function ensureQr(shipment) {
  if (!shipment.qrImage) {
    shipment.qrImage = await generateQrDataUri(trackingUrlFor(shipment.reference));
    if (shipment.qrImage && typeof shipment.save === 'function') {
      try { await shipment.save(); } catch (e) { /* non-fatal */ }
    }
  }
  return shipment.qrImage;
}

function buildLabel(shipment) {
  const trackingUrl = trackingUrlFor(shipment.reference);
  return {
    code: shipment.reference,
    trackingUrl,
    // Prefer the locally-generated QR; fall back to the external endpoint only
    // if generation was unavailable.
    qrImageUrl: shipment.qrImage || `${QR_ENDPOINT}${encodeURIComponent(shipment.reference)}`,
    sender: shipment.sender?.name,
    recipient: shipment.recipient?.name,
    recipientPhone: shipment.recipient?.phone,
    origin: shipment.originName,
    destination: shipment.destinationName,
    deliveryPreference: shipment.deliveryPreference,
    balanceDue: balanceDueOf(shipment),
    packageCount: shipment.packageCount,
    totalWeight: shipment.totalWeight,
    items: shipment.items,
    issuedAt: shipment.createdAt
  };
}

// ---- ZPL (Zebra label printers) -------------------------------------------

// Strip ZPL control chars and clamp length so field data can't break the format.
const zsafe = (v, max = 40) => String(v == null ? '' : v).replace(/[\^~]/g, ' ').slice(0, max);

// Build a ZPL II label (~100x150mm @ 203dpi). The QR is rendered natively by the
// printer via ^BQ, so no raster image is needed. `copies` prints one label per
// item/package via the ^PQ command.
function buildZpl(shipment, copies = 1) {
  const isDelivery = shipment.deliveryPreference === 'delivery';
  const tag = isDelivery ? 'DELIVER' : 'COLLECT';
  const trackingUrl = trackingUrlFor(shipment.reference);
  const qty = Math.max(1, Math.min(50, Number(copies) || 1));
  return [
    '^XA',
    '^CI28',
    `^PQ${qty},0,0,N`,
    '^PW812',
    '^LL1218',
    '^LH0,0',
    '^FO30,30^A0N,70,70^FDPALMTRENT^FS',
    '^FO520,25^GB260,80,80^FS',
    `^FO545,40^A0N,50,50^FR^FD${tag}^FS`,
    `^FO250,130^BQN,2,9^FDQA,${zsafe(trackingUrl, 120)}^FS`,
    `^FO30,510^A0N,95,95^FD${zsafe(shipment.reference, 18)}^FS`,
    `^FO30,625^A0N,42,42^FDFROM ${zsafe((shipment.originName || '').toUpperCase(), 28)}^FS`,
    `^FO30,680^A0N,60,60^FDTO ${zsafe((shipment.destinationName || '').toUpperCase(), 26)}^FS`,
    '^FO30,765^GB752,4,4^FS',
    '^FO30,785^A0N,36,36^FDRECIPIENT^FS',
    `^FO30,828^A0N,80,80^FD${zsafe(shipment.recipient?.name, 22)}^FS`,
    `^FO30,918^A0N,55,55^FD${zsafe(shipment.recipient?.phone, 20)}^FS`,
    '^FO30,995^GB752,4,4^FS',
    `^FO30,1010^A0N,44,44^FD${shipment.packageCount || 1} ITEMS   ${Number(shipment.totalWeight || 0)} KG   ${tag}^FS`,
    `^FO30,1070^A0N,34,34^FDFROM: ${zsafe(shipment.sender?.name, 30)}^FS`,
    ...(balanceDueOf(shipment) > 0 ? [`^FO30,1120^A0N,44,44^FDBALANCE DUE USD ${balanceDueOf(shipment).toFixed(2)}^FS`] : []),
    '^XZ'
  ].join('\n');
}

// Send raw ZPL to a networked label printer (Zebra raw TCP port 9100).
function sendRawToPrinter(host, port, data) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port, timeout: 5000 }, () => {
      socket.write(data, () => socket.end());
    });
    socket.on('error', reject);
    socket.on('timeout', () => { socket.destroy(); reject(new Error('Connection timed out')); });
    socket.on('close', () => resolve());
  });
}

// Extra SMS contacts the sender may add to one shipment
const MAX_ALTERNATE_CONTACTS = 5;

// Label printers listen on the raw-print ports; anything else (or a hostname,
// loopback or cloud metadata address) would let the server be used to reach
// arbitrary internal services.
function printerTargetError(host, port) {
  if (!net.isIP(String(host || ''))) return 'printerIp must be an IP address';
  if (!(Number.isInteger(port) && port >= 9100 && port <= 9109)) return 'port must be a raw print port (9100-9109)';
  const ip = String(host);
  if (/^(127\.|0\.|169\.254\.)/.test(ip) || ip === '::1' || /^fe80:/i.test(ip) || ip === '::') {
    return 'printerIp is not an allowed printer address';
  }
  return null;
}

function canAgentManage(user) {
  return ['clerk', 'admin'].includes(user.userType);
}

// Platform admins handle any parcel. A clerk handles only parcels that leave
// from or arrive at the depot on their account (set in admin Users).
function isDepotScoped(user) {
  return canAgentManage(user) && !isPlatformAdministrator(user);
}

// An id, ObjectId or populated document as a string ('' when there is none)
const idOf = (value) => {
  if (!value) return '';
  if (typeof value === 'object' && typeof value.toHexString !== 'function') return value._id ? String(value._id) : '';
  return String(value);
};

const NO_DEPOT_MESSAGE = 'Your account is not linked to a depot yet. Ask an administrator to assign your depot.';
const DEPOT_MESSAGES = {
  origin: 'Only the depot this parcel was booked in at can do this.',
  destination: 'Only the destination depot can do this.',
  either: 'This parcel does not leave from or arrive at your depot.'
};

// null when allowed, otherwise the reason. side: 'origin', 'destination' or
// 'either'. Parcels booked before depots were required may have no depot on a
// side; that side can still be handled by any clerk.
function depotAccessError(user, shipment, side = 'either') {
  if (!isDepotScoped(user)) return null;
  const depot = idOf(user.depot);
  if (!depot) return NO_DEPOT_MESSAGE;
  const origin = idOf(shipment.originDepot);
  const destination = idOf(shipment.destinationDepot);
  const atOrigin = !origin || origin === depot;
  const atDestination = !destination || destination === depot;
  const allowed = side === 'origin' ? atOrigin
    : side === 'destination' ? atDestination
      : origin === depot || destination === depot || (!origin && !destination);
  return allowed ? null : DEPOT_MESSAGES[side];
}

// Sends the 403 and returns true when the clerk is at the wrong depot
function denyOtherDepot(res, user, shipment, side) {
  const message = depotAccessError(user, shipment, side);
  if (!message) return false;
  res.status(403).json({ success: false, code: message === NO_DEPOT_MESSAGE ? 'DEPOT_NOT_ASSIGNED' : 'OTHER_DEPOT', message });
  return true;
}

// ---- depots ----------------------------------------------------------------

// Clerks are stored either with platformRole clerk or userType clerk
const CLERK_MATCH = [{ platformRole: 'clerk' }, { userType: 'clerk' }];

exports.listDepots = async (req, res) => {
  try {
    // Admins managing depots can ask for closed ones too, with how many clerks work at each
    const includeInactive = ['1', 'true'].includes(String(req.query?.all)) && isPlatformAdministrator(req.user);
    const depots = await Depot.find(includeInactive ? {} : { isActive: true }).sort({ city: 1, name: 1 });
    if (!includeInactive) {
      // A clerk's own depot, so the forms can fix the origin to it
      return res.json({ success: true, data: depots, myDepot: isDepotScoped(req.user) ? (idOf(req.user.depot) || null) : undefined });
    }
    const counts = await User.aggregate([
      { $match: { $or: CLERK_MATCH, depot: { $ne: null } } },
      { $group: { _id: '$depot', count: { $sum: 1 } } }
    ]);
    const clerksByDepot = new Map(counts.map(row => [String(row._id), row.count]));
    const data = depots.map(depot => {
      const plain = typeof depot.toObject === 'function' ? depot.toObject() : { ...depot };
      return { ...plain, clerkCount: clerksByDepot.get(String(plain._id)) || 0 };
    });
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Only these depot fields can be set from the admin screens
const DEPOT_FIELDS = ['name', 'code', 'city', 'address', 'phone', 'coordinates', 'isActive'];
const pickDepotFields = (body = {}) => {
  const out = {};
  for (const field of DEPOT_FIELDS) {
    if (body[field] === undefined) continue;
    out[field] = typeof body[field] === 'string' ? body[field].trim() : body[field];
  }
  if (out.isActive !== undefined) out.isActive = out.isActive === true || out.isActive === 'true';
  return out;
};

const depotSaveError = (res, error) => res.status(error.code === 11000 || error.name === 'ValidationError' ? 400 : 500).json({
  success: false,
  message: error.code === 11000 ? 'A depot with this code already exists' : error.message
});

exports.createDepot = async (req, res) => {
  try {
    if (!isPlatformAdministrator(req.user)) {
      return res.status(403).json({ success: false, message: 'Only admins can create depots' });
    }
    const fields = pickDepotFields(req.body);
    if (!fields.name || !fields.code || !fields.city) {
      return res.status(400).json({ success: false, message: 'Name, code and city are required' });
    }
    const depot = await Depot.create({ ...fields, createdBy: req.user.id });
    res.status(201).json({ success: true, data: depot });
  } catch (error) {
    depotSaveError(res, error);
  }
};

// Edit a depot, or close/reopen it (isActive). Closed depots disappear from the
// shipment forms; parcels already booked through them are unaffected.
exports.updateDepot = async (req, res) => {
  try {
    if (!isPlatformAdministrator(req.user)) {
      return res.status(403).json({ success: false, message: 'Only admins can change depots' });
    }
    const fields = pickDepotFields(req.body);
    for (const required of ['name', 'code', 'city']) {
      if (fields[required] !== undefined && !fields[required]) {
        return res.status(400).json({ success: false, message: 'Name, code and city cannot be empty' });
      }
    }
    const depot = await Depot.findById(req.params.id);
    if (!depot) return res.status(404).json({ success: false, message: 'Depot not found' });
    Object.assign(depot, fields);
    await depot.save();
    let warning;
    if (fields.isActive === false) {
      const clerks = await User.countDocuments({ $or: CLERK_MATCH, depot: depot._id });
      if (clerks) warning = `Depot closed. ${clerks} clerk(s) are still assigned to it; move them to another depot under Users.`;
    }
    res.json({ success: true, data: depot, message: warning || 'Depot saved', warning });
  } catch (error) {
    depotSaveError(res, error);
  }
};

// Live weight-based quote for the create form.
exports.quote = async (req, res) => {
  try {
    const totalWeight = req.body.totalWeight != null ? Number(req.body.totalWeight) : totalWeightOf(req.body.items);
    res.json({ success: true, data: await quoteCourier({ totalWeight, deliveryPreference: req.body.deliveryPreference }) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ---- shipment lifecycle ----------------------------------------------------

exports.createShipment = async (req, res) => {
  try {
    if (!canAgentManage(req.user)) {
      return res.status(403).json({ success: false, message: 'Only PalmTrent agents can create courier shipments' });
    }
    // A clerk books parcels in at their own depot, for a named destination depot
    const scoped = isDepotScoped(req.user);
    if (scoped) {
      const ownDepot = idOf(req.user.depot);
      if (!ownDepot) return res.status(403).json({ success: false, code: 'DEPOT_NOT_ASSIGNED', message: NO_DEPOT_MESSAGE });
      if (req.body.originDepot && idOf(req.body.originDepot) !== ownDepot) {
        return res.status(403).json({ success: false, code: 'OTHER_DEPOT', message: 'Parcels can only be booked in at your own depot.' });
      }
      if (!req.body.destinationDepot) {
        return res.status(400).json({ success: false, message: 'Choose the destination depot so it can receive the parcel.' });
      }
      req.body.originDepot = ownDepot;
    }

    const {
      originDepot, destinationDepot, originName, destinationName,
      sender, recipient, alternateContacts = [], items = [],
      deliveryPreference, deliveryAddress, pricing = {}, bus = {}
    } = req.body;

    if (!sender?.name || !sender?.phone) {
      return res.status(400).json({ success: false, message: "Sender name and phone are required" });
    }
    if (!recipient?.name || !recipient?.phone) {
      return res.status(400).json({ success: false, message: "Recipient name and phone are required" });
    }
    if (!['collection', 'delivery'].includes(deliveryPreference)) {
      return res.status(400).json({ success: false, message: 'deliveryPreference must be collection or delivery' });
    }
    if (deliveryPreference === 'delivery' && !deliveryAddress?.address) {
      return res.status(400).json({ success: false, message: 'A delivery address is required for delivery shipments' });
    }
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ success: false, message: 'At least one item is required' });
    }
    // Weights and quantities drive the charge: no negative or nonsense values
    const badItem = items.find(it => !it || !String(it.description || '').trim() ||
      (it.weight != null && !(Number(it.weight) >= 0)) ||
      (it.quantity != null && !(Number.isInteger(Number(it.quantity)) && Number(it.quantity) >= 1)));
    if (badItem) {
      return res.status(400).json({ success: false, message: 'Each item needs a description, a weight of 0 kg or more and a whole quantity of at least 1' });
    }

    sender.phone = normalizePhone(sender.phone);
    recipient.phone = normalizePhone(recipient.phone);

    // Link a registered sender by phone so they can track in-app.
    let senderUser = null;
    if (sender.phone) senderUser = await User.findOne({ phone: sender.phone }).select('_id');

    const validId = (value) => value && mongoose.Types.ObjectId.isValid(String(value));
    const [originDepotDoc, destinationDepotDoc] = await Promise.all([
      validId(req.body.originDepot) ? Depot.findById(req.body.originDepot) : null,
      validId(destinationDepot) ? Depot.findById(destinationDepot) : null
    ]);
    if (destinationDepot && !destinationDepotDoc) {
      return res.status(400).json({ success: false, message: 'The destination depot was not found.' });
    }
    if (scoped && !originDepotDoc) {
      return res.status(403).json({ success: false, code: 'DEPOT_NOT_ASSIGNED', message: NO_DEPOT_MESSAGE });
    }

    const totalWeight = totalWeightOf(items);
    const packageCount = items.reduce((sum, it) => sum + (Number(it.quantity) || 1), 0);

    // Charge per weight. The agent may override the computed amount if needed.
    const quote = await quoteCourier({ totalWeight, deliveryPreference });
    const chargeAmount = Number(pricing.amount) > 0 ? round2(pricing.amount) : quote.amount;

    // The sender pays when handing the goods in: in full, or, when the recipient
    // will pay the balance on collection, at least the platform deposit
    const paymentOption = pricing.paymentOption === 'pay_forward' ? 'pay_forward' : 'full';
    if (paymentOption === 'pay_forward' && deliveryPreference !== 'collection') {
      return res.status(400).json({ success: false, message: 'Pay forward is only available when the recipient collects at the depot. Deliveries are paid in full at hand-in.' });
    }
    const depositRequired = paymentOption === 'pay_forward'
      ? payForwardDepositFor(chargeAmount, await getCourierRates())
      : chargeAmount;
    // Older app builds sent paymentStatus 'paid' instead of the amount received
    const amountReceived = pricing.amountReceived !== undefined
      ? round2(pricing.amountReceived)
      : (pricing.paymentStatus === 'paid' ? chargeAmount : 0);
    if (!(amountReceived > 0) && depositRequired > 0) {
      return res.status(402).json({
        success: false,
        code: 'PAYMENT_REQUIRED',
        message: paymentOption === 'pay_forward'
          ? `Take a deposit of at least USD ${depositRequired.toFixed(2)} before accepting the goods.`
          : `Take payment of USD ${chargeAmount.toFixed(2)} before accepting the goods.`
      });
    }
    if (amountReceived + 0.005 < depositRequired) {
      return res.status(402).json({
        success: false,
        code: 'PAYMENT_REQUIRED',
        message: paymentOption === 'pay_forward'
          ? `The deposit must be at least USD ${depositRequired.toFixed(2)} (received USD ${amountReceived.toFixed(2)}).`
          : `Payment in full is USD ${chargeAmount.toFixed(2)} (received USD ${amountReceived.toFixed(2)}).`
      });
    }
    const amountPaid = Math.min(amountReceived, chargeAmount);
    const paidInFull = amountPaid + 0.005 >= chargeAmount;
    const paymentMethod = String(pricing.paymentMethod || 'cash').slice(0, 40);

    const reference = generateReference();
    const qrImage = await generateQrDataUri(trackingUrlFor(reference));

    const shipment = await CourierShipment.create({
      reference,
      qrImage,
      agent: req.user.id,
      originDepot: originDepotDoc?._id,
      destinationDepot: destinationDepotDoc?._id,
      originName: originName || originDepotDoc?.name || originDepotDoc?.city,
      destinationName: destinationName || destinationDepotDoc?.name || destinationDepotDoc?.city,
      sender: { ...sender, user: senderUser?._id },
      recipient,
      alternateContacts,
      items,
      packageCount,
      totalWeight,
      deliveryPreference,
      deliveryAddress: deliveryPreference === 'delivery' ? deliveryAddress : undefined,
      pricing: {
        amount: chargeAmount,
        currency: pricing.currency || 'USD',
        paymentMethod,
        paymentOption,
        paymentStatus: paidInFull ? 'paid' : 'deposit_paid',
        depositRequired: paymentOption === 'pay_forward' ? depositRequired : 0,
        amountPaid,
        payments: [{
          kind: paidInFull ? 'full' : 'deposit',
          amount: amountPaid,
          method: paymentMethod,
          reference: pricing.paymentReference ? String(pricing.paymentReference).slice(0, 100) : undefined,
          receivedBy: req.user.id,
          at: new Date()
        }],
        receivedBy: req.user.id,
        ...(paidInFull ? { paidAt: new Date() } : {})
      },
      bus,
      status: 'created',
      statusHistory: [{ status: 'created', by: req.user.id, note: 'Shipment captured at origin depot', location: originName || originDepotDoc?.name }]
    });

    const balance = balanceDueOf(shipment);
    await notifyCourierParties(shipment, 'Shipment created',
      `Your goods (${shipment.reference}) were received at ${shipment.originName || 'the depot'} for ${shipment.destinationName || 'destination'}.` +
      (balance > 0 ? ` A balance of USD ${balance.toFixed(2)} is payable on collection.` : ''));

    res.status(201).json({ success: true, data: shipment, label: buildLabel(shipment) });
  } catch (error) {
    console.error('createShipment error:', error);
    res.status(error.name === 'ValidationError' ? 400 : 500).json({ success: false, message: error.message });
  }
};

exports.getLabel = async (req, res) => {
  try {
    const shipment = await CourierShipment.findById(req.params.id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    if (!canViewShipment(shipment, req.user)) {
      return res.status(403).json({ success: false, message: 'Not authorized to view this shipment' });
    }
    await ensureQr(shipment);
    res.json({ success: true, data: buildLabel(shipment) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Return ZPL for a shipment (download / pipe to a Zebra printer).
exports.getZpl = async (req, res) => {
  try {
    if (!canAgentManage(req.user)) return res.status(403).json({ success: false, message: 'Agents only' });
    const shipment = await CourierShipment.findById(req.params.id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    if (denyOtherDepot(res, req.user, shipment, 'either')) return;
    // Default to one label per package; allow an explicit override.
    const copies = req.query.copies ? Number(req.query.copies) : (shipment.packageCount || 1);
    const zpl = buildZpl(shipment, copies);
    if (req.query.raw === '1') {
      res.set('Content-Type', 'text/plain');
      res.set('Content-Disposition', `attachment; filename="${shipment.reference}.zpl"`);
      return res.send(zpl);
    }
    res.json({ success: true, data: { reference: shipment.reference, zpl } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Send the ZPL label directly to a networked Zebra printer (raw TCP 9100).
exports.printZpl = async (req, res) => {
  try {
    if (!canAgentManage(req.user)) return res.status(403).json({ success: false, message: 'Agents only' });
    const shipment = await CourierShipment.findById(req.params.id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    if (denyOtherDepot(res, req.user, shipment, 'either')) return;
    const printerIp = req.body.printerIp;
    const port = Number(req.body.port) || 9100;
    if (!printerIp) return res.status(400).json({ success: false, message: 'printerIp is required' });
    const targetError = printerTargetError(printerIp, port);
    if (targetError) return res.status(400).json({ success: false, message: targetError });
    const copies = req.body.copies ? Number(req.body.copies) : (shipment.packageCount || 1);
    try {
      await sendRawToPrinter(printerIp, port, buildZpl(shipment, copies));
      res.json({ success: true, message: `${Math.max(1, copies)} label(s) sent to printer ${printerIp}` });
    } catch (printError) {
      res.status(502).json({ success: false, message: `Could not reach printer: ${printError.message}` });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.listShipments = async (req, res) => {
  try {
    if (!canAgentManage(req.user)) {
      return res.status(403).json({ success: false, message: 'Agents only' });
    }
    const { status, search, depot } = req.query;
    const query = {};
    if (status) query.status = status;
    // Arrivals view: shipments inbound to a destination depot.
    if (req.query.incoming === 'true') {
      query.status = { $in: ['in_transit', 'arrived', 'awaiting_collection', 'awaiting_delivery', 'out_for_delivery'] };
    }
    // A clerk's own bookings, optionally limited to today.
    if (req.query.mine === 'true') query.agent = req.user.id;
    if (req.query.today === 'true') {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      query.createdAt = { $gte: start };
    }
    // Depot and search filters both use $or, so combine them rather than let the
    // search silently drop the depot restriction
    const conditions = [];
    if (depot && mongoose.Types.ObjectId.isValid(String(depot))) conditions.push({ $or: [{ originDepot: depot }, { destinationDepot: depot }] });
    // Clerks only ever see parcels leaving from or arriving at their depot
    if (isDepotScoped(req.user)) {
      const ownDepot = idOf(req.user.depot);
      if (!ownDepot) return res.status(403).json({ success: false, code: 'DEPOT_NOT_ASSIGNED', message: NO_DEPOT_MESSAGE });
      conditions.push({ $or: [{ originDepot: ownDepot }, { destinationDepot: ownDepot }] });
    }
    if (search) {
      const pattern = new RegExp(escapeRegex(search), 'i');
      conditions.push({ $or: [
        { reference: pattern },
        { 'recipient.phone': pattern },
        { 'sender.phone': pattern }
      ] });
    }
    if (conditions.length) query.$and = conditions;
    const shipments = await CourierShipment.find(query)
      .sort({ createdAt: -1 })
      .limit(200)
      .populate('originDepot destinationDepot', 'name city code');

    const summary = {
      count: shipments.length,
      // Money actually held: what was taken, less refunds paid on cancelled parcels
      totalCollected: round2(shipments.reduce((sum, s) => sum + amountPaidOf(s) -
        (s.pricing?.refundStatus === 'refunded' ? Number(s.pricing.refundAmount || 0) : 0), 0)),
      outstanding: round2(shipments.reduce((sum, s) => sum + (s.status === 'cancelled' ? 0 : balanceDueOf(s)), 0))
    };
    res.json({ success: true, data: shipments, summary });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getShipment = async (req, res) => {
  try {
    const id = String(req.params.id || '');
    const byRef = /^CR-/i.test(id);
    // Neither a reference nor an ObjectId: not found, rather than a CastError 500
    if (!byRef && !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, message: 'Shipment not found' });
    }
    let shipment = await CourierShipment.findOne(byRef ? { reference: id.toUpperCase() } : { _id: id })
      .populate('originDepot destinationDepot', 'name city code phone')
      .populate('agent', 'fullName phone');
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });

    // Access: agents/admin, the sender, or a shared user.
    if (!canViewShipment(shipment, req.user)) {
      return res.status(403).json({ success: false, message: 'Not authorized to view this shipment' });
    }

    await ensureQr(shipment);
    if (shipment.deliveryBooking) {
      const synced = await syncCourierFromBooking(shipment.deliveryBooking);
      if (synced) {
        shipment.status = synced.status;
        shipment.statusHistory = synced.statusHistory;
      }
    }

    res.json({ success: true, data: shipment, label: buildLabel(shipment) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Agent transitions ----------------------------------------------------------

async function transition(req, res, { from, to, statusNote, buildBody, mutate, side = 'either' }) {
  if (!canAgentManage(req.user)) {
    return res.status(403).json({ success: false, message: 'Agents only' });
  }
  const shipment = await CourierShipment.findById(req.params.id);
  if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
  if (denyOtherDepot(res, req.user, shipment, side)) return null;
  if (from && !from.includes(shipment.status)) {
    return res.status(400).json({ success: false, message: `Cannot move from '${shipment.status}'` });
  }
  if (mutate) await mutate(shipment);
  if (to) {
    shipment.status = to;
    pushHistory(shipment, to, req.user.id, statusNote);
  }
  await shipment.save();
  await notifyCourierParties(shipment, statusNote || 'Update', buildBody(shipment));
  return shipment;
}

exports.markLoaded = async (req, res) => {
  try {
    const shipment = await transition(req, res, {
      from: ['created'],
      to: 'loaded',
      side: 'origin',
      statusNote: 'Loaded on bus',
      buildBody: (s) => `Your goods ${s.reference} have been loaded onto the bus${s.bus?.plateNumber ? ` (${s.bus.plateNumber})` : ''}.`,
      mutate: async (s) => { if (req.body.bus) s.bus = { ...s.bus?.toObject?.() || s.bus, ...req.body.bus }; }
    });
    if (shipment) res.json({ success: true, data: shipment });
  } catch (error) {
    if (!res.headersSent) res.status(500).json({ success: false, message: error.message });
  }
};

exports.markDeparted = async (req, res) => {
  try {
    const shipment = await transition(req, res, {
      from: ['loaded'],
      to: 'in_transit',
      side: 'origin',
      statusNote: 'In transit',
      buildBody: (s) => `Your shipment ${s.reference} is now in transit to ${s.destinationName || 'destination'}.`,
      mutate: async (s) => { if (req.body.departureTime) s.bus = { ...(s.bus?.toObject?.() || s.bus || {}), departureTime: req.body.departureTime }; }
    });
    if (shipment) res.json({ success: true, data: shipment });
  } catch (error) {
    if (!res.headersSent) res.status(500).json({ success: false, message: error.message });
  }
};

// Arrival scan at the destination depot. Branches into collection or delivery.
exports.markArrived = async (req, res) => {
  try {
    if (!canAgentManage(req.user)) return res.status(403).json({ success: false, message: 'Agents only' });
    const shipment = await CourierShipment.findById(req.params.id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    if (denyOtherDepot(res, req.user, shipment, 'destination')) return;
    if (!['in_transit', 'loaded'].includes(shipment.status)) {
      return res.status(400).json({ success: false, message: `Cannot arrive from '${shipment.status}'` });
    }

    shipment.status = 'arrived';
    pushHistory(shipment, 'arrived', req.user.id, 'Scanned in at destination depot', shipment.destinationName);

    if (shipment.deliveryPreference === 'collection') {
      shipment.status = 'awaiting_collection';
      pushHistory(shipment, 'awaiting_collection', req.user.id, 'Ready for collection');
      await shipment.save();
      await notifyCourierParties(shipment, 'Ready for collection',
        `Your shipment ${shipment.reference} has arrived at ${shipment.destinationName || 'the depot'} and is ready for collection.`);
    } else {
      shipment.status = 'awaiting_delivery';
      pushHistory(shipment, 'awaiting_delivery', req.user.id, 'Queued for last-mile delivery');
      await shipment.save();
      const dispatchError = await dispatchLastMile(shipment, req.user);
      await notifyCourierParties(shipment, 'Arrived — arranging delivery',
        `Your shipment ${shipment.reference} arrived at ${shipment.destinationName || 'the depot'}. We are arranging delivery to ${shipment.deliveryAddress?.address || 'the destination'}.`);
      if (dispatchError) {
        return res.json({
          success: true,
          data: shipment,
          warning: `Arrival recorded, but the delivery job could not be created: ${dispatchError}. Use "Arrange delivery" to retry.`
        });
      }
    }

    res.json({ success: true, data: shipment });
  } catch (error) {
    console.error('markArrived error:', error);
    if (!res.headersSent) res.status(500).json({ success: false, message: error.message });
  }
};

// Create the last-mile job; on failure record it and alert admins so the parcel is
// not left waiting unnoticed. Returns the error message, or null on success.
async function dispatchLastMile(shipment, user) {
  try {
    await createLastMileJob(shipment, user.id);
    return null;
  } catch (error) {
    console.error('Courier last-mile job error:', error);
    pushHistory(shipment, shipment.status, user.id, `Delivery job not created: ${error.message}`);
    await shipment.save().catch(() => {});
    await notificationService.notifyRole('admin', 'system_message', 'Courier delivery job failed',
      `Shipment ${shipment.reference} is waiting at ${shipment.destinationName || 'the depot'} but its delivery job could not be created: ${error.message}`,
      { reference: shipment.reference, courierShipmentId: String(shipment._id) }).catch(() => {});
    return error.message;
  }
}

// Retry creating the delivery job for a parcel waiting at the destination depot.
exports.dispatchDelivery = async (req, res) => {
  try {
    if (!canAgentManage(req.user)) return res.status(403).json({ success: false, message: 'Agents only' });
    const shipment = await CourierShipment.findById(req.params.id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    if (denyOtherDepot(res, req.user, shipment, 'destination')) return;
    if (shipment.status !== 'awaiting_delivery') {
      return res.status(400).json({ success: false, message: `Delivery can only be arranged for shipments awaiting delivery (this one is '${shipment.status}')` });
    }
    if (shipment.deliveryBooking) {
      return res.json({ success: true, data: shipment, message: 'A delivery job already exists for this shipment' });
    }
    const dispatchError = await dispatchLastMile(shipment, req.user);
    if (dispatchError) return res.status(502).json({ success: false, message: `Could not create the delivery job: ${dispatchError}` });
    pushHistory(shipment, shipment.status, req.user.id, 'Delivery job created');
    await shipment.save();
    res.json({ success: true, data: shipment, message: 'Delivery job created and sent to transporters' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Record a payment taken after the parcel was booked in (e.g. at collection).
exports.recordPayment = async (req, res) => {
  try {
    if (!canAgentManage(req.user)) return res.status(403).json({ success: false, message: 'Agents only' });
    const shipment = await CourierShipment.findById(req.params.id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    if (denyOtherDepot(res, req.user, shipment, 'either')) return;
    if (shipment.status === 'cancelled') return res.status(400).json({ success: false, message: 'This shipment was cancelled' });
    if (balanceDueOf(shipment) <= 0) {
      return res.status(409).json({ success: false, message: 'This shipment is already paid' });
    }
    markPaid(shipment, req.user, req.body);
    await shipment.save();
    res.json({ success: true, data: shipment, message: 'Payment recorded' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Settle what is still owed (the pay-forward balance, or an older unpaid parcel)
function markPaid(shipment, user, { paymentMethod, paymentReference } = {}) {
  const balance = balanceDueOf(shipment);
  const method = paymentMethod ? String(paymentMethod).slice(0, 40) : (shipment.pricing.paymentMethod || 'cash');
  shipment.pricing.payments = shipment.pricing.payments || [];
  shipment.pricing.payments.push({
    kind: shipment.pricing.amountPaid > 0 ? 'balance' : 'full',
    amount: balance,
    method,
    reference: paymentReference ? String(paymentReference).slice(0, 100) : undefined,
    receivedBy: user.id,
    at: new Date()
  });
  shipment.pricing.amountPaid = round2(Number(shipment.pricing.amountPaid || 0) + balance);
  shipment.pricing.paymentStatus = 'paid';
  shipment.pricing.paidAt = new Date();
  shipment.pricing.receivedBy = user.id;
  if (paymentReference) shipment.pricing.paymentReference = String(paymentReference).slice(0, 100);
  pushHistory(shipment, shipment.status, user.id,
    `Payment of ${shipment.pricing.currency || 'USD'} ${balance.toFixed(2)} received (${method})`);
}

// Capture the collector's identity when goods are handed over at the depot.
exports.markCollected = async (req, res) => {
  try {
    if (!canAgentManage(req.user)) return res.status(403).json({ success: false, message: 'Agents only' });
    const shipment = await CourierShipment.findById(req.params.id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    if (denyOtherDepot(res, req.user, shipment, 'destination')) return;
    if (shipment.status !== 'awaiting_collection') {
      return res.status(400).json({ success: false, message: `Cannot collect from '${shipment.status}'` });
    }

    const { name, idNumber, idPhotoUrl, facePhotoUrl, paymentReceived } = req.body;
    if (!name || (!idNumber && !idPhotoUrl && !facePhotoUrl)) {
      return res.status(400).json({ success: false, message: "Collector name and at least an ID number or photo are required for records" });
    }
    // Goods are released only once paid; payment can be taken at the counter now
    if (balanceDueOf(shipment) > 0) {
      if (paymentReceived !== true) {
        return res.status(402).json({
          success: false,
          code: 'PAYMENT_REQUIRED',
          message: `Collect the balance of ${shipment.pricing?.currency || 'USD'} ${balanceDueOf(shipment).toFixed(2)} before releasing this shipment.`
        });
      }
      markPaid(shipment, req.user, req.body);
    }

    shipment.handover = {
      name, idNumber, idPhotoUrl, facePhotoUrl,
      collectedAt: new Date(),
      releasedBy: req.user.id
    };
    shipment.status = 'collected';
    pushHistory(shipment, 'collected', req.user.id, `Collected by ${name}${idNumber ? ` (ID ${idNumber})` : ''}`);
    // Collection is the terminal delivery for collection-preference shipments.
    shipment.status = 'delivered';
    pushHistory(shipment, 'delivered', req.user.id, 'Handed over to collector');
    await shipment.save();

    await notifyCourierParties(shipment, 'Collected',
      `Your shipment ${shipment.reference} was collected by ${name} at ${shipment.destinationName || 'the depot'}.`);

    res.json({ success: true, data: shipment });
  } catch (error) {
    console.error('markCollected error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.cancelShipment = async (req, res) => {
  try {
    if (!canAgentManage(req.user)) return res.status(403).json({ success: false, message: 'Agents only' });
    const shipment = await CourierShipment.findById(req.params.id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    if (denyOtherDepot(res, req.user, shipment, 'either')) return;
    if (['delivered', 'collected', 'cancelled'].includes(shipment.status)) {
      return res.status(400).json({ success: false, message: `Cannot cancel a ${shipment.status} shipment` });
    }
    // Once a transporter has the goods for the last mile, cancelling the parcel
    // would leave their job (and its escrowed fee) running against nothing
    if (shipment.status === 'out_for_delivery') {
      return res.status(409).json({ success: false, message: 'This parcel is out for delivery with a transporter. Resolve the delivery job before cancelling.' });
    }
    if (shipment.deliveryBooking) {
      const job = await Booking.findById(shipment.deliveryBooking).select('status transporter');
      if (job && job.status !== 'cancelled') {
        if (job.transporter || !['pending', 'pending_payment', 'finding_transporter'].includes(job.status)) {
          return res.status(409).json({ success: false, message: 'A transporter has taken the delivery job for this parcel. Resolve the delivery job before cancelling.' });
        }
        job.status = 'cancelled';
        await job.save();
      }
    }

    shipment.status = 'cancelled';
    shipment.cancelledReason = req.body.reason || 'Cancelled by agent';
    pushHistory(shipment, 'cancelled', req.user.id, shipment.cancelledReason);

    // Whatever was taken at hand-in (full payment or the pay-forward deposit) is
    // owed back; record it so the till reconciles and it is not forgotten
    const paid = amountPaidOf(shipment);
    if (paid > 0) {
      shipment.pricing.refundAmount = paid;
      if (req.body.refundIssued === true) {
        recordRefund(shipment, req.user, req.body);
      } else {
        shipment.pricing.refundStatus = 'due';
        pushHistory(shipment, 'cancelled', req.user.id,
          `Refund of ${shipment.pricing.currency || 'USD'} ${paid.toFixed(2)} due to the sender`);
      }
    }

    await shipment.save();
    await notifyCourierParties(shipment, 'Shipment cancelled', `Shipment ${shipment.reference} was cancelled.` +
      (paid > 0 ? ` A refund of ${shipment.pricing.currency || 'USD'} ${paid.toFixed(2)} ${shipment.pricing.refundStatus === 'refunded' ? 'has been paid' : 'is due'} to the sender.` : ''));
    res.json({ success: true, data: shipment });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// What was actually taken for a parcel (older records only carry a 'paid' flag)
function amountPaidOf(shipment) {
  const pricing = shipment.pricing || {};
  if (pricing.paymentStatus === 'paid' && !pricing.amountPaid) return round2(pricing.amount);
  return round2(pricing.amountPaid);
}

function recordRefund(shipment, user, { refundMethod, refundReference } = {}) {
  const amount = round2(shipment.pricing.refundAmount);
  const method = refundMethod ? String(refundMethod).slice(0, 40) : (shipment.pricing.paymentMethod || 'cash');
  shipment.pricing.payments = shipment.pricing.payments || [];
  shipment.pricing.payments.push({
    kind: 'refund',
    amount,
    method,
    reference: refundReference ? String(refundReference).slice(0, 100) : undefined,
    receivedBy: user.id,
    at: new Date()
  });
  shipment.pricing.refundStatus = 'refunded';
  shipment.pricing.refundedAt = new Date();
  shipment.pricing.refundedBy = user.id;
  pushHistory(shipment, shipment.status, user.id,
    `Refund of ${shipment.pricing.currency || 'USD'} ${amount.toFixed(2)} paid to the sender (${method})`);
}

// Record that the refund owed on a cancelled parcel was paid out.
exports.recordRefund = async (req, res) => {
  try {
    if (!canAgentManage(req.user)) return res.status(403).json({ success: false, message: 'Agents only' });
    const shipment = await CourierShipment.findById(req.params.id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    if (denyOtherDepot(res, req.user, shipment, 'either')) return;
    if (shipment.status !== 'cancelled' || shipment.pricing?.refundStatus !== 'due') {
      return res.status(409).json({ success: false, message: 'There is no refund due on this shipment' });
    }
    recordRefund(shipment, req.user, req.body);
    await shipment.save();
    res.json({ success: true, data: shipment, message: 'Refund recorded' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Sender / shared-user facing ------------------------------------------------

exports.myShipments = async (req, res) => {
  try {
    const uid = req.user.id;
    const shipments = await CourierShipment.find({
      $or: [{ 'sender.user': uid }, { sharedWith: uid }]
    }).sort({ createdAt: -1 }).limit(100);
    res.json({ success: true, data: shipments });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Sender adds an extra SMS contact (someone without the app).
exports.addContact = async (req, res) => {
  try {
    const shipment = await CourierShipment.findById(req.params.id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    const uid = String(req.user.id);
    if (String(shipment.sender?.user || '') !== uid && !(canAgentManage(req.user) && !depotAccessError(req.user, shipment, 'either'))) {
      return res.status(403).json({ success: false, message: 'Only the sender can add contacts' });
    }
    if (['delivered', 'collected', 'cancelled'].includes(shipment.status)) {
      return res.status(400).json({ success: false, message: `This shipment is already ${shipment.status}` });
    }
    const { name } = req.body;
    const phone = normalizePhone(req.body.phone);
    if (!phone || !/^\+\d{9,15}$/.test(phone)) {
      return res.status(400).json({ success: false, message: 'A valid phone number is required (e.g. +263771234567)' });
    }
    // Every contact gets an SMS on each status change, so keep the list short
    // and free of repeats
    const known = [shipment.sender?.phone, shipment.recipient?.phone, ...(shipment.alternateContacts || []).map(c => c?.phone)]
      .filter(Boolean).map(normalizePhone);
    if (known.includes(phone)) {
      return res.json({ success: true, data: shipment, message: 'This number already receives updates' });
    }
    if ((shipment.alternateContacts || []).length >= MAX_ALTERNATE_CONTACTS) {
      return res.status(400).json({ success: false, message: `At most ${MAX_ALTERNATE_CONTACTS} extra contacts can receive updates for a shipment` });
    }
    shipment.alternateContacts.push({ name: name ? String(name).slice(0, 80) : undefined, phone });
    await shipment.save();
    await Promise.allSettled([sendSMS(phone, `You'll now receive PalmTrent updates for shipment ${shipment.reference}.`)]);
    res.json({ success: true, data: shipment });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Sender shares the shipment with another registered user for in-app tracking.
exports.shareShipment = async (req, res) => {
  try {
    const shipment = await CourierShipment.findById(req.params.id);
    if (!shipment) return res.status(404).json({ success: false, message: 'Shipment not found' });
    const uid = String(req.user.id);
    if (String(shipment.sender?.user || '') !== uid && !(canAgentManage(req.user) && !depotAccessError(req.user, shipment, 'either'))) {
      return res.status(403).json({ success: false, message: 'Only the sender can share this shipment' });
    }
    const { phone, email } = req.body;
    if (!phone && !email) {
      return res.status(400).json({ success: false, message: 'A phone number or email is required' });
    }
    const target = await User.findOne(phone ? { phone: normalizePhone(phone) } : { email: String(email).toLowerCase().trim() });
    if (!target) return res.status(404).json({ success: false, message: 'No PalmTrent user found with those details' });
    if (!shipment.sharedWith.some(id => String(id) === String(target._id))) {
      shipment.sharedWith.push(target._id);
      await shipment.save();
    }
    await notificationService.notify(target._id, 'courier_update', 'Shipment shared with you',
      `${shipment.sender?.name || 'Someone'} shared shipment ${shipment.reference} with you. You can now track it.`,
      { reference: shipment.reference, courierShipmentId: String(shipment._id) });
    res.json({ success: true, data: shipment });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
