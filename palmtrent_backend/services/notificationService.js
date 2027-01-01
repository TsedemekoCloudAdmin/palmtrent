// services/notificationService.js
const mongoose = require('mongoose');
const axios = require('axios');
const nodemailer = require('nodemailer');
const { getIntegrationConfig } = require('./integrationSettingsService');

// Expo Push Notification URL
const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

// Notification model schema (inline for simplicity)
const notificationSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  type: {
    type: String,
    enum: [
      'booking_confirmed',
      'transporter_assigned',
      'pickup_started',
      'in_transit',
      'delivery_completed',
      'payment_received',
      'payment_released',
      'commission_due',
      'rating_received',
      'claim_update',
      'document_expiry',
      'emergency_alert',
      'new_job',
      'courier_update',
      'corporate_invoice',
      'cross_border_document',
      'safety_alert',
      'system_message'
    ],
    required: true
  },
  title: {
    type: String,
    required: true
  },
  body: {
    type: String,
    required: true
  },
  data: mongoose.Schema.Types.Mixed,
  read: {
    type: Boolean,
    default: false
  },
  readAt: Date,
  pushSent: {
    type: Boolean,
    default: false
  },
  pushSentAt: Date,
  pushError: String
}, {
  timestamps: true
});

notificationSchema.index({ user: 1, createdAt: -1 });
notificationSchema.index({ user: 1, read: 1 });

const Notification = mongoose.models.Notification || mongoose.model('Notification', notificationSchema);

class NotificationService {
  constructor() {
    this.fcmEnabled = !!process.env.FIREBASE_SERVICE_ACCOUNT;
    this.admin = null;
  }

  /**
   * Initialize Firebase Admin SDK
   */
  async initFirebase() {
    if (this.admin) return;

    try {
      const admin = await import('firebase-admin');

      if (!admin.apps.length) {
        const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');

        if (serviceAccount.project_id) {
          admin.initializeApp({
            credential: admin.credential.cert(serviceAccount)
          });
          this.admin = admin;
          console.log('Firebase Admin initialized');
        }
      } else {
        this.admin = admin;
      }
    } catch (error) {
      console.warn('Firebase Admin initialization failed:', error.message);
    }
  }

  /**
   * Send push notification via Firebase Cloud Messaging
   */
  async sendPushNotification(fcmToken, title, body, data = {}) {
    if (!this.fcmEnabled) {
      console.log('FCM not enabled, skipping push notification');
      return { success: false, reason: 'FCM not configured' };
    }

    await this.initFirebase();

    if (!this.admin) {
      return { success: false, reason: 'Firebase not initialized' };
    }

    try {
      const message = {
        notification: {
          title,
          body
        },
        data: {
          ...this.toFcmData(data),
          click_action: 'FLUTTER_NOTIFICATION_CLICK'
        },
        token: fcmToken
      };

      const response = await this.admin.messaging().send(message);
      console.log('Push notification sent:', response);

      return { success: true, messageId: response };
    } catch (error) {
      console.error('Push notification error:', error);
      return {
        success: false,
        error: error.message,
        invalidToken: [
          'messaging/registration-token-not-registered',
          'messaging/invalid-registration-token'
        ].includes(error.code)
      };
    }
  }

  /**
   * Send notification to multiple devices
   */
  async sendMulticast(fcmTokens, title, body, data = {}) {
    if (!this.fcmEnabled || fcmTokens.length === 0) {
      return { success: false, reason: 'FCM not configured or no tokens' };
    }

    await this.initFirebase();

    if (!this.admin) {
      return { success: false, reason: 'Firebase not initialized' };
    }

    try {
      const message = {
        notification: {
          title,
          body
        },
        data: {
          ...this.toFcmData(data),
          click_action: 'FLUTTER_NOTIFICATION_CLICK'
        },
        tokens: fcmTokens
      };

      const response = await this.admin.messaging().sendEachForMulticast(message);
      console.log('Multicast sent:', response.successCount, 'success,', response.failureCount, 'failed');

      return {
        success: true,
        successCount: response.successCount,
        failureCount: response.failureCount
      };
    } catch (error) {
      console.error('Multicast notification error:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Send push notification via Expo Push Service
   */
  async sendExpoPushNotification(expoPushToken, title, body, data = {}, channelId = 'default') {
    if (!this.isExpoPushToken(expoPushToken)) {
      return { success: false, reason: 'Invalid Expo push token' };
    }

    try {
      const message = {
        to: expoPushToken,
        sound: 'default',
        title,
        body,
        data,
        channelId,
        priority: 'high',
        badge: 1
      };

      const response = await axios.post(EXPO_PUSH_URL, message, {
        headers: {
          'Accept': 'application/json',
          'Accept-Encoding': 'gzip, deflate',
          'Content-Type': 'application/json'
        }
      });

      const result = response.data?.data?.[0] || response.data;

      if (result.status === 'ok') {
        return { success: true, ticketId: result.id };
      } else {
        return {
          success: false,
          error: result.message || 'Unknown error',
          // Expo reports a dead token (app uninstalled / token rotated) this way;
          // keeping it means every future push fails silently.
          invalidToken: result.details?.error === 'DeviceNotRegistered'
        };
      }
    } catch (error) {
      console.error('Expo push notification error:', error.response?.data || error.message);
      return { success: false, error: error.message };
    }
  }

  isExpoPushToken(token) {
    return typeof token === 'string' &&
      (token.startsWith('ExponentPushToken[') || token.startsWith('ExpoPushToken['));
  }

  /**
   * FCM rejects data payloads whose values are not strings, so flatten them.
   */
  toFcmData(data = {}) {
    const out = {};
    Object.entries(data || {}).forEach(([key, value]) => {
      if (value === undefined || value === null) return;
      out[key] = typeof value === 'string' ? value : (
        typeof value === 'object' ? JSON.stringify(value) : String(value)
      );
    });
    return out;
  }

  /**
   * Push to whichever token the user has (Expo preferred, FCM fallback) and
   * drop tokens the provider says are dead.
   */
  async pushToUser(user, title, body, data = {}, channelId = 'default') {
    let pushResult = { success: false, reason: 'No push token' };
    if (!user) return pushResult;

    if (user.expoPushToken) {
      pushResult = await this.sendExpoPushNotification(user.expoPushToken, title, body, data, channelId);
      if (pushResult.invalidToken) {
        await this.clearPushToken(user._id, 'expoPushToken', user.expoPushToken);
      }
    }

    if (!pushResult.success && user.fcmToken) {
      pushResult = await this.sendPushNotification(user.fcmToken, title, body, data);
      if (pushResult.invalidToken) {
        await this.clearPushToken(user._id, 'fcmToken', user.fcmToken);
      }
    }

    return pushResult;
  }

  async clearPushToken(userId, field, token) {
    try {
      const User = require('../models/User');
      // Only clear if it is still the same token (the device may have re-registered).
      await User.updateOne({ _id: userId, [field]: token }, { $set: { [field]: null } });
    } catch (error) {
      console.warn(`Failed to clear dead ${field}:`, error.message);
    }
  }

  /**
   * Send push notifications to multiple Expo tokens
   */
  async sendExpoMulticast(expoPushTokens, title, body, data = {}, channelId = 'default') {
    if (!expoPushTokens || expoPushTokens.length === 0) {
      return { success: false, reason: 'No tokens provided' };
    }

    // Filter valid Expo tokens
    const validTokens = expoPushTokens.filter(t => this.isExpoPushToken(t));

    if (validTokens.length === 0) {
      return { success: false, reason: 'No valid Expo tokens' };
    }

    try {
      const messages = validTokens.map(token => ({
        to: token,
        sound: 'default',
        title,
        body,
        data,
        channelId,
        priority: 'high'
      }));

      const response = await axios.post(EXPO_PUSH_URL, messages, {
        headers: {
          'Accept': 'application/json',
          'Accept-Encoding': 'gzip, deflate',
          'Content-Type': 'application/json'
        }
      });

      const results = response.data?.data || [];
      const successCount = results.filter(r => r.status === 'ok').length;
      const failureCount = results.filter(r => r.status === 'error').length;

      return {
        success: true,
        successCount,
        failureCount,
        totalSent: validTokens.length
      };
    } catch (error) {
      console.error('Expo multicast error:', error.response?.data || error.message);
      return { success: false, error: error.message };
    }
  }

  /**
   * Create and send notification to user
   */
  async notify(userId, type, title, body, data = {}) {
    // Notifications are a side effect of the caller's real work (accepting an
    // SOS, settling a claim, ...). A failure here must never undo or 500 that
    // work, so errors are logged and swallowed and null is returned.
    if (!userId) return null;

    let notification;
    try {
      // Create in-app notification
      notification = await Notification.create({
        user: userId,
        type,
        title,
        body,
        data
      });
    } catch (error) {
      console.error('Notification error:', error.message);
      return null;
    }

    try {
      // Get user's push tokens
      const User = require('../models/User');
      const user = await User.findById(userId).select('fcmToken expoPushToken');

      if (user?.expoPushToken || user?.fcmToken) {
        // Expo token first (preferred for React Native/Expo apps), FCM as fallback.
        const pushResult = await this.pushToUser(
          user,
          title,
          body,
          { notificationId: notification._id.toString(), type, ...data },
          this.getChannelForType(type)
        );

        notification.pushSent = pushResult.success;
        notification.pushSentAt = new Date();
        if (!pushResult.success) {
          notification.pushError = pushResult.error || pushResult.reason;
        }
        await notification.save();
      }
    } catch (error) {
      console.error('Push notification delivery error:', error.message);
    }

    return notification;
  }

  /**
   * Get Android notification channel for notification type
   */
  getChannelForType(type) {
    const channelMap = {
      'booking_confirmed': 'bookings',
      'transporter_assigned': 'bookings',
      'pickup_started': 'bookings',
      'in_transit': 'bookings',
      'delivery_completed': 'bookings',
      'payment_received': 'payments',
      'payment_released': 'payments',
      'commission_due': 'payments',
      'rating_received': 'default',
      'claim_update': 'default',
      'document_expiry': 'default',
      'emergency_alert': 'emergency',
      'new_job': 'jobs',
      'system_message': 'default'
    };
    return channelMap[type] || 'default';
  }

  /**
   * Notification templates
   */
  getTemplate(type, data = {}) {
    const templates = {
      booking_confirmed: {
        title: 'Booking Confirmed',
        body: `Your booking ${data.bookingReference} has been confirmed. We're finding a transporter for you.`
      },
      transporter_assigned: {
        title: 'Transporter Assigned',
        body: `${data.transporterName} has been assigned to your booking ${data.bookingReference}.`
      },
      pickup_started: {
        title: 'Pickup Started',
        body: `Your transporter is on the way to pick up your cargo for booking ${data.bookingReference}.`
      },
      in_transit: {
        title: 'Cargo In Transit',
        body: `Your cargo is now in transit. Track your shipment in the app.`
      },
      delivery_completed: {
        title: 'Delivery Completed',
        body: `Your cargo has been delivered successfully. Please rate your experience.`
      },
      payment_received: {
        title: 'Payment Received',
        body: `We've received your payment of $${data.amount} for booking ${data.bookingReference}.`
      },
      payment_released: {
        title: 'Payment Released',
        body: `Your earnings of $${data.amount} have been released to your account.`
      },
      rating_received: {
        title: 'New Rating Received',
        body: `You received a ${data.rating}-star rating. Check your profile for details.`
      },
      claim_update: {
        title: 'Claim Update',
        body: `Your insurance claim ${data.claimReference} has been updated to: ${data.status}.`
      },
      new_job: {
        title: 'New Job Available',
        body: `${data.origin || 'Pickup'} to ${data.destination || 'delivery'} is ready for review.`
      },
      job_confirmed: {
        title: 'Job Confirmed',
        body: `You have been assigned booking ${data.bookingReference}. Head to ${data.origin || 'the pickup location'} for collection.`
      },
      corporate_invoice: {
        title: 'Corporate Invoice Update',
        body: `Invoice ${data.invoiceNumber || ''} is now ${data.status || 'updated'}.`
      },
      cross_border_document: {
        title: 'Cross-border Document Update',
        body: `Document ${data.documentName || ''} is ${data.status || 'updated'}.`
      },
      safety_alert: {
        title: 'Safety Alert',
        body: data.message || 'A safety issue requires attention.'
      },
      system_message: {
        title: data.title || 'Palmtrent Update',
        body: data.message || 'You have a new message from Palmtrent.'
      }
    };

    return templates[type] || templates.system_message;
  }

  /**
   * Send booking confirmation notification
   */
  async notifyBookingConfirmed(booking) {
    const template = this.getTemplate('booking_confirmed', {
      bookingReference: booking.bookingReference
    });

    return this.notify(
      booking.user,
      'booking_confirmed',
      template.title,
      template.body,
      { bookingId: booking._id.toString(), bookingReference: booking.bookingReference }
    );
  }

  /**
   * Send transporter assigned notification (to the shipper)
   */
  async notifyTransporterAssigned(booking, transporter) {
    const template = this.getTemplate('transporter_assigned', {
      bookingReference: booking.bookingReference,
      transporterName: transporter.fullName || transporter.name || 'A transporter'
    });

    return this.notify(
      booking.user || booking.shipper,
      'transporter_assigned',
      template.title,
      template.body,
      { bookingId: booking._id.toString(), transporterId: transporter._id.toString() }
    );
  }

  /**
   * Notify the transporter that their job acceptance was confirmed (sent to the transporter).
   */
  async notifyJobConfirmed(booking, transporterId) {
    const template = this.getTemplate('job_confirmed', {
      bookingReference: booking.bookingReference,
      origin: booking.origin || booking.route?.pickup?.address || '',
      destination: booking.destination || booking.route?.delivery?.address || ''
    });

    return this.notify(
      transporterId,
      'transporter_assigned',   // reuses the bookings channel
      template.title,
      template.body,
      {
        bookingId: booking._id.toString(),
        bookingReference: booking.bookingReference,
        origin: booking.origin || '',
        destination: booking.destination || ''
      }
    );
  }

  /**
   * Send delivery completed notification
   */
  async notifyDeliveryCompleted(booking) {
    const template = this.getTemplate('delivery_completed', {});

    return this.notify(
      booking.user,
      'delivery_completed',
      template.title,
      template.body,
      { bookingId: booking._id.toString() }
    );
  }

  /**
   * Send payment released notification to transporter
   */
  async notifyPaymentReleased(transporterId, amount, bookingReference) {
    const template = this.getTemplate('payment_released', { amount });

    return this.notify(
      transporterId,
      'payment_released',
      template.title,
      template.body,
      { amount, bookingReference }
    );
  }

  async notifyRole(userType, type, title, body, data = {}) {
    if (userType === 'admin') return this.notifyAdmins(type, title, body, data);
    const User = require('../models/User');
    const users = await User.find({ userType, status: 'active' }).select('_id');
    return Promise.allSettled(users.map(user => this.notify(user._id, type, title, body, data)));
  }

  /**
   * Alert every active Palmtrent administrator: in-app and push always, plus
   * email and SMS as each admin chose in Settings > Preferences. Administrators
   * are found by Platform Access, not only by Primary Role, and clerks are left
   * out.
   */
  async notifyAdmins(type, title, body, data = {}) {
    const User = require('../models/User');
    const AdminPreference = require('../models/AdminPreference');
    const admins = await User.find({
      status: 'active',
      $or: [
        { platformRole: { $in: ['main_admin', 'admin'] } },
        { userType: 'admin', platformRole: { $ne: 'clerk' } }
      ]
    }).select('_id email phone');

    const ids = admins.map(admin => admin._id);
    const preferences = ids.length
      ? await AdminPreference.find({ user: { $in: ids } }).select('user notifications').lean()
      : [];
    const byUser = new Map(preferences.map(pref => [String(pref.user), pref.notifications || {}]));

    return Promise.allSettled(admins.map(async (admin) => {
      await this.notify(admin._id, type, title, body, data);
      const pref = byUser.get(String(admin._id)) || {};

      if (pref.email !== false && admin.email) {
        try {
          await this.sendEmail({ to: admin.email, subject: `Palmtrent admin alert: ${title}`, text: body });
        } catch (error) {
          console.error('Admin alert email failed:', error.message);
        }
      }

      if (pref.smsAlerts === true && admin.phone) {
        try {
          const { sendSMS } = require('../utils/sendSMS');
          await sendSMS(admin.phone, `Palmtrent admin alert: ${title}. ${body}`.slice(0, 480));
        } catch (error) {
          console.error('Admin alert SMS failed:', error.message);
        }
      }
    }));
  }

  async notifyBookingEvent(booking, eventType, extraData = {}) {
    const recipients = [booking.user, booking.shipper, booking.transporter].filter(Boolean);
    const uniqueRecipients = [...new Set(recipients.map(id => id.toString()))];
    const template = this.getTemplate(eventType, {
      bookingReference: booking.bookingReference,
      origin: booking.origin || booking.route?.pickup?.address,
      destination: booking.destination || booking.route?.delivery?.address,
      ...extraData
    });

    return Promise.allSettled(uniqueRecipients.map(userId =>
      this.notify(userId, eventType, template.title, template.body, {
        bookingId: booking._id.toString(),
        bookingReference: booking.bookingReference,
        ...extraData
      })
    ));
  }

  /**
   * Push a lifecycle notification for a shipment status change. Notifies the
   * shipper (customer) for every stage, and the transporter for the stages that
   * are relevant to them. Safe to call fire-and-forget; failures are swallowed.
   * @param {object} shipment - a Shipment document (needs shipper, transporter, _id, booking)
   * @param {string} status - the new shipment status
   */
  async notifyShipmentStatus(shipment, status) {
    // status -> { type (drives Android channel), title, body, notifyTransporter }
    const MAP = {
      assigned: { type: 'transporter_assigned', title: 'Transporter assigned', body: 'A transporter has been assigned to your shipment.' },
      matched: { type: 'transporter_assigned', title: 'Transporter assigned', body: 'A transporter has been matched to your shipment.' },
      en_route_pickup: { type: 'pickup_started', title: 'Driver en route', body: 'Your driver is on the way to collect your goods.' },
      picked_up: { type: 'in_transit', title: 'Goods collected', body: 'Your goods have been collected.' },
      in_transit: { type: 'in_transit', title: 'In transit', body: 'Your shipment is now in transit to the destination.' },
      arrived_delivery: { type: 'in_transit', title: 'Arriving', body: 'Your shipment has arrived at the destination.' },
      delivered: { type: 'delivery_completed', title: 'Delivered', body: 'Your shipment has been delivered.', notifyTransporter: true },
      completed: { type: 'delivery_completed', title: 'Delivery completed', body: 'Your delivery is complete. Thank you for using Palmtrent.', notifyTransporter: true },
      cancelled: { type: 'system_message', title: 'Shipment cancelled', body: 'Your shipment has been cancelled.', notifyTransporter: true }
    };

    const entry = MAP[status];
    if (!entry) return;

    const data = {
      shipmentId: shipment._id?.toString(),
      bookingId: shipment.booking?.toString?.() || shipment.booking?._id?.toString?.(),
      status
    };

    const targets = [];
    if (shipment.shipper) targets.push(shipment.shipper);
    if (entry.notifyTransporter && shipment.transporter) targets.push(shipment.transporter);

    return Promise.allSettled(
      targets
        .map(id => id?.toString?.() || id)
        .filter(Boolean)
        .map(userId => this.notify(userId, entry.type, entry.title, entry.body, data))
    );
  }

  /**
   * Get user's notifications
   */
  async getUserNotifications(userId, options = {}) {
    const { unreadOnly = false } = options;
    // Clients pass these straight from the query string; NaN or a huge limit
    // would otherwise break pagination or load the whole collection.
    const page = Math.max(1, Number.parseInt(options.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(options.limit, 10) || 20));

    const query = { user: userId };
    if (unreadOnly) query.read = false;

    const notifications = await Notification.find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    const total = await Notification.countDocuments(query);
    const unreadCount = await Notification.countDocuments({ user: userId, read: false });

    return {
      notifications,
      unreadCount,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit)
      }
    };
  }

  /**
   * Mark notification as read
   */
  async markAsRead(notificationId, userId) {
    if (!mongoose.Types.ObjectId.isValid(notificationId)) return null;

    const notification = await Notification.findOneAndUpdate(
      { _id: notificationId, user: userId },
      { read: true, readAt: new Date() },
      { new: true }
    );

    return notification;
  }

  /**
   * Mark all notifications as read
   */
  async markAllAsRead(userId) {
    const result = await Notification.updateMany(
      { user: userId, read: false },
      { read: true, readAt: new Date() }
    );

    return { modifiedCount: result.modifiedCount };
  }

  /**
   * Delete old notifications
   */
  async cleanupOldNotifications(daysOld = 30) {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysOld);

    const result = await Notification.deleteMany({
      createdAt: { $lt: cutoffDate },
      read: true
    });

    return { deletedCount: result.deletedCount };
  }

  /**
   * Create notification (alias for document expiry service compatibility)
   */
  async createNotification({ userId, type, title, message, data = {}, priority = 'normal' }) {
    try {
      const notification = await Notification.create({
        user: userId,
        type: type || 'system_message',
        title,
        body: message,
        data: { ...data, priority }
      });

      // Push high priority notifications (Expo first, FCM fallback)
      if (priority === 'high') {
        const User = require('../models/User');
        const user = await User.findById(userId).select('fcmToken expoPushToken');

        if (user?.expoPushToken || user?.fcmToken) {
          const pushResult = await this.pushToUser(
            user,
            title,
            message,
            { notificationId: notification._id.toString(), type, ...data },
            this.getChannelForType(type)
          );

          notification.pushSent = pushResult.success;
          notification.pushSentAt = new Date();
          if (!pushResult.success) {
            notification.pushError = pushResult.error || pushResult.reason;
          }
          await notification.save();
        }
      }

      return notification;
    } catch (error) {
      console.error('Error creating notification:', error);
      throw error;
    }
  }

  buildEmailContent(template, data = {}) {
    const title = data.title || data.documentType || 'Palmtrent Update';
    const message = data.message ||
      (template === 'document-expiry'
        ? `A ${data.documentType || 'document'} needs attention.`
        : 'You have a new Palmtrent notification.');

    return {
      text: `${title}\n\n${message}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto; color: #1f2937;">
          <h2 style="color: #0C2D48;">${title}</h2>
          <p>${message}</p>
          ${data.actionUrl ? `<p><a href="${data.actionUrl}">Open in Palmtrent</a></p>` : ''}
          <p style="font-size: 12px; color: #6b7280;">Palmtrent transactional notification.</p>
        </div>
      `
    };
  }

  /**
   * Send transactional email via configured SMTP credentials.
   */
  async sendEmail({ to, subject, template, data = {}, html, text, attachments = [] }) {
    if (!to || !subject) {
      throw new Error('Email recipient and subject are required');
    }

    const config = await getIntegrationConfig('email');
    if (!config.host || !config.user || !config.pass) {
      const message = 'Email provider is not configured';
      if (process.env.NODE_ENV === 'production') {
        throw new Error(message);
      }

      console.warn(`${message}; skipping email to ${to}`);
      return { success: false, reason: message };
    }

    const content = this.buildEmailContent(template, data);
    const port = Number(config.port || 587);
    const transporter = nodemailer.createTransport({
      host: config.host,
      port,
      secure: port === 465 || process.env.EMAIL_SECURE === 'true',
      auth: {
        user: config.user,
        pass: config.pass
      }
    });

    const result = await transporter.sendMail({
      from: config.from || process.env.EMAIL_FROM || `"Palmtrent" <${config.user}>`,
      to,
      subject,
      text: text || content.text,
      html: html || content.html,
      attachments
    });

    return {
      success: true,
      messageId: result.messageId
    };
  }

  /**
   * Send document expiry notification
   */
  async notifyDocumentExpiry(userId, documentInfo) {
    const { documentType, registrationNumber, daysUntilExpiry, isExpired, assetType } = documentInfo;

    let title, body;
    if (isExpired) {
      title = `${documentType} EXPIRED`;
      body = `The ${documentType} for your ${assetType} (${registrationNumber}) has expired. Please renew immediately.`;
    } else {
      title = `${documentType} Expiring Soon`;
      body = `The ${documentType} for your ${assetType} (${registrationNumber}) will expire in ${daysUntilExpiry} day(s).`;
    }

    return this.notify(
      userId,
      'document_expiry',
      title,
      body,
      documentInfo
    );
  }

  /**
   * Send emergency alert notification
   */
  async notifyEmergency(userId, emergencyInfo) {
    const { type, location, emergencyId } = emergencyInfo;

    const title = 'Emergency Alert';
    const body = `An emergency (${type}) has been triggered. Help is on the way.`;

    return this.notify(
      userId,
      'emergency_alert',
      title,
      body,
      { emergencyId, type, location }
    );
  }
}

module.exports = new NotificationService();
