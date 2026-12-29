const express = require('express');
const {
  sendVerificationCode,
  verifyCode,
  resendVerificationCode
} = require('../controllers/verificationController');
const {
  validatePhoneVerification,
  validateVerificationCode
} = require('../middleware/validation');
const { otpSendLimiter, otpVerifyLimiter } = require('../middleware/rateLimiters');

const router = express.Router();

router.post('/send-code', otpSendLimiter, validatePhoneVerification, sendVerificationCode);
router.post('/verify', otpVerifyLimiter, validateVerificationCode, verifyCode);
router.post('/resend-code', otpSendLimiter, validatePhoneVerification, resendVerificationCode);

module.exports = router;