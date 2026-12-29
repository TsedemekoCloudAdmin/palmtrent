// controllers/whatsappController.js
// WhatsApp Business API Controller

const whatsappService = require('../services/whatsappService');
const User = require('../models/User');
const Booking = require('../models/Booking');
const CargoType = require('../models/CargoType');
const VehicleType = require('../models/VehicleType');
const pricingService = require('../services/pricingService');
const monetizationService = require('../services/monetizationService');
const paymentService = require('../services/paymentService');
const openApiAfricaService = require('../services/openApiAfricaService');
const distanceService = require('../services/distanceService');
const Shipment = require('../models/Shipment');
const Vehicle = require('../models/Vehicle');
const matchingService = require('../services/matchingService');
const notificationService = require('../services/notificationService');
const {
  assertTransporterEligible,
  isPaymentConfirmed,
  assertBookingTransition,
  findAssignableVehicle,
  assertLicenceCoversVehicles
} = require('../services/flowControlService');
const { claimBookingForTransporter } = require('../services/jobClaimService');
const { isCashCollectionBooking } = require('../services/cashCommissionService');
const escrowService = require('../services/escrowService');
const Escrow = require('../models/Escrow');
const { recordAudit } = require('../services/auditService');

// Conversation states
const STATES = {
  IDLE: 'IDLE',
  AWAITING_ACTION: 'AWAITING_ACTION',
  BOOKING_CARGO_TYPE: 'BOOKING_CARGO_TYPE',
  BOOKING_CARGO_WEIGHT: 'BOOKING_CARGO_WEIGHT',
  BOOKING_PICKUP_LOCATION: 'BOOKING_PICKUP_LOCATION',
  BOOKING_DELIVERY_LOCATION: 'BOOKING_DELIVERY_LOCATION',
  BOOKING_PICKUP_DATE: 'BOOKING_PICKUP_DATE',
  BOOKING_CONFIRM: 'BOOKING_CONFIRM',
  TRACKING_BOOKING_ID: 'TRACKING_BOOKING_ID',
  RATING_SCORE: 'RATING_SCORE'
};

// Verify webhook (GET)
exports.verifyWebhook = (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const result = whatsappService.verifyWebhook(mode, token, challenge);

  if (result) {
    console.log('WhatsApp webhook verified');
    res.status(200).send(result);
  } else {
    console.log('WhatsApp webhook verification failed');
    res.sendStatus(403);
  }
};

// Handle incoming webhook (POST)
exports.handleWebhook = async (req, res) => {
  try {
    const validSignature = await whatsappService.verifyWebhookSignature(
      req.rawBody,
      req.get('x-hub-signature-256')
    );
    if (!validSignature) {
      console.warn('WhatsApp webhook rejected due to invalid signature');
      return res.sendStatus(401);
    }

    // Always respond immediately to avoid timeout
    res.sendStatus(200);

    const message = whatsappService.parseWebhookMessage(req.body);

    if (!message) {
      return;
    }

    // Meta re-delivers webhooks; handle each message id once only
    if (!(await whatsappService.claimInboundMessage(message.from, message.messageId))) {
      return;
    }

    console.log('Incoming WhatsApp message:', message);

    // Mark message as read
    await whatsappService.markAsRead(message.messageId);

    // Opens/extends the 24h window in which free-form replies are allowed
    await whatsappService.recordInboundMessage(message.from, message.timestamp);

    // Load (or create) the session from persistent storage
    const session = await whatsappService.loadSession(message.from);

    // Find or create user
    let user = await User.findOne({ phone: formatPhoneForDB(message.from) });

    // Process message based on type and session state
    await processMessage(message, session, user);
  } catch (error) {
    console.error('WhatsApp webhook error:', error);
    // A failure before the early 200 (e.g. loading the integration settings)
    // must still answer, or the request hangs until Meta times out.
    if (!res.headersSent) res.sendStatus(500);
  }
};

// Main message processor
async function processMessage(message, session, user) {
  const from = message.from;

  // Handle button/list replies
  if (message.buttonReply) {
    return handleButtonReply(from, message.buttonReply, session, user);
  }

  if (message.listReply) {
    return handleListReply(from, message.listReply, session, user);
  }

  // Handle location messages
  if (message.location) {
    return handleLocation(from, message.location, session, user);
  }

  // Handle text messages
  if (message.text) {
    return handleText(from, message.text, session, user);
  }

  // Handle images (for proof of delivery)
  if (message.image) {
    return handleImage(from, message.image, session, user);
  }
}

// Handle text messages
async function handleText(from, text, session, user) {
  const normalizedText = text.toLowerCase().trim();

  // "cancel" / "menu" always work, so a half-finished booking is never a dead
  // end (otherwise "menu" typed at the pickup step became the pickup address).
  if (['cancel', 'stop', 'quit', 'exit'].includes(normalizedText)) {
    whatsappService.clearSession(from);
    return whatsappService.sendTextMessage(from, 'Operation cancelled. Send "menu" to start over.');
  }
  if (['menu', 'main menu', 'restart'].includes(normalizedText)) {
    return sendMainMenu(from, session);
  }

  // Check for main menu keywords when idle
  if (session.state === STATES.IDLE || session.state === STATES.AWAITING_ACTION) {
    if (['book', 'transport', 'ship', 'send', 'delivery'].some(kw => normalizedText.includes(kw))) {
      return startBookingFlow(from, session, user);
    }

    if (['track', 'status', 'where'].some(kw => normalizedText.includes(kw))) {
      return startTrackingFlow(from, session, user);
    }

    if (['help', 'menu', 'hi', 'hello', 'start'].some(kw => normalizedText.includes(kw))) {
      return sendMainMenu(from, session);
    }
  }

  // Handle state-specific text input
  switch (session.state) {
    case STATES.BOOKING_CARGO_WEIGHT:
      return handleCargoWeight(from, text, session);

    case STATES.BOOKING_PICKUP_LOCATION:
      return handlePickupLocation(from, text, session);

    case STATES.BOOKING_DELIVERY_LOCATION:
      return handleDeliveryLocation(from, text, session);

    case STATES.BOOKING_PICKUP_DATE:
      return handlePickupDate(from, text, session);

    case STATES.TRACKING_BOOKING_ID:
      return handleTrackingInput(from, text, session, user);

    case STATES.RATING_SCORE:
      return handleRatingScore(from, text, session, user);

    default:
      return sendMainMenu(from, session);
  }
}

// Record a 1-5 rating submitted over WhatsApp.
async function handleRatingScore(from, text, session, user) {
  const match = String(text).match(/[1-5]/);
  if (!match) {
    return whatsappService.sendTextMessage(from, 'Please reply with a number from 1 to 5.');
  }
  const score = Number(match[0]);
  const comment = String(text).replace(/^[^0-9]*[1-5]\s*/, '').trim();
  const bookingId = session.context?.ratingBookingId;

  try {
    const Rating = require('../models/Rating');
    const booking = await Booking.findById(bookingId)
      .populate('user', 'fullName')
      .populate('transporter', 'fullName');
    if (!booking || !user) {
      whatsappService.clearSession(from);
      return whatsappService.sendTextMessage(from, 'We could not find that booking to rate. Thank you for your feedback!');
    }

    const raterIsShipper = String(booking.user?._id || booking.user) === String(user._id);
    const raterIsTransporter = booking.transporter &&
      String(booking.transporter._id || booking.transporter) === String(user._id);
    // Only the two parties to the booking may rate it
    if (!raterIsShipper && !raterIsTransporter) {
      whatsappService.clearSession(from);
      return whatsappService.sendTextMessage(from, 'We could not find that booking on your account. Thank you for your feedback!');
    }
    const ratee = raterIsShipper ? booking.transporter : booking.user;
    if (!ratee) {
      whatsappService.clearSession(from);
      return whatsappService.sendTextMessage(from, 'Thanks! There is no counterparty to rate on this booking yet.');
    }

    const existing = await Rating.findOne({ booking: bookingId, 'rater.user': user._id });
    if (existing) {
      whatsappService.clearSession(from);
      return whatsappService.sendTextMessage(from, 'You have already rated this booking. Thank you!');
    }

    await Rating.create({
      booking: bookingId,
      rater: { user: user._id, role: raterIsShipper ? 'shipper' : 'transporter' },
      ratee: { user: ratee._id || ratee, role: raterIsShipper ? 'transporter' : 'shipper' },
      overallRating: score,
      review: { text: comment, isPublic: true },
      tripDetails: {
        origin: booking.route?.pickup?.city || booking.route?.pickup?.address,
        destination: booking.route?.delivery?.city || booking.route?.delivery?.address,
        completedAt: booking.timeline?.completedAt || booking.updatedAt
      }
    });

    whatsappService.clearSession(from);
    return whatsappService.sendTextMessage(from, `Thank you! Your ${score}-star rating has been recorded. 🌟`);
  } catch (error) {
    console.error('WhatsApp rating error:', error.message);
    whatsappService.clearSession(from);
    return whatsappService.sendTextMessage(from, 'Thanks for your feedback! We could not save the rating right now.');
  }
}

// Handle button replies
async function handleButtonReply(from, buttonReply, session, user) {
  const buttonId = buttonReply.id;

  // Main menu actions
  if (buttonId === 'action_book') {
    return startBookingFlow(from, session, user);
  }

  if (buttonId === 'action_track') {
    return startTrackingFlow(from, session, user);
  }

  if (buttonId === 'action_support') {
    return whatsappService.sendTextMessage(from,
      'Need help? Contact our support team:\n\n📞 Phone: +263 77 123 4567\n📧 Email: support@palmtrent.co.zw\n\nOur team is available 24/7 to assist you.');
  }

  // Job acceptance (for transporters)
  if (buttonId.startsWith('accept_')) {
    const bookingId = buttonId.replace('accept_', '');
    return handleJobAcceptance(from, bookingId, true, user);
  }

  if (buttonId.startsWith('decline_')) {
    const bookingId = buttonId.replace('decline_', '');
    return handleJobAcceptance(from, bookingId, false, user);
  }

  if (buttonId.startsWith('details_')) {
    const bookingId = buttonId.replace('details_', '');
    return sendJobDetails(from, bookingId);
  }

  // Booking confirmation
  if (buttonId === 'confirm_booking') {
    return confirmBooking(from, session, user);
  }

  if (buttonId === 'cancel_booking') {
    whatsappService.clearSession(from);
    return whatsappService.sendTextMessage(from, 'Booking cancelled. Send "menu" to start a new booking.');
  }

  if (buttonId === 'modify_booking') {
    return sendModifyMenu(from);
  }

  // Rating — capture the score over WhatsApp instead of redirecting to the app.
  if (buttonId.startsWith('rate_')) {
    const bookingId = buttonId.replace('rate_', '');
    whatsappService.updateSession(from, STATES.RATING_SCORE, { ratingBookingId: bookingId });
    return whatsappService.sendTextMessage(from,
      'Thank you for choosing Palmtrent! 🌟\n\nHow would you rate your experience? Reply with a number from *1* (poor) to *5* (excellent). You can add a short comment after the number.');
  }

  if (buttonId === 'book_again') {
    return startBookingFlow(from, session, user);
  }
}

// Show a menu of fields the user can change, preserving the rest of the booking.
async function sendModifyMenu(from) {
  const sections = [{
    title: 'What would you like to change?',
    rows: [
      { id: 'modify_cargo', title: 'Cargo type' },
      { id: 'modify_weight', title: 'Weight' },
      { id: 'modify_pickup', title: 'Pickup location' },
      { id: 'modify_delivery', title: 'Delivery location' },
      { id: 'modify_date', title: 'Pickup date' }
    ]
  }];
  return whatsappService.sendListMessage(from, 'Modify your booking', 'Choose field', sections);
}

// After re-collecting a single modified field, return to the summary instead of
// continuing the linear flow.
async function finishModify(from, session) {
  whatsappService.updateSession(from, STATES.BOOKING_CONFIRM, { returnToSummary: false });
  return showBookingSummary(from, session);
}

// Handle list replies
async function handleListReply(from, listReply, session, user) {
  const itemId = listReply.id;

  // Booking picked from the tracking list (startTrackingFlow)
  if (itemId.startsWith('track_')) {
    return handleTrackingSelection(from, itemId.replace('track_', ''), user);
  }

  // Modify-a-single-field selection — re-ask just that field, then go to summary.
  if (itemId.startsWith('modify_')) {
    const field = itemId.replace('modify_', '');
    if (field === 'cargo') {
      whatsappService.updateSession(from, session.state, { returnToSummary: true });
      return startBookingFlow(from, session, user);
    }
    if (field === 'weight') {
      whatsappService.updateSession(from, STATES.BOOKING_CARGO_WEIGHT, { returnToSummary: true });
      return whatsappService.sendTextMessage(from, 'Enter the new weight in kilograms (e.g. 500).');
    }
    if (field === 'pickup') {
      whatsappService.updateSession(from, STATES.BOOKING_PICKUP_LOCATION, { returnToSummary: true });
      return whatsappService.sendLocationRequest(from, 'Share the new pickup location, or type the address.');
    }
    if (field === 'delivery') {
      whatsappService.updateSession(from, STATES.BOOKING_DELIVERY_LOCATION, { returnToSummary: true });
      return whatsappService.sendLocationRequest(from, 'Share the new delivery location, or type the address.');
    }
    if (field === 'date') {
      whatsappService.updateSession(from, STATES.BOOKING_PICKUP_DATE, { returnToSummary: true });
      return askPickupDate(from, session);
    }
  }

  // Cargo type selection
  if (itemId.startsWith('cargo_')) {
    const cargoType = itemId.replace('cargo_', '');
    // Keep both the id (for matching) and the human name (for display/storage).
    whatsappService.updateSession(from, STATES.BOOKING_CARGO_WEIGHT, { cargoType, cargoTypeName: listReply.title });

    if (session.context.returnToSummary) return finishModify(from, session);

    return whatsappService.sendTextMessage(from,
      `Great! You selected *${listReply.title}*.\n\nWhat is the estimated weight of your cargo in kilograms?\n\n(Example: 500)`);
  }

  // Date selection
  if (itemId.startsWith('date_')) {
    const dateOption = itemId.replace('date_', '');
    let pickupDate;

    switch (dateOption) {
      case 'today':
        pickupDate = new Date();
        break;
      case 'tomorrow':
        pickupDate = new Date();
        pickupDate.setDate(pickupDate.getDate() + 1);
        break;
      case 'in_2_days':
        pickupDate = new Date();
        pickupDate.setDate(pickupDate.getDate() + 2);
        break;
      case 'in_3_days':
        pickupDate = new Date();
        pickupDate.setDate(pickupDate.getDate() + 3);
        break;
    }

    whatsappService.updateSession(from, STATES.BOOKING_CONFIRM, { pickupDate, returnToSummary: false });
    return showBookingSummary(from, session);
  }
}

// Handle location messages
async function handleLocation(from, location, session, user) {
  const locationData = {
    latitude: location.latitude,
    longitude: location.longitude,
    address: location.address || `${location.latitude}, ${location.longitude}`
  };

  if (session.state === STATES.BOOKING_PICKUP_LOCATION) {
    whatsappService.updateSession(from, STATES.BOOKING_DELIVERY_LOCATION, {
      pickup: locationData
    });

    if (session.context.returnToSummary) return finishModify(from, session);

    await whatsappService.sendTextMessage(from,
      `📍 Pickup location set to:\n${locationData.address}\n\nNow, please share your *delivery location*.`);

    return whatsappService.sendLocationRequest(from,
      'Share the delivery location by tapping the button below, or type the address.');
  }

  if (session.state === STATES.BOOKING_DELIVERY_LOCATION) {
    whatsappService.updateSession(from, STATES.BOOKING_PICKUP_DATE, {
      delivery: locationData
    });

    if (session.context.returnToSummary) return finishModify(from, session);

    return askPickupDate(from, session);
  }

  return whatsappService.sendTextMessage(from, 'Location received. Send "menu" to continue.');
}

// Handle image messages — attach as proof of delivery to the sender's active
// shipment (transporter) when one is in a delivery phase.
async function handleImage(from, image, session, user) {
  if (!user) {
    return whatsappService.sendTextMessage(from,
      'Image received. Please register on the Palmtrent app so we can link it to your shipment.');
  }

  try {
    const Driver = require('../models/Driver');
    let shipmentQuery = null;
    if (user.userType === 'transporter') {
      shipmentQuery = { transporter: user._id };
    } else if (user.userType === 'driver') {
      const driver = await Driver.findOne({ user: user._id }).select('_id');
      if (driver) shipmentQuery = { assignedDriver: driver._id };
    }

    if (!shipmentQuery) {
      return whatsappService.sendTextMessage(from,
        'Image received. Proof-of-delivery uploads are available to the assigned transporter or driver.');
    }

    const shipment = await Shipment.findOne({
      ...shipmentQuery,
      status: { $in: ['picked_up', 'in_transit', 'arrived_delivery', 'delivered'] }
    }).sort({ updatedAt: -1 });

    if (!shipment) {
      return whatsappService.sendTextMessage(from,
        'Image received, but you have no active delivery to attach it to right now.');
    }

    const media = await whatsappService.downloadMedia(image.id);
    if (!media.success) {
      return whatsappService.sendTextMessage(from, 'We could not download that image. Please try again.');
    }

    const storageService = require('../services/storageService');
    const ext = (media.mimeType || 'image/jpeg').split('/')[1] || 'jpg';
    const uploaded = await storageService.uploadFile(
      Buffer.from(media.data),
      `wa-pod-${shipment._id}-${Date.now()}.${ext}`,
      media.mimeType || 'image/jpeg',
      'pod'
    );

    shipment.proofOfDelivery = {
      ...(shipment.proofOfDelivery || {}),
      photos: [...(shipment.proofOfDelivery?.photos || []), uploaded.url],
      notes: shipment.proofOfDelivery?.notes || 'Proof of delivery received via WhatsApp'
    };
    await shipment.save();

    return whatsappService.sendTextMessage(from,
      `✅ Proof of delivery photo attached to ${shipment.bookingReference || 'your shipment'}.`);
  } catch (error) {
    console.error('WhatsApp POD image error:', error.message);
    return whatsappService.sendTextMessage(from,
      'Image received, but we could not attach it right now. Please try again or use the app.');
  }
}

// Send main menu
async function sendMainMenu(from, session) {
  whatsappService.updateSession(from, STATES.AWAITING_ACTION);

  const bodyText = `Welcome to *Palmtrent* 🚚

Zimbabwe's trusted logistics platform connecting shippers with transporters.

What would you like to do today?`;

  const buttons = [
    { id: 'action_book', title: 'Book Transport' },
    { id: 'action_track', title: 'Track Shipment' },
    { id: 'action_support', title: 'Get Support' }
  ];

  return whatsappService.sendButtonsMessage(from, bodyText, buttons);
}

// Start booking flow
async function startBookingFlow(from, session, user) {
  whatsappService.updateSession(from, STATES.BOOKING_CARGO_TYPE, {});

  // Fetch cargo types
  // CargoType has no isActive flag (filtering on it matched nothing and sent an
  // empty list, which WhatsApp rejects), and a list holds at most 10 rows.
  let cargoTypes = [];
  try {
    cargoTypes = await CargoType.find({}).sort({ name: 1 }).limit(10);
  } catch (error) {
    console.error('WhatsApp cargo type lookup error:', error.message);
  }
  if (!cargoTypes.length) {
    cargoTypes = [
      { _id: 'general', name: 'General Goods' },
      { _id: 'agricultural', name: 'Agricultural Products' },
      { _id: 'construction', name: 'Construction Materials' },
      { _id: 'furniture', name: 'Furniture & Appliances' },
      { _id: 'perishables', name: 'Perishables' },
      { _id: 'hazardous', name: 'Hazardous Materials' }
    ];
  }

  const sections = [{
    title: 'Cargo Types',
    rows: cargoTypes.map(ct => ({
      id: `cargo_${ct._id}`,
      title: ct.name,
      description: ct.description?.substring(0, 70) || ''
    }))
  }];

  return whatsappService.sendListMessage(
    from,
    'Let\'s book your transport! 📦\n\nFirst, what type of cargo are you shipping?',
    'Select Cargo Type',
    sections
  );
}

// Handle cargo weight input
async function handleCargoWeight(from, text, session) {
  const weight = parseFloat(text.replace(/[^0-9.]/g, ''));

  if (isNaN(weight) || weight <= 0 || weight > 50000) {
    return whatsappService.sendTextMessage(from,
      'Please enter a valid weight between 1 and 50,000 kg.\n\n(Example: 500)');
  }

  whatsappService.updateSession(from, STATES.BOOKING_PICKUP_LOCATION, { weight });

  if (session.context.returnToSummary) return finishModify(from, session);

  await whatsappService.sendTextMessage(from,
    `Weight set to *${weight} kg*.\n\nNow, please share your *pickup location*.`);

  return whatsappService.sendLocationRequest(from,
    'Share the pickup location by tapping the button below, or type the address.');
}

// Handle pickup location text
async function handlePickupLocation(from, text, session) {
  const pickup = { address: text };

  whatsappService.updateSession(from, STATES.BOOKING_DELIVERY_LOCATION, { pickup });

  if (session.context.returnToSummary) return finishModify(from, session);

  await whatsappService.sendTextMessage(from,
    `📍 Pickup location:\n${text}\n\nNow, please share your *delivery location*.`);

  return whatsappService.sendLocationRequest(from,
    'Share the delivery location by tapping the button below, or type the address.');
}

// Handle delivery location text
async function handleDeliveryLocation(from, text, session) {
  const delivery = { address: text };

  whatsappService.updateSession(from, STATES.BOOKING_PICKUP_DATE, { delivery });

  if (session.context.returnToSummary) return finishModify(from, session);

  return askPickupDate(from, session);
}

// Ask for pickup date
async function askPickupDate(from, session) {
  const sections = [{
    title: 'Pickup Date',
    rows: [
      { id: 'date_today', title: 'Today', description: new Date().toLocaleDateString() },
      { id: 'date_tomorrow', title: 'Tomorrow', description: new Date(Date.now() + 86400000).toLocaleDateString() },
      { id: 'date_in_2_days', title: 'In 2 Days', description: new Date(Date.now() + 172800000).toLocaleDateString() },
      { id: 'date_in_3_days', title: 'In 3 Days', description: new Date(Date.now() + 259200000).toLocaleDateString() }
    ]
  }];

  return whatsappService.sendListMessage(
    from,
    'When would you like the cargo to be picked up?',
    'Select Date',
    sections
  );
}

// Handle pickup date text
async function handlePickupDate(from, text, session) {
  // Try to parse date from text
  const pickupDate = new Date(text);

  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  if (isNaN(pickupDate.getTime()) || pickupDate < startOfToday) {
    return askPickupDate(from, session);
  }

  whatsappService.updateSession(from, STATES.BOOKING_CONFIRM, { pickupDate, returnToSummary: false });
  return showBookingSummary(from, session);
}

// Show booking summary
async function showBookingSummary(from, session) {
  const ctx = session.context;

  // Every field must be in place before a price is quoted
  if (!ctx.pickup?.address) {
    whatsappService.updateSession(from, STATES.BOOKING_PICKUP_LOCATION, { returnToSummary: false });
    return whatsappService.sendLocationRequest(from, 'Please share the pickup location, or type the address.');
  }
  if (!ctx.delivery?.address) {
    whatsappService.updateSession(from, STATES.BOOKING_DELIVERY_LOCATION, { returnToSummary: false });
    return whatsappService.sendLocationRequest(from, 'Please share the delivery location, or type the address.');
  }
  if (!(Number(ctx.weight) > 0)) {
    whatsappService.updateSession(from, STATES.BOOKING_CARGO_WEIGHT, { returnToSummary: false });
    return whatsappService.sendTextMessage(from, 'What is the estimated weight of your cargo in kilograms?\n\n(Example: 500)');
  }

  // Road distance from the shared pins or the typed addresses (the distance
  // service geocodes addresses itself).
  let distance;
  try {
    const distResult = await distanceService.calculateDistance(
      { address: ctx.pickup.address, lat: ctx.pickup.latitude, lng: ctx.pickup.longitude },
      { address: ctx.delivery.address, lat: ctx.delivery.latitude, lng: ctx.delivery.longitude }
    );
    distance = Number(distResult?.distance);
    // A placeholder guess is not a distance to charge on
    if (distResult?.source === 'estimated') distance = NaN;
  } catch (error) {
    console.error('WhatsApp distance calculation error:', error.message);
  }

  if (!(distance > 0)) {
    whatsappService.updateSession(from, STATES.BOOKING_PICKUP_LOCATION, { returnToSummary: false });
    await whatsappService.sendTextMessage(from,
      'Sorry, we could not work out the route between those addresses. Please share the *pickup location* pin (tap 📎 > Location), or type a fuller address including the town.');
    return whatsappService.sendLocationRequest(from, 'Share the pickup location, or type the address.');
  }

  // Price with the platform pricing engine — the same one the app uses — so
  // the fee split, commission and minimum fee are applied consistently.
  let pricing;
  try {
    pricing = await pricingService.calculatePricing({
      cargoType: ctx.cargoTypeName || ctx.cargoType,
      cargoDetails: { type: ctx.cargoTypeName || ctx.cargoType, weight: ctx.weight },
      weight: ctx.weight,
      vehicleType: vehicleTypeForWeight(ctx.weight),
      paymentMethod: 'digital',
      route: {
        pickup: { address: ctx.pickup.address },
        delivery: { address: ctx.delivery.address },
        distance
      }
    });
  } catch (pricingError) {
    console.error('WhatsApp pricing error:', pricingError.message);
  }
  const price = Number(pricing?.totals?.total);

  if (!(price > 0)) {
    whatsappService.clearSession(from);
    return whatsappService.sendTextMessage(from,
      'Sorry, we could not price this booking right now. Please try again shortly, or book in the Palmtrent app.');
  }

  // Update context with price
  whatsappService.updateSession(from, STATES.BOOKING_CONFIRM, { distance, price, pricing });

  const summary = `📋 *Booking Summary*

📦 *Cargo:* ${ctx.cargoTypeName || 'General'}
⚖️ *Weight:* ${ctx.weight} kg
📍 *Pickup:* ${ctx.pickup?.address || 'Not set'}
📍 *Delivery:* ${ctx.delivery?.address || 'Not set'}
📅 *Date:* ${ctx.pickupDate ? new Date(ctx.pickupDate).toLocaleDateString() : 'Not set'}
📏 *Distance:* ~${distance.toFixed(0)} km

💰 *Estimated Price:* $${price.toFixed(2)}

Please confirm your booking:`;

  const buttons = [
    { id: 'confirm_booking', title: 'Confirm Booking' },
    { id: 'modify_booking', title: 'Modify' },
    { id: 'cancel_booking', title: 'Cancel' }
  ];

  return whatsappService.sendButtonsMessage(from, summary, buttons);
}

// Confirm booking
async function confirmBooking(from, session, user) {
  const ctx = session.context || {};

  // Only a priced summary can be confirmed. A stale "Confirm" button (an old
  // summary, or a second tap after the booking was created) must not create
  // a booking with no price or a duplicate.
  if (session.state !== STATES.BOOKING_CONFIRM || !(Number(ctx.price) > 0) ||
      !ctx.pickup?.address || !ctx.delivery?.address) {
    return whatsappService.sendTextMessage(from,
      'This booking summary has expired. Send "book" to start a new booking.');
  }
  // Claim the summary before any await so a concurrent second tap is refused
  whatsappService.clearSession(from);

  // Guest bookings: auto-provision a lightweight shipper account from the
  // WhatsApp number so the booking + payment can complete. The customer can
  // later claim it via "forgot password" using this phone number.
  if (!user) {
    const phone = formatPhoneForDB(from);
    if (!/^\+263[0-9]{9}$/.test(phone)) {
      whatsappService.clearSession(from);
      return whatsappService.sendTextMessage(from,
        'We could not create a booking for this number. Please register through the Palmtrent app.');
    }
    try {
      const crypto = require('crypto');
      user = await User.create({
        fullName: ctx.customerName || 'WhatsApp Customer',
        email: `wa.${phone.replace('+', '')}@guest.palmtrent.app`,
        phone,
        password: crypto.randomBytes(9).toString('hex'),
        userType: 'shipper',
        roles: ['shipper'],
        isPhoneVerified: true,
        profileCompleted: false
      });
    } catch (createError) {
      // Likely a concurrent create — fall back to the existing record.
      user = await User.findOne({ phone: formatPhoneForDB(from) });
      if (!user) {
        whatsappService.clearSession(from);
        return whatsappService.sendTextMessage(from,
          'Sorry, we could not set up your booking account. Please try the Palmtrent app.');
      }
    }
  }

  try {
    // Create booking
    const bookingReference = `PT${Date.now().toString(36).toUpperCase()}`;
    const pickupCoordinates = ctx.pickup?.latitude ? {
      type: 'Point',
      coordinates: [ctx.pickup.longitude, ctx.pickup.latitude]
    } : undefined;
    const deliveryCoordinates = ctx.delivery?.latitude ? {
      type: 'Point',
      coordinates: [ctx.delivery.longitude, ctx.delivery.latitude]
    } : undefined;

    // The full pricing-engine result quoted in the summary; older sessions that
    // only carry a price fall back to the monetization split.
    let pricing = ctx.pricing?.totals?.total > 0 ? ctx.pricing : null;
    if (!pricing) {
      const fees = await monetizationService.calculateShipmentFees(ctx.price, ctx.price, {
        audience: 'all',
        paymentMethod: 'openapi_africa'
      });
      const platformCommission = Math.round((fees.platformFee + fees.transporterCommission) * 100) / 100;
      const transporterTotal = Math.max(0, Math.round((ctx.price - platformCommission) * 100) / 100);
      pricing = {
        totals: {
          subtotal: ctx.price,
          total: ctx.price,
          transporterTotal,
          platformTotal: platformCommission
        }
      };
    }

    const booking = new Booking({
      user: user._id,
      shipper: user._id,
      bookingReference,
      cargoDetails: {
        type: ctx.cargoTypeName || ctx.cargoType,
        weight: ctx.weight,
        description: `WhatsApp booking - ${ctx.cargoTypeName || 'cargo'}`
      },
      route: {
        pickup: {
          address: ctx.pickup?.address,
          coordinates: pickupCoordinates,
          date: ctx.pickupDate
        },
        delivery: {
          address: ctx.delivery?.address,
          coordinates: deliveryCoordinates
        },
        distance: ctx.distance
      },
      pricing: {
        ...pricing,
        currency: 'USD'
      },
      payment: {
        method: 'digital',
        status: 'pending'
      },
      paymentStatus: 'pending',
      status: 'pending_payment',
      origin: ctx.pickup?.address,
      destination: ctx.delivery?.address,
      totalAmount: ctx.price
    });

    await booking.save();

    // Create a real payment + hosted ClicknPay checkout link.
    let payUrl = null;
    try {
      const payment = await paymentService.createPayment(booking._id, ctx.price, 'clicknpay', {
        phone: user.phone,
        email: user.email
      });
      const order = await openApiAfricaService.createOrder(payment.paymentReference, {
        phone: user.phone,
        email: user.email
      });
      payUrl = order?.redirectUrl || null;
    } catch (paymentError) {
      console.error('WhatsApp payment link error:', paymentError.message);
    }

    // Send confirmation
    const paymentLine = payUrl
      ? `Complete payment to confirm your booking:\n\n🔗 Pay Now: ${payUrl}`
      : 'Open the Palmtrent app to complete payment for this booking.';
    const message = `✅ *Booking Created!*

📋 *Booking Ref:* ${booking.bookingReference}
💰 *Amount:* $${ctx.price.toFixed(2)}

${paymentLine}

Your booking will be confirmed once payment is received.

Thank you for choosing Palmtrent! 🚚`;

    return whatsappService.sendTextMessage(from, message);
  } catch (error) {
    console.error('Booking creation error:', error);
    return whatsappService.sendTextMessage(from,
      'Sorry, there was an error creating your booking. Please try again or contact support.');
  }
}

// Start tracking flow
async function startTrackingFlow(from, session, user) {
  if (!user) {
    // Bookings are only shown to their own parties, and this number has no account
    return whatsappService.sendTextMessage(from,
      'We could not find a Palmtrent account for this WhatsApp number, so there are no bookings to track.\n\nSend "book" to make a booking, or track from the Palmtrent app.');
  }

  // Find user's recent bookings
  const bookings = await Booking.find({
    $or: [{ shipper: user._id }, { transporter: user._id }],
    status: { $nin: ['completed', 'cancelled'] }
  }).sort({ createdAt: -1 }).limit(5);

  if (bookings.length === 0) {
    whatsappService.updateSession(from, STATES.TRACKING_BOOKING_ID);
    return whatsappService.sendTextMessage(from,
      'No active bookings found. Please enter a booking number to track.\n\n(Example: PT123ABC)');
  }

  const sections = [{
    title: 'Active Bookings',
    rows: bookings.map(b => ({
      id: `track_${b._id}`,
      title: b.bookingReference || b.bookingNumber || b._id.toString(),
      description: `${b.status} - ${b.route.pickup.address?.substring(0, 40)}`
    }))
  }];

  whatsappService.updateSession(from, STATES.TRACKING_BOOKING_ID);

  return whatsappService.sendListMessage(
    from,
    'Select a booking to track, or enter a booking number:',
    'Select Booking',
    sections
  );
}

// Only the booking's own parties may pick it from the tracking list.
function isBookingParty(booking, user) {
  if (!booking || !user?._id) return false;
  const userId = String(user._id);
  const isParty = [booking.shipper, booking.transporter, booking.user]
    .some(party => party && String(party._id || party) === userId);
  if (isParty) return true;
  return Boolean(user.corporateAccount && booking.corporateAccount &&
    String(booking.corporateAccount._id || booking.corporateAccount) === String(user.corporateAccount._id || user.corporateAccount));
}

// Handle a booking selected from the tracking list
async function handleTrackingSelection(from, bookingId, user) {
  const booking = /^[a-f\d]{24}$/i.test(bookingId)
    ? await Booking.findById(bookingId).populate('transporter', 'fullName phone')
    : null;

  if (!booking || !isBookingParty(booking, user)) {
    return whatsappService.sendTextMessage(from,
      'We could not find that booking on your account.\n\nPlease enter your booking number, or send "menu" to go back.');
  }

  return sendTrackingStatus(from, booking);
}

// Handle tracking input
async function handleTrackingInput(from, text, session, user) {
  const bookingNumber = text.toUpperCase().trim();

  const lookups = [{ bookingReference: bookingNumber }, { bookingNumber }];
  // Only a real ObjectId — any other 24-character reference would throw a CastError
  if (/^[a-f\d]{24}$/i.test(bookingNumber)) lookups.push({ _id: bookingNumber.toLowerCase() });

  const booking = await Booking.findOne({ $or: lookups }).populate('transporter', 'fullName phone');

  // References are short and guessable, so a typed reference only reveals a
  // booking (addresses, transporter phone) to the parties on it.
  if (!booking || !isBookingParty(booking, user)) {
    return whatsappService.sendTextMessage(from,
      `Booking *${bookingNumber}* not found.\n\nPlease check the booking number and try again, or send "menu" to go back.`);
  }

  return sendTrackingStatus(from, booking);
}

// Send the booking status summary (shared by typed and list-selected tracking)
async function sendTrackingStatus(from, booking) {
  whatsappService.clearSession(from);

  const statusEmoji = {
    'pending': '⏳',
    'pending_payment': '💳',
    'payment_confirmed': '✅',
    'finding_transporter': '🔍',
    'matched': '🤝',
    'in_progress': '🚚',
    'picked_up': '📦',
    'in_transit': '🛣️',
    'delivered': '📬',
    'completed': '✅',
    'cancelled': '❌'
  };

  const message = `📋 *Booking Status*

📌 *Booking:* ${booking.bookingReference || booking.bookingNumber}
${statusEmoji[booking.status] || '📋'} *Status:* ${booking.status.replace(/_/g, ' ').toUpperCase()}

📍 *From:* ${booking.route.pickup.address}
📍 *To:* ${booking.route.delivery.address}

${booking.transporter ? `👤 *Transporter:* ${booking.transporter.fullName}\n📞 *Phone:* ${booking.transporter.phone}` : 'Waiting for transporter assignment...'}

${booking.status === 'in_transit' ? '🔴 Live tracking available in the Palmtrent app.' : ''}

Send "menu" for more options.`;

  return whatsappService.sendTextMessage(from, message);
}

// Handle job acceptance (for transporters)
async function handleJobAcceptance(from, bookingId, accepted, user) {
  if (!user || user.userType !== 'transporter') {
    return whatsappService.sendTextMessage(from,
      'You must be a registered transporter to accept jobs. Please register through our app.');
  }

  try {
    const booking = await Booking.findById(bookingId);

    if (!booking) {
      return whatsappService.sendTextMessage(from, 'This job is no longer available.');
    }

    if (booking.status !== 'finding_transporter') {
      return whatsappService.sendTextMessage(from,
        'This job has already been assigned to another transporter.');
    }

    if (accepted) {
      if (matchingService.bookingBelongsToUser(booking, user._id)) {
        return whatsappService.sendTextMessage(from,
          'You cannot accept your own booking. It remains available for other transporters.');
      }

      // Same rules as accepting in the app: payment (or a cash job), an eligible
      // transporter, a compliant vehicle their licence covers, and first come wins
      if (!isCashCollectionBooking(booking) && !isPaymentConfirmed(booking)) {
        return whatsappService.sendTextMessage(from, 'This job is not ready yet because payment has not been confirmed.');
      }
      const transporter = await assertTransporterEligible(user._id);
      assertBookingTransition(booking.status, 'transporter_assigned');
      // Same assignment as accepting in the app: one compliant vehicle per truck
      // slot (distinct vehicles), all covered by the transporter's licence
      const { assignBookingShipments, bookingVehicleSlots } = require('./transporterController');
      const slotCount = bookingVehicleSlots(booking).length;
      const vehicles = [];
      while (vehicles.length < slotCount) {
        const excludeIds = vehicles.map(vehicle => vehicle._id.toString());
        vehicles.push(excludeIds.length
          ? await findAssignableVehicle(user._id, { excludeIds })
          : await findAssignableVehicle(user._id));
      }
      await assertLicenceCoversVehicles(transporter, vehicles);
      await claimBookingForTransporter(booking, user._id, { matchedAt: new Date() });
      if (booking.serviceType === 'courier_delivery') {
        try {
          await require('../services/courierService').syncCourierFromBooking(booking);
        } catch (syncError) {
          console.error('Courier sync error:', syncError.message);
        }
      }

      const vehicleIds = vehicles.map(vehicle => vehicle._id.toString());
      const shipments = await assignBookingShipments(booking, user._id, { vehicleIds });
      // Released again on delivery/cancellation (flowControlService.releaseIdleVehicles)
      await Vehicle.updateMany({ _id: { $in: vehicleIds } }, { status: 'in_use' });


      // The escrow needs its transporter for the payout (and any plan discount)
      try {
        const escrow = await Escrow.findOne({ booking: booking._id });
        if (escrow) await escrowService.assignTransporter(escrow._id, user._id);
      } catch (escrowError) {
        console.error('Escrow transporter assignment error:', escrowError);
      }

      await matchingService.recordTransporterOfferResponse(user._id, 'accepted');
      await notificationService.notifyTransporterAssigned(booking, user);

      await recordAudit({
        actor: user,
        action: 'whatsapp.job_accepted',
        entityType: 'Booking',
        entityId: booking._id,
        entityRef: booking.bookingReference,
        after: { status: booking.status, shipmentIds: shipments.map(shipment => shipment._id), vehicleIds }
      });

      return whatsappService.sendTextMessage(from,
        `✅ *Job Accepted!*\n\n📋 *Booking:* ${booking.bookingReference || booking.bookingNumber}\n📍 *Pickup:* ${booking.route.pickup.address}\n📅 *Date:* ${new Date(booking.route.pickup.date || booking.route.pickup.scheduledDate).toLocaleDateString()}\n\nPlease proceed to the pickup location. The shipper has been notified.\n\nUse the Palmtrent app to update status and navigate.`);
    } else {
      const alreadyDeclined = (booking.declines || []).some(decline =>
        decline.transporter?.toString() === user._id.toString()
      );
      if (!alreadyDeclined) {
        booking.declines = [
          ...(booking.declines || []),
          { transporter: user._id, reason: 'Declined via WhatsApp', declinedAt: new Date() }
        ];
        await booking.save();
        await matchingService.recordTransporterOfferResponse(user._id, 'declined');
        // Move the offer on now if everyone in this round has declined
        try {
          await require('../services/offerCascadeService').advanceIfAllDeclined(booking._id);
        } catch (cascadeError) {
          console.error('Offer cascade after WhatsApp decline failed:', cascadeError);
        }
      }
      return whatsappService.sendTextMessage(from,
        'Job declined. We\'ll notify you of other available jobs.');
    }
  } catch (error) {
    console.error('Job acceptance error:', error);
    // Rule failures (job taken, overdue commission, no compliant vehicle) say why
    const reason = error.statusCode && error.statusCode < 500 ? error.message : 'Error processing your request. Please try again.';
    return whatsappService.sendTextMessage(from, reason);
  }
}

// Send job details
async function sendJobDetails(from, bookingId) {
  try {
    const booking = await Booking.findById(bookingId)
      .populate('shipper', 'fullName rating');

    if (!booking) {
      return whatsappService.sendTextMessage(from, 'Job not found.');
    }

    const cargo = booking.cargoDetails || booking.cargo || {};
    const pickupDate = booking.route.pickup.date || booking.route.pickup.scheduledDate;
    const earnings = Number(whatsappService.getTransporterEarnings(booking) || 0);

    const message = `📋 *Job Details*

📦 *Cargo:* ${cargo.type || 'General'}
⚖️ *Weight:* ${cargo.weight || 0} kg
${cargo.description ? `📝 *Description:* ${cargo.description}` : ''}

📍 *Pickup:*
${booking.route.pickup.address}
📅 ${pickupDate ? new Date(pickupDate).toLocaleString() : 'TBD'}

📍 *Delivery:*
${booking.route.delivery.address}
${booking.route.delivery.deadline ? `⏰ Deadline: ${new Date(booking.route.delivery.deadline).toLocaleString()}` : ''}

📏 *Distance:* ~${booking.route.distance || 'TBD'} km
💰 *Your Earnings:* $${earnings.toFixed(2)}

👤 *Shipper:* ${booking.shipper?.fullName || 'N/A'}
⭐ *Rating:* ${booking.shipper?.rating || 'New'}

${cargo.specialRequirements ? `⚠️ *Special Requirements:*\n${cargo.specialRequirements}` : ''}`;

    const buttons = [
      { id: `accept_${bookingId}`, title: 'Accept Job' },
      { id: `decline_${bookingId}`, title: 'Decline' }
    ];

    return whatsappService.sendButtonsMessage(from, message, buttons);
  } catch (error) {
    console.error('Job details error:', error);
    return whatsappService.sendTextMessage(from, 'Error fetching job details.');
  }
}

// Smallest standard vehicle class that carries the declared weight (kg), so the
// per-km base rate matches the truck that will actually be sent.
function vehicleTypeForWeight(weightKg) {
  const weight = Number(weightKg) || 0;
  if (weight <= 1000) return 'bakkie';
  if (weight <= 3000) return '3ton';
  if (weight <= 7000) return '7ton';
  if (weight <= 10000) return '10ton';
  if (weight <= 20000) return '20ton';
  return 'truck_tractor';
}

// Helper function to format phone for database lookup
function formatPhoneForDB(phone) {
  let cleaned = phone.replace(/\D/g, '');
  if (cleaned.startsWith('263')) {
    return `+${cleaned}`;
  }
  if (cleaned.startsWith('0')) {
    return `+263${cleaned.substring(1)}`;
  }
  if (cleaned.length === 9) {
    return `+263${cleaned}`;
  }
  return phone;
}

// ============ NOTIFICATION EXPORTS ============

// Send booking status update
exports.sendBookingStatusUpdate = async (booking, status) => {
  try {
    const user = await User.findById(booking.shipper);
    if (!user?.phone) return;

    switch (status) {
      case 'payment_confirmed':
        await whatsappService.sendBookingConfirmation(user.phone, booking);
        break;
      case 'matched':
        const transporter = await User.findById(booking.transporter);
        await whatsappService.sendTransporterAssigned(user.phone, booking, transporter);
        break;
      case 'picked_up':
        await whatsappService.sendPickupStarted(user.phone, booking);
        break;
      case 'delivered':
      case 'completed':
        await whatsappService.sendDeliveryCompleted(user.phone, booking);
        break;
    }
  } catch (error) {
    console.error('Send booking status update error:', error);
  }
};

// Send new job notification to transporters
exports.sendNewJobNotification = async (booking, transporterIds) => {
  try {
    const transporters = await User.find({
      _id: { $in: transporterIds },
      userType: 'transporter'
    });

    for (const transporter of transporters) {
      if (transporter.phone) {
        await whatsappService.sendNewJobAlert(transporter.phone, booking);
      }
    }
  } catch (error) {
    console.error('Send job notification error:', error);
  }
};

// Send payment notification
exports.sendPaymentNotification = async (booking, amount) => {
  try {
    const transporter = await User.findById(booking.transporter);
    if (transporter?.phone) {
      await whatsappService.sendPaymentReleased(transporter.phone, booking, amount);
    }
  } catch (error) {
    console.error('Send payment notification error:', error);
  }
};

// Send SOS alert
exports.sendSOSAlert = async (emergency, recipients) => {
  try {
    for (const phone of recipients) {
      await whatsappService.sendSOSAlert(phone, emergency);
    }
  } catch (error) {
    console.error('Send SOS alert error:', error);
  }
};
