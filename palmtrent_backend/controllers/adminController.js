const mongoose = require('mongoose');
const User = require('../models/User');
const Booking = require('../models/Booking');
const Vehicle = require('../models/Vehicle');
const Payment = require('../models/Payment');
const Rental = require('../models/Rental');
const Rating = require('../models/Rating');
const InsuranceClaim = require('../models/InsuranceClaim');
const CorporateAccount = require('../models/CorporateAccount');
const AuditLog = require('../models/AuditLog');
const PlatformLedger = require('../models/PlatformLedger');
const AdminPreference = require('../models/AdminPreference');
const { recordAudit } = require('../services/auditService');
const paymentService = require('../services/paymentService');
const rentalPaymentService = require('../services/rentalPaymentService');
const rentalOperationsService = require('../services/rentalOperationsService');
const { applyClaimStatusUpdate } = require('./claimsController');
const notificationService = require('../services/notificationService');
const { getMissingVerificationDocuments, getVehicleDocumentGaps } = require('../services/flowControlService');
const {
  listIntegrationSettings,
  updateIntegrationSetting,
  testIntegrationSetting
} = require('../services/integrationSettingsService');

function normalizeAuthorityCheck(check = {}, adminId) {
  const result = ['passed', 'failed', 'inconclusive'].includes(check.result) ? check.result : 'inconclusive';
  const method = ['portal', 'phone', 'email', 'in_person', 'api', 'other'].includes(check.method) ? check.method : 'portal';

  return {
    documentType: check.documentType || check.type || 'other',
    authority: String(check.authority || '').trim(),
    method,
    referenceNumber: String(check.referenceNumber || '').trim(),
    result,
    checkedAt: check.checkedAt ? new Date(check.checkedAt) : new Date(),
    checkedBy: adminId,
    expiryDate: check.expiryDate ? new Date(check.expiryDate) : undefined,
    notes: String(check.notes || '').trim()
  };
}

function normalizeAuthorityChecks(checks = [], adminId) {
  return (Array.isArray(checks) ? checks : [])
    .filter(check => check && (check.authority || check.referenceNumber || check.notes))
    .map(check => normalizeAuthorityCheck(check, adminId));
}

function mergeDocumentAuthorityChecks(documents = [], checks = [], adminId) {
  if (!Array.isArray(documents) || !checks.length) return documents;

  return documents.map(document => {
    const documentObject = document.toObject ? document.toObject() : document;
    const matchingChecks = checks
      .filter(check => check.documentId && String(check.documentId) === String(documentObject._id))
      .map(check => normalizeAuthorityCheck({
        ...check,
        documentType: check.documentType || documentObject.type
      }, adminId));

    if (!matchingChecks.length) return document;

    return {
      ...documentObject,
      verified: matchingChecks.some(check => check.result === 'passed'),
      expiryDate: matchingChecks.find(check => check.expiryDate)?.expiryDate || documentObject.expiryDate,
      authorityChecks: [
        ...(documentObject.authorityChecks || []),
        ...matchingChecks
      ]
    };
  });
}

const verificationQueueQuery = {
  isVerified: { $ne: true },
  $and: [
    {
      $or: [
        { userType: { $in: ['transporter', 'trailer_owner', 'rental_owner', 'driver', 'roadside_provider', 'corporate'] } },
        { roles: { $in: ['transporter', 'trailer_owner', 'rental_owner', 'driver', 'roadside_provider', 'corporate'] } }
      ]
    },
    { userType: { $nin: ['admin', 'clerk'] } },
    {
      $or: [
        { 'verification.status': { $in: ['pending', 'not_started'] } },
        { 'verification.status': { $exists: false } }
      ]
    }
  ]
};

const CUSTOMER_ROLES = ['shipper', 'transporter', 'trailer_owner', 'rental_owner', 'driver', 'roadside_provider', 'corporate'];
const PLATFORM_ROLES = ['main_admin', 'admin', 'clerk'];

function normalizeRoles(value, fallbackUserType) {
  const incoming = Array.isArray(value) ? value : (value ? [value] : []);
  const roles = [...new Set(incoming.filter(role => CUSTOMER_ROLES.includes(role)))];
  if (CUSTOMER_ROLES.includes(fallbackUserType) && !roles.includes(fallbackUserType)) {
    roles.push(fallbackUserType);
  }
  return roles;
}

function normalizePlatformRole(value, userType) {
  if (PLATFORM_ROLES.includes(value)) return value;
  if (userType === 'clerk') return 'clerk';
  if (userType === 'admin') return 'admin';
  return undefined;
}

const ASSIGNABLE_USER_TYPES = [...CUSTOMER_ROLES, 'admin', 'clerk'];
const USER_STATUSES = ['active', 'inactive', 'suspended', 'deleted'];
const PERSONAL_INFO_FIELDS = ['idNumber', 'dateOfBirth', 'address', 'city', 'province'];

// The main administrator role can only be granted, removed or edited by a main
// administrator. Until the first one exists any administrator may appoint one.
async function canManageMainAdmin(actor) {
  if (actor?.platformRole === 'main_admin') return true;
  return !(await User.exists({ platformRole: 'main_admin' }));
}

// List endpoints page through results; an uncapped ?limit=100000 loaded whole
// collections into memory.
const MAX_PAGE_SIZE = 200;
function clampLimit(value, fallback = 20) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, MAX_PAGE_SIZE);
}

function clampPage(value) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// @desc    Get admin dashboard statistics
// @route   GET /api/v1/admin/dashboard
// @access  Private/Admin
exports.getDashboardStats = async (req, res) => {
  try {
    const today = new Date();
    // Time-range selector. Variable names kept for minimal churn: startOfMonth =
    // current period start; startOfLastMonth/endOfLastMonth = preceding window.
    const range = ['today', 'week', 'month', 'year'].includes(req.query.range) ? req.query.range : 'month';
    let startOfMonth;
    let startOfLastMonth;
    if (range === 'today') {
      startOfMonth = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      startOfLastMonth = new Date(startOfMonth); startOfLastMonth.setDate(startOfLastMonth.getDate() - 1);
    } else if (range === 'week') {
      startOfMonth = new Date(today); startOfMonth.setDate(today.getDate() - 7); startOfMonth.setHours(0, 0, 0, 0);
      startOfLastMonth = new Date(startOfMonth); startOfLastMonth.setDate(startOfLastMonth.getDate() - 7);
    } else if (range === 'year') {
      startOfMonth = new Date(today.getFullYear(), 0, 1);
      startOfLastMonth = new Date(today.getFullYear() - 1, 0, 1);
    } else {
      startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
      startOfLastMonth = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    }
    const endOfLastMonth = new Date(startOfMonth.getTime() - 1);

    // User statistics shown to platform admins should represent customers and
    // subscribers on the platform, not the internal admin accounts.
    const platformUserQuery = { isPlatformStaff: { $ne: true }, userType: { $nin: ['admin', 'clerk'] } };
    const totalUsers = await User.countDocuments(platformUserQuery);
    const totalShippers = await User.countDocuments({ $or: [{ userType: 'shipper' }, { roles: 'shipper' }] });
    const totalTransporters = await User.countDocuments({ $or: [{ userType: 'transporter' }, { roles: 'transporter' }] });
    const totalTrailerOwners = await User.countDocuments({ $or: [{ userType: 'trailer_owner' }, { roles: 'trailer_owner' }] });
    const newUsersThisMonth = await User.countDocuments({
      ...platformUserQuery,
      createdAt: { $gte: startOfMonth }
    });
    const newUsersLastMonth = await User.countDocuments({
      ...platformUserQuery,
      createdAt: { $gte: startOfLastMonth, $lte: endOfLastMonth }
    });
    const userGrowth = newUsersLastMonth > 0
      ? Math.round(((newUsersThisMonth - newUsersLastMonth) / newUsersLastMonth) * 100)
      : (newUsersThisMonth > 0 ? 100 : 0);
    const pendingVerifications = await User.countDocuments(verificationQueueQuery);

    // Booking statistics
    const totalBookings = await Booking.countDocuments();
    const activeBookings = await Booking.countDocuments({
      status: { $in: ACTIVE_JOB_STATUSES }
    });
    const completedBookings = await Booking.countDocuments({ status: 'delivered' });
    const bookingsThisMonth = await Booking.countDocuments({ createdAt: { $gte: startOfMonth } });
    const bookingsLastMonth = await Booking.countDocuments({
      createdAt: { $gte: startOfLastMonth, $lte: endOfLastMonth }
    });

    // Platform-owner revenue statistics. Gross payment volume is useful, but it is not
    // the same as revenue earned by the platform.
    const revenueMatch = {
      status: 'posted',
      direction: 'credit',
      category: { $in: ['platform_fee', 'commission', 'subscription_fee'] }
    };
    const revenueAggregation = await PlatformLedger.aggregate([
      { $match: revenueMatch },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);
    const totalRevenue = revenueAggregation.length > 0 ? revenueAggregation[0].total : 0;

    const revenueThisMonth = await PlatformLedger.aggregate([
      { $match: { ...revenueMatch, postedAt: { $gte: startOfMonth } } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);

    const revenueLastMonth = await PlatformLedger.aggregate([
      { $match: { ...revenueMatch, postedAt: { $gte: startOfLastMonth, $lte: endOfLastMonth } } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);

    const grossPaymentVolume = await Payment.aggregate([
      { $match: { status: { $in: ['confirmed', 'completed'] } } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);

    // Vehicle statistics
    const totalVehicles = await Vehicle.countDocuments();
    const activeVehicles = await Vehicle.countDocuments({ isActive: true });

    // Claims statistics
    const pendingClaims = await InsuranceClaim.countDocuments({ status: 'pending' });
    const totalClaims = await InsuranceClaim.countDocuments();
    const unattendedDisputes = await InsuranceClaim.countDocuments({
      'metadata.caseType': 'platform_dispute',
      status: { $in: [...DISPUTE_STATUS_GROUPS.open, ...DISPUTE_STATUS_GROUPS.investigating] }
    });

    // Calculate growth percentages
    const bookingGrowth = bookingsLastMonth > 0
      ? Math.round(((bookingsThisMonth - bookingsLastMonth) / bookingsLastMonth) * 100)
      : 100;

    const monthlyRevenue = revenueThisMonth.length > 0 ? revenueThisMonth[0].total : 0;
    const lastMonthRevenue = revenueLastMonth.length > 0 ? revenueLastMonth[0].total : 0;
    const revenueGrowth = lastMonthRevenue > 0
      ? Math.round(((monthlyRevenue - lastMonthRevenue) / lastMonthRevenue) * 100)
      : 100;

    res.status(200).json({
      success: true,
      data: {
        users: {
          total: totalUsers,
          platformTotal: totalUsers,
          shippers: totalShippers,
          transporters: totalTransporters,
          trailerOwners: totalTrailerOwners,
          newThisMonth: newUsersThisMonth,
          growth: userGrowth,
          pendingVerifications
        },
        bookings: {
          total: totalBookings,
          active: activeBookings,
          completed: completedBookings,
          thisMonth: bookingsThisMonth,
          growth: bookingGrowth
        },
        revenue: {
          total: totalRevenue,
          thisMonth: monthlyRevenue,
          growth: revenueGrowth,
          grossPaymentVolume: grossPaymentVolume.length > 0 ? grossPaymentVolume[0].total : 0
        },
        vehicles: {
          total: totalVehicles,
          active: activeVehicles
        },
        claims: {
          total: totalClaims,
          pending: pendingClaims,
          unattendedDisputes
        }
      }
    });
  } catch (error) {
    console.error('Admin dashboard stats error:', error);
    res.status(500).json({ success: false, message: 'Error fetching dashboard statistics' });
  }
};

// @desc    Get all users with filtering
// @route   GET /api/v1/admin/users
// @access  Private/Admin
exports.getUsers = async (req, res) => {
  try {
    const { role, status, search, page: rawPage = 1, limit: rawLimit = 20, sort = '-createdAt' } = req.query;
    const page = clampPage(rawPage);
    const limit = clampLimit(rawLimit, 20);

    let query = {};
    const andFilters = [];

    if (role && role !== 'all') {
      andFilters.push({ $or: [
        { userType: role },
        { roles: role },
        { platformRole: role }
      ] });
    }

    if (status) {
      if (status === 'verified') {
        query['verification.status'] = 'verified';
      } else if (status === 'pending') {
        query['verification.status'] = 'pending';
      } else if (status === 'verification_required') {
        Object.assign(query, verificationQueueQuery);
      } else if (status === 'active') {
        query.isActive = true;
      } else if (status === 'inactive') {
        query.isActive = false;
      }
    }

    if (search) {
      andFilters.push({ $or: [
        { fullName: { $regex: escapeRegex(search), $options: 'i' } },
        { email: { $regex: escapeRegex(search), $options: 'i' } },
        { phone: { $regex: escapeRegex(search), $options: 'i' } }
      ] });
    }

    if (andFilters.length) query.$and = [...(query.$and || []), ...andFilters];

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const users = await User.find(query)
      .select('-password')
      .sort(String(sort))
      .skip(skip)
      .limit(parseInt(limit));

    const userIds = users.map(user => user._id);
    const bookingCounts = await Booking.aggregate([
      { $match: { $or: [{ shipper: { $in: userIds } }, { user: { $in: userIds } }, { transporter: { $in: userIds } }] } },
      { $project: { parties: { $setUnion: [['$shipper', '$user', '$transporter'], []] } } },
      { $unwind: '$parties' },
      { $match: { parties: { $in: userIds } } },
      { $group: { _id: '$parties', totalBookings: { $sum: 1 } } }
    ]);
    const bookingCountMap = new Map(bookingCounts.map(item => [item._id.toString(), item.totalBookings]));

    const total = await User.countDocuments(query);

    res.status(200).json({
      success: true,
      data: users.map(user => ({
        ...user.toObject(),
        totalBookings: bookingCountMap.get(user._id.toString()) || 0
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get users error:', error);
    res.status(500).json({ success: false, message: 'Error fetching users' });
  }
};

const isClerkRole = (userType, platformRole) => (
  platformRole === 'clerk' || (userType === 'clerk' && !['main_admin', 'admin'].includes(platformRole))
);

// The depot a clerk works at. Other users never have one.
async function resolveStaffDepot(depot, userType, platformRole) {
  if (!isClerkRole(userType, platformRole)) return { depot: undefined };
  if (depot === null || depot === undefined || depot === '') return { depot: undefined };
  const id = String(depot._id || depot);
  if (!mongoose.Types.ObjectId.isValid(id)) return { error: 'Choose a valid depot' };
  const Depot = require('../models/Depot');
  const found = await Depot.findById(id).select('_id isActive');
  if (!found) return { error: 'That depot does not exist' };
  if (found.isActive === false) return { error: 'That depot is closed. Choose an active depot.' };
  return { depot: found._id };
}

// @desc    Create a platform or customer user from the admin portal
// @route   POST /api/v1/admin/users
// @access  Private/Admin
exports.createUser = async (req, res) => {
  try {
    const {
      fullName,
      email,
      phone,
      password,
      userType = 'shipper',
      roles,
      platformRole,
      status = 'active',
      governmentId,
      depot
    } = req.body;

    if (!fullName || !email || !phone || !password) {
      return res.status(400).json({
        success: false,
        message: 'Full name, email, phone, and password are required'
      });
    }

    const safeUserType = ASSIGNABLE_USER_TYPES.includes(userType)
      ? userType
      : 'shipper';
    const safePlatformRole = normalizePlatformRole(platformRole, safeUserType);
    if (!USER_STATUSES.includes(status) || status === 'deleted') {
      return res.status(400).json({ success: false, message: 'Invalid account status' });
    }
    if (safePlatformRole === 'main_admin' && !(await canManageMainAdmin(req.user))) {
      return res.status(403).json({ success: false, message: 'Only a main administrator can create another main administrator' });
    }
    const depotResult = await resolveStaffDepot(depot, safeUserType, safePlatformRole);
    if (depotResult.error) return res.status(400).json({ success: false, message: depotResult.error });

    const user = await User.create({
      depot: depotResult.depot,
      fullName,
      email,
      phone,
      password,
      userType: safeUserType,
      roles: normalizeRoles(roles, safeUserType),
      platformRole: safePlatformRole,
      isPlatformStaff: Boolean(safePlatformRole || ['admin', 'clerk'].includes(safeUserType)),
      status,
      isActive: status === 'active',
      governmentId,
      // The admin chose this password for someone else: it is temporary, so the
      // new user must replace it before using anything.
      mustChangePassword: true
    });

    await recordAudit({
      actor: req.user,
      action: 'user.created',
      entityType: 'User',
      entityId: user._id,
      entityRef: user.email,
      after: {
        userType: user.userType,
        roles: user.roles,
        platformRole: user.platformRole,
        status: user.status
      },
      req
    });

    res.status(201).json({
      success: true,
      message: 'User created successfully',
      data: user
    });
  } catch (error) {
    console.error('Create user error:', error);
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'A user with this email or phone already exists'
      });
    }
    res.status(500).json({ success: false, message: error.message || 'Error creating user' });
  }
};

// @desc    Get single user by ID
// @route   GET /api/v1/admin/users/:id
// @access  Private/Admin
exports.getUserById = async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('-password');

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    // Get user's booking statistics
    const bookingStats = await Booking.aggregate([
      { $match: { $or: [{ shipper: user._id }, { transporter: user._id }] } },
      { $group: {
        _id: '$status',
        count: { $sum: 1 }
      }}
    ]);

    // Get user's rating
    const ratingStats = await Rating.aggregate([
      { $match: { ratedUser: user._id } },
      { $group: {
        _id: null,
        avgRating: { $avg: '$rating' },
        totalRatings: { $sum: 1 }
      }}
    ]);

    res.status(200).json({
      success: true,
      data: {
        user,
        bookingStats,
        rating: ratingStats.length > 0 ? ratingStats[0] : { avgRating: 0, totalRatings: 0 }
      }
    });
  } catch (error) {
    console.error('Get user by ID error:', error);
    res.status(500).json({ success: false, message: 'Error fetching user' });
  }
};

// @desc    Update user
// @route   PUT /api/v1/admin/users/:id
// @access  Private/Admin
exports.updateUser = async (req, res) => {
  try {
    const { fullName, email, phone, userType, roles, platformRole, status, verification, governmentId, depot } = req.body;

    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    if (userType && !ASSIGNABLE_USER_TYPES.includes(userType)) {
      return res.status(400).json({ success: false, message: 'Invalid user type' });
    }
    if (status && !USER_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid account status' });
    }

    const isSelf = String(user._id) === String(req.user._id || req.user.id);
    const changesAccess = Boolean(userType) || roles !== undefined || platformRole !== undefined;
    if (isSelf && (changesAccess || (status && status !== user.status))) {
      return res.status(400).json({ success: false, message: 'You cannot change your own access or account status' });
    }

    const nextUserType = userType || user.userType;
    const nextPlatformRole = (platformRole !== undefined || userType === 'admin' || userType === 'clerk')
      ? normalizePlatformRole(platformRole, nextUserType)
      : user.platformRole;
    const touchesMainAdmin = user.platformRole === 'main_admin' || nextPlatformRole === 'main_admin';
    if (touchesMainAdmin && !(await canManageMainAdmin(req.user))) {
      return res.status(403).json({ success: false, message: 'Only a main administrator can change a main administrator account' });
    }

    const before = {
      fullName: user.fullName,
      email: user.email,
      phone: user.phone,
      userType: user.userType,
      roles: [...(user.roles || [])],
      platformRole: user.platformRole,
      status: user.status
    };

    // Update fields
    if (fullName) user.fullName = fullName;
    if (email) user.email = email;
    if (phone) user.phone = phone;
    if (userType) user.userType = userType;
    if (roles !== undefined) user.roles = normalizeRoles(roles, nextUserType);
    if (platformRole !== undefined || userType === 'admin' || userType === 'clerk') {
      user.platformRole = nextPlatformRole;
      user.isPlatformStaff = Boolean(user.platformRole || ['admin', 'clerk'].includes(user.userType));
    }
    if (status) {
      user.status = status;
      user.isActive = status === 'active';
    }
    if (governmentId !== undefined) user.governmentId = String(governmentId || '').trim();
    // A clerk's depot; it is cleared when the person is no longer a clerk
    if (depot !== undefined || !isClerkRole(user.userType, user.platformRole)) {
      const depotResult = await resolveStaffDepot(depot === undefined ? user.depot : depot, user.userType, user.platformRole);
      if (depotResult.error) return res.status(400).json({ success: false, message: depotResult.error });
      user.depot = depotResult.depot;
    }
    // Only the personal details may be edited here. Verification status,
    // documents and approval go through PUT /users/:id/verify, which enforces the
    // document checks and records the decision.
    if (verification?.personalInfo && typeof verification.personalInfo === 'object') {
      PERSONAL_INFO_FIELDS.forEach(field => {
        if (verification.personalInfo[field] !== undefined) {
          user.set(`verification.personalInfo.${field}`, verification.personalInfo[field]);
        }
      });
    }

    await user.save();

    await recordAudit({
      actor: req.user,
      action: 'user.updated',
      entityType: 'User',
      entityId: user._id,
      entityRef: user.email,
      before,
      after: {
        fullName: user.fullName,
        email: user.email,
        phone: user.phone,
        userType: user.userType,
        roles: user.roles,
        platformRole: user.platformRole,
        status: user.status
      },
      req
    });

    res.status(200).json({
      success: true,
      message: 'User updated successfully',
      data: user
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ success: false, message: 'A user with this email or phone already exists' });
    }
    if (error.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        message: Object.values(error.errors || {})[0]?.message || 'Invalid user details'
      });
    }
    console.error('Update user error:', error);
    res.status(500).json({ success: false, message: 'Error updating user' });
  }
};

// @desc    Verify user account
// @route   PUT /api/v1/admin/users/:id/verify
// @access  Private/Admin
exports.verifyUser = async (req, res) => {
  try {
    const { status, notes, rejectionReason, authorityChecks = [], documentChecks = [] } = req.body;

    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const approved = ['verified', 'approved'].includes(status);
    const rejected = status === 'rejected';
    const reason = String(rejectionReason || notes || '').trim();
    if (rejected && !reason) {
      return res.status(400).json({ success: false, message: 'A reason is required to reject a verification' });
    }

    const existingVerification = user.verification?.toObject?.() || user.verification || {};
    const normalizedAuthorityChecks = normalizeAuthorityChecks(authorityChecks, req.user._id);
    const documentAuthorityChecks = normalizeAuthorityChecks(documentChecks, req.user._id);
    const updatedDocuments = mergeDocumentAuthorityChecks(
      existingVerification.documents || [],
      documentChecks,
      req.user._id
    );

    // Approval is refused while any mandatory document or licence detail is missing
    if (approved) {
      const missingDocuments = getMissingVerificationDocuments({
        userType: user.userType,
        roles: user.roles,
        verification: { ...existingVerification, documents: updatedDocuments }
      });
      if (missingDocuments.length) {
        return res.status(400).json({
          success: false,
          message: `Cannot approve: missing ${missingDocuments.join(', ')}`,
          missingDocuments
        });
      }
    }

    user.verification = {
      ...existingVerification,
      status: approved ? 'approved' : status,
      isVerified: approved,
      verifiedAt: approved ? new Date() : null,
      verifiedBy: req.user._id,
      rejectedAt: rejected ? new Date() : existingVerification.rejectedAt,
      rejectionReason: rejected ? reason : (approved ? undefined : existingVerification.rejectionReason),
      notes,
      documents: updatedDocuments,
      authorityChecks: [
        ...(existingVerification.authorityChecks || []),
        ...normalizedAuthorityChecks,
        ...documentAuthorityChecks
      ]
    };
    user.isVerified = approved;

    await user.save();

    if (user.userType === 'corporate' && approved) {
      await CorporateAccount.findOneAndUpdate(
        { $or: [{ user: user._id }, { _id: user.corporateAccount }] },
        {
          status: 'active',
          'verification.verifiedAt': new Date(),
          'verification.verifiedBy': req.user._id
        }
      );
    }

    if (approved || rejected) {
      try {
        await notificationService.notify(
          user._id,
          'system_message',
          approved ? 'Verification approved' : 'Verification not approved',
          approved
            ? 'Your documents have been verified. You can now accept jobs on Palmtrent.'
            : `Your verification was not approved: ${reason}. Update your documents and resubmit.`,
          { category: 'verification', status: approved ? 'approved' : 'rejected' }
        );
      } catch (notifyError) {
        console.error('Verification decision notification error:', notifyError);
      }
    }

    await recordAudit({
      actor: req.user,
      action: 'user.verification_updated',
      entityType: 'User',
      entityId: user._id,
      after: { verification: user.verification, isVerified: user.isVerified },
      metadata: {
        notes,
        authorityChecks: normalizedAuthorityChecks.length,
        documentChecks: documentAuthorityChecks.length
      },
      req
    });

    res.status(200).json({
      success: true,
      message: `User ${status === 'verified' ? 'verified' : 'verification updated'} successfully`,
      data: user
    });
  } catch (error) {
    console.error('Verify user error:', error);
    res.status(500).json({ success: false, message: 'Error verifying user' });
  }
};

exports.verifyCorporateAccount = async (req, res) => {
  try {
    const { status = 'active', notes, creditLimit, paymentTerms, maxBookingValue } = req.body;

    const account = await CorporateAccount.findById(req.params.id);
    if (!account) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const before = {
      status: account.status,
      creditLimit: account.creditLimit,
      paymentTerms: account.paymentTerms,
      maxBookingValue: account.settings?.maxBookingValue
    };

    account.status = status;
    if (creditLimit !== undefined) account.creditLimit = Number(creditLimit);
    if (paymentTerms) account.paymentTerms = paymentTerms;
    if (maxBookingValue !== undefined) {
      account.settings = {
        ...account.settings,
        maxBookingValue: Number(maxBookingValue)
      };
    }
    account.verification = {
      ...account.verification,
      verifiedAt: status === 'active' ? new Date() : account.verification?.verifiedAt,
      verifiedBy: status === 'active' ? req.user._id : account.verification?.verifiedBy
    };

    await account.save();

    await User.findByIdAndUpdate(account.user, {
      corporateAccount: account._id,
      isVerified: status === 'active',
      'verification.status': status === 'active' ? 'approved' : 'pending',
      'verification.isVerified': status === 'active'
    });

    await recordAudit({
      actor: req.user,
      action: 'corporate.verification_updated',
      entityType: 'CorporateAccount',
      entityId: account._id,
      entityRef: account.companyName,
      before,
      after: {
        status: account.status,
        creditLimit: account.creditLimit,
        paymentTerms: account.paymentTerms,
        maxBookingValue: account.settings?.maxBookingValue
      },
      metadata: { notes },
      req
    });

    res.json({
      success: true,
      message: 'Corporate account updated successfully',
      data: account
    });
  } catch (error) {
    console.error('Verify corporate account error:', error);
    res.status(500).json({ success: false, message: 'Error updating corporate account', error: error.message });
  }
};

exports.getVehicles = async (req, res) => {
  try {
    const { page: rawPage = 1, limit: rawLimit = 20, verificationStatus, status, search } = req.query;
    const page = clampPage(rawPage);
    const limit = clampLimit(rawLimit, 20);
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const query = {};
    if (verificationStatus) query['verification.status'] = verificationStatus;
    if (status) query.status = status;
    if (search) query.registrationNumber = { $regex: escapeRegex(search), $options: 'i' };

    const vehicles = await Vehicle.find(query)
      .populate('owner', 'fullName name email phone userType')
      .populate('make', 'name')
      .populate('model', 'name')
      .populate('vehicleType', 'name')
      .populate('verification.verifiedBy', 'fullName name email')
      .sort('-createdAt')
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Vehicle.countDocuments(query);

    res.status(200).json({
      success: true,
      // Mandatory documents/photos still missing, so reviewers see gaps before deciding
      data: vehicles.map(vehicle => ({
        ...(vehicle.toObject ? vehicle.toObject() : vehicle),
        missingDocuments: getVehicleDocumentGaps(vehicle)
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get vehicles error:', error);
    res.status(500).json({ success: false, message: 'Error fetching vehicles' });
  }
};

exports.verifyVehicle = async (req, res) => {
  try {
    const { status = 'approved', notes, rejectionReason, authorityChecks = [] } = req.body;
    const vehicle = await Vehicle.findById(req.params.id);

    if (!vehicle) {
      return res.status(404).json({ success: false, message: 'Vehicle not found' });
    }

    const rejected = status === 'rejected';
    const reason = String(rejectionReason || notes || '').trim();
    if (rejected && !reason) {
      return res.status(400).json({ success: false, message: 'A reason is required to reject a vehicle' });
    }
    // Approval is refused while a mandatory document or photo is missing or expired
    if (status === 'approved') {
      const missingDocuments = getVehicleDocumentGaps(vehicle);
      if (missingDocuments.length) {
        return res.status(400).json({
          success: false,
          message: `Cannot approve: missing ${missingDocuments.join(', ')}`,
          missingDocuments
        });
      }
    }

    const normalizedAuthorityChecks = normalizeAuthorityChecks(authorityChecks, req.user._id);
    const existingVerification = vehicle.verification?.toObject?.() || vehicle.verification || {};
    const before = { verification: vehicle.verification, status: vehicle.status };
    vehicle.verification = {
      ...existingVerification,
      status,
      notes,
      verifiedAt: status === 'approved' ? new Date() : existingVerification.verifiedAt,
      verifiedBy: status === 'approved' ? req.user._id : existingVerification.verifiedBy,
      rejectedAt: rejected ? new Date() : existingVerification.rejectedAt,
      rejectionReason: rejected ? reason : (status === 'approved' ? undefined : existingVerification.rejectionReason),
      authorityChecks: [
        ...(existingVerification.authorityChecks || []),
        ...normalizedAuthorityChecks
      ]
    };
    await vehicle.save();

    if (status === 'approved' || rejected) {
      try {
        await notificationService.notify(
          vehicle.owner,
          'system_message',
          status === 'approved' ? 'Vehicle approved' : 'Vehicle not approved',
          status === 'approved'
            ? `${vehicle.registrationNumber} is verified and can now be assigned to jobs.`
            : `${vehicle.registrationNumber} was not approved: ${reason}. Update its documents or photos and it will be reviewed again.`,
          { category: 'vehicle_verification', status, vehicleId: vehicle._id.toString() }
        );
      } catch (notifyError) {
        console.error('Vehicle decision notification error:', notifyError);
      }
    }

    await recordAudit({
      actor: req.user,
      action: 'vehicle.verification_updated',
      entityType: 'Vehicle',
      entityId: vehicle._id,
      entityRef: vehicle.registrationNumber,
      before,
      after: { verification: vehicle.verification, status: vehicle.status },
      metadata: {
        notes,
        authorityChecks: normalizedAuthorityChecks.length
      },
      req
    });

    res.json({
      success: true,
      message: 'Vehicle verification updated successfully',
      data: vehicle
    });
  } catch (error) {
    console.error('Verify vehicle error:', error);
    res.status(500).json({ success: false, message: 'Error verifying vehicle', error: error.message });
  }
};

exports.getAuditLogs = async (req, res) => {
  try {
    const { entityType, entityId, action, page: rawPage = 1, limit: rawLimit = 50 } = req.query;
    const page = clampPage(rawPage);
    const limit = clampLimit(rawLimit, 50);
    const query = {};
    if (entityType) query.entityType = entityType;
    if (entityId) query.entityId = entityId;
    if (action) query.action = action;

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const logs = await AuditLog.find(query)
      .populate('actor', 'fullName email phone userType')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));
    const total = await AuditLog.countDocuments(query);

    res.json({
      success: true,
      count: logs.length,
      data: logs,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get audit logs error:', error);
    res.status(500).json({ success: false, message: 'Error fetching audit logs', error: error.message });
  }
};

// @desc    Get all bookings for admin
// @route   GET /api/v1/admin/bookings
// @access  Private/Admin
// A job is "active" once a transporter has it and until it is delivered. The
// old list (pending/accepted/in_transit/picked_up) missed most of the statuses
// a booking actually passes through, and "accepted" is not one of them.
const ACTIVE_JOB_STATUSES = [
  'matched', 'transporter_assigned', 'confirmed', 'en_route_pickup', 'pickup_started',
  'picked_up', 'in_progress', 'in_transit', 'arrived_delivery'
];
exports.ACTIVE_JOB_STATUSES = ACTIVE_JOB_STATUSES;

// ?status= takes one status, several separated by commas, or "active".
const bookingStatusFilter = (status) => {
  const wanted = String(status || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .flatMap(item => (item === 'active' ? ACTIVE_JOB_STATUSES : [item]));
  const unique = [...new Set(wanted)];
  if (!unique.length) return null;
  return unique.length === 1 ? unique[0] : { $in: unique };
};

exports.getBookings = async (req, res) => {
  try {
    const { status, search, startDate, endDate, userId, page: rawPage = 1, limit: rawLimit = 20, sort = '-createdAt' } = req.query;
    const page = clampPage(rawPage);
    const limit = clampLimit(rawLimit, 20);

    let query = {};

    if (status && status !== 'all') {
      const statusFilter = bookingStatusFilter(status);
      if (statusFilter) query.status = statusFilter;
    }

    const andConditions = [];

    if (userId) {
      andConditions.push({ $or: [
        { shipper: userId },
        { user: userId },
        { transporter: userId }
      ] });
    }

    if (startDate && endDate) {
      query.createdAt = {
        $gte: new Date(startDate),
        $lte: new Date(endDate)
      };
    }

    if (search) {
      andConditions.push({ $or: [
        { bookingId: { $regex: escapeRegex(search), $options: 'i' } },
        { bookingReference: { $regex: escapeRegex(search), $options: 'i' } },
        { 'pickup.address': { $regex: escapeRegex(search), $options: 'i' } },
        { 'delivery.address': { $regex: escapeRegex(search), $options: 'i' } }
      ] });
    }

    if (andConditions.length) {
      query.$and = andConditions;
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const bookings = await Booking.find(query)
      .populate('shipper', 'fullName name email phone')
      .populate('transporter', 'fullName name email phone')
      .sort(String(sort))
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Booking.countDocuments(query);

    res.status(200).json({
      success: true,
      data: bookings,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get admin bookings error:', error);
    res.status(500).json({ success: false, message: 'Error fetching bookings' });
  }
};

// Platform disputes are InsuranceClaim records (metadata.caseType
// 'platform_dispute') filed through /claims. The Disputes desk groups claim
// statuses into open / investigating / resolved / closed.
const DISPUTE_STATUS_GROUPS = {
  open: ['submitted'],
  investigating: ['under_review', 'additional_info_required'],
  resolved: ['approved', 'partially_approved', 'rejected', 'paid'],
  closed: ['closed', 'withdrawn']
};

function getDisputeDeskStatus(claimStatus) {
  return Object.keys(DISPUTE_STATUS_GROUPS)
    .find(group => DISPUTE_STATUS_GROUPS[group].includes(claimStatus)) || 'open';
}

function serializeDispute(claim) {
  const booking = claim.booking && claim.booking._id ? claim.booking : null;
  const deskStatus = getDisputeDeskStatus(claim.status);
  const overdue = deskStatus === 'open' && claim.sla?.acknowledgementDue && new Date(claim.sla.acknowledgementDue) < new Date();
  const escrowResolution = claim.metadata?.escrowResolution;

  return {
    _id: claim._id,
    claimReference: claim.claimReference,
    bookingId: booking?._id || claim.booking,
    bookingReference: booking?.bookingReference,
    bookingStatus: booking?.status,
    complainant: {
      user: claim.claimant?.user,
      name: claim.claimant?.name,
      role: claim.claimant?.role
    },
    respondent: {
      user: claim.respondent?.user,
      name: claim.respondent?.name,
      role: claim.respondent?.role
    },
    category: claim.metadata?.category || claim.incident?.type,
    status: deskStatus,
    claimStatus: claim.status,
    priority: overdue ? 'high' : 'medium',
    amount: Number(claim.cargo?.claimedValue || 0),
    description: claim.incident?.description || '',
    desiredOutcome: claim.metadata?.desiredOutcome,
    resolution: escrowResolution?.resolution || claim.rejection?.reason,
    resolvedInFavorOf: escrowResolution?.resolvedInFavorOf,
    escrowStatus: escrowResolution?.status || claim.metadata?.escrowHold?.status,
    documents: claim.documents || [],
    createdAt: claim.createdAt
  };
}

// @desc    Get all disputes
// @route   GET /api/v1/admin/disputes
// @access  Private/Admin
exports.getDisputes = async (req, res) => {
  try {
    const { status, page: rawPage = 1, limit: rawLimit = 20 } = req.query;
    const page = clampPage(rawPage);
    const limit = clampLimit(rawLimit, 20);

    const query = { 'metadata.caseType': 'platform_dispute' };

    if (status && status !== 'all') {
      query.status = { $in: DISPUTE_STATUS_GROUPS[status] || [status] };
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const claims = await InsuranceClaim.find(query)
      .populate('booking', 'bookingReference status')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await InsuranceClaim.countDocuments(query);

    res.status(200).json({
      success: true,
      data: claims.map(serializeDispute),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get disputes error:', error);
    res.status(500).json({ success: false, message: 'Error fetching disputes' });
  }
};

// @desc    Resolve dispute
// @route   POST /api/v1/admin/disputes/:id/resolve
// @access  Private/Admin
// Body: { resolution, outcome: favor_complainant | favor_respondent | partial,
//         splitPercentage (shipper refund %, partial only), notes }
exports.resolveDispute = async (req, res) => {
  try {
    const { outcome, splitPercentage, notes } = req.body;
    const resolution = String(req.body.resolution || '').trim();

    const claim = await InsuranceClaim.findOne({
      _id: req.params.id,
      'metadata.caseType': 'platform_dispute'
    });

    if (!claim) {
      return res.status(404).json({ success: false, message: 'Dispute not found' });
    }

    if (['resolved', 'closed'].includes(getDisputeDeskStatus(claim.status))) {
      return res.status(400).json({ success: false, message: 'This dispute has already been resolved' });
    }

    if (!resolution) {
      return res.status(400).json({ success: false, message: 'Resolution details are required' });
    }

    const claimantRole = claim.claimant?.role;
    const respondentRole = claim.respondent?.role || (claimantRole === 'shipper' ? 'transporter' : 'shipper');
    const decisions = {
      favor_complainant: { status: 'approved', resolvedInFavorOf: claimantRole },
      favor_respondent: { status: 'rejected', resolvedInFavorOf: respondentRole },
      partial: { status: 'partially_approved', resolvedInFavorOf: 'split' }
    };
    const decision = decisions[outcome];

    if (!decision) {
      return res.status(400).json({
        success: false,
        message: 'outcome must be favor_complainant, favor_respondent or partial'
      });
    }

    await applyClaimStatusUpdate(claim, {
      status: decision.status,
      notes: notes || resolution,
      rejection: decision.status === 'rejected' ? { reason: resolution } : undefined,
      escrowResolution: {
        resolution,
        resolvedInFavorOf: decision.resolvedInFavorOf,
        splitPercentage
      }
    }, req, { escrowOptional: true, auditAction: 'dispute.resolved' });

    res.status(200).json({
      success: true,
      message: 'Dispute resolved successfully',
      data: serializeDispute(claim)
    });
  } catch (error) {
    console.error('Resolve dispute error:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : 'Error resolving dispute'
    });
  }
};

// @desc    Get all payments
// @route   GET /api/v1/admin/payments
// @access  Private/Admin
exports.getPayments = async (req, res) => {
  try {
    const { status, method, startDate, endDate, page: rawPage = 1, limit: rawLimit = 20 } = req.query;
    const page = clampPage(rawPage);
    const limit = clampLimit(rawLimit, 20);

    let query = {};

    if (status && status !== 'all') {
      query.status = status;
    }

    if (method && method !== 'all') {
      query.paymentMethod = method;
    }

    if (startDate && endDate) {
      query.createdAt = {
        $gte: new Date(startDate),
        $lte: new Date(endDate)
      };
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const payments = await Payment.find(query)
      .populate('user', 'name fullName email phone')
      .populate('booking', 'bookingId bookingReference status paymentStatus payment route shipper user')
      .populate('rental', 'rentalReference status')
      .sort('-createdAt')
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Payment.countDocuments(query);

    // Calculate totals
    const totals = await Payment.aggregate([
      { $match: query },
      { $group: {
        _id: '$status',
        total: { $sum: '$amount' },
        count: { $sum: 1 }
      }}
    ]);

    res.status(200).json({
      success: true,
      data: payments,
      totals,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get admin payments error:', error);
    res.status(500).json({ success: false, message: 'Error fetching payments' });
  }
};

exports.confirmPayment = async (req, res) => {
  try {
    const payment = await Payment.findById(req.params.id);
    if (!payment) return res.status(404).json({ success: false, message: 'Payment not found' });

    const confirmed = payment.rental
      ? await rentalPaymentService.confirmRentalPayment(payment.paymentReference, {
        confirmedBy: req.user._id,
        source: 'admin_portal',
        note: req.body.note
      })
      : await paymentService.confirmPayment(payment.paymentReference, {
        confirmedBy: req.user._id,
        source: 'admin_portal',
        note: req.body.note
      });

    await recordAudit({
      actor: req.user,
      action: 'payment.admin_confirmed',
      entityType: 'Payment',
      entityId: payment._id,
      entityRef: payment.paymentReference,
      req
    });

    res.json({ success: true, data: confirmed, message: 'Payment confirmed' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to confirm payment', error: error.message });
  }
};

// @desc    Get fleet rentals for admin operations
// @route   GET /api/v1/admin/rentals
// @access  Private/Admin
exports.getRentals = async (req, res) => {
  try {
    const { status, itemType, page: rawPage = 1, limit: rawLimit = 20 } = req.query;
    const page = clampPage(rawPage);
    const limit = clampLimit(rawLimit, 20);
    const query = {};

    if (status && status !== 'all') query.status = status;
    if (itemType && itemType !== 'all') query.itemType = itemType;

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const rentals = await Rental.find(query)
      .populate('owner', 'fullName email phone')
      .populate('renter', 'fullName email phone')
      .populate('trailer', 'registrationNumber assetName assetType')
      .populate({
        path: 'vehicle',
        select: 'registrationNumber make model vehicleType',
        populate: [
          { path: 'make', select: 'name' },
          { path: 'model', select: 'name' },
          { path: 'vehicleType', select: 'name category' }
        ]
      })
      .populate('operation.assignedDriver', 'fullName phone licenseNumber licenseClass')
      .populate('linkedShipment.booking', 'bookingReference status')
      .sort('-createdAt')
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Rental.countDocuments(query);
    const totals = await Rental.aggregate([
      { $match: query },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          value: { $sum: '$pricing.total' },
          ownerEarnings: { $sum: '$settlement.ownerEarnings' }
        }
      }
    ]);

    res.status(200).json({
      success: true,
      data: rentals,
      totals,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get admin rentals error:', error);
    res.status(500).json({ success: false, message: 'Error fetching rentals' });
  }
};

exports.confirmRentalPayment = async (req, res) => {
  try {
    const rental = await Rental.findById(req.params.id);
    if (!rental) return res.status(404).json({ success: false, message: 'Rental not found' });

    const result = await rentalOperationsService.confirmRentalPayment(rental._id, req.body, req.user._id);

    await recordAudit({
      actor: req.user,
      action: 'rental.payment_confirmed',
      entityType: 'Rental',
      entityId: rental._id,
      entityRef: rental.rentalReference,
      req
    });

    res.json({ success: true, data: await rentalOperationsService.populateAdminRental(result), message: 'Rental payment confirmed' });
  } catch (error) {
    console.error('Confirm rental payment error:', error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to confirm rental payment' });
  }
};

exports.cancelRental = async (req, res) => {
  try {
    const rental = await Rental.findById(req.params.id);
    if (!rental) return res.status(404).json({ success: false, message: 'Rental not found' });
    const cancelled = await rentalOperationsService.cancelRental(rental._id, req.body, req.user._id);

    await recordAudit({
      actor: req.user,
      action: 'rental.cancelled',
      entityType: 'Rental',
      entityId: rental._id,
      entityRef: rental.rentalReference,
      req
    });

    res.json({ success: true, data: await rentalOperationsService.populateAdminRental(cancelled), message: 'Rental cancelled' });
  } catch (error) {
    console.error('Cancel rental error:', error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to cancel rental' });
  }
};

exports.extendRental = async (req, res) => {
  try {
    const rental = await Rental.findById(req.params.id);
    if (!rental) return res.status(404).json({ success: false, message: 'Rental not found' });
    const extended = await rentalOperationsService.extendRental(rental._id, req.body, req.user._id);

    await recordAudit({
      actor: req.user,
      action: 'rental.extended',
      entityType: 'Rental',
      entityId: rental._id,
      entityRef: rental.rentalReference,
      req
    });

    res.json({ success: true, data: await rentalOperationsService.populateAdminRental(extended), message: 'Rental extended' });
  } catch (error) {
    console.error('Extend rental error:', error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to extend rental' });
  }
};

exports.markRentalDisputed = async (req, res) => {
  try {
    const rental = await Rental.findById(req.params.id);
    if (!rental) return res.status(404).json({ success: false, message: 'Rental not found' });
    const disputed = await rentalOperationsService.markRentalDisputed(rental._id, req.body, req.user._id);

    await recordAudit({
      actor: req.user,
      action: 'rental.disputed',
      entityType: 'Rental',
      entityId: rental._id,
      entityRef: rental.rentalReference,
      req
    });

    res.json({ success: true, data: await rentalOperationsService.populateAdminRental(disputed), message: 'Rental marked disputed' });
  } catch (error) {
    console.error('Mark rental disputed error:', error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to mark rental disputed' });
  }
};

exports.settleRental = async (req, res) => {
  try {
    const rental = await Rental.findById(req.params.id);
    if (!rental) return res.status(404).json({ success: false, message: 'Rental not found' });
    const settled = await rentalOperationsService.settleRental(rental._id);
    await recordAudit({
      actor: req.user,
      action: 'rental.settled',
      entityType: 'Rental',
      entityId: rental._id,
      entityRef: rental.rentalReference,
      req
    });

    res.json({ success: true, data: await rentalOperationsService.populateAdminRental(settled), message: 'Rental settlement updated' });
  } catch (error) {
    console.error('Settle rental error:', error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to settle rental' });
  }
};

exports.getRatings = async (req, res) => {
  try {
    const { page: rawPage = 1, limit: rawLimit = 20 } = req.query;
    const page = clampPage(rawPage);
    const limit = clampLimit(rawLimit, 20);
    const skip = (parseInt(page) - 1) * parseInt(limit);
    const ratings = await Rating.find({})
      .populate('booking', 'bookingReference bookingId')
      .populate('rater.user', 'fullName email userType')
      .populate('ratee.user', 'fullName email userType')
      .sort('-createdAt')
      .skip(skip)
      .limit(parseInt(limit));
    const total = await Rating.countDocuments({});

    res.json({
      success: true,
      data: ratings,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get admin ratings error:', error);
    res.status(500).json({ success: false, message: 'Error fetching ratings' });
  }
};

// @desc    Get reports
// @route   GET /api/v1/admin/reports/:type
// @access  Private/Admin
exports.getReports = async (req, res) => {
  try {
    const { type } = req.params;
    const { startDate, endDate, groupBy = 'day' } = req.query;

    const dateFilter = {};
    if (startDate && endDate) {
      dateFilter.createdAt = {
        $gte: new Date(startDate),
        $lte: new Date(endDate)
      };
    }

    let report;

    switch (type) {
      case 'bookings':
        report = await Booking.aggregate([
          { $match: dateFilter },
          { $group: {
            _id: {
              $dateToString: { format: groupBy === 'month' ? '%Y-%m' : '%Y-%m-%d', date: '$createdAt' }
            },
            count: { $sum: 1 },
            completed: { $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, 1, 0] } },
            cancelled: { $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] } }
          }},
          { $sort: { _id: 1 } }
        ]);
        break;

      case 'revenue':
        const ledgerDateFilter = dateFilter.createdAt ? { postedAt: dateFilter.createdAt } : {};
        report = await PlatformLedger.aggregate([
          {
            $match: {
              ...ledgerDateFilter,
              status: 'posted',
              direction: 'credit',
              category: { $in: ['platform_fee', 'commission', 'subscription_fee'] }
            }
          },
          { $group: {
            _id: {
              $dateToString: { format: groupBy === 'month' ? '%Y-%m' : '%Y-%m-%d', date: '$postedAt' }
            },
            total: { $sum: '$amount' },
            count: { $sum: 1 },
            avgTransaction: { $avg: '$amount' }
          }},
          { $sort: { _id: 1 } }
        ]);
        break;

      case 'users':
        report = await User.aggregate([
          { $match: dateFilter },
          { $group: {
            _id: {
              date: { $dateToString: { format: groupBy === 'month' ? '%Y-%m' : '%Y-%m-%d', date: '$createdAt' } },
              userType: '$userType'
            },
            count: { $sum: 1 }
          }},
          { $sort: { '_id.date': 1 } }
        ]);
        break;

      case 'routes':
        report = await Booking.aggregate([
          { $match: dateFilter },
          { $group: {
            _id: {
              from: '$pickup.city',
              to: '$delivery.city'
            },
            count: { $sum: 1 },
            totalRevenue: { $sum: '$pricing.total' }
          }},
          { $sort: { count: -1 } },
          { $limit: 20 }
        ]);
        break;

      default:
        return res.status(400).json({ success: false, message: 'Invalid report type' });
    }

    res.status(200).json({
      success: true,
      data: report
    });
  } catch (error) {
    console.error('Get reports error:', error);
    res.status(500).json({ success: false, message: 'Error generating report' });
  }
};

// @desc    Get integration settings
// @route   GET /api/v1/admin/integrations
// @access  Private/Admin
exports.getIntegrationSettings = async (req, res) => {
  try {
    const integrations = await listIntegrationSettings();
    res.status(200).json({ success: true, data: integrations });
  } catch (error) {
    console.error('Get integration settings error:', error);
    res.status(500).json({ success: false, message: 'Error fetching integration settings' });
  }
};

exports.getPreferences = async (req, res) => {
  try {
    const preferences = await AdminPreference.findOneAndUpdate(
      { user: req.user._id },
      { $setOnInsert: { user: req.user._id } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    res.json({ success: true, data: preferences });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error loading admin preferences', error: error.message });
  }
};

exports.updatePreferences = async (req, res) => {
  try {
    const platform = req.body.platformSettings || {};
    const notifications = req.body.notifications || {};

    const update = {
      platformSettings: {
        platformCommissionRate: Number(platform.platformCommissionRate ?? 15),
        minimumBookingAmount: Number(platform.minimumBookingAmount ?? 50),
        autoCancelTimeoutHours: Number(platform.autoCancelTimeoutHours ?? 24)
      },
      notifications: {
        email: notifications.email !== false,
        smsAlerts: notifications.smsAlerts === true
      }
    };

    if (update.platformSettings.platformCommissionRate < 0 || update.platformSettings.platformCommissionRate > 100) {
      return res.status(400).json({ success: false, message: 'Platform commission must be between 0 and 100' });
    }
    if (update.platformSettings.minimumBookingAmount < 0) {
      return res.status(400).json({ success: false, message: 'Minimum booking amount cannot be negative' });
    }
    if (update.platformSettings.autoCancelTimeoutHours < 1) {
      return res.status(400).json({ success: false, message: 'Auto-cancel timeout must be at least 1 hour' });
    }

    const preferences = await AdminPreference.findOneAndUpdate(
      { user: req.user._id },
      { $set: update, $setOnInsert: { user: req.user._id } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    await recordAudit({
      actor: req.user,
      action: 'admin.preferences_updated',
      entityType: 'AdminPreference',
      entityId: preferences._id,
      after: update,
      req
    });

    res.json({ success: true, message: 'Admin preferences saved', data: preferences });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error saving admin preferences', error: error.message });
  }
};

// @desc    Update integration setting
// @route   PUT /api/v1/admin/integrations/:provider
// @access  Private/Admin
exports.updateIntegrationSetting = async (req, res) => {
  try {
    const updated = await updateIntegrationSetting(req.params.provider, req.body, req.user?._id);

    await recordAudit({
      actor: req.user,
      action: 'integration_setting_updated',
      entityType: 'IntegrationSetting',
      entityId: updated.id,
      entityRef: updated.provider,
      after: {
        provider: updated.provider,
        enabled: updated.enabled,
        status: updated.status,
        configuredFields: updated.configuredFields
      },
      req
    });

    res.status(200).json({ success: true, data: updated });
  } catch (error) {
    console.error('Update integration setting error:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : 'Error updating integration setting'
    });
  }
};

// @desc    Validate integration setting requirements
// @route   POST /api/v1/admin/integrations/:provider/test
// @access  Private/Admin
exports.testIntegrationSetting = async (req, res) => {
  try {
    const result = await testIntegrationSetting(req.params.provider);

    await recordAudit({
      actor: req.user,
      action: 'integration_setting_tested',
      entityType: 'IntegrationSetting',
      entityRef: req.params.provider,
      metadata: result,
      req
    });

    res.status(result.passed ? 200 : 400).json({ success: result.passed, data: result, message: result.message });
  } catch (error) {
    console.error('Test integration setting error:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : 'Error testing integration setting'
    });
  }
};

// @desc    Get pending verifications
// @route   GET /api/v1/admin/verifications
// @access  Private/Admin
exports.getPendingVerifications = async (req, res) => {
  try {
    const { page: rawPage = 1, limit: rawLimit = 20 } = req.query;
    const page = clampPage(rawPage);
    const limit = clampLimit(rawLimit, 20);
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const users = await User.find(verificationQueueQuery)
      .select('-password')
      .sort('-createdAt')
      .skip(skip)
      .limit(parseInt(limit));

    const total = await User.countDocuments(verificationQueueQuery);

    res.status(200).json({
      success: true,
      data: users.map(user => ({
        ...(user.toObject ? user.toObject() : user),
        missingDocuments: getMissingVerificationDocuments(user)
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Get pending verifications error:', error);
    res.status(500).json({ success: false, message: 'Error fetching pending verifications' });
  }
};
