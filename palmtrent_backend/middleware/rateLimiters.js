const rateLimit = require('express-rate-limit');

// Stricter limits for the unauthenticated auth endpoints. Many Zimbabwean mobile
// users share a carrier NAT address, so sign-in and OTP limits are keyed on the
// address together with the account identifier instead of the address alone.

const minutes = (value) => value * 60 * 1000;

const envNumber = (key, fallback) => {
  const value = Number(process.env[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const identifierOf = (req) => {
  const body = req.body || {};
  const raw = body.phone || body.email || body.token || '';
  return typeof raw === 'string' ? raw.trim().toLowerCase().slice(0, 200) : '';
};

const keyByIpAndIdentifier = (req) => `${req.ip}|${identifierOf(req)}`;

const limitMessage = (message) => ({ success: false, message });

const createLimiter = ({ windowMs, max, message, keyGenerator }) => rateLimit({
  windowMs,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator,
  message: limitMessage(message)
});

const loginLimiter = createLimiter({
  windowMs: minutes(15),
  max: envNumber('LOGIN_RATE_LIMIT_MAX', 20),
  keyGenerator: keyByIpAndIdentifier,
  message: 'Too many sign-in attempts. Please wait a few minutes and try again.'
});

const passwordResetLimiter = createLimiter({
  windowMs: minutes(15),
  max: envNumber('PASSWORD_RESET_RATE_LIMIT_MAX', 10),
  message: 'Too many password reset requests. Please wait a few minutes and try again.'
});

const registrationLimiter = createLimiter({
  windowMs: minutes(60),
  max: envNumber('REGISTRATION_RATE_LIMIT_MAX', 30),
  message: 'Too many registration attempts from this network. Please try again later.'
});

const otpSendLimiter = createLimiter({
  windowMs: minutes(15),
  max: envNumber('OTP_SEND_RATE_LIMIT_MAX', 5),
  keyGenerator: keyByIpAndIdentifier,
  message: 'Too many verification codes requested. Please wait a few minutes and try again.'
});

const otpVerifyLimiter = createLimiter({
  windowMs: minutes(15),
  max: envNumber('OTP_VERIFY_RATE_LIMIT_MAX', 15),
  keyGenerator: keyByIpAndIdentifier,
  message: 'Too many verification attempts. Please wait a few minutes and try again.'
});

module.exports = {
  createLimiter,
  keyByIpAndIdentifier,
  loginLimiter,
  passwordResetLimiter,
  registrationLimiter,
  otpSendLimiter,
  otpVerifyLimiter
};
