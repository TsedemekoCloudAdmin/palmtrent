// services/whatsappService.js
// WhatsApp Business API Integration Service

const axios = require('axios');
const crypto = require('crypto');
const { getIntegrationConfig } = require('./integrationSettingsService');

// Meta only accepts free-form (text/interactive) messages within 24 hours of the
// customer's last inbound message. Business-initiated notifications outside that
// window must use a pre-approved template. Names can be overridden per environment;
// body parameters are positional ({{1}}, {{2}}, ...) in the order passed below.
const CUSTOMER_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
const PROACTIVE_TEMPLATES = {
  bookingConfirmation: { env: 'WHATSAPP_TEMPLATE_BOOKING_CONFIRMATION', name: 'palmtrent_booking_confirmed' },
  newJobAlert: { env: 'WHATSAPP_TEMPLATE_NEW_JOB_ALERT', name: 'palmtrent_new_job_alert' },
  transporterAssigned: { env: 'WHATSAPP_TEMPLATE_TRANSPORTER_ASSIGNED', name: 'palmtrent_transporter_assigned' },
  pickupStarted: { env: 'WHATSAPP_TEMPLATE_PICKUP_STARTED', name: 'palmtrent_pickup_started' },
  deliveryCompleted: { env: 'WHATSAPP_TEMPLATE_DELIVERY_COMPLETED', name: 'palmtrent_delivery_completed' },
  paymentReleased: { env: 'WHATSAPP_TEMPLATE_PAYMENT_RELEASED', name: 'palmtrent_payment_released' },
  sosAlert: { env: 'WHATSAPP_TEMPLATE_SOS_ALERT', name: 'palmtrent_sos_alert' }
};

class WhatsAppService {
  constructor() {
    this.baseUrl = 'https://graph.facebook.com/v18.0';
    this.phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    this.accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
    this.verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
    this.appSecret = process.env.WHATSAPP_APP_SECRET;

    // Session state for conversational flows
    this.sessions = new Map();

    // Session timeout (30 minutes)
    this.sessionTimeout = 30 * 60 * 1000;

    // Last inbound message time per phone (warm cache of WhatsappSession.lastInboundAt)
    this.lastInboundAt = new Map();
  }

  async refreshConfig() {
    const config = await getIntegrationConfig('whatsapp');
    this.phoneNumberId = config.phoneNumberId || this.phoneNumberId;
    this.accessToken = config.accessToken || this.accessToken;
    this.verifyToken = config.verifyToken || this.verifyToken;
    this.appSecret = config.appSecret || this.appSecret;
  }

  async verifyWebhookSignature(rawBody, signatureHeader) {
    await this.refreshConfig();

    if (!this.appSecret) {
      return process.env.NODE_ENV !== 'production';
    }
    if (!rawBody || !signatureHeader) return false;

    const expectedSignature = `sha256=${crypto
      .createHmac('sha256', this.appSecret)
      .update(rawBody)
      .digest('hex')}`;
    const provided = Buffer.from(signatureHeader);
    const expected = Buffer.from(expectedSignature);

    return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
  }

  // Load the session from the DB into the in-memory cache. Call once per inbound
  // message (await) so state survives restarts and works across instances. After
  // this, the synchronous getSession/updateSession operate on the warm cache and
  // persist changes back to the DB best-effort.
  async loadSession(phoneNumber) {
    const cached = this.sessions.get(phoneNumber);
    if (cached && Date.now() - cached.lastActivity < this.sessionTimeout) {
      cached.lastActivity = Date.now();
      return cached;
    }
    try {
      const WhatsappSession = require('../models/WhatsappSession');
      const doc = await WhatsappSession.findOne({ phoneNumber });
      if (doc && Date.now() - new Date(doc.lastActivity).getTime() < this.sessionTimeout) {
        const session = {
          phoneNumber,
          state: doc.state || 'IDLE',
          context: doc.context || {},
          lastActivity: Date.now(),
          createdAt: doc.createdAt ? new Date(doc.createdAt).getTime() : Date.now()
        };
        this.sessions.set(phoneNumber, session);
        return session;
      }
    } catch (error) {
      console.error('WhatsApp session load error:', error.message);
    }
    return this.createSession(phoneNumber);
  }

  // Persist a session to the DB (best-effort, fire-and-forget).
  persistSession(session) {
    try {
      const WhatsappSession = require('../models/WhatsappSession');
      WhatsappSession.updateOne(
        { phoneNumber: session.phoneNumber },
        { $set: { state: session.state, context: session.context, lastActivity: new Date() } },
        { upsert: true }
      ).catch(err => console.error('WhatsApp session persist error:', err.message));
    } catch (error) {
      console.error('WhatsApp session persist error:', error.message);
    }
  }

  // Get or create session for a user (reads the in-memory cache)
  getSession(phoneNumber) {
    const session = this.sessions.get(phoneNumber);
    if (session && Date.now() - session.lastActivity < this.sessionTimeout) {
      session.lastActivity = Date.now();
      return session;
    }
    return this.createSession(phoneNumber);
  }

  // Create new session
  createSession(phoneNumber) {
    const session = {
      phoneNumber,
      state: 'IDLE',
      context: {},
      lastActivity: Date.now(),
      createdAt: Date.now()
    };
    this.sessions.set(phoneNumber, session);
    this.persistSession(session);
    return session;
  }

  // Update session state
  updateSession(phoneNumber, state, context = {}) {
    const session = this.getSession(phoneNumber);
    session.state = state;
    session.context = { ...session.context, ...context };
    session.lastActivity = Date.now();
    this.sessions.set(phoneNumber, session);
    this.persistSession(session);
    return session;
  }

  // Clear session. Resets the conversation rather than deleting the document so the
  // last-inbound timestamp (24h customer-service window) survives.
  clearSession(phoneNumber) {
    this.sessions.delete(phoneNumber);
    try {
      const WhatsappSession = require('../models/WhatsappSession');
      WhatsappSession.updateOne(
        { phoneNumber },
        { $set: { state: 'IDLE', context: {}, lastActivity: new Date() } }
      ).catch(() => {});
    } catch (error) {
      // best-effort
    }
  }

  // Send text message
  async sendTextMessage(to, text) {
    try {
      await this.refreshConfig();
      const response = await axios.post(
        `${this.baseUrl}/${this.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: this.formatPhoneNumber(to),
          type: 'text',
          text: { body: text }
        },
        {
          headers: {
            'Authorization': `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return { success: true, messageId: response.data.messages?.[0]?.id };
    } catch (error) {
      console.error('WhatsApp send text error:', error.response?.data || error.message);
      return { success: false, error: error.message };
    }
  }

  // Send interactive buttons message
  async sendButtonsMessage(to, bodyText, buttons) {
    try {
      await this.refreshConfig();
      const response = await axios.post(
        `${this.baseUrl}/${this.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: this.formatPhoneNumber(to),
          type: 'interactive',
          interactive: {
            type: 'button',
            body: { text: bodyText },
            action: {
              buttons: buttons.map((btn, index) => ({
                type: 'reply',
                reply: {
                  id: btn.id || `btn_${index}`,
                  title: btn.title.substring(0, 20) // Max 20 chars
                }
              }))
            }
          }
        },
        {
          headers: {
            'Authorization': `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return { success: true, messageId: response.data.messages?.[0]?.id };
    } catch (error) {
      console.error('WhatsApp send buttons error:', error.response?.data || error.message);
      return { success: false, error: error.message };
    }
  }

  // Send interactive list message
  async sendListMessage(to, bodyText, buttonText, sections) {
    try {
      await this.refreshConfig();
      const response = await axios.post(
        `${this.baseUrl}/${this.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: this.formatPhoneNumber(to),
          type: 'interactive',
          interactive: {
            type: 'list',
            body: { text: bodyText },
            action: {
              button: buttonText.substring(0, 20),
              sections: sections.map(section => ({
                title: section.title,
                rows: section.rows.map(row => ({
                  id: row.id,
                  title: row.title.substring(0, 24),
                  description: row.description?.substring(0, 72)
                }))
              }))
            }
          }
        },
        {
          headers: {
            'Authorization': `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return { success: true, messageId: response.data.messages?.[0]?.id };
    } catch (error) {
      console.error('WhatsApp send list error:', error.response?.data || error.message);
      return { success: false, error: error.message };
    }
  }

  // Send location request message
  async sendLocationRequest(to, bodyText) {
    try {
      await this.refreshConfig();
      const response = await axios.post(
        `${this.baseUrl}/${this.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: this.formatPhoneNumber(to),
          type: 'interactive',
          interactive: {
            type: 'location_request_message',
            body: { text: bodyText },
            action: { name: 'send_location' }
          }
        },
        {
          headers: {
            'Authorization': `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return { success: true, messageId: response.data.messages?.[0]?.id };
    } catch (error) {
      console.error('WhatsApp location request error:', error.response?.data || error.message);
      return { success: false, error: error.message };
    }
  }

  // Send template message
  async sendTemplateMessage(to, templateName, languageCode = 'en', components = []) {
    try {
      await this.refreshConfig();
      const response = await axios.post(
        `${this.baseUrl}/${this.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: this.formatPhoneNumber(to),
          type: 'template',
          template: {
            name: templateName,
            language: { code: languageCode },
            components
          }
        },
        {
          headers: {
            'Authorization': `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return { success: true, messageId: response.data.messages?.[0]?.id };
    } catch (error) {
      console.error('WhatsApp send template error:', error.response?.data || error.message);
      return { success: false, error: error.message };
    }
  }

  // ============ INBOUND IDEMPOTENCY ============

  // Meta re-delivers a webhook when it does not see a fast 200 (and sometimes
  // anyway), so the same message id can arrive more than once. Returns true the
  // first time a message id is seen and false for a re-delivery, so a repeated
  // "Confirm Booking" tap cannot create a second booking or payment.
  async claimInboundMessage(phoneNumber, messageId) {
    if (!messageId) return true;
    if (!this.processedMessageIds) this.processedMessageIds = new Map();
    const now = Date.now();
    if (this.processedMessageIds.has(messageId)) return false;
    this.processedMessageIds.set(messageId, now);
    // Bound the warm cache; the DB record below is the cross-instance guard.
    if (this.processedMessageIds.size > 5000) {
      for (const [id, seenAt] of this.processedMessageIds) {
        if (now - seenAt > CUSTOMER_SERVICE_WINDOW_MS || this.processedMessageIds.size > 5000) {
          this.processedMessageIds.delete(id);
        } else {
          break;
        }
      }
    }

    try {
      const WhatsappSession = require('../models/WhatsappSession');
      const key = this.formatPhoneNumber(String(phoneNumber || ''));
      // Only matches when the id is not recorded yet; an existing document that
      // already holds it fails the filter, the upsert then collides on the
      // unique phoneNumber and we know it is a duplicate.
      await WhatsappSession.updateOne(
        { phoneNumber: key, recentMessageIds: { $ne: messageId } },
        { $push: { recentMessageIds: { $each: [messageId], $slice: -50 } } },
        { upsert: true }
      );
      return true;
    } catch (error) {
      if (error?.code === 11000) return false;
      // Storage trouble should not silence the bot; the warm cache still guards
      // re-deliveries to this instance.
      console.error('WhatsApp message de-duplication error:', error.message);
      return true;
    }
  }

  // ============ 24-HOUR CUSTOMER-SERVICE WINDOW ============

  // Record that the customer messaged us; opens/extends the 24h free-form window.
  async recordInboundMessage(phoneNumber, at = new Date()) {
    if (!phoneNumber) return;
    const key = this.formatPhoneNumber(String(phoneNumber));
    const timestamp = at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date();
    this.lastInboundAt.set(key, timestamp.getTime());
    try {
      const WhatsappSession = require('../models/WhatsappSession');
      await WhatsappSession.updateOne(
        { phoneNumber: key },
        { $set: { lastInboundAt: timestamp } },
        { upsert: true }
      );
    } catch (error) {
      console.error('WhatsApp inbound timestamp persist error:', error.message);
    }
  }

  async isWithinCustomerServiceWindow(phoneNumber) {
    if (!phoneNumber) return false;
    const key = this.formatPhoneNumber(String(phoneNumber));
    const cached = this.lastInboundAt.get(key);
    if (cached && Date.now() - cached < CUSTOMER_SERVICE_WINDOW_MS) return true;

    // Cache miss or stale: another instance may have recorded a newer message.
    try {
      const WhatsappSession = require('../models/WhatsappSession');
      const doc = await WhatsappSession.findOne({ phoneNumber: key }, 'lastInboundAt');
      const lastInbound = doc?.lastInboundAt ? new Date(doc.lastInboundAt).getTime() : null;
      if (!lastInbound) return false;
      this.lastInboundAt.set(key, lastInbound);
      return Date.now() - lastInbound < CUSTOMER_SERVICE_WINDOW_MS;
    } catch (error) {
      console.error('WhatsApp inbound timestamp load error:', error.message);
      return false;
    }
  }

  getTemplateName(templateKey) {
    const template = PROACTIVE_TEMPLATES[templateKey];
    return (template && process.env[template.env]) || template?.name;
  }

  // Template text params may not be empty or contain newlines/tabs.
  buildTemplateComponents(bodyParams = [], quickReplyPayloads = []) {
    const components = [];
    if (bodyParams.length) {
      components.push({
        type: 'body',
        parameters: bodyParams.map(param => ({
          type: 'text',
          text: String(param ?? '').replace(/\s+/g, ' ').trim() || '-'
        }))
      });
    }
    quickReplyPayloads.forEach((payload, index) => {
      components.push({
        type: 'button',
        sub_type: 'quick_reply',
        index: String(index),
        parameters: [{ type: 'payload', payload }]
      });
    });
    return components;
  }

  // Send free-form inside the 24h window, otherwise fall back to the approved template.
  async sendBusinessInitiated(to, templateKey, bodyParams, sendFreeForm, quickReplyPayloads = []) {
    if (await this.isWithinCustomerServiceWindow(to)) {
      return sendFreeForm();
    }
    return this.sendTemplateMessage(
      to,
      this.getTemplateName(templateKey),
      process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en',
      this.buildTemplateComponents(bodyParams, quickReplyPayloads)
    );
  }

  // Send image message
  async sendImageMessage(to, imageUrl, caption = '') {
    try {
      await this.refreshConfig();
      const response = await axios.post(
        `${this.baseUrl}/${this.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: this.formatPhoneNumber(to),
          type: 'image',
          image: {
            link: imageUrl,
            caption
          }
        },
        {
          headers: {
            'Authorization': `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return { success: true, messageId: response.data.messages?.[0]?.id };
    } catch (error) {
      console.error('WhatsApp send image error:', error.response?.data || error.message);
      return { success: false, error: error.message };
    }
  }

  // Send document message
  async sendDocumentMessage(to, documentUrl, filename, caption = '') {
    try {
      await this.refreshConfig();
      const response = await axios.post(
        `${this.baseUrl}/${this.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: this.formatPhoneNumber(to),
          type: 'document',
          document: {
            link: documentUrl,
            filename,
            caption
          }
        },
        {
          headers: {
            'Authorization': `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return { success: true, messageId: response.data.messages?.[0]?.id };
    } catch (error) {
      console.error('WhatsApp send document error:', error.response?.data || error.message);
      return { success: false, error: error.message };
    }
  }

  // Send location message
  async sendLocationMessage(to, latitude, longitude, name, address) {
    try {
      await this.refreshConfig();
      const response = await axios.post(
        `${this.baseUrl}/${this.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: this.formatPhoneNumber(to),
          type: 'location',
          location: {
            latitude,
            longitude,
            name,
            address
          }
        },
        {
          headers: {
            'Authorization': `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return { success: true, messageId: response.data.messages?.[0]?.id };
    } catch (error) {
      console.error('WhatsApp send location error:', error.response?.data || error.message);
      return { success: false, error: error.message };
    }
  }

  // Mark message as read
  async markAsRead(messageId) {
    try {
      await this.refreshConfig();
      await axios.post(
        `${this.baseUrl}/${this.phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          status: 'read',
          message_id: messageId
        },
        {
          headers: {
            'Authorization': `Bearer ${this.accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return { success: true };
    } catch (error) {
      console.error('WhatsApp mark read error:', error.response?.data || error.message);
      return { success: false, error: error.message };
    }
  }

  // Download media from WhatsApp
  async downloadMedia(mediaId) {
    try {
      await this.refreshConfig();
      // First get the media URL
      const mediaResponse = await axios.get(
        `${this.baseUrl}/${mediaId}`,
        {
          headers: { 'Authorization': `Bearer ${this.accessToken}` }
        }
      );

      // Then download the media
      const downloadResponse = await axios.get(mediaResponse.data.url, {
        headers: { 'Authorization': `Bearer ${this.accessToken}` },
        responseType: 'arraybuffer'
      });

      return {
        success: true,
        data: downloadResponse.data,
        mimeType: mediaResponse.data.mime_type
      };
    } catch (error) {
      console.error('WhatsApp download media error:', error.message);
      return { success: false, error: error.message };
    }
  }

  // Format phone number to international format
  formatPhoneNumber(phone) {
    // Remove any non-digit characters
    let cleaned = phone.replace(/\D/g, '');

    // Handle Zimbabwe numbers
    if (cleaned.startsWith('0')) {
      cleaned = '263' + cleaned.substring(1);
    }
    if (!cleaned.startsWith('263') && cleaned.length === 9) {
      cleaned = '263' + cleaned;
    }

    return cleaned;
  }

  // Verify webhook
  verifyWebhook(mode, token, challenge) {
    if (mode === 'subscribe' && token === this.verifyToken) {
      return challenge;
    }
    return null;
  }

  // Parse incoming webhook message
  parseWebhookMessage(body) {
    try {
      const entry = body.entry?.[0];
      const changes = entry?.changes?.[0];
      const value = changes?.value;

      if (!value?.messages) {
        return null;
      }

      const message = value.messages[0];
      const contact = value.contacts?.[0];

      const parsed = {
        messageId: message.id,
        timestamp: new Date(parseInt(message.timestamp) * 1000),
        from: message.from,
        contactName: contact?.profile?.name || 'Unknown',
        type: message.type
      };

      // Parse message content based on type
      switch (message.type) {
        case 'text':
          parsed.text = message.text.body;
          break;
        case 'button':
          // Quick-reply tap on a template message
          parsed.buttonReply = {
            id: message.button?.payload || message.button?.text || '',
            title: message.button?.text
          };
          break;
        case 'interactive':
          if (message.interactive.type === 'button_reply') {
            parsed.buttonReply = {
              id: message.interactive.button_reply.id,
              title: message.interactive.button_reply.title
            };
          } else if (message.interactive.type === 'list_reply') {
            parsed.listReply = {
              id: message.interactive.list_reply.id,
              title: message.interactive.list_reply.title,
              description: message.interactive.list_reply.description
            };
          }
          break;
        case 'location':
          parsed.location = {
            latitude: message.location.latitude,
            longitude: message.location.longitude,
            name: message.location.name,
            address: message.location.address
          };
          break;
        case 'image':
          parsed.image = {
            id: message.image.id,
            caption: message.image.caption,
            mimeType: message.image.mime_type
          };
          break;
        case 'document':
          parsed.document = {
            id: message.document.id,
            filename: message.document.filename,
            mimeType: message.document.mime_type
          };
          break;
      }

      return parsed;
    } catch (error) {
      console.error('Parse webhook error:', error);
      return null;
    }
  }

  // ============ NOTIFICATION TEMPLATES ============

  getBookingReference(booking) {
    return booking.bookingReference || booking.bookingNumber || booking._id?.toString();
  }

  getCargoDetails(booking) {
    return booking.cargoDetails || booking.cargo || {};
  }

  getBookingTotal(booking) {
    return booking.pricing?.totals?.total || booking.pricing?.total || booking.totalAmount || 0;
  }

  // Actual transporter payout as priced on the booking (same basis escrow pays out on).
  getTransporterEarnings(booking) {
    const pricing = booking.pricing || {};
    const payout = Number(
      pricing.feeAllocation?.transporter?.amount ||
      pricing.totals?.transporterTotal ||
      pricing.breakdown?.transporterEarnings ||
      0
    );
    if (payout > 0) return payout;
    // Legacy/partial pricing: total less whatever platform fee was recorded.
    const platformFee = Number(pricing.totals?.platformTotal || pricing.breakdown?.platformFee || pricing.platformFee || 0);
    return Math.max(0, this.getBookingTotal(booking) - platformFee);
  }

  getPickupDate(booking) {
    return booking.route?.pickup?.date || booking.route?.pickup?.scheduledDate || booking.pickupDate || booking.createdAt;
  }

  // Send booking confirmation to shipper
  async sendBookingConfirmation(to, booking) {
    const cargo = this.getCargoDetails(booking);
    const total = this.getBookingTotal(booking);
    booking.bookingNumber = this.getBookingReference(booking);
    booking.cargo = cargo;
    booking.pricing = { ...(booking.pricing?.toObject?.() || booking.pricing || {}), total };
    const message = `*Booking Confirmed!* ✅

📦 *Booking ID:* ${booking.bookingNumber}
📍 *From:* ${booking.route.pickup.address}
📍 *To:* ${booking.route.delivery.address}
📦 *Cargo:* ${booking.cargo.type} (${booking.cargo.weight} kg)
💰 *Total:* $${booking.pricing.total.toFixed(2)}

Your booking is now being matched with available transporters. We'll notify you once a transporter accepts.

Track your shipment anytime by visiting our app.`;

    return this.sendBusinessInitiated(to, 'bookingConfirmation', [
      booking.bookingNumber,
      booking.route.pickup.address,
      booking.route.delivery.address,
      `$${booking.pricing.total.toFixed(2)}`
    ], () => this.sendTextMessage(to, message));
  }

  // Send new job alert to transporter
  async sendNewJobAlert(to, booking) {
    const earnings = Number(this.getTransporterEarnings(booking) || 0);
    const cargo = this.getCargoDetails(booking);
    const total = this.getBookingTotal(booking);
    const pickupDate = this.getPickupDate(booking);
    booking.bookingNumber = this.getBookingReference(booking);
    booking.cargo = cargo;
    booking.pricing = { ...(booking.pricing?.toObject?.() || booking.pricing || {}), total };
    booking.route.pickup.scheduledDate = pickupDate;

    const bodyText = `*New Job Available!* 🚚

📍 *Pickup:* ${booking.route.pickup.address}
📍 *Delivery:* ${booking.route.delivery.address}
📦 *Cargo:* ${booking.cargo.type} (${booking.cargo.weight} kg)
💰 *Earnings:* $${earnings.toFixed(2)}
📅 *Pickup Date:* ${new Date(booking.route.pickup.scheduledDate).toLocaleDateString()}

Are you interested in this job?`;

    const buttons = [
      { id: `accept_${booking._id}`, title: 'Accept Job' },
      { id: `decline_${booking._id}`, title: 'Decline' },
      { id: `details_${booking._id}`, title: 'View Details' }
    ];

    return this.sendBusinessInitiated(to, 'newJobAlert', [
      booking.route.pickup.address,
      booking.route.delivery.address,
      `${booking.cargo.type} (${booking.cargo.weight} kg)`,
      `$${earnings.toFixed(2)}`,
      new Date(booking.route.pickup.scheduledDate).toLocaleDateString()
    ], () => this.sendButtonsMessage(to, bodyText, buttons), buttons.map(button => button.id));
  }

  // Send transporter assigned notification to shipper
  async sendTransporterAssigned(to, booking, transporter) {
    booking.bookingNumber = this.getBookingReference(booking);
    booking.route.pickup.scheduledDate = this.getPickupDate(booking);
    transporter = transporter || {};
    booking.assignedVehicle = booking.assignedVehicle || {};

    const message = `*Transporter Assigned!* 🚚

Your booking *${booking.bookingNumber}* has been matched with a transporter.

👤 *Driver:* ${transporter.fullName}
📞 *Phone:* ${transporter.phone}
🚗 *Vehicle:* ${booking.assignedVehicle?.make} ${booking.assignedVehicle?.model}
📋 *Plate:* ${booking.assignedVehicle?.plateNumber}

The transporter will arrive at the pickup location on ${new Date(booking.route.pickup.scheduledDate).toLocaleDateString()}.

You can track your shipment in real-time through our app.`;

    return this.sendBusinessInitiated(to, 'transporterAssigned', [
      booking.bookingNumber,
      transporter.fullName,
      transporter.phone,
      [booking.assignedVehicle?.make, booking.assignedVehicle?.model, booking.assignedVehicle?.plateNumber].filter(Boolean).join(' '),
      new Date(booking.route.pickup.scheduledDate).toLocaleDateString()
    ], () => this.sendTextMessage(to, message));
  }

  // Send pickup started notification
  async sendPickupStarted(to, booking) {
    booking.bookingNumber = this.getBookingReference(booking);

    const message = `*Pickup Started!* 📦

Your shipment *${booking.bookingNumber}* has been picked up.

📍 *Current Location:* ${booking.route.pickup.address}
🎯 *Destination:* ${booking.route.delivery.address}
⏱️ *Estimated Arrival:* ${booking.route.estimatedDuration || 'Calculating...'}

Track your shipment in real-time through our app.`;

    return this.sendBusinessInitiated(to, 'pickupStarted', [
      booking.bookingNumber,
      booking.route.pickup.address,
      booking.route.delivery.address
    ], () => this.sendTextMessage(to, message));
  }

  // Send delivery completed notification
  async sendDeliveryCompleted(to, booking) {
    booking.bookingNumber = this.getBookingReference(booking);

    const message = `*Delivery Completed!* ✅

Your shipment *${booking.bookingNumber}* has been successfully delivered.

📍 *Delivered To:* ${booking.route.delivery.address}
📅 *Delivery Time:* ${new Date().toLocaleString()}

Thank you for using Palmtrent! Please rate your experience in the app.

💰 Payment will be released to the transporter within 24 hours.`;

    const buttons = [
      { id: `rate_${booking._id}`, title: 'Rate Service' },
      { id: 'book_again', title: 'Book Again' }
    ];

    return this.sendBusinessInitiated(to, 'deliveryCompleted', [
      booking.bookingNumber,
      booking.route.delivery.address
    ], () => this.sendButtonsMessage(to, message, buttons));
  }

  // Send payment released notification to transporter
  async sendPaymentReleased(to, booking, amount) {
    booking.bookingNumber = this.getBookingReference(booking);
    amount = Number(amount || this.getTransporterEarnings(booking) || 0);

    const message = `*Payment Released!* 💰

Your payment for booking *${booking.bookingNumber}* has been released.

💵 *Amount:* $${amount.toFixed(2)}
📱 *Method:* Mobile Money

The funds should reflect in your account within 24 hours.

Thank you for delivering with Palmtrent! 🚚`;

    return this.sendBusinessInitiated(to, 'paymentReleased', [
      booking.bookingNumber,
      `$${amount.toFixed(2)}`
    ], () => this.sendTextMessage(to, message));
  }

  // Send SOS alert
  async sendSOSAlert(to, emergency) {
    emergency.bookingNumber = emergency.bookingNumber ||
      emergency.bookingReference ||
      emergency.booking?._id?.toString() ||
      emergency.booking?.bookingReference ||
      'Unknown';
    // Emergency documents use emergencyType/contactPhone; keep the legacy names as fallbacks.
    const emergencyType = emergency.emergencyType || emergency.type || 'emergency';
    const reportedBy = emergency.reportedBy || emergency.triggeredBy?.fullName || 'Palmtrent user';
    const contact = emergency.contactNumber || emergency.contactPhone || 'Unknown';

    const message = `⚠️ *EMERGENCY ALERT* ⚠️

An SOS has been triggered for booking *${emergency.bookingNumber}*.

📍 *Location:* ${emergency.location?.address || 'Unknown'}
🚨 *Type:* ${emergencyType}
👤 *Reported By:* ${reportedBy}
📞 *Contact:* ${contact}

Emergency services have been notified. Please stay safe.`;

    return this.sendBusinessInitiated(to, 'sosAlert', [
      emergency.bookingNumber,
      emergency.location?.address || 'Unknown',
      emergencyType,
      reportedBy,
      contact
    ], () => this.sendTextMessage(to, message));
  }
}

module.exports = new WhatsAppService();
