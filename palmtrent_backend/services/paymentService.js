// services/paymentService.js
const Payment = require('../models/Payment');
const Booking = require('../models/Booking');
const Subscription = require('../models/Subscription');
const Emergency = require('../models/Emergency');
const Payout = require('../models/Payout');
const escrowService = require('./escrowService');
const monetizationService = require('./monetizationService');
const {
  assertPaymentTransition,
  isTerminalPaymentStatus,
  PAYMENT_STATUSES
} = require('./paymentStateMachine');

class PaymentService {
  
  /**
   * Create payment record for any payment method
   */
  async createPayment(bookingId, amount, paymentMethod, customer = {}) {
    try {
      const booking = await Booking.findById(bookingId);
      if (!booking) {
        throw new Error('Booking not found');
      }

      const requestedAmount = Number(amount);
      const bookingAmount = Number(
        booking.totalAmount ||
        booking.pricing?.totals?.total ||
        booking.pricing?.total ||
        0
      );

      if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
        throw new Error('Payment amount must be a positive number');
      }

      // Internal funding methods are created by the server, never chosen by a payer.
      if (['courier_prepaid', 'freight_allocation'].includes(paymentMethod)) {
        throw new Error('This payment method cannot be used for a booking payment');
      }

      // The amount always comes from the server-priced booking, never the client.
      if (!(bookingAmount > 0)) {
        throw new Error('This booking has no payable total yet');
      }

      if (Math.abs(requestedAmount - bookingAmount) > 0.01) {
        throw new Error('Payment amount does not match the booking total');
      }

      // Determine gateway based on payment method
      const gateway = this.getGatewayForMethod(paymentMethod);
      
      // Agent/cash references should expire quickly to avoid stale unpaid bookings.
      const expiresAt = new Date();
      const shortExpiryMethods = ['cash_agent', 'cashViaAgent'];
      if (shortExpiryMethods.includes(paymentMethod)) {
        expiresAt.setHours(expiresAt.getHours() + 2);
      } else {
        expiresAt.setHours(expiresAt.getHours() + 24);
      }

      const timestamp = Date.now().toString(36);
      const random = Math.random().toString(36).substring(2, 8).toUpperCase();

      const paymentData = {
        booking: bookingId,
        amount: bookingAmount,
        currency: 'USD',
        paymentMethod,
        gateway,
        status: 'pending',
        customer,
        expiresAt,
        paymentReference: `PAY-${timestamp}-${random}`
      };

      const payment = await Payment.create(paymentData);

      // Update booking with payment reference
      booking.payment.reference = payment.paymentReference;
      await booking.save();

      return payment;
    } catch (error) {
      console.error('Error creating payment:', error);
      throw error;
    }
  }

  /**
   * Get gateway for payment method
   */
  getGatewayForMethod(paymentMethod) {
    const gatewayMap = {
      'ecocash': 'openapi_africa',
      'onemoney': 'openapi_africa',
      'digital': 'openapi_africa',
      'card': 'openapi_africa',
      'bank_transfer': 'openapi_africa',
      'openapi_africa': 'openapi_africa',
      'clicknpay': 'openapi_africa',
      'corporate': 'none',
      'cash_agent': 'cash',
      'cash_on_pickup': 'cash',
      'cash_on_delivery': 'cash',
      'freight_allocation': 'none'
    };
    return gatewayMap[paymentMethod] || 'openapi_africa';
  }

  /**
   * Confirm payment (for all methods)
   */
  async confirmPayment(paymentReference, gatewayData = {}) {
    try {
      const payment = await Payment.findOne({ paymentReference });
      if (!payment) {
        throw new Error('Payment not found');
      }

      if (payment.status === 'refunded') {
        throw new Error('Refunded payments cannot be confirmed again');
      }

      const confirmedAt = payment.confirmedAt || new Date();
      payment.status = 'confirmed';
      payment.confirmedAt = confirmedAt;
      
      if (gatewayData.gatewayReference) {
        payment.gatewayReference = gatewayData.gatewayReference;
      }
      if (gatewayData.metadata) {
        payment.metadata = { ...(payment.metadata || {}), ...gatewayData.metadata };
      }

      await payment.save();

      if (payment.subscription) {
        await this.finalizeConfirmedSubscriptionPayment(payment);
      } else if (payment.emergency) {
        await this.finalizeConfirmedEmergencyPayment(payment);
      } else if (payment.metadata?.purpose === 'commission') {
        await this.finalizeConfirmedCommissionPayment(payment);
      } else {
        await this.finalizeConfirmedBookingPayment(payment);
      }

      return payment;
    } catch (error) {
      console.error('Error confirming payment:', error);
      throw error;
    }
  }

  /**
   * Update payment status
   */
  async updatePaymentStatus(paymentReference, status, metadata = {}) {
    try {
      const payment = await Payment.findOne({ paymentReference });
      if (!payment) {
        throw new Error('Payment not found');
      }

      if (status === 'confirmed') {
        return this.confirmPayment(paymentReference, { metadata });
      }

      if (isTerminalPaymentStatus(payment.status)) {
        payment.metadata = {
          ...(payment.metadata || {}),
          ignoredStatusUpdate: {
            status,
            metadata,
            ignoredAt: new Date()
          }
        };
        await payment.save();
        return payment;
      }

      assertPaymentTransition(payment.status, status);
      payment.status = status;
      
      if (status === PAYMENT_STATUSES.CONFIRMED) {
        payment.confirmedAt = new Date();
      } else if (status === PAYMENT_STATUSES.FAILED) {
        payment.failedAt = new Date();
      }

      if (Object.keys(metadata).length > 0) {
        payment.metadata = { ...payment.metadata, ...metadata };
      }

      await payment.save();

      if (payment.emergency) {
        await this.updateEmergencyPaymentStatus(payment);
      }

      return payment;
    } catch (error) {
      console.error('Error updating payment status:', error);
      throw error;
    }
  }

  // A confirmed commission payment marks the booking's commission as paid so the
  // transporter can accept the cash job. It does NOT run the normal booking-payment
  // finalization (no re-broadcast / status change).
  async finalizeConfirmedCommissionPayment(payment) {
    const booking = await Booking.findById(payment.booking);
    if (!booking) return;
    booking.commission = {
      ...(booking.commission ? (booking.commission.toObject ? booking.commission.toObject() : booking.commission) : {}),
      required: true,
      status: 'paid',
      paidAt: payment.confirmedAt || new Date(),
      paymentReference: payment.paymentReference
    };
    await booking.save();
  }

  async finalizeConfirmedBookingPayment(payment) {
    const booking = await Booking.findById(payment.booking);
    if (!booking) {
      throw new Error('Booking not found for confirmed payment');
    }

    booking.payment = {
      ...(booking.payment || {}),
      status: 'confirmed',
      paidAt: booking.payment?.paidAt || payment.confirmedAt || new Date()
    };
    booking.paymentStatus = ['escrowed', 'released'].includes(booking.paymentStatus)
      ? booking.paymentStatus
      : 'confirmed';
    booking.paymentConfirmedAt = booking.paymentConfirmedAt || payment.confirmedAt || new Date();

    const shouldBroadcast = ['draft', 'pending_payment', 'pending', 'payment_confirmed'].includes(booking.status);
    if (shouldBroadcast) {
      booking.status = 'finding_transporter';
    }

    await booking.save();

    try {
      const escrow = await escrowService.createEscrow(payment._id, booking._id);
      console.log('Escrow created:', escrow.escrowReference);
    } catch (escrowError) {
      console.error('Error creating escrow:', escrowError);
    }

    await this.createShipmentFromBooking(booking._id);

    // The booking just became available. Broadcast it so eligible transporters
    // receive a push / in-app / WhatsApp "new job" alert. Without this, jobs
    // confirmed via the payment path silently appeared with no notification.
    if (shouldBroadcast) {
      try {
        const matchingService = require('./matchingService');
        await matchingService.findAndNotifyTransporters(booking._id);
      } catch (notifyError) {
        console.error('Error notifying transporters of new job:', notifyError);
      }
    }
  }

  async finalizeConfirmedSubscriptionPayment(payment) {
    const subscription = await Subscription.findById(payment.subscription);
    if (!subscription) {
      throw new Error('Subscription not found for confirmed payment');
    }

    // A payment raised for a cheaper plan (the plan was switched afterwards)
    // must not unlock the dearer one. Keep it pending for an admin to settle.
    const pendingJoiningFee = subscription.joiningFee?.status === 'pending'
      ? Number(subscription.joiningFee.amount || 0)
      : 0;
    const amountDue = Number(subscription.amount || 0) + pendingJoiningFee;
    if (Number(payment.amount || 0) + 0.01 < amountDue) {
      subscription.metadata = {
        ...(subscription.metadata || {}),
        underpaidPayment: {
          paymentReference: payment.paymentReference,
          amountPaid: Number(payment.amount || 0),
          amountDue,
          at: new Date()
        }
      };
      subscription.markModified?.('metadata');
      await subscription.save();
      return;
    }

    // Each paid payment covers one billing period: a renewal extends from the
    // end of the current period, a late first payment starts from today.
    const paidAt = payment.confirmedAt || new Date();
    if (subscription.metadata?.periodPaymentReference !== payment.paymentReference) {
      const currentEnd = subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd) : null;
      let periodStart = null;
      if (payment.metadata?.renewal) {
        periodStart = currentEnd && currentEnd > paidAt ? currentEnd : paidAt;
      } else if (!currentEnd || currentEnd < paidAt) {
        periodStart = paidAt;
      }
      if (periodStart) {
        const periodEnd = monetizationService.getPeriodEnd(periodStart, subscription.billingCycle);
        subscription.currentPeriodStart = periodStart;
        subscription.currentPeriodEnd = periodEnd;
        subscription.nextBillingAt = periodEnd;
      }
      subscription.metadata = {
        ...(subscription.metadata || {}),
        periodPaymentReference: payment.paymentReference
      };
      subscription.markModified?.('metadata');
    }

    subscription.payment = {
      ...(subscription.payment || {}),
      lastPayment: payment._id,
      status: 'paid',
      method: payment.paymentMethod,
      reference: payment.paymentReference
    };
    subscription.status = 'active';

    const joiningFee = subscription.joiningFee?.status === 'pending'
      ? Number(subscription.joiningFee.amount || 0)
      : 0;
    if (subscription.joiningFee?.status === 'pending') {
      subscription.joiningFee.status = 'paid';
      subscription.joiningFee.paidAt = payment.confirmedAt || new Date();
    }
    await subscription.save();

    // Split the payment between the one-time joining fee and the period fee
    const currency = payment.currency || subscription.currency || 'USD';
    const metadata = { paymentReference: payment.paymentReference, plan: subscription.plan };
    const subscriptionFee = Math.max(0, Number(payment.amount || 0) - joiningFee);
    if (joiningFee > 0) {
      await monetizationService.recordLedgerEntryOnce(
        { sourceType: 'subscription', sourceId: subscription._id, category: 'joining_fee', status: 'posted' },
        {
          sourceType: 'subscription', sourceId: subscription._id, user: subscription.user,
          direction: 'credit', category: 'joining_fee', amount: joiningFee, currency, status: 'posted', metadata
        }
      );
    }
    if (subscriptionFee > 0) {
      await monetizationService.recordLedgerEntryOnce(
        { sourceType: 'subscription', sourceId: subscription._id, category: 'subscription_fee', 'metadata.paymentReference': payment.paymentReference },
        {
          sourceType: 'subscription', sourceId: subscription._id, user: subscription.user,
          direction: 'credit', category: 'subscription_fee', amount: subscriptionFee, currency, status: 'posted', metadata
        }
      );
    }
  }

  async finalizeConfirmedEmergencyPayment(payment) {
    const emergency = await Emergency.findById(payment.emergency);
    if (!emergency) {
      throw new Error('Emergency not found for confirmed payment');
    }

    const acceptedResponder = (emergency.response?.responders || []).find(item =>
      ['accepted', 'on_scene', 'completed'].includes(item.status) && item.user
    );

    emergency.billing = {
      ...(emergency.billing || {}),
      payment: payment._id,
      paymentReference: payment.paymentReference,
      paymentStatus: 'paid',
      paidAt: emergency.billing?.paidAt || payment.confirmedAt || new Date()
    };
    emergency.timeline.push({
      event: 'Roadside assistance payment confirmed',
      timestamp: new Date(),
      notes: `Payment ${payment.paymentReference} confirmed.`
    });
    await emergency.save();

    if (!acceptedResponder?.user) return;

    const providerEarnings = Number(
      emergency.billing?.providerEarnings ||
      payment.metadata?.providerEarnings ||
      payment.amount
    );

    if (!Number.isFinite(providerEarnings) || providerEarnings <= 0) return;

    await Payout.findOneAndUpdate(
      {
        recipient: acceptedResponder.user,
        sourceType: 'emergency',
        sourceId: emergency._id
      },
      {
        $setOnInsert: {
          recipient: acceptedResponder.user,
          sourceType: 'emergency',
          sourceId: emergency._id,
          amount: Number(providerEarnings.toFixed(2)),
          currency: payment.currency || 'USD',
          status: 'pending',
          metadata: {
            paymentReference: payment.paymentReference,
            emergencyType: emergency.emergencyType,
            platformFee: emergency.billing?.platformFee || payment.metadata?.platformFee || 0
          }
        }
      },
      { upsert: true, new: true }
    );
  }

  async updateEmergencyPaymentStatus(payment) {
    const statusMap = {
      pending: 'pending',
      initiated: 'initiated',
      processing: 'processing',
      failed: 'failed',
      cancelled: 'failed'
    };
    const paymentStatus = statusMap[payment.status];
    if (!paymentStatus) return;

    await Emergency.findByIdAndUpdate(payment.emergency, {
      $set: {
        'billing.payment': payment._id,
        'billing.paymentReference': payment.paymentReference,
        'billing.paymentStatus': paymentStatus
      }
    });
  }

  /**
   * Create shipment from booking
   */
  async createShipmentFromBooking(bookingId) {
    const Booking = require('../models/Booking');
    const Shipment = require('../models/Shipment');
    
    const booking = await Booking.findById(bookingId).populate('user');
    if (!booking) {
      console.error('Booking not found for shipment creation:', bookingId);
      return;
    }

    try {
      const existingShipment = await Shipment.findOne({ bookingReference: booking.bookingReference });
      if (existingShipment) {
        if (!existingShipment.booking) {
          existingShipment.booking = booking._id;
          await existingShipment.save();
        }
        booking.shipments = booking.shipments || [];
        if (!booking.shipments.some(shipmentId => shipmentId.toString() === existingShipment._id.toString())) {
          booking.shipments.push(existingShipment._id);
          await booking.save();
        }
        return existingShipment;
      }

      const shipmentData = {
        booking: booking._id,
        bookingReference: booking.bookingReference,
        shipper: booking.user._id,
        status: 'payment_confirmed',
        cargoDetails: booking.cargoDetails,
        route: booking.route,
        schedule: {
          pickupDate: booking.route.pickup.date,
          scheduledPickupTime: booking.route.pickup.date
        },
        pricing: booking.pricing,
        payment: {
          ...booking.payment,
          status: 'confirmed',
          paidAt: new Date()
        },
        insurance: booking.insurance,
        isCrossBorder: booking.crossBorder?.enabled || false,
        crossBorderDetails: booking.crossBorder,
        bookingType: booking.bookingType,
        multipleVehicles: booking.vehicles,
        coordination: booking.coordination
      };

      const shipment = await Shipment.create(shipmentData);
      console.log('Shipment created:', shipment._id);
      
      // Link shipment to booking
      booking.shipments.push(shipment._id);
      await booking.save();

      return shipment;
    } catch (error) {
      console.error('Error creating shipment:', error);
      throw error;
    }
  }

  /**
   * Get payment by reference
   */
  async getPaymentByReference(paymentReference) {
    return await Payment.findOne({ paymentReference }).populate('booking');
  }

  /**
   * Check if payment has expired
   */
  async checkPaymentExpiry(paymentReference) {
    const payment = await Payment.findOne({ paymentReference });
    if (!payment) {
      throw new Error('Payment not found');
    }

    if (['pending', 'initiated'].includes(payment.status) && payment.expiresAt < new Date()) {
      payment.status = 'cancelled';
      await payment.save();

      // Only a booking still waiting on payment is cancelled: an old unpaid
      // attempt must not cancel a booking another payment already paid for.
      if (payment.booking && payment.metadata?.purpose !== 'commission') {
        await Booking.updateOne(
          { _id: payment.booking, status: 'pending_payment' },
          {
            status: 'cancelled',
            'cancellation.cancelled': true,
            'cancellation.reason': 'Payment not received before the deadline',
            'cancellation.cancelledAt': new Date()
          }
        );
      }

      return { expired: true, payment };
    }

    return { expired: false, payment };
  }

  /**
   * Cancel booking payments that passed their deadline unpaid, and the bookings
   * still waiting on them. Run after gateway reconciliation so a payment whose
   * webhook arrived late is confirmed rather than cancelled.
   */
  async expireOverduePayments(now = new Date()) {
    const overdue = await Payment.find({
      status: { $in: ['pending', 'initiated'] },
      expiresAt: { $lt: now },
      booking: { $ne: null },
      'metadata.purpose': { $ne: 'commission' }
    }).select('paymentReference booking');

    let expired = 0;
    for (const payment of overdue) {
      await this.updatePaymentStatus(payment.paymentReference, 'cancelled', { expiredAt: now });
      const result = await Booking.updateOne(
        { _id: payment.booking, status: 'pending_payment' },
        {
          status: 'cancelled',
          'cancellation.cancelled': true,
          'cancellation.reason': 'Payment not received before the deadline',
          'cancellation.cancelledAt': now
        }
      );
      if (result.modifiedCount) expired += 1;
    }

    return { checked: overdue.length, bookingsCancelled: expired };
  }
}

module.exports = new PaymentService();
