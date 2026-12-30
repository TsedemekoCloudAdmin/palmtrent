// services/escrowService.js
const Escrow = require('../models/Escrow');
const Payment = require('../models/Payment');
const Booking = require('../models/Booking');
const monetizationService = require('./monetizationService');
const { releaseCorporateCredit } = require('./flowControlService');

const roundMoney = (value) => Math.round(Number(value || 0) * 100) / 100;

// The transporter collected these fares from the customer themselves, so the
// escrow only tracks the job; paying them out again would pay them twice.
const CASH_COLLECTED_METHODS = ['cash_on_pickup', 'cash_on_delivery'];

class EscrowService {

  /**
   * Create escrow when payment is confirmed
   */
  async createEscrow(paymentId, bookingId) {
    const payment = await Payment.findById(paymentId);
    const booking = await Booking.findById(bookingId).populate('shipper');

    if (!payment || !booking) {
      throw new Error('Payment or booking not found');
    }

    const existingEscrow = await Escrow.findOne({ booking: bookingId, payment: paymentId });
    if (existingEscrow) return existingEscrow;

    const pricing = booking.pricing || {};
    const monetizationFees = pricing.totals?.platformTotal || pricing.breakdown?.platformFee
      ? null
      : await monetizationService.calculateShipmentFees(payment.amount, payment.amount, {
        audience: booking.corporateAccount ? 'corporate' : 'all',
        paymentMethod: payment.paymentMethod
      });
    const platformFee = Number(
      pricing.totals?.platformTotal ||
      pricing.breakdown?.platformFee ||
      monetizationFees?.platformFee ||
      0
    );
    const transporterPayout = Number(
      pricing.totals?.transporterTotal ||
      Math.max(0, payment.amount - platformFee)
    );
    const commissionRate = payment.amount > 0 ? platformFee / payment.amount : 0;

    const escrow = new Escrow({
      booking: bookingId,
      payment: paymentId,
      amount: payment.amount,
      platformFee,
      transporterPayout,
      currency: payment.currency || 'USD',
      commissionRate,
      paymentMethod: payment.paymentMethod,
      shipper: booking.shipper._id || booking.shipper,
      status: 'held',
      heldAt: new Date()
    });

    try {
      await escrow.save();
    } catch (error) {
      if (error?.code === 11000) {
        const createdByConcurrentConfirmation = await Escrow.findOne({
          booking: bookingId,
          payment: paymentId
        });
        if (createdByConcurrentConfirmation) return createdByConcurrentConfirmation;
      }
      throw error;
    }

    await this.recordShipmentLedger(booking, payment, escrow);

    // Update booking with escrow reference
    booking.escrow = escrow._id;
    booking.paymentStatus = 'escrowed';
    await booking.save();

    return escrow;
  }

  async recordShipmentLedger(booking, payment, escrow) {
    const platformFee = Number(booking.pricing?.breakdown?.platformFee || escrow.platformFee || 0);
    const transporterCommission = Number(booking.pricing?.breakdown?.transporterCommission || 0);
    const baseMetadata = {
      bookingReference: booking.bookingReference,
      paymentReference: payment.paymentReference,
      escrowReference: escrow.escrowReference,
      paymentMethod: payment.paymentMethod
    };

    if (platformFee > 0) {
      await monetizationService.recordLedgerEntryOnce(
        { sourceType: 'booking', sourceId: booking._id, category: 'platform_fee', status: 'posted' },
        {
          sourceType: 'booking',
          sourceId: booking._id,
          user: booking.shipper,
          direction: 'credit',
          category: 'platform_fee',
          amount: platformFee,
          currency: payment.currency || 'USD',
          status: 'posted',
          metadata: baseMetadata
        }
      );
    }

    if (transporterCommission > 0) {
      await monetizationService.recordLedgerEntryOnce(
        { sourceType: 'booking', sourceId: booking._id, category: 'commission', status: 'posted' },
        {
          sourceType: 'booking',
          sourceId: booking._id,
          user: booking.transporter,
          direction: 'credit',
          category: 'commission',
          amount: transporterCommission,
          currency: payment.currency || 'USD',
          status: 'posted',
          metadata: baseMetadata
        }
      );
    }
  }

  /**
   * Assign transporter to escrow when matched
   */
  async assignTransporter(escrowId, transporterId) {
    const escrow = await Escrow.findById(escrowId);

    if (!escrow) {
      throw new Error('Escrow not found');
    }

    escrow.transporter = transporterId;
    await this.applySubscriptionCommissionDiscount(escrow, transporterId);
    await escrow.save();

    return escrow;
  }

  /**
   * Waive part of the transporter commission when the assigned transporter is on
   * a plan with a reduced rate. Any discount from an earlier assignment is undone
   * first so a reassigned job never keeps another transporter's rate.
   */
  async applySubscriptionCommissionDiscount(escrow, transporterId) {
    const previous = escrow.metadata?.commissionDiscount;
    if (previous && String(previous.transporter) === String(transporterId)) return;

    const booking = await Booking.findById(escrow.booking).select('pricing bookingReference');
    const rate = await monetizationService.getSubscriptionCommissionDiscount(transporterId);
    const amount = monetizationService.commissionDiscountAmount(booking, rate);
    const previousAmount = Number(previous?.amount || 0);
    const delta = amount - previousAmount;

    if (delta !== 0) {
      escrow.transporterPayout = Number(escrow.transporterPayout || 0) + delta;
      escrow.platformFee = Math.max(0, Number(escrow.platformFee || 0) - delta);
    }

    if (previousAmount > 0) {
      await monetizationService.recordLedgerEntry({
        sourceType: 'booking',
        sourceId: escrow.booking,
        user: previous.transporter,
        direction: 'credit',
        category: 'adjustment',
        amount: previousAmount,
        currency: escrow.currency || 'USD',
        status: 'posted',
        metadata: { reason: 'subscription_commission_discount_reversed', escrowReference: escrow.escrowReference }
      });
    }

    if (amount > 0) {
      await monetizationService.recordLedgerEntry({
        sourceType: 'booking',
        sourceId: escrow.booking,
        user: transporterId,
        direction: 'debit',
        category: 'adjustment',
        amount,
        currency: escrow.currency || 'USD',
        status: 'posted',
        metadata: {
          reason: 'subscription_commission_discount',
          rate,
          bookingReference: booking?.bookingReference,
          escrowReference: escrow.escrowReference
        }
      });
    }

    escrow.metadata = {
      ...(escrow.metadata || {}),
      commissionDiscount: amount > 0 ? { transporter: transporterId, rate, amount } : undefined
    };
    escrow.markModified('metadata');
  }

  /**
   * Confirm delivery and start grace period
   */
  async confirmDelivery(bookingId) {
    const escrow = await Escrow.findOne({ booking: bookingId });

    if (!escrow) {
      throw new Error('Escrow not found for this booking');
    }

    if (escrow.status !== 'held') {
      throw new Error(`Cannot confirm delivery. Escrow status is: ${escrow.status}`);
    }

    escrow.releaseConditions.deliveryConfirmed = true;
    escrow.setGracePeriod();
    escrow.status = 'pending_release';

    await escrow.save();

    return escrow;
  }

  /**
   * Raise a dispute on escrow
   */
  async raiseDispute(bookingId, userId, reason, description) {
    const escrow = await Escrow.findOne({ booking: bookingId });

    if (!escrow) {
      throw new Error('Escrow not found for this booking');
    }

    if (escrow.status === 'disputed') {
      return escrow;
    }

    if (!['held', 'pending_release'].includes(escrow.status)) {
      throw new Error('Cannot raise dispute on this escrow');
    }

    escrow.raiseDispute(userId, reason, description);
    await escrow.save();

    return escrow;
  }

  /**
   * Resolve dispute
   */
  async resolveDispute(escrowId, resolution, resolvedInFavorOf, splitPercentage = null) {
    const escrow = await Escrow.findById(escrowId);

    if (!escrow || escrow.status !== 'disputed') {
      throw new Error('Disputed escrow not found');
    }

    const disputeStatuses = {
      shipper: 'resolved_shipper',
      transporter: 'resolved_transporter',
      split: 'resolved_split'
    };
    if (!disputeStatuses[resolvedInFavorOf]) {
      throw new Error('Dispute must be resolved in favor of shipper, transporter or split');
    }

    const shipperPercentage = Number(splitPercentage);
    if (resolvedInFavorOf === 'split' && !(shipperPercentage > 0 && shipperPercentage < 100)) {
      throw new Error('Split resolutions require a splitPercentage between 0 and 100');
    }

    escrow.dispute.resolution = resolution;
    escrow.dispute.resolvedAt = new Date();
    escrow.dispute.status = disputeStatuses[resolvedInFavorOf];
    escrow.releaseConditions.noActiveDispute = true;

    if (resolvedInFavorOf === 'transporter') {
      escrow.status = 'pending_release';
      await escrow.save();
      return escrow;
    }

    // Persist the decision first: the refund helpers re-fetch the escrow.
    await escrow.save();

    if (resolvedInFavorOf === 'shipper') {
      return this.processRefund(escrowId, escrow.amount, 'Dispute resolved in favor of shipper');
    }

    const refundAmount = Math.round(escrow.amount * shipperPercentage) / 100;
    const refunded = await this.processPartialRefund(escrowId, refundAmount, 'Dispute resolved with split');
    return this.releaseSplitRemainder(refunded);
  }

  /**
   * Release the transporter's share of a split decision. The admin ruling
   * settles the job, so the remainder is released now instead of waiting on
   * delivery confirmation; if that fails the scheduled release picks it up.
   */
  async releaseSplitRemainder(escrow) {
    const now = new Date();
    escrow.status = 'pending_release';
    escrow.releaseConditions.deliveryConfirmed = true;
    escrow.releaseConditions.noActiveDispute = true;
    if (!escrow.gracePeriodEndsAt || escrow.gracePeriodEndsAt > now) {
      escrow.gracePeriodEndsAt = now;
      escrow.releaseScheduledAt = now;
    }
    await escrow.save();

    try {
      return await this.releaseFunds(escrow._id);
    } catch (error) {
      console.error('Split dispute release deferred:', error.message);
      return escrow;
    }
  }

  /**
   * Process full refund
   */
  async processRefund(escrowId, amount, reason) {
    const escrow = await Escrow.findById(escrowId);

    if (!escrow) {
      throw new Error('Escrow not found');
    }

    // A second refund request must not refund again, and money already
    // released to the transporter cannot also go back to the shipper.
    if (escrow.status === 'refunded') return escrow;
    if (['released', 'partially_refunded'].includes(escrow.status)) {
      throw new Error(`Cannot refund an escrow that is ${escrow.status}`);
    }

    escrow.status = 'refunded';
    escrow.refundedAt = new Date();
    escrow.refund = {
      amount,
      reason,
      processedAt: new Date()
    };

    await escrow.save();

    // A corporate booking reserved credit on its account. When this refund is
    // what cancels it (dispute ruling, cancel-and-refund), release that credit.
    // Booking cancellation releases it itself and has already set "cancelled".
    const bookingBeforeRefund = await Booking.findById(escrow.booking);
    if (
      bookingBeforeRefund?.corporateAccount &&
      bookingBeforeRefund.payment?.method === 'corporate' &&
      bookingBeforeRefund.status !== 'cancelled'
    ) {
      try {
        await releaseCorporateCredit(
          bookingBeforeRefund.corporateAccount,
          bookingBeforeRefund.totalAmount || bookingBeforeRefund.pricing?.totals?.total || 0
        );
      } catch (creditError) {
        console.error(`Corporate credit release failed for escrow ${escrow.escrowReference}:`, creditError);
      }
    }

    // Update booking status
    await Booking.findByIdAndUpdate(escrow.booking, {
      paymentStatus: 'refunded',
      status: 'cancelled'
    });

    await monetizationService.recordLedgerEntryOnce(
      { sourceType: 'booking', sourceId: escrow.booking, category: 'refund', status: 'posted' },
      {
        sourceType: 'booking',
        sourceId: escrow.booking,
        user: escrow.shipper,
        direction: 'debit',
        category: 'refund',
        amount,
        currency: escrow.currency || 'USD',
        status: 'posted',
        metadata: { escrowReference: escrow.escrowReference, reason }
      }
    );

    return escrow;
  }

  /**
   * Process partial refund (for split resolutions)
   */
  async processPartialRefund(escrowId, refundAmount, reason) {
    const escrow = await Escrow.findById(escrowId);

    if (!escrow) {
      throw new Error('Escrow not found');
    }

    if (['released', 'refunded', 'partially_refunded'].includes(escrow.status)) {
      throw new Error(`Cannot partially refund an escrow that is ${escrow.status}`);
    }

    const amount = Number(escrow.amount || 0);
    const refund = roundMoney(Math.min(Math.max(0, Number(refundAmount) || 0), amount));
    const platformFee = Number(escrow.platformFee || 0);
    const transporterPayout = Number(escrow.transporterPayout || 0);

    escrow.status = 'partially_refunded';
    escrow.refund = {
      amount: refund,
      reason,
      processedAt: new Date()
    };

    // The refund comes out of the transporter's share first, then the platform
    // fee. The insurer's share (amount - platform - transporter: cargo cover,
    // Yellow Card) is left alone, so the parts never add up to more than the amount.
    const fromTransporter = Math.min(transporterPayout, refund);
    const fromPlatform = Math.min(platformFee, refund - fromTransporter);
    escrow.transporterPayout = roundMoney(transporterPayout - fromTransporter);
    escrow.platformFee = roundMoney(platformFee - fromPlatform);

    await escrow.save();

    await monetizationService.recordLedgerEntryOnce(
      { sourceType: 'booking', sourceId: escrow.booking, category: 'refund', status: 'posted' },
      {
        sourceType: 'booking',
        sourceId: escrow.booking,
        user: escrow.shipper,
        direction: 'debit',
        category: 'refund',
        amount: refund,
        currency: escrow.currency || 'USD',
        status: 'posted',
        metadata: { escrowReference: escrow.escrowReference, reason }
      }
    );

    return escrow;
  }

  /**
   * Release funds to transporter (called by cron job or manually)
   */
  async releaseFunds(escrowId) {
    const escrow = await Escrow.findById(escrowId).populate('transporter');

    if (!escrow) {
      throw new Error('Escrow not found');
    }

    if (!escrow.canRelease() && escrow.status !== 'pending_release') {
      throw new Error('Escrow is not ready for release');
    }

    // Check grace period has expired
    if (escrow.gracePeriodEndsAt && new Date() < escrow.gracePeriodEndsAt) {
      throw new Error('Grace period has not expired yet');
    }

    // Releasing with nobody to pay would mark the money released while no
    // payout is ever created for it.
    if (!escrow.transporter && Number(escrow.transporterPayout || 0) > 0) {
      throw new Error('Escrow has no transporter assigned to release funds to');
    }

    escrow.releaseConditions.gracePeriodExpired = true;
    escrow.status = 'released';
    escrow.releasedAt = new Date();

    await escrow.save();

    // Update booking
    await Booking.findByIdAndUpdate(escrow.booking, {
      paymentStatus: 'released'
    });

    await this.ensureReleasedEscrowPayout(escrow);

    return escrow;
  }

  async ensureReleasedEscrowPayout(escrow) {
    if (!escrow?.transporter || Number(escrow.transporterPayout || 0) <= 0) {
      return null;
    }
    if (CASH_COLLECTED_METHODS.includes(escrow.paymentMethod)) {
      return null;
    }

    const payout = await monetizationService.createPayoutOnce(
      { sourceType: 'booking', sourceId: escrow.booking, recipient: escrow.transporter },
      {
        recipient: escrow.transporter,
        sourceType: 'booking',
        sourceId: escrow.booking,
        amount: escrow.transporterPayout,
        currency: escrow.currency || 'USD',
        method: 'openapi_africa',
        status: 'pending',
        metadata: { escrowReference: escrow.escrowReference }
      }
    );

    await monetizationService.recordLedgerEntryOnce(
      { sourceType: 'payout', sourceId: payout._id, category: 'payout', status: 'posted' },
      {
        sourceType: 'payout',
        sourceId: payout._id,
        user: escrow.transporter,
        direction: 'debit',
        category: 'payout',
        amount: payout.amount,
        currency: payout.currency,
        status: 'posted',
        metadata: { sourceType: 'booking', booking: escrow.booking, escrowReference: escrow.escrowReference }
      }
    );

    return payout;
  }

  async backfillReleasedEscrowPayouts() {
    const releasedEscrows = await Escrow.find({
      status: 'released',
      transporter: { $exists: true, $ne: null },
      transporterPayout: { $gt: 0 },
      paymentMethod: { $nin: CASH_COLLECTED_METHODS }
    });
    const results = [];

    for (const escrow of releasedEscrows) {
      try {
        const payout = await this.ensureReleasedEscrowPayout(escrow);
        results.push({ escrowId: escrow._id, payoutId: payout?._id, status: payout ? 'ensured' : 'skipped' });
      } catch (error) {
        results.push({ escrowId: escrow._id, status: 'failed', error: error.message });
      }
    }

    return results;
  }

  /**
   * Process scheduled releases (called by cron job)
   */
  async processScheduledReleases() {
    const readyEscrows = await Escrow.findReadyForRelease();
    const results = [];

    for (const escrow of readyEscrows) {
      try {
        const released = await this.releaseFunds(escrow._id);
        results.push({ escrowId: escrow._id, status: 'released' });
      } catch (error) {
        results.push({ escrowId: escrow._id, status: 'failed', error: error.message });
      }
    }

    return results;
  }

  /**
   * Cancel booking before transporter assignment - full refund
   */
  async cancelBeforeMatch(bookingId) {
    const escrow = await Escrow.findOne({ booking: bookingId });

    if (!escrow) {
      throw new Error('Escrow not found');
    }

    if (escrow.transporter) {
      throw new Error('Transporter already assigned. Use cancellation with penalty.');
    }

    if (!['held', 'refunded'].includes(escrow.status)) {
      throw new Error(`Cannot cancel a booking whose escrow is ${escrow.status}`);
    }

    return this.processRefund(escrow._id, escrow.amount, 'Cancelled before transporter match');
  }

  /**
   * Cancel booking after transporter assignment - partial refund.
   * transporterShare (0-1) is the part of the fee paid to the assigned
   * transporter; the rest is Palmtrent's. Left out, the fee is split the old
   * way (the refund comes out of the transporter's share first).
   */
  async cancelAfterMatch(bookingId, cancellationFeePercentage = 20, transporterShare = null) {
    const escrow = await Escrow.findOne({ booking: bookingId });

    if (!escrow) {
      throw new Error('Escrow not found');
    }

    if (['refunded', 'partially_refunded'].includes(escrow.status)) return escrow;
    if (!['held', 'pending_release'].includes(escrow.status)) {
      throw new Error(`Cannot cancel a booking whose escrow is ${escrow.status}`);
    }

    const cancellationFee = roundMoney(escrow.amount * (cancellationFeePercentage / 100));
    const refundAmount = roundMoney(escrow.amount - cancellationFee);
    const reason = `Cancelled after match. ${cancellationFeePercentage}% cancellation fee applied.`;

    // Same money movement as a split ruling: the refund is recorded in the
    // ledger and taken out of the shares, and what is kept is released rather
    // than left "partially refunded" with no way to ever pay it out.
    const refunded = await this.processPartialRefund(escrow._id, refundAmount, reason);
    refunded.refundedAt = new Date();

    const share = Number(transporterShare);
    if (transporterShare !== null && transporterShare !== undefined && Number.isFinite(share)) {
      // The trip never ran, so nothing is kept for cover: the whole fee is split
      // between the transporter and the platform. With no transporter on the
      // escrow there is nobody to pay, so it all stays with the platform.
      const keptByTransporter = refunded.transporter
        ? roundMoney(cancellationFee * Math.min(1, Math.max(0, share)))
        : 0;
      refunded.transporterPayout = keptByTransporter;
      refunded.platformFee = roundMoney(cancellationFee - keptByTransporter);
      refunded.metadata = {
        ...(refunded.metadata || {}),
        lateCancellation: {
          feePercent: cancellationFeePercentage,
          fee: cancellationFee,
          transporterShare: keptByTransporter,
          platformShare: refunded.platformFee
        }
      };
    }

    // Update booking
    await Booking.findByIdAndUpdate(escrow.booking, {
      paymentStatus: 'partially_refunded',
      status: 'cancelled'
    });

    return this.releaseSplitRemainder(refunded);
  }

  /**
   * Get escrow by booking ID
   */
  async getEscrowByBooking(bookingId) {
    return Escrow.findOne({ booking: bookingId })
      .populate('booking')
      .populate('payment')
      .populate('transporter', 'name email phone')
      .populate('shipper', 'name email phone');
  }

  /**
   * Get escrow summary for dashboard
   */
  async getEscrowSummary() {
    const summary = await Escrow.aggregate([
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          totalAmount: { $sum: '$amount' },
          totalPlatformFee: { $sum: '$platformFee' },
          totalTransporterPayout: { $sum: '$transporterPayout' }
        }
      }
    ]);

    return summary;
  }

  /**
   * Record cash collection by transporter
   */
  async recordCashCollection(bookingId, collectedAmount, collectionType) {
    const escrow = await Escrow.findOne({ booking: bookingId });

    if (!escrow) {
      throw new Error('Escrow not found');
    }

    if (!['cash_on_pickup', 'cash_on_delivery'].includes(escrow.paymentMethod)) {
      throw new Error('This booking is not a cash payment');
    }

    // For cash payments, transporter collects full amount and remits platform fee later
    escrow.metadata = {
      ...escrow.metadata,
      cashCollected: true,
      collectedAmount,
      collectionType,
      collectedAt: new Date()
    };

    await escrow.save();

    return escrow;
  }
}

module.exports = new EscrowService();
