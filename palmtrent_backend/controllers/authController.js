const crypto = require('crypto');
const validator = require('validator');
const User = require('../models/User');
const Driver = require('../models/Driver');
const VerificationCode = require('../models/VerificationCode');
const PasswordReset = require('../models/PasswordReset');
const { generateToken } = require('../middleware/auth');
const { generateVerificationCode, generateRandomToken } = require('../utils/generateCode');
const { sendVerificationSMS } = require('../utils/sendSMS');
const { sendPasswordResetEmail } = require('../utils/sendEmail');
const { isSmsDeliveryDisabled } = require('../utils/smsSettings');
const { normalizeZimbabwePhone } = require('../utils/phone');
const superUserService = require('../services/superUserService');
const { recordAudit } = require('../services/auditService');

// The super user lives in the server environment; its details can only be
// changed there.
const superUserNotSupported = (res) => res.status(400).json({
  success: false,
  code: 'SUPER_USER_READ_ONLY',
  message: 'The super user account is managed in the server environment settings and cannot be changed here.'
});

// Sign-in for the environment-only super user. Same answers as a normal
// sign-in, so the response does not reveal that the account exists.
const loginSuperUser = async (req, res, password) => {
  const result = await superUserService.verifySuperUserPassword(password);
  if (result.locked) {
    return res.status(429).json({
      success: false,
      code: 'ACCOUNT_LOCKED',
      message: `Too many failed sign-in attempts. Try again in ${result.locked} minute${result.locked === 1 ? '' : 's'} or reset your password.`
    });
  }
  if (!result.ok) {
    console.warn(`[super user] failed sign-in from ${req.ip}`);
    return res.status(401).json({ success: false, message: 'Invalid credentials' });
  }

  const user = superUserService.buildSuperUser();
  const token = superUserService.generateSuperUserToken();
  console.warn(`[super user] signed in from ${req.ip}`);
  await recordAudit({
    actor: user,
    action: 'super_user.login',
    entityType: 'User',
    entityId: user._id,
    entityRef: 'super user',
    req
  });

  return res.json({
    success: true,
    message: 'Login successful',
    user,
    token,
    data: { user, token }
  });
};

const MAX_FAILED_LOGINS = 10;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const LOGIN_SELECT = '+password +failedLoginAttempts +lockUntil';
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;

// express-validator's default normalizeEmail() used to strip dots and "+tags"
// from Gmail addresses at registration, so some accounts are stored that way.
function legacyNormalizedEmail(email) {
  try {
    return validator.normalizeEmail(String(email || '')) || null;
  } catch (error) {
    return null;
  }
}

function hashResetToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function duplicateRegistrationPayload(existingUser, duplicateKey = null) {
  const duplicateEmail = duplicateKey === 'email' || Boolean(existingUser?.email);
  const duplicatePhone = duplicateKey === 'phone' || Boolean(existingUser?.phone);

  if (duplicateEmail && duplicatePhone) {
    return {
      field: 'email_phone',
      message: 'Email address and mobile number are already registered'
    };
  }

  if (duplicateEmail) {
    return {
      field: 'email',
      message: 'Email address is already registered'
    };
  }

  return {
    field: 'phone',
    message: 'Mobile number is already registered'
  };
}

function getDuplicateKey(error) {
  if (error?.keyPattern?.email || error?.keyValue?.email) return 'email';
  if (error?.keyPattern?.phone || error?.keyValue?.phone) return 'phone';
  return null;
}

// Register new user
const register = async (req, res) => {
  try {
    const { fullName, phone, password, userType } = req.body;
    const email = String(req.body.email || '').trim().toLowerCase();
    const normalizedPhone = normalizeZimbabwePhone(phone);

    if (superUserService.isSuperUserEmail(email)) {
      return res.status(400).json({ success: false, message: 'Email address is already registered' });
    }

    // Check if user already exists
    const existingUser = await User.findOne({
      $or: [{ email }, { phone: normalizedPhone }]
    });

    if (existingUser) {
      const duplicate = duplicateRegistrationPayload({
        email: existingUser.email === email,
        phone: existingUser.phone === normalizedPhone
      });

      return res.status(409).json({
        success: false,
        field: duplicate.field,
        message: duplicate.message
      });
    }

    const skipPhoneVerification = isSmsDeliveryDisabled();
    let verifiedCode = null;
    let isEmailVerified = false;

    if (!skipPhoneVerification) {
      // Accept either a used phone OTP or a used email OTP as proof of identity.
      verifiedCode = await VerificationCode.findOne({
        phone: normalizedPhone,
        type: 'phone_verification',
        used: true,
        expiresAt: { $gt: new Date() }
      });

      if (!verifiedCode && email) {
        const emailCode = await VerificationCode.findOne({
          email,
          type: 'email_verification',
          used: true,
          expiresAt: { $gt: new Date() }
        });
        if (emailCode) {
          verifiedCode = emailCode;
          isEmailVerified = true;
        }
      }
    }

    if (!skipPhoneVerification && !verifiedCode) {
      return res.status(400).json({
        success: false,
        message: 'Please verify your phone number or email address before registering.'
      });
    }

    const allowedUserTypes = ['shipper', 'transporter', 'trailer_owner', 'rental_owner', 'driver', 'roadside_provider', 'corporate'];
    const safeUserType = allowedUserTypes.includes(userType) ? userType : 'shipper';

    // Create user
    const user = await User.create({
      fullName,
      email,
      phone: normalizedPhone,
      password,
      userType: safeUserType,
      roles: [safeUserType],
      isPhoneVerified: skipPhoneVerification || Boolean(verifiedCode && !isEmailVerified),
      isEmailVerified: Boolean(isEmailVerified)
    });

    if (safeUserType === 'driver') {
      // If a fleet owner already added this person to their roster (a managed
      // driver with no login), link that existing record to the new account
      // instead of creating a duplicate. The fleet owner stays as `owner`; the
      // driver can now manage their own availability/marketplace visibility.
      const existingManaged = await Driver.findOne({
        phone: normalizedPhone,
        user: null
      });

      if (existingManaged) {
        existingManaged.user = user._id;
        existingManaged.email = existingManaged.email || user.email;
        existingManaged.profileType = 'marketplace';
        existingManaged.marketplace = {
          ...(existingManaged.marketplace?.toObject?.() || existingManaged.marketplace || {}),
          // Stay hidden until the driver opts in and holds a paid subscription.
          visible: existingManaged.marketplace?.visible ?? false,
          lookingForWork: existingManaged.marketplace?.lookingForWork ?? true
        };
        await existingManaged.save();
      } else {
        await Driver.create({
          owner: user._id,
          user: user._id,
          profileType: 'marketplace',
          fullName: user.fullName,
          phone: user.phone,
          email: user.email,
          status: 'available',
          availability: { isAvailable: true },
          marketplace: {
            visible: false,
            lookingForWork: true,
            availableImmediately: true,
            headline: 'Driver looking for work'
          }
        });
      }
    }

    // Generate JWT token
    const token = generateToken(user._id);

    res.status(201).json({
      success: true,
      message: 'User registered successfully',
      user,
      token,
      data: {
        user,
        token
      }
    });
  } catch (error) {
    if (error.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        message: Object.values(error.errors || {})[0]?.message || 'Validation errors',
        errors: Object.values(error.errors || {}).map(err => ({
          field: err.path,
          message: err.message
        }))
      });
    }

    if (error.code === 11000) {
      const duplicate = duplicateRegistrationPayload(null, getDuplicateKey(error));
      return res.status(409).json({
        success: false,
        field: duplicate.field,
        message: duplicate.message
      });
    }

    console.error('Registration error:', error);

    res.status(500).json({
      success: false,
      message: 'Error registering user',
      error: error.message
    });
  }
};

// Login user
const login = async (req, res) => {
  try {
    const { email, phone, password } = req.body;
    const normalizedPhone = normalizeZimbabwePhone(phone);
    const normalizedEmail = String(email || '').trim().toLowerCase();
    const loginQuery = normalizedPhone
      ? { phone: normalizedPhone }
      : { email: normalizedEmail };

    if (!loginQuery.phone && !loginQuery.email) {
      return res.status(400).json({
        success: false,
        message: 'Enter your email or mobile number to sign in.'
      });
    }

    if (loginQuery.email && superUserService.isSuperUserEmail(loginQuery.email)) {
      return loginSuperUser(req, res, password);
    }

    // Find user and include password for comparison
    let user = await User.findOne(loginQuery).select(LOGIN_SELECT);

    // Older registrations stored Gmail addresses with the dots removed
    if (!user && loginQuery.email) {
      const legacyEmail = legacyNormalizedEmail(normalizedEmail);
      if (legacyEmail && legacyEmail !== normalizedEmail) {
        user = await User.findOne({ email: legacyEmail }).select(LOGIN_SELECT);
      }
    }

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials'
      });
    }

    if (user.lockUntil && new Date(user.lockUntil) > new Date()) {
      const minutes = Math.max(1, Math.ceil((new Date(user.lockUntil) - Date.now()) / 60000));
      return res.status(429).json({
        success: false,
        code: 'ACCOUNT_LOCKED',
        message: `Too many failed sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'} or reset your password.`
      });
    }

    // Check password
    const isPasswordValid = typeof password === 'string' && await user.comparePassword(password);

    if (!isPasswordValid) {
      const attempts = (Number(user.failedLoginAttempts) || 0) + 1;
      user.failedLoginAttempts = attempts >= MAX_FAILED_LOGINS ? 0 : attempts;
      if (attempts >= MAX_FAILED_LOGINS) {
        user.lockUntil = new Date(Date.now() + LOGIN_LOCK_MS);
      }
      await user.save();
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials'
      });
    }

    // Only reveal the account status to someone who knows the password
    if (user.status !== 'active') {
      return res.status(401).json({
        success: false,
        message: 'Account is not active. Please contact support.'
      });
    }

    // Update last login
    user.lastLogin = new Date();
    user.failedLoginAttempts = 0;
    user.lockUntil = undefined;
    await user.save();

    // Generate token
    const token = generateToken(user._id);

    res.json({
      success: true,
      message: 'Login successful',
      user,
      token,
      data: {
        user,
        token
      }
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({
      success: false,
      message: 'Error during login',
      error: error.message
    });
  }
};

// Forgot password
const FORGOT_PASSWORD_MESSAGE = 'If the email exists, a password reset link has been sent';

const forgotPassword = async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();

    let user = email ? await User.findOne({ email }) : null;
    if (!user && email) {
      const legacyEmail = legacyNormalizedEmail(email);
      if (legacyEmail && legacyEmail !== email) {
        user = await User.findOne({ email: legacyEmail });
      }
    }

    // Don't reveal whether the email exists; the same answer is given for
    // unknown, inactive and deleted accounts.
    if (!user || user.status === 'deleted') {
      return res.json({ success: true, message: FORGOT_PASSWORD_MESSAGE });
    }

    // Only the newest link works
    await PasswordReset.updateMany({ email: user.email, used: false }, { $set: { used: true } });

    // Generate reset token; only its hash is stored
    const resetToken = generateRandomToken();
    const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);

    await PasswordReset.create({
      email: user.email,
      token: hashResetToken(resetToken),
      expiresAt
    });

    const emailSent = await sendPasswordResetEmail(user.email, resetToken);
    if (!emailSent) {
      // Failing loudly here would tell a caller the address is registered
      console.error(`Password reset email could not be delivered for user ${user._id}`);
    }

    res.json({ success: true, message: FORGOT_PASSWORD_MESSAGE });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({
      success: false,
      message: 'Error processing forgot password request'
    });
  }
};

// Reset password
const resetPassword = async (req, res) => {
  try {
    const { token, password } = req.body;

    if (typeof token !== 'string' || !token.trim() || typeof password !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'Invalid or expired reset token'
      });
    }

    // Claim the token atomically so it can only ever be used once. Links issued
    // before tokens were hashed are still honoured until they expire.
    const resetRequest = await PasswordReset.findOneAndUpdate(
      {
        token: { $in: [hashResetToken(token.trim()), token.trim()] },
        used: false,
        expiresAt: { $gt: new Date() }
      },
      { $set: { used: true } },
      { new: true }
    );

    if (!resetRequest) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or expired reset token'
      });
    }

    const user = await User.findOne({ email: resetRequest.email }).select(LOGIN_SELECT);
    if (!user || user.status === 'deleted') {
      return res.status(400).json({
        success: false,
        message: 'Invalid or expired reset token'
      });
    }

    user.password = password;
    user.mustChangePassword = false;
    user.passwordChangedAt = new Date();
    user.failedLoginAttempts = 0;
    user.lockUntil = undefined;
    await user.save();

    // Any other outstanding links for this account are void now
    await PasswordReset.updateMany({ email: resetRequest.email, used: false }, { $set: { used: true } });

    res.json({
      success: true,
      message: 'Password reset successfully'
    });
  } catch (error) {
    if (error.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        message: Object.values(error.errors || {})[0]?.message || 'Invalid password'
      });
    }
    console.error('Reset password error:', error);
    res.status(500).json({
      success: false,
      message: 'Error resetting password'
    });
  }
};

// Get current user
const getMe = async (req, res) => {
  try {
    const user = req.user?.isSuperUser ? req.user : await User.findById(req.user.id);

    res.json({
      success: true,
      data: {
        user
      }
    });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching user data',
      error: error.message
    });
  }
};

// Change password (for logged in users)
const changePassword = async (req, res) => {
  try {
    if (req.user?.isSuperUser) return superUserNotSupported(res);
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'Current password and new password are required'
      });
    }

    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'Current password and new password are required'
      });
    }

    // Matches the User model minimum; a shorter password used to pass here and
    // then fail model validation with a generic 500.
    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'New password must be at least 8 characters long'
      });
    }

    // Find user and include password for comparison
    const user = await User.findById(req.user.id).select('+password');

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Verify current password
    const isPasswordValid = await user.comparePassword(currentPassword);

    if (!isPasswordValid) {
      return res.status(400).json({
        success: false,
        message: 'Current password is incorrect'
      });
    }

    // Update password and clear any forced-change requirement
    user.password = newPassword;
    user.mustChangePassword = false;
    // Sign out every other session; this one continues with the token below
    user.passwordChangedAt = new Date();
    await user.save();

    const token = generateToken(user._id);

    res.json({
      success: true,
      message: 'Password changed successfully',
      token,
      data: { token }
    });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({
      success: false,
      message: 'Error changing password',
      error: error.message
    });
  }
};

// Update user profile
const updateProfile = async (req, res) => {
  try {
    if (req.user?.isSuperUser) return superUserNotSupported(res);
    const { fullName, email, phone, companyName, address, preferences } = req.body;
    const updates = {};

    if (fullName !== undefined) updates.fullName = String(fullName).trim();
    if (companyName !== undefined) updates.companyName = String(companyName).trim();
    if (address !== undefined) updates.address = address;
    if (preferences !== undefined) updates.preferences = preferences;

    if (email !== undefined) {
      const normalizedEmail = String(email).trim().toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(normalizedEmail)) {
        return res.status(400).json({ success: false, message: 'Please provide a valid email' });
      }
      const emailOwner = await User.findOne({ email: normalizedEmail, _id: { $ne: req.user.id } });
      if (emailOwner) {
        return res.status(409).json({ success: false, message: 'Email is already in use' });
      }
      updates.email = normalizedEmail;
      // A new address has not been verified yet
      if (req.user.email && req.user.email !== normalizedEmail) updates.isEmailVerified = false;
    }

    if (phone !== undefined) {
      const normalizedPhone = normalizeZimbabwePhone(phone);
      if (!/^\+263[0-9]{9}$/.test(normalizedPhone)) {
        return res.status(400).json({ success: false, message: 'Please provide a valid Zimbabwean phone number (+263 format)' });
      }
      const phoneOwner = await User.findOne({ phone: normalizedPhone, _id: { $ne: req.user.id } });
      if (phoneOwner) {
        return res.status(409).json({ success: false, message: 'Phone number is already in use' });
      }
      updates.phone = normalizedPhone;
      if (req.user.phone && req.user.phone !== normalizedPhone) updates.isPhoneVerified = false;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, message: 'No profile fields provided' });
    }

    updates.profileCompleted = true;

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    res.json({
      success: true,
      message: 'Profile updated successfully',
      data: {
        user
      }
    });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating profile',
      error: error.message
    });
  }
};

// Get user activity history
const getActivityHistory = async (req, res) => {
  try {
    if (req.user?.isSuperUser) return superUserNotSupported(res);
    const userId = req.user.id;
    const userType = req.user.userType;
    const { page = 1, limit = 20 } = req.query;

    const activities = [];
    const bookingIds = new Set();
    const addActivity = (activity) => {
      const config = {
        booking: { icon: 'local-shipping', color: '#0ea5e9' },
        payment: { icon: 'payments', color: '#16a34a' },
        rating: { icon: 'star', color: '#f59e0b' },
        account: { icon: 'person', color: '#6366f1' }
      }[activity.type] || { icon: 'history', color: '#6b7280' };

      activities.push({
        ...config,
        ...activity,
        id: String(activity.id),
        timestamp: activity.timestamp || activity.date || new Date()
      });
    };

    // Get bookings based on user type
    const Booking = require('../models/Booking');
    const Rental = require('../models/Rental');
    const Payment = require('../models/Payment');
    const Rating = require('../models/Rating');
    const AuditLog = require('../models/AuditLog');

    if (userType === 'shipper' || userType === 'corporate') {
      const bookings = await Booking.find({
        $or: [
          { user: userId },
          { shipper: userId },
          ...(req.user.corporateAccount ? [{ corporateAccount: req.user.corporateAccount }] : [])
        ]
      })
        .select('bookingReference status createdAt updatedAt totalPrice')
        .sort({ createdAt: -1 })
        .limit(10);

      bookings.forEach(booking => {
        bookingIds.add(booking._id.toString());
        addActivity({
          id: booking._id,
          type: 'booking',
          title: `Booking ${booking.bookingReference || booking._id.toString().slice(-8).toUpperCase()}`,
          description: `Status: ${booking.status}`,
          status: booking.status,
          amount: booking.totalPrice,
          timestamp: booking.updatedAt || booking.createdAt
        });
      });
    }

    if (userType === 'transporter') {
      const Shipment = require('../models/Shipment');
      const shipments = await Shipment.find({ transporter: userId })
        .select('booking bookingReference status createdAt updatedAt transporterEarnings')
        .sort({ createdAt: -1 })
        .limit(10);

      shipments.forEach(shipment => {
        if (shipment.booking) bookingIds.add(shipment.booking.toString());
        addActivity({
          id: shipment._id,
          type: 'booking',
          title: `Job ${shipment.bookingReference || shipment._id.toString().slice(-8).toUpperCase()}`,
          description: `Status: ${shipment.status}`,
          status: shipment.status,
          amount: shipment.transporterEarnings,
          timestamp: shipment.updatedAt || shipment.createdAt
        });
      });
    }

    if (userType === 'trailer_owner') {
      const rentals = await Rental.find({ owner: userId })
        .select('status createdAt pricing')
        .sort({ createdAt: -1 })
        .limit(10);

      rentals.forEach(rental => {
        addActivity({
          id: rental._id,
          type: 'booking',
          title: `Rental ${rental._id.toString().slice(-8).toUpperCase()}`,
          description: `Status: ${rental.status}`,
          status: rental.status,
          amount: rental.pricing?.total,
          timestamp: rental.createdAt
        });
      });
    }

    const payments = bookingIds.size
      ? await Payment.find({ booking: { $in: [...bookingIds] } })
        .select('paymentReference amount currency status paymentMethod createdAt updatedAt')
        .sort({ createdAt: -1 })
        .limit(10)
      : [];

    payments.forEach(payment => {
      addActivity({
        id: payment._id,
        type: 'payment',
        title: `Payment ${payment.paymentReference}`,
        description: `${payment.status} ${payment.paymentMethod} payment`,
        status: payment.status,
        amount: payment.amount,
        currency: payment.currency,
        timestamp: payment.updatedAt || payment.createdAt
      });
    });

    const ratings = await Rating.find({
      $or: [
        { 'rater.user': userId },
        { 'ratee.user': userId }
      ]
    })
      .select('overallRating rater ratee createdAt')
      .sort({ createdAt: -1 })
      .limit(10);

    ratings.forEach(rating => {
      const userIsRater = rating.rater?.user?.toString() === userId;
      addActivity({
        id: rating._id,
        type: 'rating',
        title: userIsRater ? 'Rating submitted' : 'Rating received',
        description: `${rating.overallRating}/5 stars`,
        timestamp: rating.createdAt
      });
    });

    const auditLogs = await AuditLog.find({ actor: userId })
      .select('action entityType entityRef createdAt')
      .sort({ createdAt: -1 })
      .limit(10);

    auditLogs.forEach(log => {
      addActivity({
        id: log._id,
        type: 'account',
        title: log.action.replace(/\./g, ' '),
        description: [log.entityType, log.entityRef].filter(Boolean).join(' '),
        timestamp: log.createdAt
      });
    });

    // Sort by date
    activities.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    const start = (parseInt(page) - 1) * parseInt(limit);
    const end = start + parseInt(limit);

    res.status(200).json({
      success: true,
      data: activities.slice(start, end),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: activities.length
      }
    });
  } catch (error) {
    console.error('Get activity history error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch activity history',
      error: error.message
    });
  }
};

// Deactivate the current account (reversible via support). The user can no longer
// log in until reactivated, but their data is retained.
const deactivateAccount = async (req, res) => {
  try {
    if (req.user?.isSuperUser) return superUserNotSupported(res);
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    user.status = 'inactive';
    user.isActive = false;
    await user.save();

    if (user.userType === 'driver') {
      await Driver.updateOne({ user: user._id }, { $set: { isAvailable: false } });
    }

    res.json({ success: true, message: 'Your account has been deactivated. Contact support to reactivate it.' });
  } catch (error) {
    console.error('Deactivate account error:', error);
    res.status(500).json({ success: false, message: 'Error deactivating account', error: error.message });
  }
};

// Permanently delete (soft-delete + anonymize) the current account. Requires the
// account password as identity verification.
const deleteAccount = async (req, res) => {
  try {
    if (req.user?.isSuperUser) return superUserNotSupported(res);
    const { password } = req.body;
    if (!password) {
      return res.status(400).json({ success: false, message: 'Your password is required to delete your account.' });
    }

    const user = await User.findById(req.user.id).select('+password');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) {
      return res.status(400).json({ success: false, message: 'Incorrect password. Account was not deleted.' });
    }

    // Soft-delete and anonymize personal data. The email/phone are tombstoned so
    // the person can register again with the same details later.
    const tombstone = `deleted-${user._id}`;
    user.status = 'deleted';
    user.isActive = false;
    user.deletedAt = new Date();
    user.email = `${tombstone}@deleted.palmtrent`;
    user.phone = tombstone;
    user.fullName = 'Deleted User';
    user.companyName = undefined;
    user.avatar = undefined;
    user.governmentId = undefined;
    await user.save();

    if (user.userType === 'driver') {
      await Driver.updateOne({ user: user._id }, { $set: { isAvailable: false, status: 'inactive' } });
    }

    res.json({ success: true, message: 'Your account has been deleted.' });
  } catch (error) {
    console.error('Delete account error:', error);
    res.status(500).json({ success: false, message: 'Error deleting account', error: error.message });
  }
};

// Export the current user's personal data (profile + activity) as JSON for download.
const exportMyData = async (req, res) => {
  try {
    if (req.user?.isSuperUser) return superUserNotSupported(res);
    const Booking = require('../models/Booking');
    const Payment = require('../models/Payment');
    const Rating = require('../models/Rating');

    const user = await User.findById(req.user.id).lean();
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const bookings = await Booking.find({
      $or: [{ user: user._id }, { shipper: user._id }, { transporter: user._id }]
    }).lean();

    const [payments, ratings] = await Promise.all([
      Payment.find({ booking: { $in: bookings.map(b => b._id) } }).lean(),
      Rating.find({ $or: [{ 'rater.user': user._id }, { 'ratee.user': user._id }] }).lean()
    ]);

    res.json({
      success: true,
      data: {
        exportedAt: new Date(),
        profile: user,
        bookings,
        payments,
        ratings
      }
    });
  } catch (error) {
    console.error('Export data error:', error);
    res.status(500).json({ success: false, message: 'Error exporting data', error: error.message });
  }
};

// Register or update a device push token for the currently logged-in user.
// Called by the mobile app after it obtains an Expo push token so the backend
// can deliver targeted push notifications to this specific device/user.
const registerDevice = async (req, res) => {
  try {
    if (req.user?.isSuperUser) return superUserNotSupported(res);
    const { expoPushToken, fcmToken, platform, deviceInfo } = req.body;

    if (!expoPushToken && !fcmToken) {
      return res.status(400).json({
        success: false,
        message: 'At least one of expoPushToken or fcmToken is required'
      });
    }

    const updates = { deviceInfo: { ...(deviceInfo || {}), platform, lastUpdated: new Date() } };
    if (expoPushToken) updates.expoPushToken = expoPushToken;
    if (fcmToken) updates.fcmToken = fcmToken;

    await User.findByIdAndUpdate(req.user.id, { $set: updates });

    return res.json({ success: true, message: 'Device registered for push notifications' });
  } catch (error) {
    console.error('Register device error:', error);
    return res.status(500).json({ success: false, message: 'Error registering device', error: error.message });
  }
};

module.exports = {
  register,
  login,
  forgotPassword,
  resetPassword,
  changePassword,
  getMe,
  updateProfile,
  getActivityHistory,
  deactivateAccount,
  deleteAccount,
  exportMyData,
  registerDevice
};
