const { body, validationResult } = require('express-validator');

const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      success: false,
      message: 'Validation errors',
      errors: errors.array()
    });
  }
  next();
};

const validateRegistration = [
  body('fullName')
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('Full name must be between 2 and 100 characters'),
  
  // Lower-case only: the default normalizeEmail() strips Gmail dots and
  // "+tags", which stored a different address from the one that was verified
  // and made sign-in and password reset with the typed address fail.
  body('email')
    .isString()
    .withMessage('Please provide a valid email')
    .bail()
    .trim()
    .isEmail()
    .withMessage('Please provide a valid email')
    .toLowerCase(),
  
  body('phone')
    .matches(/^\+263[0-9]{9}$/)
    .withMessage('Please provide a valid Zimbabwean phone number (+263 format)'),
  
  body('password')
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters long'),
    // Removed the complex password validation for now to simplify
  
  body('userType')
    .isIn(['shipper', 'transporter', 'trailer_owner', 'rental_owner', 'driver', 'roadside_provider', 'corporate'])
    .withMessage('User type must be shipper, transporter, trailer_owner, rental_owner, driver, roadside_provider, or corporate'),
  
  handleValidationErrors
];

const validateLogin = [
  body().custom((_, { req }) => {
    const phone = req.body.phone;
    const email = req.body.email;

    if ((phone && typeof phone !== 'string') || (email && typeof email !== 'string')) {
      throw new Error('Please provide an email address or Zimbabwean phone number');
    }

    if (!phone && !email) {
      throw new Error('Please provide an email address or Zimbabwean phone number');
    }

    if (phone && !/^\+263[0-9]{9}$/.test(phone)) {
      throw new Error('Please provide a valid Zimbabwean phone number');
    }

    if (email && !/^\S+@\S+\.\S+$/.test(email)) {
      throw new Error('Please provide a valid email');
    }

    return true;
  }),
  
  body('password')
    .notEmpty()
    .withMessage('Password is required'),
  
  handleValidationErrors
];

const validateForgotPassword = [
  body('email')
    .isString()
    .withMessage('Please provide a valid email')
    .bail()
    .trim()
    .isEmail()
    .withMessage('Please provide a valid email')
    .toLowerCase(),
  
  handleValidationErrors
];

const validateResetPassword = [
  body('token')
    .isString()
    .withMessage('Reset token is required')
    .bail()
    .notEmpty()
    .withMessage('Reset token is required'),
  
  body('password')
    .isString()
    .withMessage('Password must be at least 8 characters long')
    .bail()
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters long'),
  
  handleValidationErrors
];

const validatePhoneVerification = [
  body().custom((_, { req }) => {
    const { phone, email } = req.body;
    if ((phone && typeof phone !== 'string') || (email && typeof email !== 'string')) {
      throw new Error('Provide either a phone number or email address');
    }
    if (!phone && !email) {
      throw new Error('Provide either a phone number or email address');
    }
    if (phone && !/^\+263[0-9]{9}$/.test(phone)) {
      throw new Error('Please provide a valid Zimbabwean phone number');
    }
    if (email && !/^\S+@\S+\.\S+$/.test(email)) {
      throw new Error('Please provide a valid email address');
    }
    return true;
  }),
  handleValidationErrors
];

// The code must be a plain string; an object such as { "$ne": "" } would
// otherwise match any outstanding code for the phone or email.
const validateVerificationCode = [
  ...validatePhoneVerification.slice(0, -1),
  body('code')
    .isString()
    .withMessage('Enter the verification code you received')
    .bail()
    .trim()
    .matches(/^[0-9]{4,8}$/)
    .withMessage('Enter the verification code you received'),
  handleValidationErrors
];

module.exports = {
  validateRegistration,
  validateLogin,
  validateForgotPassword,
  validateResetPassword,
  validatePhoneVerification,
  validateVerificationCode,
  handleValidationErrors
};
