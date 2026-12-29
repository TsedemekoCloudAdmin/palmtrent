const axios = require('axios');
const Payment = require('../models/Payment');
const paymentService = require('./paymentService');
const { getIntegrationConfig } = require('./integrationSettingsService');
const { isTerminalPaymentStatus } = require('./paymentStateMachine');

const DEFAULT_BASE_URL = 'https://backendservices.clicknpay.africa:2081';

// Centralised, greppable logging of everything the ClicknPay/OpenAPI Africa
// gateway sends and receives. Search logs for "[ClicknPay]" to trace a payment.
function logGateway(direction, label, payload) {
  try {
    console.log(`[ClicknPay] ${direction} ${label} ${JSON.stringify(payload)}`);
  } catch (_) {
    console.log(`[ClicknPay] ${direction} ${label}`, payload);
  }
}

function buildGatewayError(error, config, action) {
  const status = error.response?.status;
  const providerMessage = error.response?.data?.message || error.response?.data?.error;
  const networkCodes = ['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'];

  // Always log the raw failure (provider body, HTTP status, network code) so the
  // exact reason a payment failed is visible in the server logs.
  console.error(`[ClicknPay] ✗ ${action} failed ${JSON.stringify({
    baseUrl: config?.baseUrl,
    code: error.code,
    httpStatus: status,
    providerData: error.response?.data,
    message: error.message
  })}`);

  const message = networkCodes.includes(error.code)
    ? `ClicknPay/OpenAPI Africa is unreachable from the server (${error.code}) at ${config.baseUrl}. Check the OpenAPI Africa base URL in Admin Settings or try again when the gateway is available.`
    : status
      ? `ClicknPay/OpenAPI Africa rejected the ${action} request with HTTP ${status}${providerMessage ? `: ${providerMessage}` : ''}.`
      : `ClicknPay/OpenAPI Africa ${action} request failed: ${error.message}`;

  const gatewayError = new Error(message);
  gatewayError.statusCode = status && status < 500 ? 400 : 502;
  gatewayError.code = error.code;
  gatewayError.gateway = 'openapi_africa';
  return gatewayError;
}

class OpenApiAfricaService {
  async getConfig() {
    const config = await getIntegrationConfig('openapiAfrica');
    const defaultReturnUrl = process.env.FRONTEND_URL
      ? `${process.env.FRONTEND_URL.replace(/\/$/, '')}/payment/return`
      : 'http://localhost:3000/payment/return';
    return {
      baseUrl: config.baseUrl || DEFAULT_BASE_URL,
      publicUniqueId: config.publicUniqueId,
      currency: config.currency || 'USD',
      returnUrl: config.returnUrl || defaultReturnUrl,
      customerCharged: config.customerCharged !== false,
      multiplePayments: config.multiplePayments === true
    };
  }

  async createOrder(paymentReference, customer = {}) {
    const payment = await Payment.findOne({ paymentReference })
      .populate('booking')
      .populate({ path: 'subscription', populate: { path: 'plan' } });
    if (!payment) throw new Error('Payment not found');

    const config = await this.getConfig();
    if (!config.publicUniqueId) {
      throw new Error('OpenAPI Africa is not configured. Missing public unique ID.');
    }

    const amount = Number(payment.amount || 0);
    const payload = {
      channel: 'AUTOMATED',
      clientReference: payment.paymentReference,
      currency: payment.currency || config.currency,
      customerCharged: config.customerCharged,
      customerPhoneNumber: customer.phone || payment.customer?.phone || '',
      description: payment.subscription
        ? `Palmtrent subscription ${payment.subscription.plan?.name || payment.paymentReference}`
        : `Palmtrent freight booking ${payment.booking?.bookingReference || payment.paymentReference}`,
      multiplePayments: config.multiplePayments,
      amount,
      totalAmount: amount,
      orderType: 'DYNAMIC',
      orderYpe: 'DYNAMIC',
      productsList: [{
        description: payment.subscription ? 'Palmtrent subscription payment' : 'Palmtrent freight booking payment',
        id: 1,
        price: amount,
        productName: payment.subscription ? 'Palmtrent Subscription' : 'Freight Booking',
        quantity: 1
      }],
      publicUniqueId: config.publicUniqueId,
      returnUrl: config.returnUrl
    };

    logGateway('→', 'POST /payme/orders', {
      reference: payment.paymentReference,
      amount,
      currency: payload.currency,
      phone: payload.customerPhoneNumber || null,
      baseUrl: config.baseUrl
    });

    let response;
    try {
      response = await axios.post(`${config.baseUrl}/payme/orders`, payload, {
        headers: { 'Content-Type': 'application/json' },
        timeout: 30000
      });
    } catch (error) {
      const gatewayError = buildGatewayError(error, config, 'order creation');
      payment.metadata = {
        ...payment.metadata,
        lastGatewayError: {
          at: new Date(),
          action: 'order_creation',
          httpStatus: error.response?.status,
          code: error.code,
          providerData: error.response?.data,
          message: gatewayError.message
        }
      };
      try { await payment.save(); } catch (_) { /* best-effort */ }
      throw gatewayError;
    }

    logGateway('←', 'order created', {
      reference: payment.paymentReference,
      status: response.data?.status,
      gatewayReference: response.data?.openapiGatewayReference || response.data?.paymentGatewayReference || response.data?.id,
      paymeURL: response.data?.paymeURL,
      acceptedPaymentChannels: response.data?.acceptedPaymentChannels
    });

    payment.status = 'initiated';
    payment.initiatedAt = new Date();
    payment.gateway = 'openapi_africa';
    payment.gatewayReference = response.data.openapiGatewayReference || response.data.paymentGatewayReference || response.data.id;
    payment.pollUrl = `${config.baseUrl}/payme/orders/top-paid/${encodeURIComponent(payment.paymentReference)}`;
    payment.metadata = {
      ...payment.metadata,
      openApiAfricaOrder: response.data
    };
    await payment.save();

    return {
      success: true,
      paymentReference: payment.paymentReference,
      redirectUrl: response.data.paymeURL,
      gatewayReference: payment.gatewayReference,
      raw: response.data
    };
  }

  async createPaymentOrder(payment, customer = {}) {
    const config = await this.getConfig();
    if (!config.publicUniqueId) {
      throw new Error('OpenAPI Africa is not configured. Missing public unique ID.');
    }

    const amount = Number(payment.amount || 0);
    const referenceLabel = payment.booking?.bookingReference ||
      payment.rental?.rentalReference ||
      payment.subscription?.plan?.name ||
      payment.paymentReference;
    const payload = {
      channel: 'AUTOMATED',
      clientReference: payment.paymentReference,
      currency: payment.currency || config.currency,
      customerCharged: config.customerCharged,
      customerPhoneNumber: customer.phone || payment.customer?.phone || '',
      description: `Palmtrent payment ${referenceLabel}`,
      multiplePayments: config.multiplePayments,
      amount,
      totalAmount: amount,
      orderType: 'DYNAMIC',
      orderYpe: 'DYNAMIC',
      productsList: [{
        description: payment.subscription
          ? 'Palmtrent subscription payment'
          : payment.rental
            ? 'Palmtrent fleet rental payment'
            : 'Palmtrent freight booking payment',
        id: 1,
        price: amount,
        productName: payment.subscription ? 'Palmtrent Subscription' : payment.rental ? 'Fleet Rental' : 'Freight Booking',
        quantity: 1
      }],
      publicUniqueId: config.publicUniqueId,
      returnUrl: config.returnUrl
    };

    logGateway('→', 'POST /payme/orders', {
      reference: payment.paymentReference,
      amount,
      currency: payload.currency,
      phone: payload.customerPhoneNumber || null,
      baseUrl: config.baseUrl
    });

    let response;
    try {
      response = await axios.post(`${config.baseUrl}/payme/orders`, payload, {
        headers: { 'Content-Type': 'application/json' },
        timeout: 30000
      });
    } catch (error) {
      const gatewayError = buildGatewayError(error, config, 'order creation');
      payment.metadata = {
        ...payment.metadata,
        lastGatewayError: {
          at: new Date(),
          action: 'order_creation',
          httpStatus: error.response?.status,
          code: error.code,
          providerData: error.response?.data,
          message: gatewayError.message
        }
      };
      try { await payment.save(); } catch (_) { /* best-effort */ }
      throw gatewayError;
    }

    logGateway('←', 'order created', {
      reference: payment.paymentReference,
      status: response.data?.status,
      gatewayReference: response.data?.openapiGatewayReference || response.data?.paymentGatewayReference || response.data?.id,
      paymeURL: response.data?.paymeURL,
      acceptedPaymentChannels: response.data?.acceptedPaymentChannels
    });

    payment.status = 'initiated';
    payment.initiatedAt = new Date();
    payment.gateway = 'openapi_africa';
    payment.gatewayReference = response.data.openapiGatewayReference || response.data.paymentGatewayReference || response.data.id;
    payment.pollUrl = `${config.baseUrl}/payme/orders/top-paid/${encodeURIComponent(payment.paymentReference)}`;
    payment.metadata = {
      ...payment.metadata,
      openApiAfricaOrder: response.data
    };
    await payment.save();

    return {
      success: true,
      paymentReference: payment.paymentReference,
      redirectUrl: response.data.paymeURL,
      gatewayReference: payment.gatewayReference,
      raw: response.data
    };
  }

  mapStatus(status) {
    const normalized = String(status || '').toUpperCase();
    if (normalized === 'SUCCESS' || normalized === 'PAID') return 'confirmed';
    if (normalized === 'FAILED') return 'failed';
    if (normalized === 'CANCELLED' || normalized === 'CANCELED') return 'cancelled';
    return 'processing';
  }

  async checkAndUpdateStatus(paymentReference) {
    const payment = await Payment.findOne({ paymentReference });
    if (!payment) throw new Error('Payment not found');

    const config = await this.getConfig();
    let response;
    try {
      response = await axios.get(
        `${config.baseUrl}/payme/orders/top-paid/${encodeURIComponent(paymentReference)}`,
        { headers: { 'Content-Type': 'application/json' }, timeout: 30000 }
      );
    } catch (error) {
      throw buildGatewayError(error, config, 'status lookup');
    }

    logGateway('←', 'status', {
      reference: paymentReference,
      rawStatus: response.data?.status,
      totalPaid: response.data?.totalPaid,
      paymentChannel: response.data?.paymentChannel
    });

    let mappedStatus = this.mapStatus(response.data.status);
    const gatewayMetadata = {
      gatewayReference: response.data.paymentGatewayReference || response.data.openapiGatewayReference,
      metadata: { openApiAfricaStatus: response.data }
    };

    // Never confirm on a short payment: the order is looked up by our
    // reference, so what the gateway says was paid must cover the amount due.
    const paidAmount = Number(response.data?.totalPaid);
    const amountShort = mappedStatus === 'confirmed' &&
      response.data?.totalPaid !== undefined && response.data?.totalPaid !== null &&
      (!Number.isFinite(paidAmount) || paidAmount + 0.01 < Number(payment.amount || 0));
    if (amountShort) {
      mappedStatus = 'processing';
      gatewayMetadata.metadata.openApiAfricaAmountMismatch = {
        expected: Number(payment.amount || 0),
        received: response.data.totalPaid,
        checkedAt: new Date()
      };
    }

    // A confirmed (or otherwise settled) payment is never moved by a later status.
    const settled = isTerminalPaymentStatus(payment.status);

    if (payment.rental) {
      if (mappedStatus === 'confirmed' && payment.status !== 'confirmed' && payment.status !== 'refunded') {
        // Lazy require: rentalPaymentService depends on this service.
        const rentalPaymentService = require('./rentalPaymentService');
        payment.gatewayReference = gatewayMetadata.gatewayReference || payment.gatewayReference;
        payment.metadata = {
          ...payment.metadata,
          openApiAfricaStatus: response.data
        };
        await payment.save();
        await rentalPaymentService.confirmRentalPayment(paymentReference, { source: 'gateway_status_check' });
      } else if (!settled && ['failed', 'cancelled', 'processing'].includes(mappedStatus) && payment.status !== mappedStatus) {
        payment.status = mappedStatus;
        payment.gatewayReference = gatewayMetadata.gatewayReference || payment.gatewayReference;
        payment.metadata = {
          ...payment.metadata,
          ...gatewayMetadata.metadata
        };
        await payment.save();
      }

      return {
        status: mappedStatus,
        rawStatus: response.data.status,
        data: response.data
      };
    }

    if (payment.subscription) {
      if (mappedStatus === 'confirmed' && payment.status !== 'confirmed') {
        await paymentService.confirmPayment(paymentReference, gatewayMetadata);
      } else if (!settled && ['failed', 'cancelled', 'processing'].includes(mappedStatus) && payment.status !== mappedStatus) {
        payment.status = mappedStatus;
        payment.gatewayReference = gatewayMetadata.gatewayReference || payment.gatewayReference;
        payment.metadata = {
          ...payment.metadata,
          ...gatewayMetadata.metadata
        };
        await payment.save();
      }

      return {
        status: mappedStatus,
        rawStatus: response.data.status,
        data: response.data
      };
    }

    if (mappedStatus === 'confirmed' && payment.status !== 'confirmed') {
      await paymentService.confirmPayment(paymentReference, {
        gatewayReference: gatewayMetadata.gatewayReference,
        metadata: gatewayMetadata.metadata
      });
    } else if (['failed', 'cancelled'].includes(mappedStatus) && payment.status !== mappedStatus) {
      await paymentService.updatePaymentStatus(paymentReference, mappedStatus, gatewayMetadata.metadata);
    } else if (mappedStatus === 'processing' && ['pending', 'initiated'].includes(payment.status)) {
      await paymentService.updatePaymentStatus(paymentReference, 'processing', gatewayMetadata.metadata);
    }

    return {
      status: mappedStatus,
      rawStatus: response.data.status,
      data: response.data
    };
  }
}

module.exports = new OpenApiAfricaService();
