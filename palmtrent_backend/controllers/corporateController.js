// controllers/corporateController.js
const User = require('../models/User');
const Booking = require('../models/Booking');
const CorporateAccount = require('../models/CorporateAccount');
const CorporateReportSchedule = require('../models/CorporateReportSchedule');
const Invoice = require('../models/Invoice');
const crypto = require('crypto');
const { recordAudit } = require('../services/auditService');
const { finalizeUploadedFile } = require('../services/uploadFinalizationService');

const corporateInvoiceService = require('../services/corporateInvoiceService');
const { isPlatformAdministrator } = require('../utils/platformAccess');

const isPalmtrentAdmin = (user) => isPlatformAdministrator(user);

// Invoice JSON plus what would settle it today (early-payment discount applied).
const withAmountDue = (invoice) => {
  const plain = typeof invoice.toObject === 'function' ? invoice.toObject() : { ...invoice };
  return { ...plain, ...corporateInvoiceService.getAmountDue(invoice) };
};

const getCorporateAccountForUser = async (userId) => {
  return CorporateAccount.findOne({
    $or: [
      { user: userId },
      { 'settings.allowedUsers.user': userId }
    ]
  });
};

const CORPORATE_PERMISSIONS = ['create_bookings', 'view_all_bookings', 'manage_team', 'view_reports'];
const ROLE_PERMISSION_DEFAULTS = {
  admin: CORPORATE_PERMISSIONS,
  manager: ['create_bookings', 'view_all_bookings', 'view_reports'],
  viewer: ['view_all_bookings']
};

// The caller's own standing in the account: the account owner is always an
// admin; Palmtrent admins act with full rights.
function getRequesterCorporateRole(req, corporateAccount) {
  if (isPalmtrentAdmin(req.user)) return 'admin';
  const requesterId = String(req.user._id || req.user.id);
  if (String(corporateAccount.user) === requesterId) return 'admin';
  const member = corporateAccount.settings?.allowedUsers?.find(item => String(item.user) === requesterId);
  return member?.role || null;
}

// Only corporate admins may hand out the admin role or the manage_team
// permission, so a manager trusted with the team cannot promote themselves.
function grantsAdminRights(role, permissions) {
  return role === 'admin' || (Array.isArray(permissions) && permissions.includes('manage_team'));
}

function normalizeCorporateRole(role) {
  return ['admin', 'manager', 'viewer'].includes(role) ? role : 'manager';
}

function normalizeCorporatePermissions(role, permissions) {
  if (!Array.isArray(permissions)) return ROLE_PERMISSION_DEFAULTS[role] || ROLE_PERMISSION_DEFAULTS.manager;
  const allowed = permissions.filter(permission => CORPORATE_PERMISSIONS.includes(permission));
  return [...new Set(allowed)];
}

const getNextReportRun = (frequency) => {
  const next = new Date();
  if (frequency === 'weekly') {
    next.setDate(next.getDate() + 7);
  } else {
    next.setMonth(next.getMonth() + 1);
  }
  next.setHours(8, 0, 0, 0);
  return next;
};

// Register corporate account
exports.registerCorporateAccount = async (req, res) => {
  try {
    const userId = req.user._id;
    const existing = await CorporateAccount.findOne({ user: userId });
    if (existing) {
      return res.status(400).json({ success: false, message: 'Corporate account already exists' });
    }

    const {
      companyName,
      registrationNumber,
      taxNumber,
      taxId,
      industry,
      companySize,
      numberOfEmployees,
      address,
      billingAddress,
      contactPerson,
      billing,
      plan,
      paymentTerms,
      creditLimit
    } = req.body;

    if (!companyName || !registrationNumber) {
      return res.status(400).json({ success: false, message: 'Company name and registration number required' });
    }

    const corporateAccount = await CorporateAccount.create({
      user: userId,
      companyName,
      registrationNumber,
      taxId: taxId || taxNumber,
      industry,
      numberOfEmployees: numberOfEmployees || companySize,
      billingAddress: billingAddress || address,
      contactPerson: contactPerson || { name: req.user.fullName, email: req.user.email, phone: req.user.phone },
      paymentTerms: paymentTerms || billing?.paymentTerms || 'net_15',
      plan: plan || billing?.plan || 'standard',
      creditLimit: Number(creditLimit || 0),
      settings: {
        allowedUsers: [{ user: userId, role: 'admin' }]
      },
      status: 'pending'
    });

    await User.findByIdAndUpdate(userId, {
      userType: 'corporate',
      companyName,
      corporateAccount: corporateAccount._id
    });

    res.status(201).json({ success: true, data: corporateAccount, message: 'Corporate account created' });
  } catch (error) {
    console.error('Register corporate error:', error);
    res.status(500).json({ success: false, message: 'Failed to register corporate account' });
  }
};

// Upload corporate documents
exports.uploadDocument = async (req, res) => {
  try {
    const { documentType } = req.body;
    const corporateAccount = await getCorporateAccountForUser(req.user._id);

    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No document uploaded' });
    }

    const finalized = await finalizeUploadedFile(req.file, 'corporate');
    const documentUrl = finalized.url;

    corporateAccount.verification.documents.push({
      type: documentUrl,
      documentType,
      uploadedAt: new Date(),
      verified: false,
      storageKey: finalized.key,
      storageProvider: finalized.provider,
      originalName: finalized.originalName
    });

    if (corporateAccount.status === 'pending') {
      corporateAccount.status = 'pending';
    }
    await corporateAccount.save();

    res.status(200).json({ success: true, data: { url: documentUrl }, message: 'Document uploaded' });
  } catch (error) {
    console.error('Upload document error:', error);
    res.status(500).json({ success: false, message: 'Failed to upload document' });
  }
};

// Get corporate profile
exports.getProfile = async (req, res) => {
  try {
    const corporateAccount = await getCorporateAccountForUser(req.user.id)
      .populate('user', 'fullName email phone');

    if (!corporateAccount) {
      return res.status(404).json({
        success: false,
        message: 'Corporate account not found'
      });
    }

    res.status(200).json({
      success: true,
      data: corporateAccount
    });
  } catch (error) {
    console.error('Error fetching corporate profile:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching profile',
      error: error.message
    });
  }
};

// Update corporate profile
exports.updateProfile = async (req, res) => {
  try {
    // Company details only. Credit, terms, status, invoicing, verification, team
    // and API access are set by Palmtrent or through their own endpoints.
    const PROFILE_FIELDS = [
      'companyName', 'registrationNumber', 'taxId', 'companyType', 'industry',
      'yearEstablished', 'numberOfEmployees', 'billingAddress', 'contactPerson',
      'billingContact', 'preferredPaymentMethod'
    ];
    const updates = {};
    PROFILE_FIELDS.forEach(field => {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    });
    if (req.body.settings?.autoApproveBookings !== undefined) {
      updates['settings.autoApproveBookings'] = Boolean(req.body.settings.autoApproveBookings);
    }

    const corporateAccount = await CorporateAccount.findOneAndUpdate(
      {
        $or: [
          { user: req.user.id },
          { 'settings.allowedUsers.user': req.user.id, 'settings.allowedUsers.role': { $in: ['admin', 'manager'] } }
        ]
      },
      updates,
      { new: true, runValidators: true }
    );

    if (!corporateAccount) {
      return res.status(404).json({
        success: false,
        message: 'Corporate account not found'
      });
    }

    res.status(200).json({
      success: true,
      message: 'Profile updated successfully',
      data: corporateAccount
    });
  } catch (error) {
    console.error('Error updating corporate profile:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating profile',
      error: error.message
    });
  }
};

// Get invoices
exports.getInvoices = async (req, res) => {
  try {
    const { startDate, endDate, status } = req.query;

    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const query = { corporateAccount: corporateAccount._id };

    if (startDate && endDate) {
      query['billingPeriod.start'] = { $gte: new Date(startDate) };
      query['billingPeriod.end'] = { $lte: new Date(endDate) };
    }
    if (status) query.status = status;

    const invoices = (await Invoice.find(query)
      .sort({ createdAt: -1 }))
      .map(withAmountDue);

    // Credit used by delivered/active bookings not yet on an invoice, what is
    // owed on issued invoices, and the remaining credit line.
    const now = new Date();
    const unpaid = invoices.filter(invoice => ['draft', 'sent', 'overdue'].includes(invoice.status));
    const invoicedCredit = unpaid.reduce((sum, invoice) => sum + Number(invoice.creditAmount || 0), 0);
    const pendingPayments = unpaid
      .filter(invoice => invoice.status !== 'draft')
      .reduce((sum, invoice) => sum + Number(invoice.amountDue || 0), 0);
    const balance = Number(corporateAccount.currentBalance || 0);

    res.status(200).json({
      success: true,
      count: invoices.length,
      data: {
        invoices,
        billing: {
          currentCharges: Math.max(0, Math.round((balance - invoicedCredit) * 100) / 100),
          pendingPayments: Math.round(pendingPayments * 100) / 100,
          creditBalance: Math.max(0, Math.round((Number(corporateAccount.creditLimit || 0) - balance) * 100) / 100),
          nextBillingDate: new Date(now.getFullYear(), now.getMonth() + 1, 1)
        },
        billingHold: corporateAccount.billingHold?.active
          ? { active: true, reason: corporateAccount.billingHold.reason, since: corporateAccount.billingHold.since }
          : { active: false }
      },
      invoices
    });
  } catch (error) {
    console.error('Error fetching invoices:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching invoices',
      error: error.message
    });
  }
};

// Get analytics
exports.getAnalytics = async (req, res) => {
  try {
    const { period = 'month' } = req.query;
    
    // Calculate date range
    const endDate = new Date();
    let startDate = new Date();
    
    switch (period) {
      case 'week':
        startDate.setDate(startDate.getDate() - 7);
        break;
      case 'month':
        startDate.setMonth(startDate.getMonth() - 1);
        break;
      case 'quarter':
        startDate.setMonth(startDate.getMonth() - 3);
        break;
      case 'year':
        startDate.setFullYear(startDate.getFullYear() - 1);
        break;
    }

    // Get bookings in date range
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const bookings = await Booking.find({
      $or: [
        { corporateAccount: corporateAccount._id },
        { shipper: req.user.id }
      ],
      createdAt: { $gte: startDate, $lte: endDate }
    });

    // Calculate metrics
    const totalBookings = bookings.length;
    const completedBookings = bookings.filter(b => b.status === 'completed').length;
    const totalSpend = bookings.reduce((sum, b) => sum + (b.pricing?.totals?.total || b.pricing?.total || b.totalAmount || 0), 0);
    const avgOrderValue = totalBookings > 0 ? totalSpend / totalBookings : 0;

    // Group by route
    const routeStats = {};
    bookings.forEach(booking => {
      const route = `${booking.route.pickup.address} → ${booking.route.delivery.address}`;
      if (!routeStats[route]) {
        routeStats[route] = { count: 0, totalSpend: 0 };
      }
      routeStats[route].count++;
      routeStats[route].totalSpend += booking.pricing?.totals?.total || booking.pricing?.total || booking.totalAmount || 0;
    });

    // Group by status
    const statusBreakdown = bookings.reduce((acc, booking) => {
      acc[booking.status] = (acc[booking.status] || 0) + 1;
      return acc;
    }, {});

    res.status(200).json({
      success: true,
      data: {
        period,
        dateRange: { startDate, endDate },
        summary: {
          totalBookings,
          completedBookings,
          completionRate: totalBookings > 0 ? (completedBookings / totalBookings * 100).toFixed(1) : 0,
          totalSpend,
          avgOrderValue: avgOrderValue.toFixed(2)
        },
        routeStats,
        statusBreakdown
      }
    });
  } catch (error) {
    console.error('Error fetching analytics:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching analytics',
      error: error.message
    });
  }
};

// Get monthly dashboard stats
exports.getDashboardStats = async (req, res) => {
  try {
    const currentMonth = new Date();
    currentMonth.setDate(1);
    currentMonth.setHours(0, 0, 0, 0);

    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const bookings = await Booking.find({
      $or: [
        { corporateAccount: corporateAccount._id },
        { shipper: req.user.id }
      ],
      createdAt: { $gte: currentMonth }
    });

    const activeBookings = bookings.filter(b => 
      ['payment_confirmed', 'finding_transporter', 'matched', 'in_progress'].includes(b.status)
    ).length;

    const completedBookings = bookings.filter(b => b.status === 'completed').length;
    const totalSpend = bookings.reduce((sum, b) => sum + (b.pricing?.totals?.total || b.pricing?.total || b.totalAmount || 0), 0);

    // On-time delivery rate
    const deliveredBookings = bookings.filter(b => b.status === 'completed');
    const onTimeDeliveries = deliveredBookings.filter(b => {
      // Check if actual delivery was before or equal to scheduled delivery
      return b.route.delivery.deadline >= b.updatedAt;
    }).length;

    const onTimeRate = deliveredBookings.length > 0
      ? ((onTimeDeliveries / deliveredBookings.length) * 100).toFixed(1)
      : 0;

    // Top routes + 6-month spending trend use the full booking history.
    const historyBookings = await Booking.find({
      $or: [
        { corporateAccount: corporateAccount._id },
        { shipper: req.user.id }
      ]
    }).select('route pricing totalAmount createdAt');

    const amountOf = (b) => b.pricing?.totals?.total || b.pricing?.total || b.totalAmount || 0;

    const routeMap = {};
    historyBookings.forEach(b => {
      const from = b.route?.pickup?.city || b.route?.pickup?.address || 'Unknown';
      const to = b.route?.delivery?.city || b.route?.delivery?.address || 'Unknown';
      const key = `${from} → ${to}`;
      if (!routeMap[key]) routeMap[key] = { route: key, count: 0, total: 0 };
      routeMap[key].count += 1;
      routeMap[key].total += amountOf(b);
    });
    const topRoutes = Object.values(routeMap)
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    const spendTrend = [];
    for (let i = 5; i >= 0; i -= 1) {
      const start = new Date();
      start.setDate(1);
      start.setHours(0, 0, 0, 0);
      start.setMonth(start.getMonth() - i);
      const end = new Date(start);
      end.setMonth(end.getMonth() + 1);
      const amount = historyBookings
        .filter(b => b.createdAt >= start && b.createdAt < end)
        .reduce((sum, b) => sum + amountOf(b), 0);
      spendTrend.push({ month: start.toLocaleString('default', { month: 'short' }), amount });
    }

    res.status(200).json({
      success: true,
      data: {
        activeBookings,
        completedBookings,
        totalSpend,
        onTimeRate: `${onTimeRate}%`,
        topRoutes,
        spendTrend
      }
    });
  } catch (error) {
    console.error('Error fetching dashboard stats:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching dashboard stats',
      error: error.message
    });
  }
};

exports.getUsers = async (req, res) => {
  try {
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const { getSeatUsage } = require('../services/corporateSeatService');
    const seats = await getSeatUsage(corporateAccount);
    await corporateAccount.populate('settings.allowedUsers.user', 'fullName email phone userType status');
    res.json({
      success: true,
      data: corporateAccount.settings.allowedUsers || [],
      seats: { used: seats.used, limit: seats.limit, available: seats.available, plan: seats.plan }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching corporate users', error: error.message });
  }
};

exports.inviteUser = async (req, res) => {
  try {
    const { userId, email, role = 'manager', permissions } = req.body;
    const normalizedRole = normalizeCorporateRole(role);
    const normalizedPermissions = normalizeCorporatePermissions(normalizedRole, permissions);
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }
    if (grantsAdminRights(normalizedRole, normalizedPermissions) && getRequesterCorporateRole(req, corporateAccount) !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only a corporate admin can grant admin or team-management access.' });
    }

    const normalizedEmail = String(email || '').trim().toLowerCase();
    let user = userId ? await User.findById(userId) : (normalizedEmail ? await User.findOne({ email: normalizedEmail }) : null);

    // A person belongs to one corporate account; adding them here would silently
    // move them out of (or split them across) another company's account.
    if (user?.corporateAccount && String(user.corporateAccount) !== String(corporateAccount._id)) {
      const otherAccount = await CorporateAccount.findOne({
        _id: user.corporateAccount,
        $or: [{ user: user._id }, { 'settings.allowedUsers.user': user._id }]
      });
      if (otherAccount && String(otherAccount._id) !== String(corporateAccount._id)) {
        return res.status(409).json({ success: false, message: 'This person already belongs to another corporate account.' });
      }
    }

    // Each team member takes a seat on the account's plan (checked before any
    // login is created for a new member)
    const { assertSeatAvailable, syncSeatsUsed } = require('../services/corporateSeatService');
    try {
      await assertSeatAvailable(corporateAccount, user?._id);
    } catch (seatError) {
      if (seatError.code !== 'SEAT_LIMIT_REACHED') throw seatError;
      const { subscriptionId, ...seats } = seatError.seats || {};
      return res.status(403).json({ success: false, code: seatError.code, message: seatError.message, seats });
    }

    // Provision a login for a brand-new team member (no app registration needed).
    let createdCredentials = null;
    if (!user) {
      const { normalizeZimbabwePhone } = require('../utils/phone');
      const phone = normalizeZimbabwePhone(req.body.phone);
      if (!normalizedEmail || !phone || !/^\+263[0-9]{9}$/.test(phone)) {
        return res.status(400).json({
          success: false,
          message: 'To invite a new member, provide their name, email and a valid Zimbabwean phone number (+263).'
        });
      }
      const temporaryPassword = crypto.randomBytes(9).toString('hex');
      try {
        user = await User.create({
          fullName: req.body.fullName || 'Corporate Team Member',
          email: normalizedEmail,
          phone,
          password: temporaryPassword,
          userType: 'corporate',
          roles: ['corporate'],
          isPhoneVerified: true,
          profileCompleted: false,
          mustChangePassword: true
        });
        createdCredentials = { email: normalizedEmail, phone, temporaryPassword };
        try {
          const { sendSMS } = require('../utils/sendSMS');
          await sendSMS(phone, `You've been added to a Palmtrent corporate account. Sign in with email ${normalizedEmail} and temporary password ${temporaryPassword}. Please change it after your first login.`);
        } catch (smsError) {
          console.error('Corporate invite SMS error:', smsError.message);
        }
      } catch (createError) {
        if (createError.code === 11000) {
          user = await User.findOne({ $or: [{ email: normalizedEmail }, { phone }] });
        }
        if (!user) {
          return res.status(409).json({ success: false, message: 'Another account already uses this email or phone number.' });
        }
      }
    }

    const alreadyAdded = corporateAccount.settings.allowedUsers.some(item =>
      item.user.toString() === user._id.toString()
    );

    if (!alreadyAdded) {
      corporateAccount.settings.allowedUsers.push({
        user: user._id,
        role: normalizedRole,
        permissions: normalizedPermissions
      });
      await corporateAccount.save();
      await syncSeatsUsed(corporateAccount);
    }

    user.corporateAccount = corporateAccount._id;
    if (user.userType === 'shipper') user.userType = 'corporate';
    await user.save();

    res.status(200).json({
      success: true,
      message: createdCredentials ? 'Corporate team member created and invited' : 'Corporate user added',
      data: {
        user: user._id,
        role: normalizedRole,
        permissions: normalizedPermissions,
        createdAccount: Boolean(createdCredentials),
        credentials: createdCredentials || undefined
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error adding corporate user', error: error.message });
  }
};

exports.updateUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const { role, permissions } = req.body;
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const allowedUser = corporateAccount.settings.allowedUsers.find(item => item.user.toString() === userId);
    if (!allowedUser) {
      return res.status(404).json({ success: false, message: 'Corporate user not found' });
    }
    if (String(corporateAccount.user) === String(userId)) {
      return res.status(400).json({ success: false, message: 'The account owner always keeps full admin access.' });
    }

    const normalizedRole = role ? normalizeCorporateRole(role) : allowedUser.role;
    const nextPermissions = (permissions !== undefined || role)
      ? normalizeCorporatePermissions(normalizedRole, permissions)
      : allowedUser.permissions;
    const requesterRole = getRequesterCorporateRole(req, corporateAccount);
    if (requesterRole !== 'admin') {
      const requesterId = String(req.user._id || req.user.id);
      if (String(userId) === requesterId) {
        return res.status(403).json({ success: false, message: 'You cannot change your own team access.' });
      }
      if (allowedUser.role === 'admin' || grantsAdminRights(normalizedRole, nextPermissions)) {
        return res.status(403).json({ success: false, message: 'Only a corporate admin can grant or change admin access.' });
      }
    }

    allowedUser.role = normalizedRole;
    if (permissions !== undefined || role) {
      allowedUser.permissions = normalizeCorporatePermissions(normalizedRole, permissions);
    }
    await corporateAccount.save();
    res.json({
      success: true,
      message: 'Corporate user updated',
      data: {
        user: allowedUser.user,
        role: allowedUser.role,
        permissions: allowedUser.permissions || []
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error updating corporate user', error: error.message });
  }
};

exports.removeUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const member = corporateAccount.settings.allowedUsers.find(item => item.user.toString() === userId);
    if (!member) {
      // Never touch a user who is not on this account's team.
      return res.status(404).json({ success: false, message: 'Corporate user not found' });
    }
    if (String(corporateAccount.user) === String(userId)) {
      return res.status(400).json({ success: false, message: 'The account owner cannot be removed from the team.' });
    }
    if (member.role === 'admin' && getRequesterCorporateRole(req, corporateAccount) !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only a corporate admin can remove another admin.' });
    }

    corporateAccount.settings.allowedUsers = corporateAccount.settings.allowedUsers.filter(item =>
      item.user.toString() !== userId
    );
    await corporateAccount.save();
    await require('../services/corporateSeatService').syncSeatsUsed(corporateAccount);
    const removedUser = await User.findOneAndUpdate(
      { _id: userId, corporateAccount: corporateAccount._id },
      { $unset: { corporateAccount: 1 } },
      { new: true }
    );

    // Scheduled reports must stop going to someone who has left the team.
    const removedEmail = removedUser?.email && String(removedUser.email).trim().toLowerCase();
    if (removedEmail) {
      await CorporateReportSchedule.updateMany(
        { corporateAccount: corporateAccount._id },
        { $pull: { recipients: { $in: [removedEmail, removedUser.email] } } }
      );
    }

    res.json({ success: true, message: 'Corporate user removed' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error removing corporate user', error: error.message });
  }
};

exports.getBillingInfo = async (req, res) => {
  try {
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    res.json({
      success: true,
      data: {
        paymentTerms: corporateAccount.paymentTerms,
        creditLimit: corporateAccount.creditLimit,
        currentBalance: corporateAccount.currentBalance,
        billingAddress: corporateAccount.billingAddress,
        billingContact: corporateAccount.billingContact,
        preferredPaymentMethod: corporateAccount.preferredPaymentMethod
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching billing info', error: error.message });
  }
};

exports.updateBillingInfo = async (req, res) => {
  try {
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    // Payment terms and credit limit are granted by Palmtrent finance, not self-set
    ['billingAddress', 'billingContact', 'preferredPaymentMethod'].forEach(field => {
      if (req.body[field] !== undefined) corporateAccount[field] = req.body[field];
    });

    await corporateAccount.save();
    res.json({ success: true, message: 'Billing info updated', data: corporateAccount });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error updating billing info', error: error.message });
  }
};

exports.getPaymentMethods = async (req, res) => {
  try {
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    res.json({
      success: true,
      data: [{ method: corporateAccount.preferredPaymentMethod, isDefault: true }]
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching payment methods', error: error.message });
  }
};

exports.addPaymentMethod = async (req, res) => {
  try {
    const { method } = req.body;
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    corporateAccount.preferredPaymentMethod = method || corporateAccount.preferredPaymentMethod;
    await corporateAccount.save();
    res.json({ success: true, message: 'Payment method saved', data: { method: corporateAccount.preferredPaymentMethod } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error saving payment method', error: error.message });
  }
};

exports.getApiAccess = async (req, res) => {
  try {
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const apiAccess = corporateAccount.apiAccess || {};
    res.json({
      success: true,
      data: {
        hasKey: Boolean(apiAccess.keyHash),
        keyPrefix: apiAccess.keyPrefix,
        keyLastFour: apiAccess.keyLastFour,
        generatedAt: apiAccess.generatedAt
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching API access', error: error.message });
  }
};

exports.regenerateApiKey = async (req, res) => {
  try {
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const rawKey = `pt_corp_${crypto.randomBytes(24).toString('hex')}`;
    corporateAccount.apiAccess = {
      keyHash: crypto.createHash('sha256').update(rawKey).digest('hex'),
      keyPrefix: rawKey.slice(0, 12),
      keyLastFour: rawKey.slice(-4),
      generatedAt: new Date(),
      generatedBy: req.user._id
    };
    await corporateAccount.save();

    await recordAudit({
      action: 'corporate.api_key_regenerated',
      actor: req.user._id,
      entityType: 'CorporateAccount',
      entityId: corporateAccount._id,
      metadata: { keyPrefix: corporateAccount.apiAccess.keyPrefix }
    }).catch(() => {});

    res.json({
      success: true,
      message: 'API key regenerated. Store it now; it will not be shown again.',
      data: {
        apiKey: rawKey,
        keyPrefix: corporateAccount.apiAccess.keyPrefix,
        keyLastFour: corporateAccount.apiAccess.keyLastFour,
        generatedAt: corporateAccount.apiAccess.generatedAt
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error regenerating API key', error: error.message });
  }
};

// Corporate members see their own account's invoices; Palmtrent admins any.
const findInvoiceForRequest = async (req) => {
  if (isPalmtrentAdmin(req.user)) {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) return { invoice: null };
    return { invoice, corporateAccount: await CorporateAccount.findById(invoice.corporateAccount) };
  }

  const corporateAccount = await getCorporateAccountForUser(req.user.id);
  if (!corporateAccount) return { missingAccount: true };
  const invoice = await Invoice.findOne({ _id: req.params.id, corporateAccount: corporateAccount._id });
  return { invoice, corporateAccount };
};

exports.getInvoiceById = async (req, res) => {
  try {
    const { invoice, corporateAccount, missingAccount } = await findInvoiceForRequest(req);
    if (missingAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }
    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    if (req.path.endsWith('/download')) {
      const html = corporateInvoiceService.renderInvoiceHtml(invoice, corporateAccount);
      const disposition = req.query.inline ? 'inline' : 'attachment';
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', `${disposition}; filename="${invoice.invoiceNumber}.html"`);
      return res.send(html);
    }

    res.json({ success: true, data: withAmountDue(invoice) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching invoice', error: error.message });
  }
};

// Palmtrent finance raises an off-cycle invoice for a corporate account. It
// uses the same consolidation as the month-end job, so bookings it bills are
// never billed again by that job.
exports.generateInvoice = async (req, res) => {
  try {
    const corporateAccount = await CorporateAccount.findById(req.body.corporateAccountId);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const now = new Date();
    const start = req.body.startDate ? new Date(req.body.startDate) : new Date(now.getFullYear(), now.getMonth(), 1);
    const end = req.body.endDate ? new Date(req.body.endDate) : now;
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
      return res.status(400).json({ success: false, message: 'A valid billing period is required' });
    }

    const result = await corporateInvoiceService.invoiceAccount(corporateAccount, {
      now,
      source: 'manual',
      period: { start, end, cutoff: new Date(end.getTime() + 1) },
      issue: Boolean(req.body.sendNow),
      generatedBy: req.user._id || req.user.id,
      actor: req.user,
      notes: req.body.notes
    });

    if (result.status === 'empty') {
      return res.status(400).json({ success: false, message: 'No uninvoiced delivered corporate bookings in this period' });
    }

    res.status(201).json({ success: true, message: 'Invoice generated', data: withAmountDue(result.invoice) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error generating invoice', error: error.message });
  }
};

exports.updateInvoiceStatus = async (req, res) => {
  try {
    const { status, paymentReference, paymentMethod, amount, notes } = req.body;
    const { invoice, missingAccount } = await findInvoiceForRequest(req);
    if (missingAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }
    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found' });

    // Settling or cancelling what an account owes is a Palmtrent finance action,
    // never something the account's own managers can do.
    if (['paid', 'cancelled'].includes(status) && !isPlatformAdministrator(req.user)) {
      return res.status(403).json({ success: false, message: 'Only Palmtrent finance can mark invoices paid or cancelled.' });
    }
    // Moving an overdue invoice back to draft/sent would also dodge the
    // reminders and booking restriction, so every status change is finance's.
    if (status && status !== invoice.status && !isPlatformAdministrator(req.user)) {
      return res.status(403).json({ success: false, message: 'Only Palmtrent finance can change invoice status.' });
    }
    if (status === 'paid' && invoice.status === 'paid') {
      return res.status(409).json({ success: false, message: 'Invoice is already paid.' });
    }
    if (['paid', 'cancelled'].includes(invoice.status) && status && status !== invoice.status) {
      return res.status(409).json({ success: false, message: `Invoice is already ${invoice.status}.` });
    }

    const now = new Date();
    const before = { status: invoice.status, total: invoice.total };
    const wasDraft = invoice.status === 'draft';
    invoice.status = status || invoice.status;
    if (notes) invoice.notes = notes;

    if (status === 'sent' && wasDraft) {
      // Terms run from the day the invoice actually goes out.
      const corporateAccount = await CorporateAccount.findById(invoice.corporateAccount);
      const settings = corporateInvoiceService.resolveInvoicingSettings(corporateAccount);
      const termDays = corporateInvoiceService.getPaymentTermDays(corporateAccount?.paymentTerms);
      invoice.issuedAt = now;
      invoice.sentAt = now;
      invoice.dueDate = new Date(now.getTime() + termDays * 24 * 60 * 60 * 1000);
      if (settings.earlyPaymentDiscountRate > 0 && settings.earlyPaymentDiscountDays > 0) {
        const deadline = new Date(now.getTime() + settings.earlyPaymentDiscountDays * 24 * 60 * 60 * 1000);
        invoice.earlyPayment = {
          rate: settings.earlyPaymentDiscountRate,
          deadline: deadline > invoice.dueDate ? invoice.dueDate : deadline
        };
      }
      invoice.reminders.push({ kind: 'issued', sentAt: now });
    }
    if (status === 'sent' && !invoice.sentAt) invoice.sentAt = now;

    let paidAmount = 0;
    if (status === 'paid') {
      const { amountDue, discountAmount } = corporateInvoiceService.getAmountDue(invoice, now);
      paidAmount = Number(amount || amountDue || 0);
      invoice.discountAmount = discountAmount;
      invoice.amountPaid = paidAmount;
      invoice.paidAt = now;
      invoice.payments.push({
        amount: paidAmount,
        method: paymentMethod || 'bank_transfer',
        reference: paymentReference,
        paidAt: now
      });
    }
    if (status === 'cancelled') invoice.cancelledAt = now;

    await invoice.save();

    if (status === 'paid') {
      // Release the credit the bookings reserved (fees and discounts never
      // touched currentBalance). Older invoices without creditAmount fall back
      // to the amount paid, as before.
      const creditToRelease = invoice.creditAmount ?? paidAmount;
      await CorporateAccount.findByIdAndUpdate(invoice.corporateAccount, {
        $inc: { currentBalance: -Math.abs(creditToRelease) }
      });
    }
    if (status === 'cancelled') {
      await corporateInvoiceService.releaseInvoiceBookings(invoice);
    }
    if (['paid', 'cancelled'].includes(status)) {
      await corporateInvoiceService.refreshBillingHold(invoice.corporateAccount, now);
    }
    if (status === 'sent' && wasDraft) {
      const corporateAccount = await CorporateAccount.findById(invoice.corporateAccount);
      if (corporateAccount) await corporateInvoiceService.deliverInvoice(invoice, corporateAccount, 'issued');
    }

    await recordAudit({
      actor: req.user,
      action: 'corporate.invoice_status_updated',
      entityType: 'Invoice',
      entityId: invoice._id,
      entityRef: invoice.invoiceNumber,
      before,
      after: { status: invoice.status, paymentReference, amountPaid: invoice.amountPaid, discountAmount: invoice.discountAmount },
      req
    });

    res.json({ success: true, message: 'Invoice updated', data: withAmountDue(invoice) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error updating invoice', error: error.message });
  }
};

// ---- Palmtrent admin: all corporate invoices and per-account invoicing terms ----

exports.adminListInvoices = async (req, res) => {
  try {
    const { status, corporateAccount, search } = req.query;
    const query = {};
    if (status && status !== 'all') query.status = status;
    if (corporateAccount) query.corporateAccount = corporateAccount;
    if (search) query.invoiceNumber = { $regex: String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };

    const invoices = await Invoice.find(query)
      .populate('corporateAccount', 'companyName status paymentTerms billingHold')
      .sort({ createdAt: -1 })
      .limit(Math.min(Number(req.query.limit) || 200, 500));

    res.json({ success: true, count: invoices.length, data: invoices.map(withAmountDue) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching invoices', error: error.message });
  }
};

const accountInvoicingSummary = (account) => ({
  _id: account._id,
  companyName: account.companyName,
  status: account.status,
  paymentTerms: account.paymentTerms,
  creditLimit: account.creditLimit,
  currentBalance: account.currentBalance,
  billingHold: account.billingHold,
  invoicing: account.invoicing,
  effectiveSettings: corporateInvoiceService.resolveInvoicingSettings(account)
});

exports.adminListAccounts = async (req, res) => {
  try {
    const accounts = await CorporateAccount.find({})
      .select('companyName status paymentTerms creditLimit currentBalance billingHold invoicing')
      .sort({ companyName: 1 });
    res.json({
      success: true,
      data: accounts.map(accountInvoicingSummary),
      defaults: corporateInvoiceService.INVOICING_DEFAULTS
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching corporate accounts', error: error.message });
  }
};

exports.adminUpdateAccountInvoicing = async (req, res) => {
  try {
    const account = await CorporateAccount.findById(req.params.id);
    if (!account) return res.status(404).json({ success: false, message: 'Corporate account not found' });

    const before = accountInvoicingSummary(account);
    const input = req.body.invoicing || {};
    const { INVOICING_DEFAULTS, RATE_SETTINGS } = corporateInvoiceService;

    for (const key of Object.keys(INVOICING_DEFAULTS)) {
      if (!(key in input)) continue;
      const raw = input[key];
      if (raw === null || raw === '') {
        account.set(`invoicing.${key}`, undefined);
        continue;
      }
      const value = Number(raw);
      const isRate = RATE_SETTINGS.includes(key);
      if (!Number.isFinite(value) || value < 0 || (isRate && value > 1) || (!isRate && !Number.isInteger(value))) {
        return res.status(400).json({
          success: false,
          message: isRate ? `${key} must be a fraction between 0 and 1` : `${key} must be a whole number of days`
        });
      }
      account.set(`invoicing.${key}`, value);
    }
    if (typeof input.enabled === 'boolean') account.set('invoicing.enabled', input.enabled);

    if (req.body.paymentTerms !== undefined) account.paymentTerms = req.body.paymentTerms;
    if (req.body.creditLimit !== undefined) {
      const creditLimit = Number(req.body.creditLimit);
      if (!Number.isFinite(creditLimit) || creditLimit < 0) {
        return res.status(400).json({ success: false, message: 'creditLimit must be a positive number' });
      }
      account.creditLimit = creditLimit;
    }

    await account.save();

    await recordAudit({
      actor: req.user,
      action: 'corporate.invoicing_settings_updated',
      entityType: 'CorporateAccount',
      entityId: account._id,
      entityRef: account.companyName,
      before: { paymentTerms: before.paymentTerms, creditLimit: before.creditLimit, invoicing: before.invoicing },
      after: { paymentTerms: account.paymentTerms, creditLimit: account.creditLimit, invoicing: account.invoicing },
      req
    });

    res.json({ success: true, message: 'Invoicing settings saved', data: accountInvoicingSummary(account) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error saving invoicing settings', error: error.message });
  }
};

// Runs the same idempotent jobs as the scheduled maintenance tasks.
exports.adminRunInvoicing = async (req, res) => {
  try {
    const invoicing = await corporateInvoiceService.runMonthEndInvoicing();
    const reminders = await corporateInvoiceService.processInvoiceReminders();
    res.json({ success: true, data: { invoicing, reminders } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error running corporate invoicing', error: error.message });
  }
};

exports.getReportSchedules = async (req, res) => {
  try {
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const schedules = await CorporateReportSchedule.find({ corporateAccount: corporateAccount._id })
      .sort({ createdAt: -1 });

    res.json({ success: true, data: schedules });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error loading report schedules', error: error.message });
  }
};

exports.upsertReportSchedule = async (req, res) => {
  try {
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const allowedReportTypes = ['bookings', 'spending', 'team', 'routes', 'invoices', 'analytics'];
    const reportType = String(req.body.reportType || req.body.type || '').trim();
    if (!allowedReportTypes.includes(reportType)) {
      return res.status(400).json({ success: false, message: 'A valid report type is required' });
    }

    const frequency = ['weekly', 'monthly'].includes(req.body.frequency) ? req.body.frequency : 'monthly';
    const recipients = Array.isArray(req.body.recipients) && req.body.recipients.length
      ? req.body.recipients
      : [req.user.email].filter(Boolean);

    const invalidRecipient = recipients.find(email => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim()));
    if (invalidRecipient) {
      return res.status(400).json({ success: false, message: 'All report recipients must be valid email addresses' });
    }

    const update = {
      corporateAccount: corporateAccount._id,
      createdBy: req.user.id,
      reportType,
      reportName: req.body.reportName || req.body.name || `${reportType} report`,
      frequency,
      format: 'csv',
      recipients,
      status: req.body.status === 'paused' ? 'paused' : 'active',
      nextRunAt: getNextReportRun(frequency)
    };

    const schedule = await CorporateReportSchedule.findOneAndUpdate(
      { corporateAccount: corporateAccount._id, reportType, frequency },
      update,
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    await recordAudit({
      actor: req.user,
      action: 'corporate.report_schedule_saved',
      entityType: 'CorporateReportSchedule',
      entityId: schedule._id,
      entityRef: schedule.reportName,
      after: {
        reportType: schedule.reportType,
        frequency: schedule.frequency,
        status: schedule.status,
        nextRunAt: schedule.nextRunAt
      },
      req
    });

    res.status(201).json({ success: true, message: 'Report schedule saved', data: schedule });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error saving report schedule', error: error.message });
  }
};

exports.updateReportSchedule = async (req, res) => {
  try {
    const corporateAccount = await getCorporateAccountForUser(req.user.id);
    if (!corporateAccount) {
      return res.status(404).json({ success: false, message: 'Corporate account not found' });
    }

    const updates = {};
    if (['active', 'paused'].includes(req.body.status)) updates.status = req.body.status;
    if (['weekly', 'monthly'].includes(req.body.frequency)) {
      updates.frequency = req.body.frequency;
      updates.nextRunAt = getNextReportRun(req.body.frequency);
    }
    if (Array.isArray(req.body.recipients)) {
      const invalidRecipient = req.body.recipients.find(email => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim()));
      if (invalidRecipient) {
        return res.status(400).json({ success: false, message: 'All report recipients must be valid email addresses' });
      }
      updates.recipients = req.body.recipients;
    }

    const schedule = await CorporateReportSchedule.findOneAndUpdate(
      { _id: req.params.id, corporateAccount: corporateAccount._id },
      updates,
      { new: true }
    );

    if (!schedule) {
      return res.status(404).json({ success: false, message: 'Report schedule not found' });
    }

    await recordAudit({
      actor: req.user,
      action: 'corporate.report_schedule_updated',
      entityType: 'CorporateReportSchedule',
      entityId: schedule._id,
      entityRef: schedule.reportName,
      after: updates,
      req
    });

    res.json({ success: true, message: 'Report schedule updated', data: schedule });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error updating report schedule', error: error.message });
  }
};
