import React, { useState, useEffect, useCallback } from 'react';
import {
  Users, Truck, Package, DollarSign, TrendingUp, TrendingDown,
  AlertCircle, CheckCircle, Clock, MapPin, Star, Settings, Menu,
  Search, Filter, Download, Eye, Edit, Ban, RefreshCw, X, XCircle,
  ChevronLeft, ChevronRight, MoreVertical, Phone, Mail, Calendar,
  CreditCard, Building, MessageSquare, FileText, Shield, Check
} from 'lucide-react';
import { adminAPI, authAPI, trackingAPI, courierAPI, resolveApiUrl } from '../services/api';
import './styles/AdminDashboard.css';
import logo from '../assets/logo3.png';

const downloadCsv = (filename, rows) => {
  const data = rows.length ? rows : [{ message: 'No records available' }];
  const headers = Object.keys(data[0]);
  const csv = [
    headers.join(','),
    ...data.map(row => headers.map(header => `"${String(row[header] ?? '').replace(/"/g, '""')}"`).join(','))
  ].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
};

const getPaymentMethodLabel = (method) => {
  switch (method) {
    case 'ecocash': return 'EC';
    case 'onemoney': return 'OM';
    case 'openapi_africa':
    case 'clicknpay': return 'CP';
    case 'bank_transfer': return 'BT';
    case 'card': return 'CC';
    case 'cash_agent':
    case 'cash_on_pickup':
    case 'cash_on_delivery': return 'CA';
    default: return 'PM';
  }
};

// Rough share of the trip done, for the Dashboard's active job cards.
const JOB_PROGRESS = {
  matched: 10,
  transporter_assigned: 10,
  confirmed: 10,
  en_route_pickup: 25,
  pickup_started: 35,
  picked_up: 45,
  in_progress: 65,
  in_transit: 65,
  arrived_delivery: 90
};

const AUTHORITY_OPTIONS = [
  { value: 'Civil Registry', label: 'Civil Registry' },
  { value: 'CVR', label: 'CVR' },
  { value: 'VID', label: 'VID' },
  { value: 'ZINARA', label: 'ZINARA' },
  { value: 'Insurance Provider', label: 'Insurance Provider' },
  { value: 'Employer Reference', label: 'Employer Reference' },
  { value: 'Other', label: 'Other' }
];

const METHOD_OPTIONS = [
  { value: 'portal', label: 'Online portal' },
  { value: 'phone', label: 'Phone' },
  { value: 'email', label: 'Email' },
  { value: 'in_person', label: 'In person' },
  { value: 'api', label: 'API' },
  { value: 'other', label: 'Other' }
];

const getDocumentLabel = (type = 'other') => String(type)
  .split('_')
  .map(word => word.charAt(0).toUpperCase() + word.slice(1))
  .join(' ');

// Mirrors the backend's mandatory transporter documents (flowControlService) so reviewers
// see the gaps; the server still refuses approval while any are missing.
const TRANSPORTER_REQUIRED_DOCUMENTS = [
  { label: 'National ID (front) or passport', types: ['national_id_front', 'passport'] },
  { label: 'National ID (back) or passport', types: ['national_id_back', 'passport'] },
  { label: "Driver's licence (front)", types: ['driver_license_front'] },
  { label: 'Selfie', types: ['selfie'] },
  { label: 'Proof of address', types: ['proof_of_address'] },
  { label: 'Police clearance certificate', types: ['police_clearance'] }
];

const getMissingTransporterDocuments = (verification = {}) => {
  const now = new Date();
  const current = (verification.documents || [])
    .filter(doc => doc?.url && !(doc.expiryDate && new Date(doc.expiryDate) < now));
  const missing = TRANSPORTER_REQUIRED_DOCUMENTS
    .filter(requirement => !requirement.types.some(type => current.some(doc => doc.type === type)))
    .map(requirement => requirement.label);
  const licence = verification.driverLicense || {};
  if (!licence.number) missing.push('Driver licence number');
  if (!licence.expiryDate) missing.push('Driver licence expiry date');
  else if (new Date(licence.expiryDate) < now) missing.push('Unexpired driver licence');
  if (!(licence.classes || []).length) missing.push('Driver licence class');
  return missing;
};

const getDefaultAuthority = (documentType = '') => {
  const type = String(documentType).toLowerCase();
  if (type.includes('national_id') || type.includes('passport')) return 'Civil Registry';
  if (type.includes('driver_license')) return 'CVR';
  if (type.includes('vid')) return 'VID';
  if (type.includes('zinara')) return 'ZINARA';
  if (type.includes('insurance')) return 'Insurance Provider';
  if (type.includes('police')) return 'ZRP';
  return 'Other';
};

const createAuthorityCheck = (document = null) => ({
  documentId: document?._id || '',
  documentType: document?.type || 'general',
  authority: getDefaultAuthority(document?.type),
  method: 'portal',
  referenceNumber: '',
  result: 'inconclusive',
  expiryDate: document?.expiryDate ? String(document.expiryDate).slice(0, 10) : '',
  notes: ''
});

const AdminDashboard = () => {
  const [timeRange, setTimeRange] = useState('month');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [activeTab, setActiveTab] = useState('dashboard');
  const [jobsUserFilter, setJobsUserFilter] = useState(null);
  const [unattendedDisputes, setUnattendedDisputes] = useState(0);
  const [pendingVerifications, setPendingVerifications] = useState(0);

  const loadAdminBadges = useCallback(async () => {
    try {
      const response = await adminAPI.getDashboardStats();
      setUnattendedDisputes(Number(response.data?.claims?.unattendedDisputes || 0));
      setPendingVerifications(Number(response.data?.users?.pendingVerifications || 0));
    } catch (error) {
      console.error('Unable to load admin badge counts:', error);
      setUnattendedDisputes(0);
      setPendingVerifications(0);
    }
  }, []);

  useEffect(() => {
    loadAdminBadges();
  }, [activeTab, loadAdminBadges]);

  const handleNavClick = (tab) => {
    setActiveTab(tab);
  };

  const renderContent = () => {
    switch (activeTab) {
      case 'dashboard':
        return <DashboardView timeRange={timeRange} setTimeRange={setTimeRange} setActiveTab={setActiveTab} />;
      case 'users':
        return <UsersView setActiveTab={setActiveTab} setJobsUserFilter={setJobsUserFilter} />;
      case 'verifications':
        return <UsersView verificationMode setActiveTab={setActiveTab} setJobsUserFilter={setJobsUserFilter} onVerificationChanged={loadAdminBadges} />;
      case 'vehicle-verifications':
        return <VehicleVerificationView onVerificationChanged={loadAdminBadges} />;
      case 'jobs':
        return <JobsView userFilter={jobsUserFilter} clearUserFilter={() => setJobsUserFilter(null)} />;
      case 'payments':
        return <PaymentsView />;
      case 'corporate-invoices':
        return <CorporateInvoicesView />;
      case 'rentals':
        return <RentalsView />;
      case 'depots':
        return <DepotsView />;
      case 'monetization':
        return <MonetizationView />;
      case 'insurance':
        return <InsuranceView />;
      case 'disputes':
        return <DisputesView onDisputesChanged={loadAdminBadges} />;
      case 'reviews':
        return <ReviewsView />;
      case 'sos':
        return <EmergencyView />;
      case 'safety':
        return <SafetyReportsView />;
      case 'support':
        return <SupportView />;
      case 'settings':
        return <SettingsView />;
      default:
        return <DashboardView timeRange={timeRange} setTimeRange={setTimeRange} setActiveTab={setActiveTab} />;
    }
  };

  return (
    <div className="admin-dashboard">
      {/* Sidebar */}
      <div className={`admin-sidebar ${sidebarOpen ? 'sidebar-open' : 'sidebar-closed'}`}>
        <div className="sidebar-header">
          {sidebarOpen && (
            <div className="sidebar-brand">
              <div className="brand-logo">
                <img src={logo} alt="Palmtrent" />
              </div>
              <span className="brand-text">Palmtrent</span>
            </div>
          )}
          <button
            className="sidebar-toggle"
            onClick={() => setSidebarOpen(!sidebarOpen)}
          >
            <Menu className="icon" />
          </button>
        </div>

        <nav className="sidebar-nav">
          <NavItem
            icon={<Package />}
            label="Dashboard"
            active={activeTab === 'dashboard'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('dashboard')}
          />
          <NavItem
            icon={<Users />}
            label="Users"
            active={activeTab === 'users'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('users')}
          />
          <NavItem
            icon={<Shield />}
            label="Verifications"
            badge={pendingVerifications > 0 ? pendingVerifications : null}
            active={activeTab === 'verifications'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('verifications')}
          />
          <NavItem
            icon={<Truck />}
            label="Vehicle Verification"
            active={activeTab === 'vehicle-verifications'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('vehicle-verifications')}
          />
          <NavItem
            icon={<Truck />}
            label="Jobs"
            active={activeTab === 'jobs'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('jobs')}
          />
          <NavItem
            icon={<DollarSign />}
            label="Payments"
            active={activeTab === 'payments'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('payments')}
          />
          <NavItem
            icon={<FileText />}
            label="Corporate Invoices"
            active={activeTab === 'corporate-invoices'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('corporate-invoices')}
          />
          <NavItem
            icon={<CreditCard />}
            label="Rentals"
            active={activeTab === 'rentals'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('rentals')}
          />
          <NavItem
            icon={<MapPin />}
            label="Depots"
            active={activeTab === 'depots'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('depots')}
          />
          <NavItem
            icon={<DollarSign />}
            label="Monetization"
            active={activeTab === 'monetization'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('monetization')}
          />
          <NavItem
            icon={<Shield />}
            label="Insurance"
            active={activeTab === 'insurance'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('insurance')}
          />
          <NavItem
            icon={<AlertCircle />}
            label="Disputes"
            badge={unattendedDisputes > 0 ? unattendedDisputes : null}
            active={activeTab === 'disputes'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('disputes')}
          />
          <NavItem
            icon={<Star />}
            label="Reviews"
            active={activeTab === 'reviews'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('reviews')}
          />
          <NavItem
            icon={<AlertCircle />}
            label="SOS"
            active={activeTab === 'sos'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('sos')}
          />
          <NavItem
            icon={<Shield />}
            label="Safety Reports"
            active={activeTab === 'safety'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('safety')}
          />
          <NavItem
            icon={<MessageSquare />}
            label="Support"
            active={activeTab === 'support'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('support')}
          />
          <NavItem
            icon={<Settings />}
            label="Settings"
            active={activeTab === 'settings'}
            sidebarOpen={sidebarOpen}
            onClick={() => handleNavClick('settings')}
          />
        </nav>

        <div className="sidebar-footer">
          <button className="logout-btn" onClick={() => authAPI.logout()}>
            {sidebarOpen ? 'Logout' : ''}
          </button>
        </div>
      </div>

      {/* Main Content */}
      <div className="admin-main-content">
        {renderContent()}
      </div>
    </div>
  );
};

// ============ Dashboard View ============
const DashboardView = ({ timeRange, setTimeRange, setActiveTab }) => {
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState({
    today: { revenue: 0, bookings: 0, activeJobs: 0, platformUsers: 0, disputes: 0 },
    growth: { revenue: 0, bookings: 0, users: 0, onTime: 0 }
  });
  const [activeJobs, setActiveJobs] = useState([]);
  const [recentActivity, setRecentActivity] = useState([]);

  useEffect(() => {
    const fetchDashboardData = async () => {
      try {
        setLoading(true);
        const response = await adminAPI.getDashboardStats(timeRange);

        if (response.success && response.data) {
          const data = response.data;
          setStats({
            today: {
              revenue: data.revenue?.thisMonth || 0,
              bookings: data.bookings?.thisMonth || 0,
              activeJobs: data.bookings?.active || 0,
              platformUsers: data.users?.platformTotal ?? data.users?.total ?? 0,
              disputes: data.claims?.unattendedDisputes || 0
            },
            growth: {
              revenue: data.revenue?.growth ?? null,
              bookings: data.bookings?.growth ?? null,
              users: data.users?.growth ?? null,
              onTime: data.operations?.onTimeGrowth ?? null
            }
          });
        }

        const [bookingsRes, activityRes] = await Promise.all([
          adminAPI.getBookings({ status: 'active', limit: 5 }),
          adminAPI.getAuditLogs({ limit: 5 })
        ]);
        if (bookingsRes.data) {
          setActiveJobs(bookingsRes.data.map(b => ({
            id: b.bookingId || b._id,
            shipper: b.shipper?.fullName || 'N/A',
            driver: b.transporter?.fullName || 'Pending',
            route: `${b.route?.pickup?.city || b.route?.pickup?.address || 'N/A'} → ${b.route?.delivery?.city || b.route?.delivery?.address || 'N/A'}`,
            status: b.status,
            progress: JOB_PROGRESS[b.status] ?? 10,
            eta: b.estimatedDelivery ? new Date(b.estimatedDelivery).toLocaleTimeString() : 'TBD'
          })));
        }
        setRecentActivity((activityRes.data || []).map(log => ({
          time: log.createdAt ? new Date(log.createdAt).toLocaleString() : '',
          event: log.action,
          // The emergency super user has no database record to populate.
          user: log.actorType === 'super_user' ? 'Super user (emergency)' : (log.actor?.fullName || log.actor?.email || 'System'),
          type: String(log.entityType || 'audit').toLowerCase()
        })));

      } catch (error) {
        console.error('Error fetching admin dashboard:', error);
        setActiveJobs([]);
        setRecentActivity([]);
      } finally {
        setLoading(false);
      }
    };

    fetchDashboardData();
  }, [timeRange]);

  const recentActivityData = recentActivity;
  const exportDashboardReport = () => {
    downloadCsv(`admin-dashboard-${timeRange}.csv`, [
      { metric: 'Revenue', value: stats.today.revenue },
      { metric: 'Bookings', value: stats.today.bookings },
      { metric: 'Active Jobs', value: stats.today.activeJobs },
      { metric: 'Current Users', value: stats.today.platformUsers },
      { metric: 'Disputes', value: stats.today.disputes }
    ]);
  };

  if (loading) {
    return (
      <div className="admin-content">
        <div className="loading-state"><RefreshCw className="icon spinning" /><p>Loading dashboard...</p></div>
      </div>
    );
  }

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Dashboard</h1>
            <p className="page-subtitle">Welcome back, Admin</p>
          </div>
          <div className="topbar-right">
            <select
              value={timeRange}
              onChange={(e) => setTimeRange(e.target.value)}
              className="time-selector"
            >
              <option value="today">Today</option>
              <option value="week">This Week</option>
              <option value="month">This Month</option>
              <option value="year">This Year</option>
            </select>
            <button className="btn-primary" onClick={exportDashboardReport}>Export Report</button>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <div className="stats-grid">
          <StatCard title="Revenue" value={`$${stats.today.revenue.toLocaleString()}`} change={stats.growth.revenue} icon={<DollarSign className="icon" />} color="accent" />
          <StatCard title="Bookings" value={stats.today.bookings} change={stats.growth.bookings} icon={<Package className="icon" />} color="primary" />
          <StatCard title="Active Jobs" value={stats.today.activeJobs} icon={<Truck className="icon" />} color="secondary" />
          <StatCard title="Current Users" value={stats.today.platformUsers} change={stats.growth.users} icon={<Users className="icon" />} color="success" />
          <StatCard title="Disputes" value={stats.today.disputes} icon={<AlertCircle className="icon" />} color="error" alert />
        </div>
        <div className="content-grid">
          <div className="jobs-section">
            <div className="section-header">
              <h3 className="section-title">Active Jobs</h3>
              <button className="view-all-btn" onClick={() => setActiveTab('jobs')}>View All</button>
            </div>
            <div className="jobs-list">
              {activeJobs.map((job) => (
                <ActiveJobCard key={job.id} job={job} />
              ))}
            </div>
          </div>

          <div className="activity-section">
            <h3 className="section-title">Recent Activity</h3>
            <div className="activity-list">
              {recentActivityData.map((activity, index) => (
                <ActivityItem key={index} activity={activity} />
              ))}
            </div>
          </div>
        </div>
      </div>
    </>
  );
};

// ============ Users View ============
const UsersView = ({ setActiveTab, setJobsUserFilter, verificationMode = false, onVerificationChanged }) => {
  const customerRoleOptions = [
    { value: 'shipper', label: 'Shipper' },
    { value: 'transporter', label: 'Transporter' },
    { value: 'trailer_owner', label: 'Trailer Owner' },
    { value: 'rental_owner', label: 'Rental Owner' },
    { value: 'driver', label: 'Driver' },
    { value: 'roadside_provider', label: 'Roadside Provider' },
    { value: 'corporate', label: 'Corporate' }
  ];
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [filterType, setFilterType] = useState('all');
  const [filterStatus, setFilterStatus] = useState(verificationMode ? 'pending' : 'all');
  const [currentPage, setCurrentPage] = useState(1);
  const [selectedUser, setSelectedUser] = useState(null);
  const [showUserModal, setShowUserModal] = useState(false);
  const [userMessage, setUserMessage] = useState('');
  const [roleEditUser, setRoleEditUser] = useState(null);
  const [roleEditValue, setRoleEditValue] = useState('shipper');
  const [roleEditRoles, setRoleEditRoles] = useState([]);
  const [roleEditPlatformRole, setRoleEditPlatformRole] = useState('');
  const [roleEditDepot, setRoleEditDepot] = useState('');
  // Depots a clerk can be assigned to (clerks only handle their own depot's parcels)
  const [depots, setDepots] = useState([]);
  const [showCreateUserModal, setShowCreateUserModal] = useState(false);
  const [creatingUser, setCreatingUser] = useState(false);
  const [createUserForm, setCreateUserForm] = useState({
    fullName: '',
    email: '',
    phone: '',
    password: '',
    platformRole: 'admin',
    depot: '',
    roles: []
  });
  const [shipperNationalId, setShipperNationalId] = useState('');
  const [verificationForm, setVerificationForm] = useState({
    status: 'approved',
    notes: '',
    authorityChecks: [createAuthorityCheck()]
  });
  const usersPerPage = 10;

  const loadUsers = useCallback(async () => {
    setLoading(true);
    try {
      setUserMessage('');
      const params = { limit: 50 };
      if (filterType !== 'all') params.role = filterType;
      if (verificationMode) {
        params.status = 'verification_required';
      } else if (filterStatus !== 'all') {
        params.status = filterStatus;
      }
      if (searchTerm) params.search = searchTerm;

      const response = await adminAPI.getUsers(params);

      if (response.success && response.data) {
        setUsers(response.data.map(u => ({
          id: u._id,
          fullName: u.fullName || u.companyName || 'N/A',
          // Phone-only accounts have no email; the search and list call string methods on it
          email: u.email || '',
          phone: u.phone,
          userType: u.userType || '',
          roles: u.roles || (u.userType && !['admin', 'clerk'].includes(u.userType) ? [u.userType] : []),
          platformRole: u.platformRole || '',
          depot: u.depot?._id || u.depot || '',
          isPlatformStaff: u.isPlatformStaff || ['admin', 'clerk'].includes(u.userType),
          status: verificationMode
            ? (u.verification?.status || (u.isVerified ? 'approved' : 'not_started'))
            : (u.status || 'active'),
          accountStatus: u.status || 'active',
          verified: u.isVerified || false,
          verification: u.verification || {},
          governmentId: u.governmentId || u.verification?.personalInfo?.idNumber || '',
          rating: Number(u.rating?.average) || 0,
          totalBookings: u.totalBookings || 0,
          joinDate: u.createdAt,
          lastActive: u.lastLogin || u.updatedAt
        })));
      }
    } catch (error) {
      console.error('Failed to load users:', error);
      setUsers([]);
      setUserMessage(error.message || 'Unable to load users.');
    } finally {
      setLoading(false);
    }
  }, [filterType, filterStatus, searchTerm, verificationMode]);

  useEffect(() => {
    setFilterStatus(verificationMode ? 'pending' : 'all');
    setCurrentPage(1);
  }, [verificationMode]);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  useEffect(() => {
    courierAPI.getDepots().then(response => setDepots(response.data || [])).catch(() => setDepots([]));
  }, []);

  const depotName = (depotId) => {
    const depot = depots.find(item => item._id === depotId);
    return depot ? `${depot.name} (${depot.city})` : '';
  };

  const filteredUsers = users.filter(user => {
    const matchesSearch = user.fullName.toLowerCase().includes(searchTerm.toLowerCase()) ||
                         user.email.toLowerCase().includes(searchTerm.toLowerCase()) ||
                         user.phone.includes(searchTerm);
    const matchesType = filterType === 'all' || user.userType === filterType || user.roles?.includes(filterType) || user.platformRole === filterType;
    const matchesStatus = verificationMode || filterStatus === 'all' || user.status === filterStatus;
    const matchesVerificationQueue = !verificationMode || user.userType !== 'shipper';
    return matchesSearch && matchesType && matchesStatus && matchesVerificationQueue;
  });

  const totalPages = Math.ceil(filteredUsers.length / usersPerPage);
  const paginatedUsers = filteredUsers.slice((currentPage - 1) * usersPerPage, currentPage * usersPerPage);

  const getUserTypeIcon = (type) => {
    switch (type) {
      case 'shipper': return <Package className="icon" />;
      case 'transporter': return <Truck className="icon" />;
      case 'corporate': return <Building className="icon" />;
      case 'trailer_owner': return <Truck className="icon" />;
      default: return <Users className="icon" />;
    }
  };

  const getStatusBadge = (status) => {
    const statusConfig = {
      active: { class: 'status-active', label: 'Active' },
      pending: { class: 'status-pending', label: 'Pending' },
      suspended: { class: 'status-suspended', label: 'Suspended' },
      inactive: { class: 'status-inactive', label: 'Inactive' }
    };
    const config = statusConfig[status] || statusConfig.inactive;
    return <span className={`status-badge ${config.class}`}>{config.label}</span>;
  };

  const handleViewUser = async (user) => {
    setSelectedUser(user);
    setShowUserModal(true);
    setVerificationForm({
      status: user.verified ? 'approved' : 'approved',
      notes: '',
      authorityChecks: [createAuthorityCheck()]
    });
    setShipperNationalId(user.governmentId || '');
    try {
      const response = await adminAPI.getUserById(user.id);
      const details = response.data || {};
      const userDetails = details.user || {};
      const totalBookings = (details.bookingStats || []).reduce((sum, item) => sum + Number(item.count || 0), 0);
      const verification = userDetails.verification || user.verification || {};
      const documents = verification.documents || [];
      const existingChecks = verification.authorityChecks || [];
      // Pre-fill each document's authority check from what was previously saved so
      // an admin's earlier selection isn't reset to the default (e.g. "Other") on
      // reopen. Match by documentId first, then by documentType.
      const buildCheckForDocument = (document) => {
        const base = createAuthorityCheck(document);
        const saved = existingChecks.find(c =>
          (c.documentId && document._id && String(c.documentId) === String(document._id)) ||
          (c.documentType && document.type && c.documentType === document.type)
        );
        if (!saved) return base;
        return {
          ...base,
          authority: saved.authority || base.authority,
          method: saved.method || base.method,
          referenceNumber: saved.referenceNumber || base.referenceNumber || '',
          result: saved.result || base.result,
          expiryDate: saved.expiryDate ? String(saved.expiryDate).slice(0, 10) : base.expiryDate,
          notes: saved.notes || base.notes || ''
        };
      };
      const authorityChecks = documents.length
        ? documents.map(buildCheckForDocument)
        : [createAuthorityCheck()];

      setSelectedUser(current => current?.id === user.id ? {
        ...current,
        ...userDetails,
        id: userDetails._id || current.id,
        fullName: userDetails.fullName || userDetails.companyName || current.fullName,
        verified: userDetails.isVerified || verification.isVerified || current.verified,
        verification,
        governmentId: userDetails.governmentId || verification.personalInfo?.idNumber || current.governmentId || '',
        totalBookings,
        rating: details.rating?.avgRating || current.rating || 0,
        totalRatings: details.rating?.totalRatings || 0
      } : current);
      setVerificationForm({
        status: verification.status === 'rejected' ? 'rejected' : 'approved',
        notes: verification.notes || '',
        authorityChecks: authorityChecks.length ? authorityChecks : [createAuthorityCheck()],
        previousChecks: existingChecks
      });
      setShipperNationalId(userDetails.governmentId || verification.personalInfo?.idNumber || '');
    } catch (error) {
      console.error('Unable to load user details:', error);
    }
  };

  const closeUserModal = () => {
    setShowUserModal(false);
    setSelectedUser(null);
  };

  const updateAuthorityCheck = (index, field, value) => {
    setVerificationForm(prev => ({
      ...prev,
      authorityChecks: prev.authorityChecks.map((check, checkIndex) => (
        checkIndex === index ? { ...check, [field]: value } : check
      ))
    }));
  };

  const addAuthorityCheck = () => {
    setVerificationForm(prev => ({
      ...prev,
      authorityChecks: [...prev.authorityChecks, createAuthorityCheck()]
    }));
  };

  const removeAuthorityCheck = (index) => {
    setVerificationForm(prev => ({
      ...prev,
      authorityChecks: prev.authorityChecks.length > 1
        ? prev.authorityChecks.filter((_, checkIndex) => checkIndex !== index)
        : prev.authorityChecks
    }));
  };

  const saveVerificationDecision = async (status) => {
    if (!selectedUser) return;
    if (status === 'rejected' && !verificationForm.notes.trim()) {
      setUserMessage('Enter the rejection reason in the verification notes; it is sent to the user.');
      return;
    }

    const checks = verificationForm.authorityChecks
      .map(check => ({
        ...check,
        referenceNumber: check.referenceNumber.trim(),
        notes: check.notes.trim()
      }))
      .filter(check => check.authority || check.referenceNumber || check.notes);

    try {
      const payload = {
        status,
        notes: verificationForm.notes,
        rejectionReason: status === 'rejected' ? verificationForm.notes.trim() : undefined,
        authorityChecks: checks.filter(check => !check.documentId),
        documentChecks: checks.filter(check => check.documentId)
      };
      const response = await adminAPI.verifyUser(selectedUser.id, payload);
      const updatedUser = response.data || {};
      setSelectedUser(current => current ? {
        ...current,
        verified: updatedUser.isVerified || false,
        verification: updatedUser.verification || current.verification
      } : current);
      await loadUsers();
      await onVerificationChanged?.();
      closeUserModal();
      setUserMessage(status === 'approved'
        ? 'Documents checked and user approved.'
        : 'Verification decision saved.');
    } catch (error) {
      setUserMessage(error.message || 'Unable to save verification decision.');
    }
  };

  const saveShipperNationalId = async () => {
    if (!selectedUser) return;

    try {
      const verification = selectedUser.verification || {};
      const response = await adminAPI.updateUser(selectedUser.id, {
        governmentId: shipperNationalId,
        verification: {
          ...verification,
          personalInfo: {
            ...(verification.personalInfo || {}),
            idNumber: shipperNationalId
          }
        }
      });
      const updatedUser = response.data || {};
      setSelectedUser(current => current ? {
        ...current,
        governmentId: updatedUser.governmentId || shipperNationalId,
        verification: updatedUser.verification || current.verification
      } : current);
      await loadUsers();
      setUserMessage('Shipper national ID saved.');
    } catch (error) {
      setUserMessage(error.message || 'Unable to save national ID.');
    }
  };

  const openUserBookings = (user) => {
    setJobsUserFilter({ id: user.id, name: user.fullName });
    setShowUserModal(false);
    setSelectedUser(null);
    setActiveTab('jobs');
  };

  const exportUsers = () => {
    downloadCsv('admin-users.csv', filteredUsers.map(user => ({
      name: user.fullName,
      email: user.email,
      phone: user.phone,
      type: user.userType,
      status: user.status,
      verified: user.verified,
      rating: user.rating,
      joined: user.joinDate
    })));
  };

  const toggleRole = (role, selected, setter) => {
    setter(current => {
      const set = new Set(current || []);
      if (selected) set.add(role);
      else set.delete(role);
      return [...set];
    });
  };

  const updateCreateUserForm = (field, value) => {
    setCreateUserForm(current => ({ ...current, [field]: value }));
  };

  const toggleCreateUserRole = (role, selected) => {
    setCreateUserForm(current => {
      const roles = new Set(current.roles || []);
      if (selected) roles.add(role);
      else roles.delete(role);
      return { ...current, roles: [...roles] };
    });
  };

  const createPlatformUser = async () => {
    if (createUserForm.platformRole === 'clerk' && !createUserForm.depot) {
      window.alert('Choose the depot this clerk works at.');
      return;
    }
    try {
      setCreatingUser(true);
      setUserMessage('');
      const response = await adminAPI.createUser({
        ...createUserForm,
        userType: createUserForm.platformRole === 'clerk' ? 'clerk' : 'admin',
        depot: createUserForm.platformRole === 'clerk' ? createUserForm.depot : undefined,
        isPlatformStaff: true
      });
      setShowCreateUserModal(false);
      setCreateUserForm({
        fullName: '',
        email: '',
        phone: '',
        password: '',
        platformRole: 'admin',
        depot: '',
        roles: []
      });
      await loadUsers();
      setUserMessage(response.message || 'Platform user created.');
    } catch (error) {
      setUserMessage(error.message || 'Unable to create platform user.');
    } finally {
      setCreatingUser(false);
    }
  };

  const updateSelectedUserStatus = async (status) => {
    if (status !== 'active' && !window.confirm(`Mark ${selectedUser.fullName} ${status}? They will not be able to use their account.`)) return;
    try {
      await adminAPI.updateUser(selectedUser.id, { status });
      closeUserModal();
      await loadUsers();
      setUserMessage(`User marked ${status}.`);
    } catch (error) {
      setUserMessage(error.message || 'Unable to update user status.');
    }
  };

  const editUserRole = (user) => {
    setRoleEditUser(user);
    setRoleEditValue(user.userType || 'shipper');
    setRoleEditRoles(user.roles || (user.userType && !['admin', 'clerk'].includes(user.userType) ? [user.userType] : []));
    setRoleEditPlatformRole(user.platformRole || (['admin', 'clerk'].includes(user.userType) ? user.userType : ''));
    setRoleEditDepot(user.depot || '');
    setUserMessage('');
  };

  const isClerkSelection = roleEditPlatformRole === 'clerk' || (roleEditValue === 'clerk' && !['main_admin', 'admin'].includes(roleEditPlatformRole));

  const saveUserRole = async () => {
    if (!roleEditUser) return;
    if (isClerkSelection && !roleEditDepot) {
      window.alert('Choose the depot this clerk works at.');
      return;
    }
    try {
      await adminAPI.updateUser(roleEditUser.id, {
        userType: roleEditValue,
        roles: roleEditRoles,
        platformRole: roleEditPlatformRole || null,
        depot: isClerkSelection ? roleEditDepot : null
      });
      await loadUsers();
      setUserMessage(`${roleEditUser.fullName} access updated.`);
      setRoleEditUser(null);
    } catch (error) {
      setUserMessage(error.message || 'Unable to update user.');
    }
  };

  const updateUserStatus = async (user, status) => {
    if (status !== 'active' && !window.confirm(`Mark ${user.fullName} ${status}? They will not be able to use their account.`)) return;
    try {
      await adminAPI.updateUser(user.id, { status });
      await loadUsers();
      setUserMessage(`${user.fullName} marked ${status}.`);
    } catch (error) {
      setUserMessage(error.message || 'Unable to update user status.');
    }
  };

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">{verificationMode ? 'Verifications' : 'Users Management'}</h1>
            <p className="page-subtitle">
              {verificationMode
                ? `${filteredUsers.length} transporter, trailer owner, or corporate records awaiting review`
                : `${filteredUsers.length} total users`}
            </p>
          </div>
          <div className="topbar-right">
            <button className="btn-secondary" onClick={loadUsers}>
              <RefreshCw className="icon" /> Refresh
            </button>
            {!verificationMode && (
              <button className="btn-secondary" onClick={() => setShowCreateUserModal(true)}>
                <Users className="icon" /> Add Admin/Clerk
              </button>
            )}
            <button className="btn-primary" onClick={exportUsers}>
              <Download className="icon" /> Export
            </button>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={userMessage} onClose={() => setUserMessage('')} />
        {/* Filters */}
        <div className="filters-bar">
          <div className="search-box">
            <Search className="icon" />
            <input
              type="text"
              placeholder="Search by name, email, or phone..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
          </div>
          <select value={filterType} onChange={(e) => setFilterType(e.target.value)} className="filter-select">
            <option value="all">All Types</option>
            {!verificationMode && <option value="shipper">Shippers</option>}
            <option value="transporter">Transporters</option>
            <option value="corporate">Corporate</option>
            <option value="trailer_owner">Trailer Owners</option>
            {!verificationMode && <option value="admin">Admins</option>}
            {!verificationMode && <option value="clerk">Clerks</option>}
          </select>
          <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="filter-select">
            <option value="all">All Status</option>
            <option value="active">Active</option>
            <option value="pending">Pending</option>
            <option value="suspended">Suspended</option>
          </select>
        </div>

        {/* Users Table */}
        <div className="data-table-container">
          {loading ? (
            <div className="loading-state">
              <RefreshCw className="icon spinning" />
              <p>Loading users...</p>
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th>Rating</th>
                  <th>Bookings</th>
                  <th>Joined</th>
                  <th>Last Active</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {paginatedUsers.map((user) => (
                  <tr key={user.id}>
                    <td>
                      <div className="user-cell">
                        <div className="user-avatar">
                          {user.fullName.charAt(0).toUpperCase()}
                        </div>
                        <div className="user-info">
                          <span className="user-name">{user.fullName}</span>
                          <span className="user-email">{user.email}</span>
                        </div>
                        {user.verified && <Shield className="icon verified-badge" title="Verified" />}
                      </div>
                    </td>
                    <td>
                      <div className="type-badge">
                        {getUserTypeIcon(user.userType)}
                        <span>
                          {user.platformRole || user.userType.replace(/_/g, ' ')}
                          {user.depot && depotName(user.depot) ? ` at ${depotName(user.depot)}` : ''}
                          {user.roles?.length ? ` (${user.roles.map(role => role.replace('_', ' ')).join(', ')})` : ''}
                        </span>
                      </div>
                    </td>
                    <td>{getStatusBadge(user.status)}</td>
                    <td>
                      {user.rating > 0 ? (
                        <div className="rating-cell">
                          <Star className="icon star-icon" />
                          <span>{user.rating.toFixed(1)}</span>
                        </div>
                      ) : (
                        <span className="no-rating">N/A</span>
                      )}
                    </td>
                    <td>{user.totalBookings}</td>
                    <td>{new Date(user.joinDate).toLocaleDateString()}</td>
                    <td>{new Date(user.lastActive).toLocaleDateString()}</td>
                    <td>
                      <div className="action-buttons">
                        <button className="action-btn" onClick={() => handleViewUser(user)} title="View Details">
                          <Eye className="icon" />
                        </button>
                        <button className="action-btn" title="Edit" onClick={() => editUserRole(user)}>
                          <Edit className="icon" />
                        </button>
                        {user.status === 'active' ? (
                          <button className="action-btn danger" title="Suspend" onClick={() => updateUserStatus(user, 'suspended')}>
                            <Ban className="icon" />
                          </button>
                        ) : (
                          <button className="action-btn success" title="Activate" onClick={() => updateUserStatus(user, 'active')}>
                            <CheckCircle className="icon" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="pagination">
            <button
              className="pagination-btn"
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              disabled={currentPage === 1}
            >
              <ChevronLeft className="icon" />
            </button>
            <span className="pagination-info">
              Page {currentPage} of {totalPages}
            </span>
            <button
              className="pagination-btn"
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
              disabled={currentPage === totalPages}
            >
              <ChevronRight className="icon" />
            </button>
          </div>
        )}
      </div>

      {/* User Details Modal */}
      {showUserModal && selectedUser && (
        <div className="modal-overlay" onClick={closeUserModal}>
          <div className="modal-content user-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>User Details</h2>
              <button className="modal-close" onClick={closeUserModal}>
                <XCircle className="icon" />
              </button>
            </div>
            <div className="modal-body">
              <div className="user-profile-header">
                <div className="large-avatar">
                  {selectedUser.fullName.charAt(0).toUpperCase()}
                </div>
                <div className="user-profile-info">
                  <h3>{selectedUser.fullName}</h3>
                  <p className="user-type-label">{selectedUser.userType.replace(/_/g, ' ')}</p>
                  {getStatusBadge(selectedUser.status)}
                </div>
              </div>

              <div className="user-details-grid">
                <div className="detail-item">
                  <Mail className="icon" />
                  <div>
                    <label>Email</label>
                    <p>{selectedUser.email}</p>
                  </div>
                </div>
                <div className="detail-item">
                  <Phone className="icon" />
                  <div>
                    <label>Phone</label>
                    <p>{selectedUser.phone}</p>
                  </div>
                </div>
                <div className="detail-item">
                  <Calendar className="icon" />
                  <div>
                    <label>Join Date</label>
                    <p>{new Date(selectedUser.joinDate).toLocaleDateString()}</p>
                  </div>
                </div>
                <div className="detail-item">
                  <Star className="icon" />
                  <div>
                    <label>Rating</label>
                    <p>{selectedUser.rating > 0 ? selectedUser.rating.toFixed(1) : 'No ratings yet'}</p>
                  </div>
                </div>
                <div className="detail-item">
                  <Package className="icon" />
                  <div>
                    <label>Total Bookings</label>
                    <p>{selectedUser.totalBookings}</p>
                  </div>
                </div>
                <div className="detail-item">
                  <Shield className="icon" />
                  <div>
                    <label>Verification</label>
                    <p>{selectedUser.verified ? 'Verified' : 'Not Verified'}</p>
                  </div>
                </div>
              </div>

              {selectedUser.userType === 'shipper' && (
                <div className="authority-verification-panel">
                  <div className="section-header">
                    <div>
                      <h3 className="section-title">National ID On Request</h3>
                      <p className="verification-helper">Shippers are not platform-verified accounts, but admins can record a national ID number when it is requested for an investigation, dispute, high-value booking, or compliance review.</p>
                    </div>
                  </div>
                  <div className="settings-form verification-notes">
                    <label>National ID Number</label>
                    <input
                      value={shipperNationalId}
                      onChange={(event) => setShipperNationalId(event.target.value)}
                      placeholder="Enter national ID number when requested"
                    />
                  </div>
                  <div className="inline-actions">
                    <button className="btn-primary" onClick={saveShipperNationalId}>Save National ID</button>
                  </div>
                </div>
              )}

              {selectedUser.userType !== 'shipper' && (
              <div className="authority-verification-panel">
                <div className="section-header">
                  <div>
                    <h3 className="section-title">Authority Verification</h3>
                    <p className="verification-helper">Record checks made against CVR, VID, ZINARA, insurers, or identity authorities before approving documents.</p>
                  </div>
                  <button className="btn-secondary" onClick={addAuthorityCheck}>Add Check</button>
                </div>

                {selectedUser.userType === 'transporter' && (() => {
                  const missing = getMissingTransporterDocuments(selectedUser.verification || {});
                  const licence = selectedUser.verification?.driverLicense || {};
                  const references = selectedUser.verification?.references || [];
                  return (
                    <div className="detail-grid">
                      <div className="detail-item">
                        <label>Required documents</label>
                        {missing.length === 0 ? (
                          <p><span className="status-badge status-active">Complete</span></p>
                        ) : (
                          <p>
                            <span className="status-badge status-suspended">Missing {missing.length}</span>
                            {' '}{missing.join(', ')}
                          </p>
                        )}
                      </div>
                      <div className="detail-item">
                        <label>Driver licence</label>
                        <p>
                          {licence.number || 'No number'}
                          {licence.classes?.length ? ` · Class ${licence.classes.join(', ')}` : ' · No class'}
                          {licence.expiryDate ? ` · Expires ${new Date(licence.expiryDate).toLocaleDateString()}` : ' · No expiry'}
                        </p>
                      </div>
                      <div className="detail-item">
                        <label>References</label>
                        <p>
                          {references.length
                            ? references.map(ref => `${ref.name} (${ref.phone}${ref.relationship ? `, ${ref.relationship}` : ''})`).join('; ')
                            : 'None given (optional)'}
                        </p>
                      </div>
                      {selectedUser.verification?.rejectionReason && (
                        <div className="detail-item">
                          <label>Last rejection reason</label>
                          <p>{selectedUser.verification.rejectionReason}</p>
                        </div>
                      )}
                    </div>
                  );
                })()}

                <div className="document-review-list">
                  {(selectedUser.verification?.documents || []).length > 0 ? (
                    selectedUser.verification.documents.map(document => (
                      <div className="document-review-card" key={document._id || document.url}>
                        <div>
                          <strong>{getDocumentLabel(document.type)}</strong>
                          <p>{document.originalName || 'Uploaded document'}</p>
                        </div>
                        <div className="document-review-actions">
                          {document.verified && <span className="status-badge status-active">Checked</span>}
                          {document.url && (
                            <a className="btn-secondary" href={resolveApiUrl(document.url)} target="_blank" rel="noreferrer">
                              <FileText className="icon" /> Open
                            </a>
                          )}
                        </div>
                      </div>
                    ))
                  ) : (
                    <div className="empty-state compact">
                      <FileText className="icon" />
                      <p>No uploaded verification documents are attached to this profile yet.</p>
                    </div>
                  )}
                </div>

                <div className="authority-checks-grid">
                  {verificationForm.authorityChecks.map((check, index) => (
                    <div className="authority-check-card" key={`${check.documentId || 'general'}-${index}`}>
                      <div className="authority-check-header">
                        <strong>{getDocumentLabel(check.documentType)}</strong>
                        <button className="action-btn danger" onClick={() => removeAuthorityCheck(index)} disabled={verificationForm.authorityChecks.length === 1}>
                          <XCircle className="icon" />
                        </button>
                      </div>
                      <div className="settings-form authority-check-form">
                        <label>Document</label>
                        <select value={check.documentId} onChange={(event) => {
                          const document = (selectedUser.verification?.documents || []).find(item => item._id === event.target.value);
                          updateAuthorityCheck(index, 'documentId', event.target.value);
                          updateAuthorityCheck(index, 'documentType', document?.type || 'general');
                          updateAuthorityCheck(index, 'authority', getDefaultAuthority(document?.type));
                        }}>
                          <option value="">General profile check</option>
                          {(selectedUser.verification?.documents || []).map(document => (
                            <option key={document._id || document.url} value={document._id}>{getDocumentLabel(document.type)}</option>
                          ))}
                        </select>

                        <label>Authority</label>
                        <select value={check.authority} onChange={(event) => updateAuthorityCheck(index, 'authority', event.target.value)}>
                          {AUTHORITY_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>

                        <label>Method</label>
                        <select value={check.method} onChange={(event) => updateAuthorityCheck(index, 'method', event.target.value)}>
                          {METHOD_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>

                        <label>Result</label>
                        <select value={check.result} onChange={(event) => updateAuthorityCheck(index, 'result', event.target.value)}>
                          <option value="passed">Passed</option>
                          <option value="failed">Failed</option>
                          <option value="inconclusive">Inconclusive</option>
                        </select>

                        <label>Authority Reference</label>
                        <input value={check.referenceNumber} onChange={(event) => updateAuthorityCheck(index, 'referenceNumber', event.target.value)} placeholder="Reference, ticket, receipt, or case number" />

                        <label>Document Expiry</label>
                        <input type="date" value={check.expiryDate} onChange={(event) => updateAuthorityCheck(index, 'expiryDate', event.target.value)} />

                        <label>Notes</label>
                        <textarea value={check.notes} onChange={(event) => updateAuthorityCheck(index, 'notes', event.target.value)} placeholder="Who was contacted, what was confirmed, and any exceptions." />
                      </div>
                    </div>
                  ))}
                </div>

                {(verificationForm.previousChecks || []).length > 0 && (
                  <div className="previous-checks">
                    <h4>Previous authority checks</h4>
                    {verificationForm.previousChecks.map((check, index) => (
                      <div className="previous-check-row" key={`${check.referenceNumber || check.authority}-${index}`}>
                        <span>{getDocumentLabel(check.documentType)} - {check.authority}</span>
                        <strong>{check.result}</strong>
                      </div>
                    ))}
                  </div>
                )}

                <div className="settings-form verification-notes">
                  <label>Admin verification notes</label>
                  <textarea
                    value={verificationForm.notes}
                    onChange={(event) => setVerificationForm(prev => ({ ...prev, notes: event.target.value }))}
                    placeholder="Summarize the authority verification outcome. When rejecting, this is the reason sent to the user."
                  />
                </div>
              </div>
              )}

              <div className="modal-actions">
                <button className="btn-secondary" onClick={() => openUserBookings(selectedUser)}>View Bookings</button>
                <button className="btn-secondary" onClick={() => window.location.href = `mailto:${selectedUser.email}`}>Send Message</button>
                {selectedUser.userType !== 'shipper' && (
                  <>
                    <button className="btn-danger" onClick={() => saveVerificationDecision('rejected')}>Reject Verification</button>
                    <button className="btn-success" onClick={() => saveVerificationDecision('approved')}>Approve Verification</button>
                  </>
                )}
                {selectedUser.status === 'active' ? (
                  <button className="btn-danger" onClick={() => updateSelectedUserStatus('suspended')}>Suspend Account</button>
                ) : selectedUser.status === 'pending' ? (
                  <button className="btn-success" onClick={() => updateSelectedUserStatus('active')}>Approve Account</button>
                ) : (
                  <button className="btn-success" onClick={() => updateSelectedUserStatus('active')}>Reactivate Account</button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {showCreateUserModal && (
        <div className="modal-overlay" onClick={() => setShowCreateUserModal(false)}>
          <div className="modal-content user-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <h2>Add Admin or Clerk</h2>
              <button className="modal-close" onClick={() => setShowCreateUserModal(false)}><XCircle className="icon" /></button>
            </div>
            <div className="modal-body">
              <div className="settings-form compact-form">
                <label>Full Name</label>
                <input value={createUserForm.fullName} onChange={(event) => updateCreateUserForm('fullName', event.target.value)} />

                <label>Email</label>
                <input type="email" value={createUserForm.email} onChange={(event) => updateCreateUserForm('email', event.target.value)} />

                <label>Mobile Number</label>
                <input value={createUserForm.phone} placeholder="+263..." onChange={(event) => updateCreateUserForm('phone', event.target.value)} />

                <label>Temporary Password</label>
                <input type="password" value={createUserForm.password} onChange={(event) => updateCreateUserForm('password', event.target.value)} />
                <small>At least 8 characters. They must replace it with their own password the first time they sign in.</small>

                <label>Platform Access</label>
                <select value={createUserForm.platformRole} onChange={(event) => updateCreateUserForm('platformRole', event.target.value)}>
                  <option value="main_admin">Main Administrator</option>
                  <option value="admin">Administrator</option>
                  <option value="clerk">Clerk</option>
                </select>

                {createUserForm.platformRole === 'clerk' && (
                  <>
                    <label>Depot</label>
                    <select value={createUserForm.depot} onChange={(event) => updateCreateUserForm('depot', event.target.value)}>
                      <option value="">Choose a depot</option>
                      {depots.map(depot => <option key={depot._id} value={depot._id}>{depot.name} ({depot.city})</option>)}
                    </select>
                    <small>Clerks can only book in, release and view parcels at this depot.</small>
                  </>
                )}

                <label>Customer Roles Also Allowed</label>
                <div className="role-checkbox-grid">
                  {customerRoleOptions.map(option => (
                    <label className="checkbox-row" key={option.value}>
                      <input
                        type="checkbox"
                        checked={createUserForm.roles.includes(option.value)}
                        onChange={(event) => toggleCreateUserRole(option.value, event.target.checked)}
                      />
                      <span>{option.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" onClick={() => setShowCreateUserModal(false)}>Cancel</button>
              <button className="btn-primary" onClick={createPlatformUser} disabled={creatingUser}>
                {creatingUser ? 'Creating...' : 'Create User'}
              </button>
            </div>
          </div>
        </div>
      )}

      {roleEditUser && (
        <div className="modal-overlay" onClick={() => setRoleEditUser(null)}>
          <div className="modal-content user-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <h2>Edit User Role</h2>
              <button className="modal-close" onClick={() => setRoleEditUser(null)}><XCircle className="icon" /></button>
            </div>
            <div className="modal-body">
              <div className="detail-grid">
                <div><span>User</span><strong>{roleEditUser.fullName}</strong></div>
                <div><span>Email</span><strong>{roleEditUser.email}</strong></div>
              </div>
              <div className="settings-form">
                <label>Primary Role</label>
                <select value={roleEditValue} onChange={(event) => setRoleEditValue(event.target.value)}>
                  <option value="shipper">Shipper</option>
                  <option value="transporter">Transporter</option>
                  <option value="corporate">Corporate</option>
                  <option value="trailer_owner">Trailer Owner</option>
                  <option value="admin">Admin</option>
                  <option value="clerk">Clerk</option>
                </select>

                <label>Platform Access</label>
                <select value={roleEditPlatformRole} onChange={(event) => setRoleEditPlatformRole(event.target.value)}>
                  <option value="">No platform staff access</option>
                  <option value="main_admin">Main Administrator</option>
                  <option value="admin">Administrator</option>
                  <option value="clerk">Clerk</option>
                </select>

                {isClerkSelection && (
                  <>
                    <label>Depot</label>
                    <select value={roleEditDepot} onChange={(event) => setRoleEditDepot(event.target.value)}>
                      <option value="">Choose a depot</option>
                      {depots.map(depot => <option key={depot._id} value={depot._id}>{depot.name} ({depot.city})</option>)}
                    </select>
                    <small>Clerks can only book in, release and view parcels at this depot.</small>
                  </>
                )}

                <label>Customer Roles</label>
                <div className="role-checkbox-grid">
                  {customerRoleOptions.map(option => (
                    <label className="checkbox-row" key={option.value}>
                      <input
                        type="checkbox"
                        checked={roleEditRoles.includes(option.value)}
                        onChange={(event) => toggleRole(option.value, event.target.checked, setRoleEditRoles)}
                      />
                      <span>{option.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" onClick={() => setRoleEditUser(null)}>Cancel</button>
              <button className="btn-primary" onClick={saveUserRole}>Save Role</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

// ============ Vehicle Verification View ============
const VEHICLE_VERIFICATION_BADGES = {
  approved: { class: 'status-active', label: 'Approved' },
  pending: { class: 'status-pending', label: 'Pending' },
  rejected: { class: 'status-suspended', label: 'Rejected' },
  not_started: { class: 'status-inactive', label: 'Not Started' }
};

const vehicleDisplayName = (vehicle) => {
  const make = vehicle.make?.name || '';
  const model = vehicle.model?.name || '';
  return [make, model].filter(Boolean).join(' ') || 'Vehicle';
};

const VehicleVerificationView = ({ onVerificationChanged }) => {
  const [vehicles, setVehicles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [filterStatus, setFilterStatus] = useState('pending');
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedVehicle, setSelectedVehicle] = useState(null);
  const [decisionNotes, setDecisionNotes] = useState('');
  const [saving, setSaving] = useState(false);

  const loadVehicles = useCallback(async () => {
    setLoading(true);
    try {
      setMessage('');
      const params = { limit: 50 };
      if (filterStatus !== 'all') params.verificationStatus = filterStatus;
      if (searchTerm) params.search = searchTerm;

      const response = await adminAPI.getVehicles(params);
      setVehicles(response.data || []);
    } catch (error) {
      console.error('Failed to load vehicles:', error);
      setVehicles([]);
      setMessage(error.message || 'Unable to load vehicles.');
    } finally {
      setLoading(false);
    }
  }, [filterStatus, searchTerm]);

  useEffect(() => {
    loadVehicles();
  }, [loadVehicles]);

  const openVehicle = (vehicle) => {
    setSelectedVehicle(vehicle);
    setDecisionNotes(vehicle.verification?.notes || '');
  };

  const closeVehicle = () => {
    setSelectedVehicle(null);
    setDecisionNotes('');
  };

  const saveDecision = async (status) => {
    if (!selectedVehicle) return;
    if (status === 'rejected' && !decisionNotes.trim()) {
      setMessage('Enter the rejection reason in the notes; it is sent to the owner.');
      return;
    }
    try {
      setSaving(true);
      await adminAPI.verifyVehicle(selectedVehicle._id, {
        status,
        notes: decisionNotes,
        rejectionReason: status === 'rejected' ? decisionNotes.trim() : undefined
      });
      closeVehicle();
      await loadVehicles();
      await onVerificationChanged?.();
      setMessage(status === 'approved'
        ? 'Vehicle approved — it can now be assigned to jobs.'
        : 'Vehicle verification decision saved.');
    } catch (error) {
      setMessage(error.message || 'Unable to save vehicle verification decision.');
    } finally {
      setSaving(false);
    }
  };

  const vehicleDocuments = (vehicle) => {
    const docs = [];
    const registration = vehicle.documents?.registration;
    const license = vehicle.documents?.license;
    const roadworthy = vehicle.documents?.roadworthyCertificate;
    const insurance = vehicle.insurance;
    if (registration?.number || registration?.document) docs.push({ label: 'Registration Book (Blue Book)', ...registration });
    if (license?.number || license?.document) docs.push({ label: 'ZINARA License', ...license });
    if (roadworthy?.number || roadworthy?.document) docs.push({ label: 'VID Certificate', ...roadworthy });
    if (insurance?.document || insurance?.policyNumber) {
      docs.push({
        label: `Insurance Certificate${insurance.provider ? ` — ${insurance.provider}` : ''}`,
        number: insurance.policyNumber,
        expiryDate: insurance.expiryDate,
        document: insurance.document
      });
    }
    (vehicle.documents?.permits || []).forEach((permit, index) => {
      docs.push({ label: permit.type ? `Permit — ${permit.type}` : `Permit ${index + 1}`, ...permit });
    });
    return docs;
  };

  const verificationBadge = (status) => {
    const config = VEHICLE_VERIFICATION_BADGES[status] || VEHICLE_VERIFICATION_BADGES.not_started;
    return <span className={`status-badge ${config.class}`}>{config.label}</span>;
  };

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Vehicle Verification</h1>
            <p className="page-subtitle">{vehicles.length} vehicles {filterStatus === 'all' ? 'registered' : filterStatus.replace('_', ' ')}</p>
          </div>
          <div className="topbar-right">
            <button className="btn-secondary" onClick={loadVehicles}>
              <RefreshCw className="icon" /> Refresh
            </button>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={message} onClose={() => setMessage('')} />

        <div className="filters-bar">
          <div className="search-box">
            <Search className="icon" />
            <input
              type="text"
              placeholder="Search by registration number..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
          </div>
          <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="filter-select">
            <option value="pending">Pending Review</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
            <option value="not_started">Not Started</option>
            <option value="all">All</option>
          </select>
        </div>

        <div className="data-table-container">
          {loading ? (
            <div className="loading-state">
              <RefreshCw className="icon spinning" />
              <p>Loading vehicles...</p>
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Vehicle</th>
                  <th>Owner</th>
                  <th>Type</th>
                  <th>Year</th>
                  <th>Capacity</th>
                  <th>Verification</th>
                  <th>Added</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {vehicles.length === 0 ? (
                  <tr>
                    <td colSpan={8} style={{ textAlign: 'center', padding: '24px' }}>
                      No vehicles found for this filter.
                    </td>
                  </tr>
                ) : vehicles.map((vehicle) => (
                  <tr key={vehicle._id}>
                    <td>
                      <div className="user-cell">
                        <div className="user-avatar"><Truck className="icon" /></div>
                        <div className="user-info">
                          <span className="user-name">{vehicle.registrationNumber}</span>
                          <span className="user-email">{vehicleDisplayName(vehicle)}</span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <div className="user-info">
                        <span className="user-name">{vehicle.owner?.fullName || vehicle.owner?.name || 'N/A'}</span>
                        <span className="user-email">{vehicle.owner?.phone || vehicle.owner?.email || ''}</span>
                      </div>
                    </td>
                    <td>{vehicle.vehicleType?.name || 'N/A'}</td>
                    <td>{vehicle.year || 'N/A'}</td>
                    <td>
                      {vehicle.capacity?.weight?.value
                        ? `${vehicle.capacity.weight.value} ${vehicle.capacity.weight.unit || 'tonnes'}`
                        : 'N/A'}
                    </td>
                    <td>{verificationBadge(vehicle.verification?.status)}</td>
                    <td>{vehicle.createdAt ? new Date(vehicle.createdAt).toLocaleDateString() : 'N/A'}</td>
                    <td>
                      <div className="action-buttons">
                        <button className="action-btn" onClick={() => openVehicle(vehicle)} title="Review Vehicle">
                          <Eye className="icon" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Vehicle Review Modal */}
      {selectedVehicle && (
        <div className="modal-overlay" onClick={closeVehicle}>
          <div className="modal-content user-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Review Vehicle — {selectedVehicle.registrationNumber}</h2>
              <button className="modal-close" onClick={closeVehicle}>
                <XCircle className="icon" />
              </button>
            </div>
            <div className="modal-body">
              <div className="detail-section">
                <h3>Vehicle Details</h3>
                <div className="detail-grid">
                  <div className="detail-item">
                    <span className="detail-label">Make & Model</span>
                    <span className="detail-value">{vehicleDisplayName(selectedVehicle)}</span>
                  </div>
                  <div className="detail-item">
                    <span className="detail-label">Type</span>
                    <span className="detail-value">{selectedVehicle.vehicleType?.name || 'N/A'}</span>
                  </div>
                  <div className="detail-item">
                    <span className="detail-label">Year</span>
                    <span className="detail-value">{selectedVehicle.year || 'N/A'}</span>
                  </div>
                  <div className="detail-item">
                    <span className="detail-label">Color</span>
                    <span className="detail-value">{selectedVehicle.color || 'N/A'}</span>
                  </div>
                  <div className="detail-item">
                    <span className="detail-label">VIN</span>
                    <span className="detail-value">{selectedVehicle.vin || 'N/A'}</span>
                  </div>
                  <div className="detail-item">
                    <span className="detail-label">Owner</span>
                    <span className="detail-value">
                      {selectedVehicle.owner?.fullName || selectedVehicle.owner?.name || 'N/A'}
                      {selectedVehicle.owner?.phone ? ` · ${selectedVehicle.owner.phone}` : ''}
                    </span>
                  </div>
                </div>
              </div>

              <div className="detail-section">
                <h3>Photos ({(selectedVehicle.photos || []).length})</h3>
                {(selectedVehicle.photos || []).length === 0 ? (
                  <p className="page-subtitle">No photos uploaded for this vehicle.</p>
                ) : (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                    {selectedVehicle.photos.map((photo, index) => (
                      <a
                        key={index}
                        href={resolveApiUrl(photo.url)}
                        target="_blank"
                        rel="noreferrer"
                        title={photo.type || `Photo ${index + 1}`}
                      >
                        <img
                          src={resolveApiUrl(photo.url)}
                          alt={photo.type || `Vehicle photo ${index + 1}`}
                          style={{ width: 96, height: 96, objectFit: 'cover', borderRadius: 8, border: '1px solid #e5e7eb' }}
                        />
                        <div style={{ fontSize: 12, textAlign: 'center' }}>{photo.type ? getDocumentLabel(photo.type) : `Photo ${index + 1}`}</div>
                      </a>
                    ))}
                  </div>
                )}
              </div>

              <div className="detail-section">
                <h3>Required Documents &amp; Photos</h3>
                {(selectedVehicle.missingDocuments || []).length === 0 ? (
                  <p className="page-subtitle"><span className="status-badge status-active">Complete</span> All mandatory documents and photos are on file.</p>
                ) : (
                  <p className="page-subtitle">
                    <span className="status-badge status-suspended">Missing {selectedVehicle.missingDocuments.length}</span>
                    {' '}{selectedVehicle.missingDocuments.join(', ')}. Approval is blocked until these are uploaded.
                  </p>
                )}
                {selectedVehicle.verification?.rejectionReason && (
                  <p className="page-subtitle">Last rejection reason: {selectedVehicle.verification.rejectionReason}</p>
                )}
              </div>

              <div className="detail-section">
                <h3>Documents</h3>
                {vehicleDocuments(selectedVehicle).length === 0 ? (
                  <p className="page-subtitle">No documents uploaded for this vehicle.</p>
                ) : (
                  <div className="detail-grid">
                    {vehicleDocuments(selectedVehicle).map((doc, index) => (
                      <div className="detail-item" key={index}>
                        <span className="detail-label">{doc.label}</span>
                        <span className="detail-value">
                          {doc.number || 'No number'}
                          {doc.expiryDate ? ` · Expires ${new Date(doc.expiryDate).toLocaleDateString()}` : ''}
                          {doc.document ? (
                            <>
                              {' · '}
                              <a href={resolveApiUrl(doc.document)} target="_blank" rel="noreferrer">View</a>
                            </>
                          ) : null}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="detail-section">
                <h3>Verification Decision</h3>
                {selectedVehicle.verification?.verifiedAt && (
                  <p className="page-subtitle">
                    Last decision: {selectedVehicle.verification.status}
                    {' on '}{new Date(selectedVehicle.verification.verifiedAt).toLocaleDateString()}
                    {selectedVehicle.verification.verifiedBy?.fullName
                      ? ` by ${selectedVehicle.verification.verifiedBy.fullName}`
                      : ''}
                  </p>
                )}
                <textarea
                  className="filter-select"
                  style={{ width: '100%', minHeight: 80, resize: 'vertical' }}
                  placeholder="Notes for this decision (visible in the audit trail)..."
                  value={decisionNotes}
                  onChange={(e) => setDecisionNotes(e.target.value)}
                />
              </div>
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" onClick={closeVehicle} disabled={saving}>Cancel</button>
              <button
                className="btn-secondary"
                style={{ color: '#dc2626', borderColor: '#dc2626' }}
                onClick={() => saveDecision('rejected')}
                disabled={saving}
              >
                <Ban className="icon" /> Reject
              </button>
              <button
                className="btn-primary"
                onClick={() => saveDecision('approved')}
                disabled={saving || (selectedVehicle.missingDocuments || []).length > 0}
                title={(selectedVehicle.missingDocuments || []).length ? 'Mandatory documents are missing' : undefined}
              >
                <CheckCircle className="icon" /> {saving ? 'Saving...' : 'Approve Vehicle'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

// ============ Jobs View ============
const JobsView = ({ userFilter, clearUserFilter }) => {
  const [jobs, setJobs] = useState([]);
  const [filterStatus, setFilterStatus] = useState('all');
  const [selectedJob, setSelectedJob] = useState(null);
  const [trackingDetails, setTrackingDetails] = useState(null);
  const [trackingLoading, setTrackingLoading] = useState(false);

  useEffect(() => {
    const loadJobs = async () => {
      try {
        const params = filterStatus === 'all' ? { limit: 50 } : { status: filterStatus, limit: 50 };
        if (userFilter?.id) params.userId = userFilter.id;
        const response = await adminAPI.getBookings(params);
        setJobs((response.data || []).map(booking => ({
          id: booking.bookingId || booking.bookingReference || booking._id,
          dbId: booking._id,
          shipper: booking.shipper?.fullName || booking.shipper?.name || 'N/A',
          transporter: booking.transporter?.fullName || booking.transporter?.name || 'Pending',
          route: `${booking.pickup?.city || booking.route?.pickup?.city || booking.route?.pickup?.address || 'N/A'} - ${booking.delivery?.city || booking.route?.delivery?.city || booking.route?.delivery?.address || 'N/A'}`,
          pickup: booking.route?.pickup?.address || booking.pickup?.address || booking.pickup?.city || 'N/A',
          delivery: booking.route?.delivery?.address || booking.delivery?.address || booking.delivery?.city || 'N/A',
          status: booking.status,
          amount: booking.pricing?.total || booking.pricing?.totals?.total || booking.totalAmount || 0,
          // Admin-only earnings breakdown of the gross cost.
          transporterEarnings: booking.pricing?.feeAllocation?.transporter?.amount ?? booking.pricing?.totals?.transporterTotal ?? 0,
          insuranceEarnings: booking.pricing?.feeAllocation?.insurance?.amount ?? booking.pricing?.totals?.insuranceTotal ?? 0,
          platformEarnings: booking.pricing?.feeAllocation?.platform?.amount ?? booking.pricing?.totals?.platformTotal ?? 0,
          createdAt: booking.createdAt,
          cargo: booking.cargoDetails?.description || booking.cargoDetails?.type || 'N/A',
          paymentStatus: booking.paymentStatus || booking.payment?.status || 'N/A',
          paymentMethod: booking.payment?.method || 'N/A',
          paymentReference: booking.payment?.reference || ''
        })));
      } catch (error) {
        console.error('Failed to load jobs:', error);
        setJobs([]);
      }
    };
    loadJobs();
  }, [filterStatus, userFilter]);

  const filteredJobs = filterStatus === 'all' ? jobs : jobs.filter(j => j.status === filterStatus);
  const viewJob = (job) => {
    setSelectedJob(job);
    setTrackingDetails(null);
  };
  const trackJob = async (job) => {
    setSelectedJob(job);
    setTrackingLoading(true);
    setTrackingDetails(null);
    try {
      const response = await trackingAPI.track(job.id);
      setTrackingDetails(response.data || response);
    } catch (error) {
      setTrackingDetails({ error: error.message || 'Unable to load tracking details.' });
    } finally {
      setTrackingLoading(false);
    }
  };

  const getStatusBadge = (status) => {
    const config = {
      pending: { class: 'status-pending', label: 'Pending' },
      awaiting_pickup: { class: 'status-awaiting', label: 'Awaiting Pickup' },
      loading: { class: 'status-loading', label: 'Loading' },
      in_transit: { class: 'status-in-transit', label: 'In Transit' },
      completed: { class: 'status-completed', label: 'Completed' },
      cancelled: { class: 'status-cancelled', label: 'Cancelled' }
    };
    const c = config[status] || config.pending;
    return <span className={`status-badge ${c.class}`}>{c.label}</span>;
  };

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Jobs Management</h1>
            <p className="page-subtitle">{userFilter ? `${filteredJobs.length} job(s) for ${userFilter.name}` : `${filteredJobs.length} jobs`}</p>
          </div>
          <div className="topbar-right">
            {userFilter && (
              <button className="btn-secondary" onClick={clearUserFilter}>
                <XCircle className="icon" /> Clear User
              </button>
            )}
            <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="filter-select">
              <option value="all">All Status</option>
              <option value="pending">Pending</option>
              <option value="in_transit">In Transit</option>
              <option value="completed">Completed</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>
        </div>
      </div>

      <div className="admin-content">
        {selectedJob && (
          <div className="settings-section admin-job-detail-panel">
            <div className="settings-section-header">
              <div>
                <h3>{selectedJob.id}</h3>
                <p>{selectedJob.route}</p>
              </div>
              <button className="btn-secondary" onClick={() => { setSelectedJob(null); setTrackingDetails(null); }}>
                <XCircle className="icon" /> Close
              </button>
            </div>
            <div className="user-details-grid">
              <div className="detail-item"><Package className="icon" /><div><label>Status</label><p>{selectedJob.status?.replace(/_/g, ' ')}</p></div></div>
              <div className="detail-item"><DollarSign className="icon" /><div><label>Amount</label><p>${Number(selectedJob.amount || 0).toLocaleString()}</p></div></div>
              <div className="detail-item"><Users className="icon" /><div><label>Shipper</label><p>{selectedJob.shipper}</p></div></div>
              <div className="detail-item"><Truck className="icon" /><div><label>Transporter</label><p>{selectedJob.transporter}</p></div></div>
              <div className="detail-item"><CreditCard className="icon" /><div><label>Payment</label><p>{selectedJob.paymentStatus?.replace(/_/g, ' ')} {selectedJob.paymentReference ? `(${selectedJob.paymentReference})` : ''}</p></div></div>
              <div className="detail-item"><DollarSign className="icon" /><div><label>Method</label><p>{selectedJob.paymentMethod?.replace(/_/g, ' ')}</p></div></div>
              <div className="detail-item"><MapPin className="icon" /><div><label>Pickup</label><p>{selectedJob.pickup}</p></div></div>
              <div className="detail-item"><MapPin className="icon" /><div><label>Delivery</label><p>{selectedJob.delivery}</p></div></div>
            </div>

            {/* Admin-only earnings breakdown of the gross booking cost */}
            <div className="earnings-breakdown">
              <h4>Cost Breakdown (admin only)</h4>
              <div className="detail-row"><label>Gross Cost</label><span>${Number(selectedJob.amount || 0).toLocaleString()}</span></div>
              <div className="detail-row"><label>Transporter Earnings</label><span>${Number(selectedJob.transporterEarnings || 0).toLocaleString()}</span></div>
              <div className="detail-row"><label>Insurance Earnings</label><span>${Number(selectedJob.insuranceEarnings || 0).toLocaleString()}</span></div>
              <div className="detail-row"><label>PalmTrent Earnings</label><span>${Number(selectedJob.platformEarnings || 0).toLocaleString()}</span></div>
            </div>
            {trackingLoading && <div className="settings-empty">Loading tracking details...</div>}
            {trackingDetails && (
              <div className="admin-tracking-panel">
                {trackingDetails.error ? (
                  <p className="integration-message">{trackingDetails.error}</p>
                ) : (
                  <>
                    <h4>Live Tracking</h4>
                    <div className="detail-row"><label>Reference</label><span>{trackingDetails.reference || selectedJob.id}</span></div>
                    <div className="detail-row"><label>Current Status</label><span>{trackingDetails.status?.replace(/_/g, ' ') || selectedJob.status}</span></div>
                    <div className="detail-row"><label>Current Location</label><span>{trackingDetails.currentLocation?.address || 'Location not reported yet'}</span></div>
                    <div className="detail-row"><label>Tracking Events</label><span>{trackingDetails.tracking?.length || 0}</span></div>
                  </>
                )}
              </div>
            )}
          </div>
        )}
        <div className="data-table-container">
          <table className="data-table">
            <thead>
              <tr>
                <th>Job ID</th>
                <th>Route</th>
                <th>Shipper</th>
                <th>Transporter</th>
                <th>Status</th>
                <th>Payment</th>
                <th>Amount</th>
                <th>Date</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredJobs.map((job) => (
                <tr key={job.id}>
                  <td><span className="job-id">{job.id}</span></td>
                  <td>{job.route}</td>
                  <td>{job.shipper}</td>
                  <td>{job.transporter}</td>
                  <td>{getStatusBadge(job.status)}</td>
                  <td>
                    <span className={`status-badge ${job.paymentStatus === 'confirmed' ? 'status-completed' : 'status-pending'}`}>
                      {job.paymentStatus?.replace(/_/g, ' ')}
                    </span>
                    {job.paymentReference && <div className="payment-reference-mini">{job.paymentReference}</div>}
                  </td>
                  <td className="amount-cell">${job.amount}</td>
                  <td>{new Date(job.createdAt).toLocaleDateString()}</td>
                  <td>
                    <div className="action-buttons">
                      <button className="action-btn" title="View Details" onClick={() => viewJob(job)}><Eye className="icon" /></button>
                      <button className="action-btn" title="Track" onClick={() => trackJob(job)}><MapPin className="icon" /></button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
};

// ============ Rentals View ============
const RentalsView = () => {
  const [rentals, setRentals] = useState([]);
  const [filterStatus, setFilterStatus] = useState('all');
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [actionDialog, setActionDialog] = useState(null);
  const [actionForm, setActionForm] = useState({
    note: '',
    reason: '',
    paymentReference: '',
    endDate: '',
    additionalCost: ''
  });

  const fetchRentals = useCallback(async () => {
    try {
      setLoading(true);
      const response = await adminAPI.getRentals(filterStatus === 'all' ? {} : { status: filterStatus });
      setRentals(response.data || []);
    } catch (error) {
      console.error('Error fetching rentals:', error);
      setRentals([]);
      setMessage(error.message || 'Unable to load rentals');
    } finally {
      setLoading(false);
    }
  }, [filterStatus]);

  useEffect(() => {
    fetchRentals();
  }, [fetchRentals]);

  const totalValue = rentals.reduce((sum, rental) => sum + Number(rental.pricing?.total || 0), 0);
  const pendingCount = rentals.filter(rental => ['pending', 'approved', 'payment_pending'].includes(rental.status)).length;
  const activeCount = rentals.filter(rental => ['confirmed', 'active'].includes(rental.status)).length;
  const settledCount = rentals.filter(rental => rental.settlement?.status === 'settled').length;

  const rentalAssetName = (rental) => (
    rental.trailer?.assetName ||
    rental.trailer?.registrationNumber ||
    [rental.vehicle?.make?.name, rental.vehicle?.model?.name].filter(Boolean).join(' ') ||
    rental.vehicle?.registrationNumber ||
    rental.itemType
  );

  const getStatusBadge = (status) => {
    const normalized = status || 'pending';
    return <span className={`status-badge status-${normalized.replace(/_/g, '-')}`}>{normalized.replace(/_/g, ' ')}</span>;
  };

  const openRentalAction = (rental, action) => {
    setMessage('');
    setActionDialog({ rental, action });
    setActionForm({
      note: '',
      reason: '',
      paymentReference: rental.payment?.paymentReference || '',
      endDate: rental.rentalPeriod?.endDate ? String(rental.rentalPeriod.endDate).slice(0, 10) : '',
      additionalCost: ''
    });
  };

  const closeRentalAction = () => {
    setActionDialog(null);
    setActionForm({ note: '', reason: '', paymentReference: '', endDate: '', additionalCost: '' });
  };

  const submitRentalAction = async (event) => {
    event.preventDefault();
    if (!actionDialog?.rental) return;

    try {
      setLoading(true);
      const { rental, action } = actionDialog;
      if (action === 'confirm-payment') {
        await adminAPI.confirmRentalPayment(rental._id, {
          paymentReference: actionForm.paymentReference || undefined,
          note: actionForm.note
        });
        setMessage('Rental payment confirmed.');
      }
      if (action === 'cancel') {
        await adminAPI.cancelRental(rental._id, {
          reason: actionForm.reason || 'Cancelled from admin portal'
        });
        setMessage('Rental cancelled.');
      }
      if (action === 'extend') {
        await adminAPI.extendRental(rental._id, {
          endDate: actionForm.endDate,
          additionalCost: Number(actionForm.additionalCost || 0),
          reason: actionForm.reason || 'Extended from admin portal'
        });
        setMessage('Rental extended.');
      }
      if (action === 'dispute') {
        await adminAPI.disputeRental(rental._id, {
          reason: actionForm.reason || 'Marked disputed from admin portal'
        });
        setMessage('Rental marked disputed.');
      }
      if (action === 'settle') {
        await adminAPI.settleRental(rental._id);
        setMessage('Rental settlement updated.');
      }
      closeRentalAction();
      await fetchRentals();
    } catch (error) {
      setMessage(error.message || 'Rental action failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Fleet Rentals</h1>
            <p className="page-subtitle">Monitor rental approvals, payments, linked jobs, and settlement</p>
          </div>
          <div className="topbar-right">
            <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="filter-select">
              <option value="all">All Status</option>
              <option value="pending">Pending</option>
              <option value="approved">Approved</option>
              <option value="payment_pending">Payment Pending</option>
              <option value="confirmed">Confirmed</option>
              <option value="active">Active</option>
              <option value="completed">Completed</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={message} onClose={() => setMessage('')} />
        <div className="stats-grid stats-grid-4">
          <StatCard title="Rental Value" value={`$${totalValue.toLocaleString()}`} icon={<DollarSign className="icon" />} color="success" />
          <StatCard title="Pending Ops" value={pendingCount} icon={<Clock className="icon" />} color="accent" />
          <StatCard title="Active/Ready" value={activeCount} icon={<Truck className="icon" />} color="primary" />
          <StatCard title="Settled" value={settledCount} icon={<CheckCircle className="icon" />} color="secondary" />
        </div>

        <div className="data-table-container">
          {loading ? (
            <div className="loading-state">Loading rentals...</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Rental</th>
                  <th>Asset</th>
                  <th>Owner</th>
                  <th>Renter</th>
                  <th>Linked Job</th>
                  <th>Payment</th>
                  <th>Settlement</th>
                  <th>Total</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {rentals.map((rental) => (
                  <tr key={rental._id}>
                    <td>
                      <span className="job-id">{rental.rentalReference}</span>
                      <div>{getStatusBadge(rental.status)}</div>
                    </td>
                    <td>
                      {rentalAssetName(rental)}
                      {rental.operation?.assignedDriver && <div className="payment-reference-mini">Driver: {rental.operation.assignedDriver.fullName}</div>}
                    </td>
                    <td>{rental.owner?.fullName || 'Owner'}</td>
                    <td>{rental.renter?.fullName || 'Renter'}</td>
                    <td>{rental.linkedShipment?.booking?.bookingReference || '-'}</td>
                    <td>
                      {rental.payment?.rentalPayment?.status || 'pending'}
                      {rental.payment?.paymentReference && <div className="payment-reference-mini">{rental.payment.paymentReference}</div>}
                    </td>
                    <td>
                      {rental.settlement?.status || 'pending'}
                      {rental.settlement?.cashCollectedByOwner && <div className="payment-reference-mini">Cash collected by owner</div>}
                    </td>
                    <td className="amount-cell">${rental.pricing?.total || 0}</td>
                    <td>
                      <div className="action-buttons admin-rental-actions">
                        {['approved', 'payment_pending'].includes(rental.status) && (
                          <button className="action-btn" title="Confirm payment" onClick={() => openRentalAction(rental, 'confirm-payment')}><CheckCircle className="icon" /></button>
                        )}
                        {['confirmed', 'active', 'overdue'].includes(rental.status) && (
                          <button className="action-btn" title="Extend rental" onClick={() => openRentalAction(rental, 'extend')}><Clock className="icon" /></button>
                        )}
                        {!['completed', 'cancelled'].includes(rental.status) && (
                          <button className="action-btn danger" title="Cancel rental" onClick={() => openRentalAction(rental, 'cancel')}><XCircle className="icon" /></button>
                        )}
                        {!['cancelled', 'completed', 'disputed'].includes(rental.status) && (
                          <button className="action-btn" title="Mark disputed" onClick={() => openRentalAction(rental, 'dispute')}><AlertCircle className="icon" /></button>
                        )}
                        {['completed', 'disputed'].includes(rental.status) && rental.settlement?.status !== 'settled' && (
                          <button className="action-btn" title="Settle rental" onClick={() => openRentalAction(rental, 'settle')}><DollarSign className="icon" /></button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {!rentals.length && (
                  <tr>
                    <td colSpan="9">No rentals found.</td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {actionDialog && (
        <div className="modal-overlay" role="presentation" onMouseDown={closeRentalAction}>
          <div className="modal-content rental-action-modal" role="dialog" aria-modal="true" onMouseDown={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <h2>{actionDialog.action.replace(/-/g, ' ')}</h2>
              <button className="modal-close" type="button" aria-label="Close" onClick={closeRentalAction}><X className="icon" /></button>
            </div>
            <form className="modal-body settings-form" onSubmit={submitRentalAction}>
              <p className="modal-kicker">{actionDialog.rental.rentalReference} - {rentalAssetName(actionDialog.rental)}</p>
              {actionDialog.action === 'confirm-payment' && (
                <>
                  <label>Payment Reference
                    <input value={actionForm.paymentReference} onChange={(event) => setActionForm({ ...actionForm, paymentReference: event.target.value })} placeholder="Leave blank to create cash confirmation" />
                  </label>
                  <label>Confirmation Note
                    <textarea rows={3} value={actionForm.note} onChange={(event) => setActionForm({ ...actionForm, note: event.target.value })} />
                  </label>
                </>
              )}
              {actionDialog.action === 'extend' && (
                <>
                  <label>New End Date
                    <input type="date" required value={actionForm.endDate} onChange={(event) => setActionForm({ ...actionForm, endDate: event.target.value })} />
                  </label>
                  <label>Additional Cost
                    <input type="number" min="0" step="0.01" value={actionForm.additionalCost} onChange={(event) => setActionForm({ ...actionForm, additionalCost: event.target.value })} />
                  </label>
                  <label>Reason
                    <textarea rows={3} value={actionForm.reason} onChange={(event) => setActionForm({ ...actionForm, reason: event.target.value })} />
                  </label>
                </>
              )}
              {['cancel', 'dispute'].includes(actionDialog.action) && (
                <label>Reason
                  <textarea rows={4} required value={actionForm.reason} onChange={(event) => setActionForm({ ...actionForm, reason: event.target.value })} />
                </label>
              )}
              {actionDialog.action === 'settle' && (
                <p>This will update the settlement ledger. Cash rentals will not create an owner payout because the owner already collected the rental cash.</p>
              )}
              <div className="modal-actions">
                <button type="button" className="secondary-btn" onClick={closeRentalAction}>Cancel</button>
                <button type="submit" className="primary-btn" disabled={loading}>Apply Action</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
};

// ============ Payments View ============
const PaymentsView = () => {
  const [payments, setPayments] = useState([]);
  const [filterStatus, setFilterStatus] = useState('all');
  const [filterMethod, setFilterMethod] = useState('all');
  const [paymentMessage, setPaymentMessage] = useState('');
  const [selectedPayment, setSelectedPayment] = useState(null);
  const [reconciling, setReconciling] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState(null);
  const [confirmForm, setConfirmForm] = useState({
    ecocashReference: '',
    confirmedAmount: '',
    note: '',
    manualOverride: false
  });

  const loadPayments = useCallback(async () => {
    try {
      const params = { limit: 50 };
      if (filterStatus !== 'all') params.status = filterStatus;
      if (filterMethod !== 'all') params.method = filterMethod;
      const response = await adminAPI.getPayments(params);
      setPayments((response.data || []).map(payment => ({
        id: payment.paymentReference || payment._id,
        dbId: payment._id,
        bookingRef: payment.booking?.bookingReference || payment.booking?.bookingId || payment.rental?.rentalReference || 'N/A',
        payer: payment.customer?.email || payment.booking?.user?.email || payment.user?.fullName || 'N/A',
        amount: Number(payment.amount || 0),
        method: payment.paymentMethod || payment.method || payment.gateway || 'N/A',
        status: payment.status || 'pending',
        date: payment.createdAt,
        gatewayReference: payment.gatewayReference || '',
        agentCode: payment.metadata?.agentCode || '',
        ecocashReference: payment.metadata?.ecocashReference || payment.metadata?.ecocashLookupStatus?.ecocashReference || '',
        ecocashSourceReference: payment.metadata?.ecocashLookup?.sourceReference || '',
        lookupError: payment.metadata?.ecocashLookupLastError?.message || '',
        raw: payment
      })));
    } catch (error) {
      console.error('Failed to load payments:', error);
      setPayments([]);
    }
  }, [filterStatus, filterMethod]);

  useEffect(() => {
    loadPayments();
  }, [loadPayments]);

  const filteredPayments = payments.filter(p => {
    const matchesStatus = filterStatus === 'all' || p.status === filterStatus;
    const matchesMethod = filterMethod === 'all' || p.method === filterMethod;
    return matchesStatus && matchesMethod;
  });

  const isCompletedPayment = (status) => ['completed', 'confirmed'].includes(status);
  const canAdminConfirmPayment = (status) => ['pending', 'initiated', 'processing'].includes(status);
  const totalRevenue = filteredPayments.filter(p => isCompletedPayment(p.status)).reduce((sum, p) => sum + p.amount, 0);
  const pendingAmount = filteredPayments.filter(p => p.status === 'pending').reduce((sum, p) => sum + p.amount, 0);
  const exportPayments = () => {
    downloadCsv('admin-payments.csv', filteredPayments.map(payment => ({
      paymentId: payment.id,
      booking: payment.bookingRef,
      payer: payment.payer,
      method: payment.method,
      amount: payment.amount,
      status: payment.status,
      date: payment.date
    })));
  };
  const viewPayment = (payment) => setSelectedPayment(payment);
  const downloadReceipt = (payment) => {
    downloadCsv(`receipt-${payment.id}.csv`, [payment]);
  };
  const runEcocashReconcile = async () => {
    try {
      setPaymentMessage('');
      setReconciling(true);
      const response = await adminAPI.reconcileEcocashAgentPayments({ limit: 30 });
      await loadPayments();
      setPaymentMessage(response.message || `EcoCash reconciliation checked ${response.data?.checked || 0} payment(s).`);
    } catch (error) {
      setPaymentMessage(error.message || 'Unable to run EcoCash reconciliation.');
    } finally {
      setReconciling(false);
    }
  };

  const openConfirmDialog = (payment) => {
    setConfirmDialog(payment);
    setConfirmForm({
      ecocashReference: payment.ecocashReference || payment.gatewayReference || '',
      confirmedAmount: payment.amount ? String(payment.amount) : '',
      note: '',
      manualOverride: false
    });
  };

  const closeConfirmDialog = () => {
    setConfirmDialog(null);
    setConfirmForm({ ecocashReference: '', confirmedAmount: '', note: '', manualOverride: false });
  };

  const submitManualConfirmation = async (event) => {
    event.preventDefault();
    if (!confirmDialog) return;

    try {
      setPaymentMessage('');
      const payload = {
        paymentReference: confirmDialog.id,
        agentCode: confirmDialog.agentCode || undefined,
        ecocashReference: confirmForm.ecocashReference.trim() || undefined,
        confirmedAmount: confirmForm.confirmedAmount ? Number(confirmForm.confirmedAmount) : undefined,
        verifyWithEcocash: Boolean(confirmForm.ecocashReference.trim()) && !confirmForm.manualOverride,
        manualOverride: Boolean(confirmForm.manualOverride),
        note: confirmForm.note.trim() || undefined
      };

      await adminAPI.verifyAgentPayment(payload);
      await loadPayments();
      setPaymentMessage(`Payment ${confirmDialog.id} verification submitted.`);
      closeConfirmDialog();
    } catch (error) {
      setPaymentMessage(error.message || 'Unable to verify this payment.');
    }
  };

  const _getPaymentMethodIcon = (method) => {
    switch (method) {
      case 'ecocash': return '📱';
      case 'openapi_africa': return '💵';
      case 'bank_transfer': return '🏦';
      case 'card': return '💳';
      default: return '💰';
    }
  };

  const getStatusBadge = (status) => {
    const config = {
      completed: { class: 'status-completed', label: 'Completed' },
      confirmed: { class: 'status-completed', label: 'Confirmed' },
      pending: { class: 'status-pending', label: 'Pending' },
      initiated: { class: 'status-pending', label: 'Initiated' },
      processing: { class: 'status-pending', label: 'Processing' },
      failed: { class: 'status-failed', label: 'Failed' },
      cancelled: { class: 'status-failed', label: 'Cancelled' },
      refunded: { class: 'status-refunded', label: 'Refunded' }
    };
    const c = config[status] || config.pending;
    return <span className={`status-badge ${c.class}`}>{c.label}</span>;
  };

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Payments</h1>
            <p className="page-subtitle">Manage all platform transactions</p>
          </div>
          <div className="topbar-right">
            <button className="btn-secondary" onClick={exportPayments}>
              <Download className="icon" /> Export
            </button>
            <button className="btn-primary" onClick={runEcocashReconcile} disabled={reconciling}>
              <RefreshCw className={`icon ${reconciling ? 'spinning' : ''}`} /> {reconciling ? 'Reconciling...' : 'Run EcoCash Reconcile'}
            </button>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={paymentMessage} onClose={() => setPaymentMessage('')} />
        {/* Payment Stats */}
        <div className="stats-grid stats-grid-4">
          <StatCard title="Total Revenue" value={`$${totalRevenue.toLocaleString()}`} icon={<DollarSign className="icon" />} color="success" />
          <StatCard title="Pending Payments" value={`$${pendingAmount.toLocaleString()}`} icon={<Clock className="icon" />} color="accent" />
          <StatCard title="Completed" value={filteredPayments.filter(p => isCompletedPayment(p.status)).length} icon={<CheckCircle className="icon" />} color="primary" />
          <StatCard title="Failed" value={filteredPayments.filter(p => p.status === 'failed').length} icon={<XCircle className="icon" />} color="error" />
        </div>

        {/* Filters */}
        <div className="filters-bar">
          <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="filter-select">
            <option value="all">All Status</option>
            <option value="confirmed">Confirmed</option>
            <option value="completed">Completed</option>
            <option value="pending">Pending</option>
            <option value="initiated">Initiated</option>
            <option value="processing">Processing</option>
            <option value="failed">Failed</option>
            <option value="cancelled">Cancelled</option>
            <option value="refunded">Refunded</option>
          </select>
          <select value={filterMethod} onChange={(e) => setFilterMethod(e.target.value)} className="filter-select">
            <option value="all">All Methods</option>
            <option value="ecocash">EcoCash</option>
            <option value="onemoney">OneMoney</option>
            <option value="openapi_africa">OpenAPI Africa</option>
            <option value="clicknpay">ClicknPay</option>
            <option value="bank_transfer">Bank Transfer</option>
            <option value="cash_agent">Cash via Agent</option>
            <option value="card">Card</option>
          </select>
        </div>

        {/* Payments Table */}
        <div className="data-table-container">
          <table className="data-table">
            <thead>
              <tr>
                <th>Payment ID</th>
                <th>Booking</th>
                <th>Payer</th>
                <th>Method</th>
                <th>Amount</th>
                <th>Status</th>
                <th>Date</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredPayments.map((payment) => (
                <tr key={payment.id}>
                  <td><span className="payment-id">{payment.id}</span></td>
                  <td><span className="booking-ref">{payment.bookingRef}</span></td>
                  <td>{payment.payer}</td>
                  <td>
                    <div className="payment-method">
                      <span className="method-icon">{getPaymentMethodLabel(payment.method)}</span>
                      <span>{payment.method.replace('_', ' ')}</span>
                    </div>
                  </td>
                  <td className="amount-cell">${payment.amount.toFixed(2)}</td>
                  <td>{getStatusBadge(payment.status)}</td>
                  <td>{new Date(payment.date).toLocaleString()}</td>
                  <td>
                    <div className="action-buttons">
                      <button className="action-btn" title="View Details" onClick={() => viewPayment(payment)}><Eye className="icon" /></button>
                      <button className="action-btn" title="Receipt" onClick={() => downloadReceipt(payment)}><FileText className="icon" /></button>
                      {canAdminConfirmPayment(payment.status) && payment.method === 'cash_agent' && (
                        <button className="action-btn success" title="Verify EcoCash Agent Payment" onClick={() => openConfirmDialog(payment)}><CheckCircle className="icon" /></button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {selectedPayment && (
        <div className="modal-overlay" onClick={() => setSelectedPayment(null)}>
          <div className="modal-content payment-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <h2>Payment Details</h2>
              <button className="modal-close" onClick={() => setSelectedPayment(null)}>
                <XCircle className="icon" />
              </button>
            </div>
            <div className="modal-body">
              <div className="detail-grid">
                <div><span>Payment</span><strong>{selectedPayment.id}</strong></div>
                <div><span>Booking</span><strong>{selectedPayment.bookingRef}</strong></div>
                <div><span>Payer</span><strong>{selectedPayment.payer}</strong></div>
                <div><span>Method</span><strong>{selectedPayment.method.replace(/_/g, ' ')}</strong></div>
                <div><span>Amount</span><strong>${selectedPayment.amount.toFixed(2)}</strong></div>
                <div><span>Status</span><strong>{selectedPayment.status}</strong></div>
                <div><span>Agent Code</span><strong>{selectedPayment.agentCode || '-'}</strong></div>
                <div><span>EcoCash Source Ref</span><strong>{selectedPayment.ecocashSourceReference || '-'}</strong></div>
                <div><span>EcoCash Ref</span><strong>{selectedPayment.ecocashReference || selectedPayment.gatewayReference || '-'}</strong></div>
                <div><span>Date</span><strong>{new Date(selectedPayment.date).toLocaleString()}</strong></div>
              </div>
              {selectedPayment.lookupError && (
                <div className="integration-message warning">
                  <AlertCircle className="icon" />
                  <span>{selectedPayment.lookupError}</span>
                </div>
              )}
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" onClick={() => downloadReceipt(selectedPayment)}><FileText className="icon" /> Receipt</button>
              <button className="btn-primary" onClick={() => setSelectedPayment(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {confirmDialog && (
        <div className="modal-overlay" onClick={closeConfirmDialog}>
          <div className="modal-content payment-modal reconciliation-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h2>Verify Cash Agent Payment</h2>
                <p className="modal-kicker">{confirmDialog.bookingRef} · {confirmDialog.id}</p>
              </div>
              <button className="modal-close" onClick={closeConfirmDialog}>
                <XCircle className="icon" />
              </button>
            </div>
            <form onSubmit={submitManualConfirmation}>
              <div className="modal-body">
                <div className="reconciliation-summary">
                  <div><span>Amount</span><strong>${confirmDialog.amount.toFixed(2)}</strong></div>
                  <div><span>Agent code</span><strong>{confirmDialog.agentCode || '-'}</strong></div>
                  <div><span>EcoCash source UUID</span><strong>{confirmDialog.ecocashSourceReference || '-'}</strong></div>
                </div>

                <div className="builder-form-grid">
                  <label>
                    EcoCash receipt/reference
                    <input
                      value={confirmForm.ecocashReference}
                      onChange={(event) => setConfirmForm(prev => ({ ...prev, ecocashReference: event.target.value }))}
                      placeholder="MP240226.1054.A45839"
                    />
                  </label>
                  <label>
                    Confirmed amount
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={confirmForm.confirmedAmount}
                      onChange={(event) => setConfirmForm(prev => ({ ...prev, confirmedAmount: event.target.value }))}
                      placeholder="10.00"
                    />
                  </label>
                  <label className="span-2">
                    Admin note
                    <textarea
                      rows="3"
                      value={confirmForm.note}
                      onChange={(event) => setConfirmForm(prev => ({ ...prev, note: event.target.value }))}
                      placeholder="Receipt checked in EcoCash merchant portal, paid to PalmTrent biller."
                    />
                  </label>
                  <label className="checkbox-row span-2">
                    <input
                      type="checkbox"
                      checked={confirmForm.manualOverride}
                      onChange={(event) => setConfirmForm(prev => ({ ...prev, manualOverride: event.target.checked }))}
                    />
                    <span>Manual override after confirming the receipt belongs to this PalmTrent booking.</span>
                  </label>
                </div>

                <div className="integration-message">
                  <Shield className="icon" />
                  <span>If the user quoted the PalmTrent reference, leave manual override off so the API lookup verifies it. If they forgot the reference, tick manual override only after checking the EcoCash receipt in the merchant portal.</span>
                </div>
              </div>
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={closeConfirmDialog}>Cancel</button>
                <button type="submit" className="btn-primary"><CheckCircle className="icon" /> Verify Payment</button>
              </div>
            </form>
          </div>
        </div>
      )}

    </>
  );
};

// ============ Corporate Invoices View ============
// Month-end corporate invoices across all accounts, payment recording, and
// each account's invoicing terms (late fee, reminder/restriction thresholds,
// early-payment discount). Blank settings fall back to the platform defaults.
const INVOICING_SETTING_FIELDS = [
  { key: 'reminderDaysBeforeDue', label: 'Reminder (days before due)' },
  { key: 'lateFeeRatePerMonth', label: 'Late fee per month (%)', percent: true },
  { key: 'lateFeeCapRate', label: 'Late fee cap (%, 0 = none)', percent: true },
  { key: 'restrictAfterDaysOverdue', label: 'Pause bookings (days overdue)' },
  { key: 'suspendAfterDaysOverdue', label: 'Suspend account (days overdue)' },
  { key: 'legalAfterDaysOverdue', label: 'Legal review (days overdue)' },
  { key: 'terminationAfterDaysOverdue', label: 'Termination review (days overdue)' },
  { key: 'earlyPaymentDiscountRate', label: 'Early-payment discount (%)', percent: true },
  { key: 'earlyPaymentDiscountDays', label: 'Early-payment window (days)' },
  { key: 'taxRate', label: 'Tax rate (%)', percent: true }
];

const formatSettingValue = (field, value) => {
  if (value === null || value === undefined || value === '') return '';
  return field.percent ? String(Math.round(Number(value) * 10000) / 100) : String(value);
};

const CorporateInvoicesView = () => {
  const [invoices, setInvoices] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [filterStatus, setFilterStatus] = useState('all');
  const [message, setMessage] = useState('');
  const [running, setRunning] = useState(false);
  const [selectedInvoice, setSelectedInvoice] = useState(null);
  const [paymentInvoice, setPaymentInvoice] = useState(null);
  const [paymentForm, setPaymentForm] = useState({ amount: '', paymentMethod: 'bank_transfer', paymentReference: '', notes: '' });
  const [settingsAccount, setSettingsAccount] = useState(null);
  const [settingsForm, setSettingsForm] = useState({});

  const loadData = useCallback(async () => {
    try {
      const params = filterStatus === 'all' ? {} : { status: filterStatus };
      const [invoiceResponse, accountResponse] = await Promise.all([
        adminAPI.getCorporateInvoices(params),
        adminAPI.getCorporateBillingAccounts()
      ]);
      setInvoices(invoiceResponse.data || []);
      setAccounts(accountResponse.data || []);
    } catch (error) {
      console.error('Failed to load corporate invoices:', error);
      setMessage(error.message || 'Unable to load corporate invoices.');
    }
  }, [filterStatus]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const money = (invoice, amount) => `${invoice.currency || 'USD'} ${Number(amount || 0).toFixed(2)}`;
  const outstanding = invoices.filter(invoice => ['sent', 'overdue'].includes(invoice.status));
  const outstandingTotal = outstanding.reduce((sum, invoice) => sum + Number(invoice.amountDue || invoice.total || 0), 0);
  const accountsOnHold = accounts.filter(account => account.billingHold?.active).length;

  const runInvoicing = async () => {
    try {
      setRunning(true);
      const response = await adminAPI.runCorporateInvoicing();
      const summary = response.data?.invoicing || {};
      const reminders = response.data?.reminders || {};
      setMessage(`Billing run for ${summary.period}: ${summary.created || 0} invoice(s) created, ${summary.existing || 0} already issued, ${reminders.actioned || 0} reminder step(s) applied.`);
      await loadData();
    } catch (error) {
      setMessage(error.message || 'Unable to run corporate invoicing.');
    } finally {
      setRunning(false);
    }
  };

  const printInvoice = async (invoice) => {
    const printWindow = window.open('', '_blank');
    try {
      const html = await adminAPI.getCorporateInvoiceHtml(invoice._id);
      if (!printWindow) throw new Error('Allow pop-ups to print invoices.');
      printWindow.document.open();
      printWindow.document.write(html);
      printWindow.document.close();
      printWindow.focus();
      setTimeout(() => printWindow.print(), 300);
    } catch (error) {
      if (printWindow) printWindow.close();
      setMessage(error.message || 'Unable to print invoice.');
    }
  };

  const openPayment = (invoice) => {
    setPaymentInvoice(invoice);
    setPaymentForm({
      amount: String(invoice.amountDue ?? invoice.total ?? ''),
      paymentMethod: 'bank_transfer',
      paymentReference: '',
      notes: ''
    });
  };

  const submitPayment = async (event) => {
    event.preventDefault();
    try {
      await adminAPI.updateCorporateInvoiceStatus(paymentInvoice._id, {
        status: 'paid',
        amount: Number(paymentForm.amount),
        paymentMethod: paymentForm.paymentMethod,
        paymentReference: paymentForm.paymentReference,
        notes: paymentForm.notes || undefined
      });
      setMessage(`Payment recorded for ${paymentInvoice.invoiceNumber}.`);
      setPaymentInvoice(null);
      await loadData();
    } catch (error) {
      setMessage(error.message || 'Unable to record payment.');
    }
  };

  const changeStatus = async (invoice, status) => {
    if (status === 'cancelled' && !window.confirm(`Cancel ${invoice.invoiceNumber}? Its bookings will be billed on the next invoice.`)) return;
    try {
      await adminAPI.updateCorporateInvoiceStatus(invoice._id, { status });
      setMessage(`${invoice.invoiceNumber} marked ${status}.`);
      await loadData();
    } catch (error) {
      setMessage(error.message || 'Unable to update invoice.');
    }
  };

  const openSettings = (account) => {
    const form = {
      paymentTerms: account.paymentTerms || 'net_30',
      creditLimit: String(account.creditLimit ?? 0),
      enabled: account.invoicing?.enabled !== false
    };
    INVOICING_SETTING_FIELDS.forEach(field => {
      form[field.key] = formatSettingValue(field, account.invoicing?.[field.key]);
    });
    setSettingsAccount(account);
    setSettingsForm(form);
  };

  const submitSettings = async (event) => {
    event.preventDefault();
    const invoicing = { enabled: settingsForm.enabled };
    INVOICING_SETTING_FIELDS.forEach(field => {
      const raw = settingsForm[field.key];
      invoicing[field.key] = raw === '' ? null : (field.percent ? Number(raw) / 100 : Number(raw));
    });
    try {
      await adminAPI.updateCorporateInvoicingSettings(settingsAccount._id, {
        paymentTerms: settingsForm.paymentTerms,
        creditLimit: Number(settingsForm.creditLimit || 0),
        invoicing
      });
      setMessage(`Invoicing terms saved for ${settingsAccount.companyName}.`);
      setSettingsAccount(null);
      await loadData();
    } catch (error) {
      setMessage(error.message || 'Unable to save invoicing terms.');
    }
  };

  const statusBadge = (status) => <span className={`status-badge status-${status}`}>{status}</span>;

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Corporate Invoices</h1>
            <p className="page-subtitle">Month-end consolidated billing, payments and account terms</p>
          </div>
          <div className="topbar-right">
            <button className="btn-secondary" onClick={loadData}><RefreshCw className="icon" /> Refresh</button>
            <button className="btn-primary" onClick={runInvoicing} disabled={running}>
              <FileText className="icon" /> {running ? 'Running...' : 'Run Billing Now'}
            </button>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={message} onClose={() => setMessage('')} />

        <div className="stats-grid stats-grid-4">
          <StatCard title="Outstanding" value={`$${outstandingTotal.toLocaleString(undefined, { maximumFractionDigits: 2 })}`} icon={<DollarSign className="icon" />} color="accent" />
          <StatCard title="Unpaid Invoices" value={outstanding.length} icon={<Clock className="icon" />} color="primary" />
          <StatCard title="Overdue" value={invoices.filter(invoice => invoice.status === 'overdue').length} icon={<AlertCircle className="icon" />} color="error" />
          <StatCard title="Accounts On Hold" value={accountsOnHold} icon={<Ban className="icon" />} color="error" />
        </div>

        <div className="filters-bar">
          <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="filter-select">
            <option value="all">All Status</option>
            <option value="draft">Draft</option>
            <option value="sent">Sent</option>
            <option value="overdue">Overdue</option>
            <option value="paid">Paid</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </div>

        <div className="data-table-container">
          <table className="data-table">
            <thead>
              <tr>
                <th>Invoice</th>
                <th>Company</th>
                <th>Period</th>
                <th>Total</th>
                <th>Amount Due</th>
                <th>Due Date</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((invoice) => (
                <tr key={invoice._id}>
                  <td><span className="payment-id">{invoice.invoiceNumber}</span></td>
                  <td>{invoice.corporateAccount?.companyName || '-'}</td>
                  <td>{invoice.billingPeriod?.start ? new Date(invoice.billingPeriod.start).toLocaleDateString(undefined, { month: 'short', year: 'numeric' }) : '-'}</td>
                  <td className="amount-cell">{money(invoice, invoice.total)}</td>
                  <td className="amount-cell">{['paid', 'cancelled'].includes(invoice.status) ? '-' : money(invoice, invoice.amountDue)}</td>
                  <td>{invoice.dueDate ? new Date(invoice.dueDate).toLocaleDateString() : '-'}</td>
                  <td>{statusBadge(invoice.status)}</td>
                  <td>
                    <div className="action-buttons">
                      <button className="action-btn" title="View" onClick={() => setSelectedInvoice(invoice)}><Eye className="icon" /></button>
                      <button className="action-btn" title="Print" onClick={() => printInvoice(invoice)}><FileText className="icon" /></button>
                      {invoice.status === 'draft' && (
                        <button className="action-btn" title="Issue to client" onClick={() => changeStatus(invoice, 'sent')}><Mail className="icon" /></button>
                      )}
                      {['sent', 'overdue'].includes(invoice.status) && (
                        <button className="action-btn success" title="Record payment" onClick={() => openPayment(invoice)}><CheckCircle className="icon" /></button>
                      )}
                      {['draft', 'sent', 'overdue'].includes(invoice.status) && (
                        <button className="action-btn" title="Cancel invoice" onClick={() => changeStatus(invoice, 'cancelled')}><XCircle className="icon" /></button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {invoices.length === 0 && (
                <tr><td colSpan="8">No corporate invoices found.</td></tr>
              )}
            </tbody>
          </table>
        </div>

        <h2 className="page-title" style={{ marginTop: 32 }}>Account Invoicing Terms</h2>
        <div className="data-table-container">
          <table className="data-table">
            <thead>
              <tr>
                <th>Company</th>
                <th>Status</th>
                <th>Terms</th>
                <th>Credit Limit</th>
                <th>Balance</th>
                <th>Late Fee / Month</th>
                <th>Billing Hold</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((account) => (
                <tr key={account._id}>
                  <td>{account.companyName}</td>
                  <td>{statusBadge(account.status)}</td>
                  <td>{String(account.paymentTerms || '').replace('net_', 'Net ')}</td>
                  <td className="amount-cell">${Number(account.creditLimit || 0).toLocaleString()}</td>
                  <td className="amount-cell">${Number(account.currentBalance || 0).toLocaleString()}</td>
                  <td>{formatSettingValue({ percent: true }, account.effectiveSettings?.lateFeeRatePerMonth)}%</td>
                  <td>{account.billingHold?.active ? (account.billingHold.reason || 'On hold') : '-'}</td>
                  <td>
                    <button className="action-btn" title="Edit invoicing terms" onClick={() => openSettings(account)}><Edit className="icon" /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {selectedInvoice && (
        <div className="modal-overlay" onClick={() => setSelectedInvoice(null)}>
          <div className="modal-content payment-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h2>{selectedInvoice.invoiceNumber}</h2>
                <p className="modal-kicker">{selectedInvoice.corporateAccount?.companyName}</p>
              </div>
              <button className="modal-close" onClick={() => setSelectedInvoice(null)}><XCircle className="icon" /></button>
            </div>
            <div className="modal-body">
              <div className="detail-grid">
                <div><span>Status</span><strong>{selectedInvoice.status}</strong></div>
                <div><span>Source</span><strong>{selectedInvoice.source === 'month_end' ? 'Month-end' : 'Manual'}</strong></div>
                <div><span>Issued</span><strong>{selectedInvoice.issuedAt ? new Date(selectedInvoice.issuedAt).toLocaleDateString() : '-'}</strong></div>
                <div><span>Due</span><strong>{selectedInvoice.dueDate ? new Date(selectedInvoice.dueDate).toLocaleDateString() : '-'}</strong></div>
                <div><span>Subtotal</span><strong>{money(selectedInvoice, selectedInvoice.subtotal)}</strong></div>
                <div><span>Tax</span><strong>{money(selectedInvoice, selectedInvoice.taxAmount)}</strong></div>
                <div><span>Late fee</span><strong>{money(selectedInvoice, selectedInvoice.lateFee)}</strong></div>
                <div><span>Total</span><strong>{money(selectedInvoice, selectedInvoice.total)}</strong></div>
                <div><span>Amount due now</span><strong>{money(selectedInvoice, selectedInvoice.amountDue)}{selectedInvoice.earlyPaymentApplies ? ' (early discount)' : ''}</strong></div>
                <div><span>Paid</span><strong>{selectedInvoice.paidAt ? `${money(selectedInvoice, selectedInvoice.amountPaid)} on ${new Date(selectedInvoice.paidAt).toLocaleDateString()}` : '-'}</strong></div>
              </div>
              <div className="data-table-container">
                <table className="data-table">
                  <thead>
                    <tr><th>Date</th><th>Job ID</th><th>Route</th><th>Amount</th></tr>
                  </thead>
                  <tbody>
                    {(selectedInvoice.items || []).map((item, index) => (
                      <tr key={item._id || index}>
                        <td>{item.date ? new Date(item.date).toLocaleDateString() : ''}</td>
                        <td><span className="booking-ref">{item.bookingReference}</span></td>
                        <td>{item.description}</td>
                        <td className="amount-cell">{money(selectedInvoice, item.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" onClick={() => printInvoice(selectedInvoice)}><FileText className="icon" /> Print</button>
              <button className="btn-primary" onClick={() => setSelectedInvoice(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {paymentInvoice && (
        <div className="modal-overlay" onClick={() => setPaymentInvoice(null)}>
          <div className="modal-content payment-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h2>Record Payment</h2>
                <p className="modal-kicker">{paymentInvoice.invoiceNumber} · {paymentInvoice.corporateAccount?.companyName}</p>
              </div>
              <button className="modal-close" onClick={() => setPaymentInvoice(null)}><XCircle className="icon" /></button>
            </div>
            <form onSubmit={submitPayment}>
              <div className="modal-body">
                <div className="reconciliation-summary">
                  <div><span>Total</span><strong>{money(paymentInvoice, paymentInvoice.total)}</strong></div>
                  <div><span>Due now</span><strong>{money(paymentInvoice, paymentInvoice.amountDue)}</strong></div>
                  <div><span>Early discount</span><strong>{paymentInvoice.earlyPaymentApplies ? money(paymentInvoice, paymentInvoice.discountAmount) : '-'}</strong></div>
                </div>
                <div className="builder-form-grid">
                  <label>
                    Amount received
                    <input type="number" min="0" step="0.01" required value={paymentForm.amount} onChange={(e) => setPaymentForm(prev => ({ ...prev, amount: e.target.value }))} />
                  </label>
                  <label>
                    Method
                    <select value={paymentForm.paymentMethod} onChange={(e) => setPaymentForm(prev => ({ ...prev, paymentMethod: e.target.value }))}>
                      <option value="bank_transfer">Bank transfer</option>
                      <option value="ecocash">EcoCash merchant</option>
                      <option value="cheque">Cheque</option>
                      <option value="other">Other</option>
                    </select>
                  </label>
                  <label className="span-2">
                    Payment reference
                    <input required value={paymentForm.paymentReference} onChange={(e) => setPaymentForm(prev => ({ ...prev, paymentReference: e.target.value }))} placeholder="Bank or EcoCash reference" />
                  </label>
                  <label className="span-2">
                    Note
                    <textarea rows="2" value={paymentForm.notes} onChange={(e) => setPaymentForm(prev => ({ ...prev, notes: e.target.value }))} />
                  </label>
                </div>
              </div>
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setPaymentInvoice(null)}>Cancel</button>
                <button type="submit" className="btn-primary"><CheckCircle className="icon" /> Mark Paid</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {settingsAccount && (
        <div className="modal-overlay" onClick={() => setSettingsAccount(null)}>
          <div className="modal-content payment-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h2>Invoicing Terms</h2>
                <p className="modal-kicker">{settingsAccount.companyName} · leave a field blank to use the platform default</p>
              </div>
              <button className="modal-close" onClick={() => setSettingsAccount(null)}><XCircle className="icon" /></button>
            </div>
            <form onSubmit={submitSettings}>
              <div className="modal-body">
                <div className="builder-form-grid">
                  <label>
                    Payment terms
                    <select value={settingsForm.paymentTerms} onChange={(e) => setSettingsForm(prev => ({ ...prev, paymentTerms: e.target.value }))}>
                      <option value="immediate">Immediate</option>
                      <option value="net_7">Net 7</option>
                      <option value="net_15">Net 15</option>
                      <option value="net_30">Net 30</option>
                      <option value="net_60">Net 60</option>
                      <option value="net_90">Net 90</option>
                    </select>
                  </label>
                  <label>
                    Credit limit (USD)
                    <input type="number" min="0" step="0.01" value={settingsForm.creditLimit} onChange={(e) => setSettingsForm(prev => ({ ...prev, creditLimit: e.target.value }))} />
                  </label>
                  {INVOICING_SETTING_FIELDS.map(field => (
                    <label key={field.key}>
                      {field.label}
                      <input
                        type="number"
                        min="0"
                        step={field.percent ? '0.01' : '1'}
                        value={settingsForm[field.key] ?? ''}
                        onChange={(e) => setSettingsForm(prev => ({ ...prev, [field.key]: e.target.value }))}
                        placeholder={formatSettingValue(field, settingsAccount.effectiveSettings?.[field.key])}
                      />
                    </label>
                  ))}
                  <label className="checkbox-row span-2">
                    <input type="checkbox" checked={settingsForm.enabled} onChange={(e) => setSettingsForm(prev => ({ ...prev, enabled: e.target.checked }))} />
                    <span>Include this account in month-end invoicing</span>
                  </label>
                </div>
              </div>
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setSettingsAccount(null)}>Cancel</button>
                <button type="submit" className="btn-primary"><Check className="icon" /> Save Terms</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
};

// ============ Disputes View ============
const DisputesView = ({ onDisputesChanged }) => {
  const [disputes, setDisputes] = useState([]);
  const [filterStatus, setFilterStatus] = useState('all');
  const [selectedDispute, setSelectedDispute] = useState(null);
  const [showDisputeModal, setShowDisputeModal] = useState(false);
  const [resolutionText, setResolutionText] = useState('');
  const [resolutionOutcome, setResolutionOutcome] = useState('');
  const [refundAmount, setRefundAmount] = useState('');
  const [disputeMessage, setDisputeMessage] = useState('');

  const loadDisputes = useCallback(async () => {
    try {
      const response = await adminAPI.getDisputes(filterStatus === 'all' ? {} : { status: filterStatus });
      // Each row is a platform dispute claim serialized by the admin API.
      setDisputes((response.data || []).map(dispute => ({
        id: dispute._id,
        claimRef: dispute.claimReference,
        bookingId: dispute.bookingId,
        bookingRef: dispute.bookingReference || dispute.claimReference || dispute.bookingId,
        complainant: dispute.complainant?.name || 'N/A',
        complainantType: dispute.complainant?.role || 'shipper',
        respondent: dispute.respondent?.name || 'N/A',
        type: dispute.category || 'dispute',
        status: dispute.status || 'open',
        priority: dispute.priority || 'medium',
        amount: Number(dispute.amount || 0),
        description: dispute.description || '',
        resolution: dispute.resolution,
        escrowStatus: dispute.escrowStatus,
        createdAt: dispute.createdAt
      })));
      onDisputesChanged?.();
    } catch (error) {
      console.error('Failed to load disputes:', error);
      setDisputes([]);
      setDisputeMessage(error.message || 'Unable to load disputes.');
    }
  }, [filterStatus, onDisputesChanged]);

  useEffect(() => {
    loadDisputes();
  }, [loadDisputes]);

  const filteredDisputes = filterStatus === 'all' ? disputes : disputes.filter(d => d.status === filterStatus);

  const getStatusBadge = (status) => {
    const config = {
      open: { class: 'status-open', label: 'Open' },
      investigating: { class: 'status-investigating', label: 'Investigating' },
      resolved: { class: 'status-resolved', label: 'Resolved' },
      closed: { class: 'status-closed', label: 'Closed' }
    };
    const c = config[status] || config.open;
    return <span className={`status-badge ${c.class}`}>{c.label}</span>;
  };

  const getPriorityBadge = (priority) => {
    const config = {
      high: { class: 'priority-high', label: 'High' },
      medium: { class: 'priority-medium', label: 'Medium' },
      low: { class: 'priority-low', label: 'Low' }
    };
    const c = config[priority] || config.medium;
    return <span className={`priority-badge ${c.class}`}>{c.label}</span>;
  };

  const handleViewDispute = (dispute) => {
    setSelectedDispute(dispute);
    setResolutionText(dispute.resolution || '');
    setDisputeMessage('');
    setShowDisputeModal(true);
  };

  const handleResolveDispute = async (dispute = selectedDispute) => {
    const resolution = resolutionText.trim();
    if (!resolution) {
      setDisputeMessage('Resolution details are required before closing a dispute.');
      return;
    }
    if (!resolution || !dispute) return;
    const outcomeLabel = {
      favor_complainant: 'Ruled in favour of complainant',
      favor_respondent: 'Ruled in favour of respondent',
      partial: 'Partial resolution'
    }[resolutionOutcome];
    if (!outcomeLabel) {
      setDisputeMessage('Choose an outcome so the held escrow can be settled.');
      return;
    }
    const splitPercentage = Number(refundAmount);
    if (resolutionOutcome === 'partial' && !(splitPercentage > 0 && splitPercentage < 100)) {
      setDisputeMessage('Enter the shipper refund percentage (between 0 and 100) for a partial resolution.');
      return;
    }
    try {
      await adminAPI.resolveDispute(dispute.id, {
        resolution: `${outcomeLabel}: ${resolution}`,
        outcome: resolutionOutcome,
        splitPercentage: resolutionOutcome === 'partial' ? splitPercentage : undefined
      });
      setShowDisputeModal(false);
      setSelectedDispute(null);
      setResolutionText('');
      setResolutionOutcome('');
      setRefundAmount('');
      await loadDisputes();
      onDisputesChanged?.();
      setDisputeMessage(`Dispute ${dispute.bookingRef || dispute.id} resolved.`);
    } catch (error) {
      setDisputeMessage(error.message || 'Unable to resolve dispute.');
    }
  };

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Disputes</h1>
            <p className="page-subtitle">{filteredDisputes.filter(d => !['resolved', 'closed'].includes(d.status)).length} open disputes</p>
          </div>
          <div className="topbar-right">
            <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="filter-select">
              <option value="all">All Status</option>
              <option value="open">Open</option>
              <option value="investigating">Investigating</option>
              <option value="resolved">Resolved</option>
              <option value="closed">Closed</option>
            </select>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={disputeMessage} onClose={() => setDisputeMessage('')} />
        {/* Disputes Stats */}
        <div className="stats-grid stats-grid-4">
          <StatCard title="Open" value={disputes.filter(d => d.status === 'open').length} icon={<AlertCircle className="icon" />} color="error" />
          <StatCard title="Investigating" value={disputes.filter(d => d.status === 'investigating').length} icon={<Search className="icon" />} color="accent" />
          <StatCard title="Resolved" value={disputes.filter(d => d.status === 'resolved').length} icon={<CheckCircle className="icon" />} color="success" />
          <StatCard title="Unattended" value={disputes.filter(d => !['resolved', 'closed'].includes(d.status)).length} icon={<Clock className="icon" />} color="primary" />
        </div>

        {/* Disputes List */}
        <div className="disputes-list">
          {!filteredDisputes.length && (
            <div className="empty-state">No disputes match the selected status.</div>
          )}
          {filteredDisputes.map((dispute) => (
            <div key={dispute.id} className="dispute-card">
              <div className="dispute-header">
                <div className="dispute-info">
                  <span className="dispute-id">Dispute</span>
                  <span className="booking-ref">{dispute.bookingRef}</span>
                </div>
                <div className="dispute-badges">
                  {getPriorityBadge(dispute.priority)}
                  {getStatusBadge(dispute.status)}
                </div>
              </div>

              <div className="dispute-parties">
                <div className="party complainant">
                  <span className="party-label">Complainant ({dispute.complainantType})</span>
                  <span className="party-name">{dispute.complainant}</span>
                </div>
                <span className="vs-label">vs</span>
                <div className="party respondent">
                  <span className="party-label">Respondent</span>
                  <span className="party-name">{dispute.respondent}</span>
                </div>
              </div>

              <div className="dispute-details">
                <div className="dispute-type">
                  <AlertCircle className="icon" />
                  <span>{dispute.type.replace(/_/g, ' ')}</span>
                </div>
                {dispute.amount > 0 && (
                  <div className="dispute-amount">
                    <DollarSign className="icon" />
                    <span>Claim: ${dispute.amount}</span>
                  </div>
                )}
                <div className="dispute-date">
                  <Calendar className="icon" />
                  <span>{new Date(dispute.createdAt).toLocaleDateString()}</span>
                </div>
              </div>

              <p className="dispute-description">{dispute.description}</p>

              {dispute.resolution && (
                <div className="dispute-resolution">
                  <CheckCircle className="icon" />
                  <span>{dispute.resolution}</span>
                </div>
              )}

              <div className="dispute-actions">
                <button className="btn-secondary" onClick={() => handleViewDispute(dispute)}>
                  View Details
                </button>
                {!['resolved', 'closed'].includes(dispute.status) && (
                  <>
                    <button className="btn-secondary" onClick={() => window.location.href = `mailto:?subject=Dispute ${dispute.id}&body=Booking ${dispute.bookingRef}`}>
                      <MessageSquare className="icon" /> Contact Parties
                    </button>
                    <button className="btn-primary" onClick={() => handleViewDispute(dispute)}>
                      Resolve
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Dispute Resolution Modal */}
      {showDisputeModal && selectedDispute && (
        <div className="modal-overlay" onClick={() => setShowDisputeModal(false)}>
          <div className="modal-content dispute-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Dispute Details - {selectedDispute.bookingRef}</h2>
              <button className="modal-close" onClick={() => setShowDisputeModal(false)}>
                <XCircle className="icon" />
              </button>
            </div>
            <div className="modal-body">
              <div className="dispute-full-details">
                <div className="detail-row">
                  <label>Booking Reference:</label>
                  <span>{selectedDispute.bookingRef}</span>
                </div>
                <div className="detail-row">
                  <label>Type:</label>
                  <span>{selectedDispute.type.replace(/_/g, ' ')}</span>
                </div>
                <div className="detail-row">
                  <label>Claim Amount:</label>
                  <span>${selectedDispute.amount}</span>
                </div>
                <div className="detail-row">
                  <label>Description:</label>
                  <p>{selectedDispute.description}</p>
                </div>
              </div>

              {!['resolved', 'closed'].includes(selectedDispute.status) && (
                <div className="resolution-form">
                  <h3>Resolution</h3>
                  <textarea placeholder="Enter resolution details..." rows={4} value={resolutionText} onChange={e => setResolutionText(e.target.value)}></textarea>
                  <div className="resolution-options">
                    <label>
                      <input type="radio" name="resolution" value="favor_complainant" checked={resolutionOutcome === 'favor_complainant'} onChange={() => setResolutionOutcome('favor_complainant')} />
                      Rule in favor of complainant
                    </label>
                    <label>
                      <input type="radio" name="resolution" value="favor_respondent" checked={resolutionOutcome === 'favor_respondent'} onChange={() => setResolutionOutcome('favor_respondent')} />
                      Rule in favor of respondent
                    </label>
                    <label>
                      <input type="radio" name="resolution" value="partial" checked={resolutionOutcome === 'partial'} onChange={() => setResolutionOutcome('partial')} />
                      Partial resolution
                    </label>
                  </div>
                  {resolutionOutcome === 'partial' && (
                    <div className="refund-input">
                      <label>Shipper refund (% of escrow, remainder released to transporter):</label>
                      <input type="number" min="1" max="99" step="1" placeholder="50" value={refundAmount} onChange={e => setRefundAmount(e.target.value)} />
                    </div>
                  )}
                </div>
              )}

              <div className="modal-actions">
                <button className="btn-secondary" onClick={() => setShowDisputeModal(false)}>Cancel</button>
                {!['resolved', 'closed'].includes(selectedDispute.status) && (
                  <button className="btn-primary" onClick={() => handleResolveDispute(selectedDispute)}>Submit Resolution</button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

// ============ Monetization View ============
const MonetizationView = () => {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState({
    plans: [],
    commissionRules: [],
    subscriptions: [],
    ledgerSummary: [],
    payouts: []
  });
  const [monetizationMessage, setMonetizationMessage] = useState('');
  const [showPlanBuilder, setShowPlanBuilder] = useState(false);
  const [showRuleBuilder, setShowRuleBuilder] = useState(false);
  const [showSubscriptionManager, setShowSubscriptionManager] = useState(false);
  const [showPayoutManager, setShowPayoutManager] = useState(false);
  const [editingPlan, setEditingPlan] = useState(null);
  const [editingRule, setEditingRule] = useState(null);
  const [editingSubscription, setEditingSubscription] = useState(null);
  const [editingPayout, setEditingPayout] = useState(null);
  const [subscriptionUsers, setSubscriptionUsers] = useState([]);
  const [subscriptionForm, setSubscriptionForm] = useState({
    user: '',
    plan: '',
    status: 'active',
    paymentStatus: 'pending',
    paymentMethod: '',
    paymentReference: '',
    amount: '',
    currency: 'USD',
    currentPeriodEnd: '',
    nextBillingAt: '',
    seatsIncluded: 1,
    seatsUsed: 1
  });
  const [planForm, setPlanForm] = useState({
    code: 'transporter_custom',
    name: 'Transporter Custom',
    audience: 'transporter',
    description: '',
    price: 25,
    joiningFee: 0,
    currency: 'USD',
    billingCycle: 'monthly',
    trialDays: 0,
    vehicles: 1,
    drivers: 1,
    fleetAssets: 1,
    corporateSeats: 1,
    monthlyBookings: 25,
    apiAccess: false,
    priorityMatching: false,
    shipmentCommissionDiscount: 0,
    rentalCommissionDiscount: 0,
    features: '',
    sortOrder: 100,
    active: true
  });
  const [ruleForm, setRuleForm] = useState({
    code: 'shipment_custom',
    name: 'Shipment Custom Rule',
    target: 'shipment',
    audience: 'all',
    paymentMethod: 'all',
    accountTier: 'all',
    platformFeeRate: 0.12,
    transporterCommissionRate: 0.15,
    rentalCommissionRate: 0.10,
    minimumFee: 5,
    maximumFee: '',
    priority: 50,
    effectiveFrom: '',
    effectiveTo: '',
    notes: '',
    enabled: true
  });
  const [payoutForm, setPayoutForm] = useState({
    status: 'pending',
    method: 'bank_transfer',
    gatewayReference: '',
    failureReason: '',
    accountName: '',
    accountNumber: '',
    bankName: '',
    phone: ''
  });

  const loadMonetization = async () => {
    setLoading(true);
    try {
      setMonetizationMessage('');
      const response = await adminAPI.getMonetization();
      setData(response.data || {});
    } catch (error) {
      setMonetizationMessage(error.message || 'Unable to load monetization settings.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadMonetization();
  }, []);

  const updatePlanField = (field, value) => setPlanForm(form => ({ ...form, [field]: value }));
  const updateRuleField = (field, value) => setRuleForm(form => ({ ...form, [field]: value }));
  const updateSubscriptionField = (field, value) => setSubscriptionForm(form => ({ ...form, [field]: value }));

  const formatDateInput = (value) => {
    if (!value) return '';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
  };

  const getPlanId = (plan) => plan?._id || plan?.id || '';
  const getUserId = (user) => user?._id || user?.id || '';

  const resetPlanForm = () => {
    setEditingPlan(null);
    setPlanForm({
      code: 'transporter_custom',
      name: 'Transporter Custom',
      audience: 'transporter',
      description: '',
      price: 25,
      joiningFee: 0,
      currency: 'USD',
      billingCycle: 'monthly',
      trialDays: 0,
      vehicles: 1,
      drivers: 1,
      fleetAssets: 1,
      corporateSeats: 1,
      monthlyBookings: 25,
      apiAccess: false,
      priorityMatching: false,
      shipmentCommissionDiscount: 0,
      rentalCommissionDiscount: 0,
      features: '',
      sortOrder: 100,
      active: true
    });
  };

  const openPlanBuilder = (plan = null) => {
    if (!plan) {
      resetPlanForm();
      setShowPlanBuilder(true);
      return;
    }

    setEditingPlan(plan);
    setPlanForm({
      code: plan.code || '',
      name: plan.name || '',
      audience: plan.audience || 'transporter',
      description: plan.description || '',
      price: plan.price ?? 0,
      joiningFee: plan.joiningFee ?? 0,
      currency: plan.currency || 'USD',
      billingCycle: plan.billingCycle || 'monthly',
      trialDays: plan.trialDays ?? 0,
      vehicles: plan.limits?.vehicles ?? 1,
      drivers: plan.limits?.drivers ?? 1,
      fleetAssets: plan.limits?.fleetAssets ?? 1,
      corporateSeats: plan.limits?.corporateSeats ?? 1,
      monthlyBookings: plan.limits?.monthlyBookings ?? 25,
      apiAccess: Boolean(plan.limits?.apiAccess),
      priorityMatching: Boolean(plan.limits?.priorityMatching),
      shipmentCommissionDiscount: plan.commissionAdjustments?.shipmentCommissionDiscount ?? 0,
      rentalCommissionDiscount: plan.commissionAdjustments?.rentalCommissionDiscount ?? 0,
      features: Array.isArray(plan.features) ? plan.features.join('\n') : '',
      sortOrder: plan.sortOrder ?? 100,
      active: Boolean(plan.active)
    });
    setShowPlanBuilder(true);
  };

  const resetRuleForm = () => {
    setEditingRule(null);
    setRuleForm({
      code: 'shipment_custom',
      name: 'Shipment Custom Rule',
      target: 'shipment',
      audience: 'all',
      paymentMethod: 'all',
      accountTier: 'all',
      platformFeeRate: 0.12,
      transporterCommissionRate: 0.15,
      rentalCommissionRate: 0.10,
      minimumFee: 5,
      maximumFee: '',
      priority: 50,
      effectiveFrom: '',
      effectiveTo: '',
      notes: '',
      enabled: true
    });
  };

  const openRuleBuilder = (rule = null) => {
    if (!rule) {
      resetRuleForm();
      setShowRuleBuilder(true);
      return;
    }

    setEditingRule(rule);
    setRuleForm({
      code: rule.code || '',
      name: rule.name || '',
      target: rule.target || 'shipment',
      audience: rule.audience || 'all',
      paymentMethod: rule.paymentMethod || 'all',
      accountTier: rule.accountTier || 'all',
      platformFeeRate: rule.platformFeeRate ?? 0,
      transporterCommissionRate: rule.transporterCommissionRate ?? 0,
      rentalCommissionRate: rule.rentalCommissionRate ?? 0,
      minimumFee: rule.minimumFee ?? 0,
      maximumFee: rule.maximumFee ?? '',
      priority: rule.priority ?? 100,
      effectiveFrom: formatDateInput(rule.effectiveFrom),
      effectiveTo: formatDateInput(rule.effectiveTo),
      notes: rule.notes || '',
      enabled: Boolean(rule.enabled)
    });
    setShowRuleBuilder(true);
  };

  const openPayoutManager = (payout, nextStatus = '') => {
    setEditingPayout(payout);
    setPayoutForm({
      status: nextStatus || payout.status || 'pending',
      method: payout.method || 'bank_transfer',
      gatewayReference: payout.gatewayReference || '',
      failureReason: payout.failureReason || '',
      accountName: payout.destination?.accountName || '',
      accountNumber: payout.destination?.accountNumber || '',
      bankName: payout.destination?.bankName || '',
      phone: payout.destination?.phone || ''
    });
    setShowPayoutManager(true);
  };

  const loadSubscriptionUsers = async () => {
    try {
      const response = await adminAPI.getUsers({ limit: 200 });
      setSubscriptionUsers(response.data || []);
    } catch (error) {
      setSubscriptionUsers([]);
      setMonetizationMessage(error.message || 'Unable to load users for subscription management.');
    }
  };

  const openSubscriptionManager = async (subscription = null) => {
    const plans = data.plans || [];
    const selectedPlan = subscription?.plan || plans[0] || {};
    const defaultPeriodEnd = new Date();
    defaultPeriodEnd.setMonth(defaultPeriodEnd.getMonth() + 1);

    setEditingSubscription(subscription);
    setSubscriptionForm({
      user: getUserId(subscription?.user),
      plan: getPlanId(selectedPlan),
      status: subscription?.status || 'active',
      paymentStatus: subscription?.payment?.status || (Number(selectedPlan.price || 0) > 0 ? 'pending' : 'not_required'),
      paymentMethod: subscription?.payment?.method || '',
      paymentReference: subscription?.payment?.reference || '',
      amount: subscription?.amount ?? selectedPlan.price ?? '',
      currency: subscription?.currency || selectedPlan.currency || 'USD',
      currentPeriodEnd: formatDateInput(subscription?.currentPeriodEnd || defaultPeriodEnd),
      nextBillingAt: formatDateInput(subscription?.nextBillingAt || subscription?.currentPeriodEnd || defaultPeriodEnd),
      seatsIncluded: subscription?.seats?.included || selectedPlan.limits?.corporateSeats || 1,
      seatsUsed: subscription?.seats?.used || 1
    });
    await loadSubscriptionUsers();
    setShowSubscriptionManager(true);
  };

  const handleSubscriptionPlanChange = (planId) => {
    const plan = (data.plans || []).find(item => getPlanId(item) === planId);
    setSubscriptionForm(form => ({
      ...form,
      plan: planId,
      amount: plan?.price ?? form.amount,
      currency: plan?.currency || form.currency,
      paymentStatus: Number(plan?.price || 0) > 0 ? form.paymentStatus || 'pending' : 'not_required',
      seatsIncluded: plan?.limits?.corporateSeats || form.seatsIncluded || 1
    }));
  };

  const savePlan = async () => {
    try {
      const payload = {
        ...planForm,
        price: Number(planForm.price),
        joiningFee: Number(planForm.joiningFee || 0),
        trialDays: Number(planForm.trialDays),
        sortOrder: Number(planForm.sortOrder || 100),
        currency: String(planForm.currency || 'USD').toUpperCase(),
        features: String(planForm.features || '')
          .split('\n')
          .map(feature => feature.trim())
          .filter(Boolean),
        limits: {
          vehicles: Number(planForm.vehicles || 1),
          drivers: Number(planForm.drivers || 1),
          fleetAssets: Number(planForm.fleetAssets || 1),
          corporateSeats: Number(planForm.corporateSeats || 1),
          monthlyBookings: Number(planForm.monthlyBookings || 25),
          apiAccess: Boolean(planForm.apiAccess),
          priorityMatching: Boolean(planForm.priorityMatching)
        },
        commissionAdjustments: {
          shipmentCommissionDiscount: Number(planForm.shipmentCommissionDiscount || 0),
          rentalCommissionDiscount: Number(planForm.rentalCommissionDiscount || 0)
        }
      };
      if (editingPlan) await adminAPI.updatePlan(editingPlan._id, payload);
      else await adminAPI.savePlan(payload);
      await loadMonetization();
      setMonetizationMessage(editingPlan ? 'Plan updated.' : 'Plan saved.');
      setShowPlanBuilder(false);
      setEditingPlan(null);
    } catch (error) {
      setMonetizationMessage(error.message || 'Unable to save plan.');
    }
  };

  const saveCommissionRule = async () => {
    try {
      const payload = {
        ...ruleForm,
        platformFeeRate: Number(ruleForm.platformFeeRate),
        transporterCommissionRate: Number(ruleForm.transporterCommissionRate),
        rentalCommissionRate: Number(ruleForm.rentalCommissionRate),
        minimumFee: Number(ruleForm.minimumFee),
        maximumFee: ruleForm.maximumFee === '' ? null : Number(ruleForm.maximumFee),
        priority: Number(ruleForm.priority),
        effectiveFrom: ruleForm.effectiveFrom || null,
        effectiveTo: ruleForm.effectiveTo || null
      };
      if (editingRule) await adminAPI.updateCommissionRule(editingRule._id, payload);
      else await adminAPI.saveCommissionRule(payload);
      await loadMonetization();
      setMonetizationMessage(editingRule ? 'Commission rule updated.' : 'Commission rule saved.');
      setShowRuleBuilder(false);
      setEditingRule(null);
    } catch (error) {
      setMonetizationMessage(error.message || 'Unable to save commission rule.');
    }
  };

  // Shared by the one-click actions below: confirm, run, reload, report the outcome
  const runMonetizationAction = async (confirmText, action, doneText) => {
    if (confirmText && !window.confirm(confirmText)) return;
    try {
      setMonetizationMessage('');
      await action();
      await loadMonetization();
      if (doneText) setMonetizationMessage(doneText);
    } catch (error) {
      setMonetizationMessage(error.message || 'Unable to update monetization settings.');
    }
  };

  const togglePlan = (plan) => runMonetizationAction(
    plan.active ? `Disable the ${plan.name || 'selected'} plan? New customers will no longer be able to choose it.` : null,
    () => adminAPI.updatePlan(plan._id, { active: !plan.active }),
    plan.active ? 'Plan disabled.' : 'Plan enabled.'
  );

  const toggleRule = (rule) => runMonetizationAction(
    rule.enabled ? `Disable the ${rule.name || 'selected'} commission rule?` : null,
    () => adminAPI.updateCommissionRule(rule._id, { enabled: !rule.enabled }),
    rule.enabled ? 'Commission rule disabled.' : 'Commission rule enabled.'
  );

  const updateSubscriptionStatus = (subscription, status) => runMonetizationAction(
    status === 'active' ? null : `Mark this subscription ${status}? The subscriber loses plan access.`,
    () => adminAPI.updateSubscription(subscription._id, { status }),
    `Subscription ${status}.`
  );

  const markSubscriptionPaid = (subscription) => runMonetizationAction(
    'Record this subscription as paid and activate it? Only do this when the money has been received.',
    () => adminAPI.updateSubscription(subscription._id, {
      status: 'active',
      payment: {
        ...(subscription.payment || {}),
        status: 'paid',
        paidAt: new Date().toISOString(),
        reference: subscription.payment?.reference || `ADMIN-${Date.now()}`
      }
    }),
    'Subscription marked paid.'
  );

  const saveManagedSubscription = async () => {
    if (!subscriptionForm.user || !subscriptionForm.plan) {
      setMonetizationMessage('Select both a subscriber and a plan.');
      return;
    }

    const plan = (data.plans || []).find(item => getPlanId(item) === subscriptionForm.plan);
    const payload = {
      user: subscriptionForm.user,
      plan: subscriptionForm.plan,
      status: subscriptionForm.status,
      billingCycle: plan?.billingCycle,
      amount: Number(subscriptionForm.amount || 0),
      currency: subscriptionForm.currency || plan?.currency || 'USD',
      currentPeriodEnd: subscriptionForm.currentPeriodEnd || undefined,
      nextBillingAt: subscriptionForm.nextBillingAt || undefined,
      payment: {
        status: subscriptionForm.paymentStatus,
        method: subscriptionForm.paymentMethod || undefined,
        reference: subscriptionForm.paymentReference || undefined,
        paidAt: subscriptionForm.paymentStatus === 'paid' ? new Date().toISOString() : undefined
      },
      seats: {
        included: Number(subscriptionForm.seatsIncluded || 1),
        used: Number(subscriptionForm.seatsUsed || 1)
      }
    };

    try {
      if (editingSubscription) {
        await adminAPI.updateSubscription(editingSubscription._id, payload);
        setMonetizationMessage('Subscription updated.');
      } else {
        await adminAPI.createSubscription(payload);
        setMonetizationMessage('Subscription assigned.');
      }
      setShowSubscriptionManager(false);
      setEditingSubscription(null);
      await loadMonetization();
    } catch (error) {
      setMonetizationMessage(error.message || 'Unable to save subscription.');
    }
  };

  const saveManagedPayout = async () => {
    if (!editingPayout) return;
    if (['failed', 'cancelled'].includes(payoutForm.status) && !payoutForm.failureReason.trim()) {
      setMonetizationMessage(`Add a reason before marking payout ${payoutForm.status}.`);
      return;
    }

    const payload = {
      status: payoutForm.status,
      method: payoutForm.method,
      gatewayReference: payoutForm.gatewayReference || undefined,
      failureReason: payoutForm.failureReason || undefined,
      destination: {
        accountName: payoutForm.accountName || undefined,
        accountNumber: payoutForm.accountNumber || undefined,
        bankName: payoutForm.bankName || undefined,
        phone: payoutForm.phone || undefined
      }
    };

    try {
      await adminAPI.updatePayout(editingPayout._id, payload);
      setMonetizationMessage(`Payout ${editingPayout.payoutReference} updated.`);
      setShowPayoutManager(false);
      setEditingPayout(null);
      await loadMonetization();
    } catch (error) {
      setMonetizationMessage(error.message || 'Unable to update payout.');
    }
  };

  const ledgerTotals = (data.ledgerSummary || []).reduce((acc, item) => {
    const key = `${item._id.direction}_${item._id.category}`;
    acc[key] = item.total;
    return acc;
  }, {});

  if (loading) {
    return (
      <div className="admin-content">
        <div className="loading-state"><RefreshCw className="icon spinning" /><p>Loading monetization...</p></div>
      </div>
    );
  }

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Monetization</h1>
            <p className="page-subtitle">Manage platform plans, subscriptions, commissions, ledger and payouts</p>
          </div>
          <div className="topbar-right">
            <button className="btn-secondary" onClick={loadMonetization}><RefreshCw className="icon" /> Refresh</button>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={monetizationMessage} onClose={() => setMonetizationMessage('')} />
        <div className="stats-grid stats-grid-4">
          <StatCard title="Platform Fees" value={`$${Number(ledgerTotals.credit_platform_fee || 0).toLocaleString()}`} icon={<DollarSign className="icon" />} color="success" />
          <StatCard title="Commissions" value={`$${Number(ledgerTotals.credit_commission || 0).toLocaleString()}`} icon={<TrendingUp className="icon" />} color="primary" />
          <StatCard title="Subscriptions" value={`$${Number(ledgerTotals.credit_subscription_fee || 0).toLocaleString()}`} icon={<CreditCard className="icon" />} color="accent" />
          <StatCard title="Payouts" value={`$${Number(ledgerTotals.debit_payout || 0).toLocaleString()}`} icon={<Truck className="icon" />} color="secondary" />
        </div>

        <div className="builder-actions-grid">
          <div className="builder-action-card">
            <div className="builder-action-icon">
              <CreditCard className="icon" />
            </div>
            <div>
              <h3>Plan Builder</h3>
              <p>Create subscription plans, limits, billing cycle, and availability for each account type.</p>
            </div>
            <button className="btn-primary" onClick={() => openPlanBuilder()}>Open Plan Builder</button>
          </div>

          <div className="builder-action-card">
            <div className="builder-action-icon">
              <TrendingUp className="icon" />
            </div>
            <div>
              <h3>Commission Rule Builder</h3>
              <p>Configure platform fees, transporter commissions, rental rates, payment methods, and priority.</p>
            </div>
            <button className="btn-primary" onClick={() => openRuleBuilder()}>Open Rule Builder</button>
          </div>

          <div className="builder-action-card">
            <div className="builder-action-icon">
              <Users className="icon" />
            </div>
            <div>
              <h3>Subscription Manager</h3>
              <p>Assign plans to users, update subscriber billing status, payment confirmation, seats, and renewal dates.</p>
            </div>
            <button className="btn-primary" onClick={() => openSubscriptionManager()}>Manage Subscription</button>
          </div>
        </div>

        <div className="data-table-container">
          <h3>Plans</h3>
          <table className="data-table">
            <thead><tr><th>Plan</th><th>Audience</th><th>Price</th><th>Cycle</th><th>Limits</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {(data.plans || []).map(plan => (
                <tr key={plan._id}>
                  <td>{plan.name}<br /><span className="booking-ref">{plan.code}</span></td>
                  <td>{plan.audience}</td>
                  <td>${plan.price}</td>
                  <td>{plan.billingCycle}</td>
                  <td>{plan.limits?.vehicles || 0} vehicles / {plan.limits?.fleetAssets || 0} assets / {plan.limits?.corporateSeats || 0} seats</td>
                  <td>{plan.active ? 'Active' : 'Inactive'}</td>
                  <td>
                    <div className="table-actions">
                      <button className="btn-secondary" onClick={() => openPlanBuilder(plan)}>Edit</button>
                      <button className="btn-secondary" onClick={() => togglePlan(plan)}>{plan.active ? 'Disable' : 'Enable'}</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="data-table-container">
          <h3>Commission Rules</h3>
          <table className="data-table">
            <thead><tr><th>Rule</th><th>Target</th><th>Audience</th><th>Payment</th><th>Platform</th><th>Transporter</th><th>Rental</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {(data.commissionRules || []).map(rule => (
                <tr key={rule._id}>
                  <td>{rule.name}<br /><span className="booking-ref">{rule.code}</span></td>
                  <td>{rule.target}</td>
                  <td>{rule.audience}</td>
                  <td>{rule.paymentMethod}</td>
                  <td>{Number(rule.platformFeeRate * 100).toFixed(1)}%</td>
                  <td>{Number(rule.transporterCommissionRate * 100).toFixed(1)}%</td>
                  <td>{Number(rule.rentalCommissionRate * 100).toFixed(1)}%</td>
                  <td>{rule.enabled ? 'Enabled' : 'Disabled'}</td>
                  <td>
                    <div className="table-actions">
                      <button className="btn-secondary" onClick={() => openRuleBuilder(rule)}>Edit</button>
                      <button className="btn-secondary" onClick={() => toggleRule(rule)}>{rule.enabled ? 'Disable' : 'Enable'}</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="data-table-container">
          <div className="table-section-header">
            <h3>Subscriptions</h3>
            <button className="btn-primary" onClick={() => openSubscriptionManager()}>Assign Subscription</button>
          </div>
          <table className="data-table">
            <thead><tr><th>User</th><th>Plan</th><th>Status</th><th>Payment</th><th>Amount</th><th>Next Billing</th><th>Actions</th></tr></thead>
            <tbody>
              {(data.subscriptions || []).map(subscription => (
                <tr key={subscription._id}>
                  <td>{subscription.user?.fullName || subscription.user?.email || 'N/A'}</td>
                  <td>{subscription.plan?.name || 'N/A'}</td>
                  <td>{subscription.status}</td>
                  <td>{subscription.payment?.status || 'pending'}</td>
                  <td>${subscription.amount}</td>
                  <td>{subscription.nextBillingAt ? new Date(subscription.nextBillingAt).toLocaleDateString() : 'N/A'}</td>
                  <td>
                    {subscription.payment?.status !== 'paid' && (
                      <button className="btn-success" onClick={() => markSubscriptionPaid(subscription)}>Mark Paid</button>
                    )}
                    <button className="btn-secondary" onClick={() => openSubscriptionManager(subscription)}>Manage</button>
                    <button className="btn-secondary" onClick={() => updateSubscriptionStatus(subscription, 'active')}>Activate</button>
                    <button className="btn-danger" onClick={() => updateSubscriptionStatus(subscription, 'suspended')}>Suspend</button>
                  </td>
                </tr>
              ))}
              {!(data.subscriptions || []).length && <tr><td colSpan="7">No subscriptions yet.</td></tr>}
            </tbody>
          </table>
        </div>

        <div className="data-table-container">
          <h3>Payouts</h3>
          <table className="data-table">
            <thead><tr><th>Reference</th><th>Recipient</th><th>Source</th><th>Amount</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {(data.payouts || []).map(payout => (
                <tr key={payout._id}>
                  <td>{payout.payoutReference}</td>
                  <td>{payout.recipient?.fullName || payout.recipient?.email || 'N/A'}</td>
                  <td>{payout.sourceType}</td>
                  <td>${payout.amount}</td>
                  <td>{payout.status}</td>
                  <td>
                    <div className="table-actions">
                      <button className="btn-secondary" onClick={() => openPayoutManager(payout)}>Manage</button>
                      {payout.status === 'pending' && (
                        <button className="btn-secondary" onClick={() => openPayoutManager(payout, 'approved')}>Approve</button>
                      )}
                      {['approved', 'processing'].includes(payout.status) && (
                        <button className="btn-success" onClick={() => openPayoutManager(payout, 'paid')}>Mark Paid</button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {!(data.payouts || []).length && <tr><td colSpan="6">No payouts yet.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      {showPayoutManager && editingPayout && (
        <div className="modal-overlay" onClick={() => { setShowPayoutManager(false); setEditingPayout(null); }}>
          <div className="modal-content builder-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header builder-modal-header">
              <div>
                <p className="modal-kicker">Payouts</p>
                <h2>Manage Payout</h2>
              </div>
              <button className="modal-close" onClick={() => { setShowPayoutManager(false); setEditingPayout(null); }}>
                <XCircle className="icon" />
              </button>
            </div>
            <div className="modal-body">
              <div className="payout-summary-card">
                <div>
                  <span>Reference</span>
                  <strong>{editingPayout.payoutReference}</strong>
                </div>
                <div>
                  <span>Recipient</span>
                  <strong>{editingPayout.recipient?.fullName || editingPayout.recipient?.email || 'N/A'}</strong>
                </div>
                <div>
                  <span>Amount</span>
                  <strong>{editingPayout.currency || 'USD'} {Number(editingPayout.amount || 0).toLocaleString()}</strong>
                </div>
                <div>
                  <span>Current Status</span>
                  <strong>{editingPayout.status}</strong>
                </div>
              </div>
              <div className="builder-form-grid">
                <label>
                  Payout Status
                  <select value={payoutForm.status} onChange={event => setPayoutForm(form => ({ ...form, status: event.target.value }))}>
                    <option value="pending">Pending</option>
                    <option value="approved">Approved</option>
                    <option value="processing">Processing</option>
                    <option value="paid">Paid</option>
                    <option value="failed">Failed</option>
                    <option value="cancelled">Cancelled</option>
                  </select>
                </label>
                <label>
                  Method
                  <select value={payoutForm.method} onChange={event => setPayoutForm(form => ({ ...form, method: event.target.value }))}>
                    <option value="bank_transfer">Bank Transfer</option>
                    <option value="ecocash">EcoCash</option>
                    <option value="onemoney">OneMoney</option>
                    <option value="cash">Cash</option>
                    <option value="openapi_africa">ClicknPay</option>
                  </select>
                </label>
                <label>
                  Gateway Reference
                  <input value={payoutForm.gatewayReference} onChange={event => setPayoutForm(form => ({ ...form, gatewayReference: event.target.value }))} placeholder="Processor reference" />
                </label>
                <label>
                  Phone
                  <input value={payoutForm.phone} onChange={event => setPayoutForm(form => ({ ...form, phone: event.target.value }))} placeholder="+263..." />
                </label>
                <label>
                  Account Name
                  <input value={payoutForm.accountName} onChange={event => setPayoutForm(form => ({ ...form, accountName: event.target.value }))} placeholder="Recipient name" />
                </label>
                <label>
                  Account Number
                  <input value={payoutForm.accountNumber} onChange={event => setPayoutForm(form => ({ ...form, accountNumber: event.target.value }))} placeholder="Bank or wallet account" />
                </label>
                <label>
                  Bank Name
                  <input value={payoutForm.bankName} onChange={event => setPayoutForm(form => ({ ...form, bankName: event.target.value }))} placeholder="Bank name" />
                </label>
                <label className="builder-field-wide">
                  Failure / Cancellation Reason
                  <textarea value={payoutForm.failureReason} onChange={event => setPayoutForm(form => ({ ...form, failureReason: event.target.value }))} placeholder="Required when failing or cancelling a payout" rows="4" />
                </label>
              </div>
              <div className="modal-actions">
                <button className="btn-secondary" onClick={() => { setShowPayoutManager(false); setEditingPayout(null); }}>Cancel</button>
                <button className="btn-primary" onClick={saveManagedPayout}>Save Payout</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showPlanBuilder && (
        <div className="modal-overlay" onClick={() => { setShowPlanBuilder(false); setEditingPlan(null); }}>
          <div className="modal-content builder-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header builder-modal-header">
              <div>
                <p className="modal-kicker">Monetization</p>
                <h2>{editingPlan ? 'Edit Plan' : 'Plan Builder'}</h2>
              </div>
              <button className="modal-close" onClick={() => { setShowPlanBuilder(false); setEditingPlan(null); }}>
                <XCircle className="icon" />
              </button>
            </div>
            <div className="modal-body">
              <div className="builder-form-grid">
                <label>
                  Plan Code
                  <input value={planForm.code} onChange={e => updatePlanField('code', e.target.value)} placeholder="transporter_growth" />
                </label>
                <label>
                  Plan Name
                  <input value={planForm.name} onChange={e => updatePlanField('name', e.target.value)} placeholder="Transporter Growth" />
                </label>
                <label className="builder-field-wide">
                  Description
                  <input value={planForm.description} onChange={e => updatePlanField('description', e.target.value)} placeholder="Short public plan description" />
                </label>
                <label>
                  Audience
                  <select value={planForm.audience} onChange={e => updatePlanField('audience', e.target.value)}>
                    <option value="transporter">Transporter</option>
                    <option value="trailer_owner">Trailer Owner</option>
                    <option value="rental_owner">Rental Owner</option>
                    <option value="driver">Driver</option>
                    <option value="roadside_provider">Roadside Provider</option>
                    <option value="corporate">Corporate</option>
                    <option value="shipper">Shipper</option>
                  </select>
                </label>
                <label>
                  Billing Cycle
                  <select value={planForm.billingCycle} onChange={e => updatePlanField('billingCycle', e.target.value)}>
                    <option value="monthly">Monthly</option>
                    <option value="quarterly">Quarterly</option>
                    <option value="annual">Annual</option>
                  </select>
                </label>
                <label>
                  Price
                  <input type="number" min="0" value={planForm.price} onChange={e => updatePlanField('price', e.target.value)} placeholder="25" />
                </label>
                <label>
                  Joining Fee (one-time)
                  <input type="number" min="0" value={planForm.joiningFee} onChange={e => updatePlanField('joiningFee', e.target.value)} placeholder="0" />
                </label>
                <label>
                  Currency
                  <input value={planForm.currency} onChange={e => updatePlanField('currency', e.target.value.toUpperCase())} placeholder="USD" />
                </label>
                <label>
                  Trial Days
                  <input type="number" min="0" value={planForm.trialDays} onChange={e => updatePlanField('trialDays', e.target.value)} placeholder="0" />
                </label>
                <label>
                  Vehicle Limit
                  <input type="number" min="0" value={planForm.vehicles || ''} onChange={e => updatePlanField('vehicles', e.target.value)} placeholder="1" />
                </label>
                <label>
                  Driver Limit
                  <input type="number" min="0" value={planForm.drivers || ''} onChange={e => updatePlanField('drivers', e.target.value)} placeholder="1" />
                </label>
                <label>
                  Fleet Asset Limit
                  <input type="number" min="0" value={planForm.fleetAssets || ''} onChange={e => updatePlanField('fleetAssets', e.target.value)} placeholder="15" />
                </label>
                <label>
                  Corporate Seats
                  <input type="number" min="0" value={planForm.corporateSeats || ''} onChange={e => updatePlanField('corporateSeats', e.target.value)} placeholder="25" />
                </label>
                <label>
                  Monthly Bookings
                  <input type="number" min="0" value={planForm.monthlyBookings || ''} onChange={e => updatePlanField('monthlyBookings', e.target.value)} placeholder="25" />
                </label>
                <label>
                  Shipment Commission Discount
                  <input type="number" min="0" step="0.01" value={planForm.shipmentCommissionDiscount || ''} onChange={e => updatePlanField('shipmentCommissionDiscount', e.target.value)} placeholder="0.03" />
                </label>
                <label>
                  Rental Commission Discount
                  <input type="number" min="0" step="0.01" value={planForm.rentalCommissionDiscount || ''} onChange={e => updatePlanField('rentalCommissionDiscount', e.target.value)} placeholder="0.02" />
                </label>
                <label>
                  Sort Order
                  <input type="number" min="0" value={planForm.sortOrder || ''} onChange={e => updatePlanField('sortOrder', e.target.value)} placeholder="100" />
                </label>
                <label className="builder-field-wide">
                  Features
                  <textarea value={planForm.features || ''} onChange={e => updatePlanField('features', e.target.value)} placeholder="One feature per line" rows="4" />
                </label>
                <label className="builder-checkbox">
                  <input type="checkbox" checked={Boolean(planForm.priorityMatching)} onChange={e => updatePlanField('priorityMatching', e.target.checked)} />
                  Priority matching
                </label>
                <label className="builder-checkbox">
                  <input type="checkbox" checked={Boolean(planForm.apiAccess)} onChange={e => updatePlanField('apiAccess', e.target.checked)} />
                  API access
                </label>
                <label className="builder-checkbox">
                  <input type="checkbox" checked={Boolean(planForm.active)} onChange={e => updatePlanField('active', e.target.checked)} />
                  Active plan
                </label>
              </div>
              <div className="modal-actions">
                <button className="btn-secondary" onClick={() => { setShowPlanBuilder(false); setEditingPlan(null); }}>Cancel</button>
                <button className="btn-primary" onClick={savePlan}>{editingPlan ? 'Update Plan' : 'Save Plan'}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showRuleBuilder && (
        <div className="modal-overlay" onClick={() => { setShowRuleBuilder(false); setEditingRule(null); }}>
          <div className="modal-content builder-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header builder-modal-header">
              <div>
                <p className="modal-kicker">Monetization</p>
                <h2>{editingRule ? 'Edit Commission Rule' : 'Commission Rule Builder'}</h2>
              </div>
              <button className="modal-close" onClick={() => { setShowRuleBuilder(false); setEditingRule(null); }}>
                <XCircle className="icon" />
              </button>
            </div>
            <div className="modal-body">
              <div className="builder-form-grid">
                <label>
                  Rule Code
                  <input value={ruleForm.code} onChange={e => updateRuleField('code', e.target.value)} placeholder="shipment_custom" />
                </label>
                <label>
                  Rule Name
                  <input value={ruleForm.name} onChange={e => updateRuleField('name', e.target.value)} placeholder="Shipment Custom Rule" />
                </label>
                <label>
                  Target
                  <select value={ruleForm.target} onChange={e => updateRuleField('target', e.target.value)}>
                    <option value="shipment">Shipment</option>
                    <option value="rental">Rental</option>
                    <option value="subscription">Subscription</option>
                    <option value="roadside_assistance">Roadside Assistance</option>
                  </select>
                </label>
                <label>
                  Audience
                  <select value={ruleForm.audience} onChange={e => updateRuleField('audience', e.target.value)}>
                    <option value="all">All</option>
                    <option value="shipper">Shipper</option>
                    <option value="transporter">Transporter</option>
                    <option value="trailer_owner">Trailer Owner</option>
                    <option value="rental_owner">Rental Owner</option>
                    <option value="driver">Driver</option>
                    <option value="roadside_provider">Roadside Provider</option>
                    <option value="corporate">Corporate</option>
                  </select>
                </label>
                <label>
                  Payment Method
                  <input value={ruleForm.paymentMethod} onChange={e => updateRuleField('paymentMethod', e.target.value)} placeholder="all/openapi_africa/cash_on_delivery" />
                </label>
                <label>
                  Account Tier
                  <input value={ruleForm.accountTier} onChange={e => updateRuleField('accountTier', e.target.value)} placeholder="all/transporter_growth" />
                </label>
                <label>
                  Platform Fee Rate
                  <input type="number" step="0.01" min="0" value={ruleForm.platformFeeRate} onChange={e => updateRuleField('platformFeeRate', e.target.value)} placeholder="0.12" />
                </label>
                <label>
                  Transporter Commission Rate
                  <input type="number" step="0.01" min="0" value={ruleForm.transporterCommissionRate} onChange={e => updateRuleField('transporterCommissionRate', e.target.value)} placeholder="0.15" />
                </label>
                <label>
                  Rental Commission Rate
                  <input type="number" step="0.01" min="0" value={ruleForm.rentalCommissionRate} onChange={e => updateRuleField('rentalCommissionRate', e.target.value)} placeholder="0.10" />
                </label>
                <label>
                  Minimum Fee
                  <input type="number" min="0" value={ruleForm.minimumFee} onChange={e => updateRuleField('minimumFee', e.target.value)} placeholder="5" />
                </label>
                <label>
                  Maximum Fee
                  <input type="number" min="0" value={ruleForm.maximumFee} onChange={e => updateRuleField('maximumFee', e.target.value)} placeholder="Optional cap" />
                </label>
                <label>
                  Priority
                  <input type="number" min="0" value={ruleForm.priority} onChange={e => updateRuleField('priority', e.target.value)} placeholder="50" />
                </label>
                <label>
                  Effective From
                  <input type="date" value={ruleForm.effectiveFrom} onChange={e => updateRuleField('effectiveFrom', e.target.value)} />
                </label>
                <label>
                  Effective To
                  <input type="date" value={ruleForm.effectiveTo} onChange={e => updateRuleField('effectiveTo', e.target.value)} />
                </label>
                <label className="builder-field-wide">
                  Notes
                  <textarea value={ruleForm.notes} onChange={e => updateRuleField('notes', e.target.value)} placeholder="Internal notes for this rule" rows="4" />
                </label>
                <label className="builder-checkbox">
                  <input type="checkbox" checked={Boolean(ruleForm.enabled)} onChange={e => updateRuleField('enabled', e.target.checked)} />
                  Enabled
                </label>
              </div>
              <div className="modal-actions">
                <button className="btn-secondary" onClick={() => { setShowRuleBuilder(false); setEditingRule(null); }}>Cancel</button>
                <button className="btn-primary" onClick={saveCommissionRule}>{editingRule ? 'Update Rule' : 'Save Commission Rule'}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showSubscriptionManager && (
        <div className="modal-overlay" onClick={() => setShowSubscriptionManager(false)}>
          <div className="modal-content builder-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header builder-modal-header">
              <div>
                <p className="modal-kicker">Subscribers</p>
                <h2>{editingSubscription ? 'Manage Subscription' : 'Assign Subscription'}</h2>
              </div>
              <button className="modal-close" onClick={() => setShowSubscriptionManager(false)}>
                <XCircle className="icon" />
              </button>
            </div>
            <div className="modal-body">
              <div className="builder-form-grid">
                <label>
                  Subscriber
                  <select
                    value={subscriptionForm.user}
                    onChange={event => updateSubscriptionField('user', event.target.value)}
                    disabled={Boolean(editingSubscription)}
                  >
                    <option value="">Select a user</option>
                    {subscriptionUsers.map(user => (
                      <option key={getUserId(user)} value={getUserId(user)}>
                        {user.fullName || user.companyName || user.email} - {user.userType}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Plan
                  <select value={subscriptionForm.plan} onChange={event => handleSubscriptionPlanChange(event.target.value)}>
                    <option value="">Select a plan</option>
                    {(data.plans || []).map(plan => (
                      <option key={getPlanId(plan)} value={getPlanId(plan)}>
                        {plan.name} - {plan.audience} - {plan.currency || 'USD'} {plan.price}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Subscription Status
                  <select value={subscriptionForm.status} onChange={event => updateSubscriptionField('status', event.target.value)}>
                    <option value="trialing">Trialing</option>
                    <option value="active">Active</option>
                    <option value="past_due">Past Due</option>
                    <option value="suspended">Suspended</option>
                    <option value="cancelled">Cancelled</option>
                    <option value="expired">Expired</option>
                  </select>
                </label>
                <label>
                  Payment Status
                  <select value={subscriptionForm.paymentStatus} onChange={event => updateSubscriptionField('paymentStatus', event.target.value)}>
                    <option value="not_required">Not Required</option>
                    <option value="pending">Pending</option>
                    <option value="paid">Paid</option>
                    <option value="failed">Failed</option>
                    <option value="waived">Waived</option>
                  </select>
                </label>
                <label>
                  Amount
                  <input type="number" min="0" step="0.01" value={subscriptionForm.amount} onChange={event => updateSubscriptionField('amount', event.target.value)} />
                </label>
                <label>
                  Currency
                  <input value={subscriptionForm.currency} onChange={event => updateSubscriptionField('currency', event.target.value.toUpperCase())} />
                </label>
                <label>
                  Current Period End
                  <input type="date" value={subscriptionForm.currentPeriodEnd} onChange={event => updateSubscriptionField('currentPeriodEnd', event.target.value)} />
                </label>
                <label>
                  Next Billing
                  <input type="date" value={subscriptionForm.nextBillingAt} onChange={event => updateSubscriptionField('nextBillingAt', event.target.value)} />
                </label>
                <label>
                  Payment Method
                  <input value={subscriptionForm.paymentMethod} onChange={event => updateSubscriptionField('paymentMethod', event.target.value)} placeholder="ecocash, clicknpay, bank_transfer" />
                </label>
                <label>
                  Payment Reference
                  <input value={subscriptionForm.paymentReference} onChange={event => updateSubscriptionField('paymentReference', event.target.value)} placeholder="ADMIN-..." />
                </label>
                <label>
                  Seats Included
                  <input type="number" min="1" value={subscriptionForm.seatsIncluded} onChange={event => updateSubscriptionField('seatsIncluded', event.target.value)} />
                </label>
                <label>
                  Seats Used
                  <input type="number" min="1" value={subscriptionForm.seatsUsed} onChange={event => updateSubscriptionField('seatsUsed', event.target.value)} />
                </label>
              </div>
              <div className="modal-actions">
                <button className="btn-secondary" onClick={() => setShowSubscriptionManager(false)}>Cancel</button>
                <button className="btn-primary" onClick={saveManagedSubscription}>
                  {editingSubscription ? 'Save Subscription' : 'Assign Subscription'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

    </>
  );
};

// ============ Insurance View ============
const emptyInsuranceProduct = {
  productCode: '',
  productName: '',
  coverageType: 'standard',
  coveragePercentage: 85,
  premiumRate: 0.015,
  minPremium: 10,
  excessAmount: 0,
  maxCoverage: 0,
  claimProcessingDays: 10,
  cargoTypes: 'general',
  exclusions: '',
  active: true
};

const emptyInsuranceProvider = {
  name: '',
  code: '',
  displayName: '',
  description: '',
  email: '',
  phone: '',
  claimsEmail: '',
  claimsPhone: '',
  website: '',
  commissionRate: 0.10,
  renewalCommissionRate: 0.05,
  claimsMethod: 'email',
  claimsCcEmails: '',
  claimsApiEndpoint: '',
  priority: 0,
  active: true,
  products: [{ ...emptyInsuranceProduct }]
};

const hydrateInsuranceProviderForm = (provider = null) => {
  if (!provider) return { ...emptyInsuranceProvider, products: [{ ...emptyInsuranceProduct }] };
  return {
    name: provider.name || '',
    code: provider.code || '',
    displayName: provider.displayName || '',
    description: provider.description || '',
    email: provider.contactInfo?.email || '',
    phone: provider.contactInfo?.phone || '',
    claimsEmail: provider.claimsSubmission?.email || provider.contactInfo?.claimsEmail || '',
    claimsPhone: provider.contactInfo?.claimsPhone || '',
    website: provider.contactInfo?.website || '',
    commissionRate: provider.commissionRate ?? 0.10,
    renewalCommissionRate: provider.renewalCommissionRate ?? 0.05,
    claimsMethod: provider.claimsSubmission?.method || 'email',
    claimsCcEmails: (provider.claimsSubmission?.ccEmails || []).join(', '),
    claimsApiEndpoint: provider.claimsSubmission?.apiEndpoint || '',
    priority: provider.priority ?? 0,
    active: provider.active !== false,
    products: (provider.products?.length ? provider.products : [{ ...emptyInsuranceProduct }]).map(product => ({
      productCode: product.productCode || '',
      productName: product.productName || '',
      coverageType: product.coverageType || 'standard',
      coveragePercentage: product.coveragePercentage ?? 85,
      premiumRate: product.premiumRate ?? 0.015,
      minPremium: product.minPremium ?? 10,
      excessAmount: product.excessAmount ?? 0,
      maxCoverage: product.maxCoverage ?? 0,
      claimProcessingDays: product.claimProcessingDays ?? 10,
      cargoTypes: Array.isArray(product.cargoTypes) ? product.cargoTypes.join(', ') : product.cargoTypes || 'general',
      exclusions: Array.isArray(product.exclusions) ? product.exclusions.join('\n') : product.exclusions || '',
      active: product.active !== false
    }))
  };
};

const InsuranceView = () => {
  const [providers, setProviders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [showBuilder, setShowBuilder] = useState(false);
  const [editingProvider, setEditingProvider] = useState(null);
  const [form, setForm] = useState(hydrateInsuranceProviderForm());

  const loadProviders = async () => {
    setLoading(true);
    try {
      const response = await adminAPI.getInsuranceProviders();
      setProviders(response.data || []);
      setMessage('');
    } catch (error) {
      setMessage(error.message || 'Unable to load insurance providers.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadProviders();
  }, []);

  const updateField = (field, value) => setForm(current => ({ ...current, [field]: value }));
  const updateProduct = (index, field, value) => setForm(current => ({
    ...current,
    products: current.products.map((product, productIndex) => (
      productIndex === index ? { ...product, [field]: value } : product
    ))
  }));

  const openBuilder = (provider = null) => {
    setEditingProvider(provider);
    setForm(hydrateInsuranceProviderForm(provider));
    setShowBuilder(true);
  };

  const saveProvider = async () => {
    const payload = {
      ...form,
      products: form.products.map(product => ({
        ...product,
        coveragePercentage: Number(product.coveragePercentage || 0),
        premiumRate: Number(product.premiumRate || 0),
        minPremium: Number(product.minPremium || 0),
        excessAmount: Number(product.excessAmount || 0),
        maxCoverage: Number(product.maxCoverage || 0),
        claimProcessingDays: Number(product.claimProcessingDays || 0),
        cargoTypes: product.cargoTypes,
        exclusions: product.exclusions
      }))
    };

    try {
      const saved = editingProvider
        ? await adminAPI.updateInsuranceProvider(editingProvider._id, payload)
        : await adminAPI.createInsuranceProvider(payload);
      // Commission rates and the claims channel are saved through their own endpoint
      await adminAPI.updateInsuranceProviderClaimSettings(saved.data?._id || editingProvider._id, {
        commissionRate: Number(form.commissionRate),
        renewalCommissionRate: Number(form.renewalCommissionRate),
        claimsSubmission: {
          method: form.claimsMethod,
          email: form.claimsEmail,
          ccEmails: form.claimsCcEmails,
          apiEndpoint: form.claimsApiEndpoint
        }
      });
      setMessage(editingProvider ? 'Insurance provider updated.' : 'Insurance provider saved.');
      setShowBuilder(false);
      setEditingProvider(null);
      await loadProviders();
    } catch (error) {
      setMessage(error.message || 'Unable to save insurance provider.');
    }
  };

  const toggleProvider = async (provider) => {
    const disabling = provider.active !== false;
    if (disabling && !window.confirm(`Disable ${provider.name || 'this insurer'}? Its cover will no longer be offered on new bookings.`)) return;
    try {
      await adminAPI.updateInsuranceProvider(provider._id, {
        ...hydrateInsuranceProviderForm(provider),
        active: provider.active === false
      });
      await loadProviders();
      setMessage(disabling ? 'Insurer disabled.' : 'Insurer enabled.');
    } catch (error) {
      setMessage(error.message || 'Unable to update insurance provider.');
    }
  };

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Insurance</h1>
            <p className="page-subtitle">Manage cargo insurers, service offerings, rates, and active quote products</p>
          </div>
          <div className="topbar-right">
            <button className="btn-secondary" onClick={loadProviders}><RefreshCw className="icon" /> Refresh</button>
            <button className="btn-primary" onClick={() => openBuilder()}>Add Provider</button>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={message} onClose={() => setMessage('')} />
        <div className="data-table-container">
          <table className="data-table">
            <thead><tr><th>Provider</th><th>Products</th><th>Rates</th><th>Commission</th><th>Claims</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              {providers.map(provider => (
                <tr key={provider._id}>
                  <td><strong>{provider.displayName}</strong><br /><small>{provider.contactInfo?.email || provider.code}</small></td>
                  <td>{provider.products?.length || 0}</td>
                  <td>{(provider.products || []).map(product => `${product.coverageType}: ${(Number(product.premiumRate || 0) * 100).toFixed(2)}%`).join(', ')}</td>
                  <td>{(Number(provider.commissionRate ?? 0.1) * 100).toFixed(1)}% new<br /><small>{(Number(provider.renewalCommissionRate ?? 0.05) * 100).toFixed(1)}% renewals</small></td>
                  <td>
                    {provider.claimsSubmission?.email || provider.contactInfo?.claimsEmail || provider.contactInfo?.claimsPhone || 'Not set'}
                    <br /><small>{provider.claimsSubmission?.method === 'api' ? 'API (email fallback)' : 'Email'}</small>
                  </td>
                  <td>{provider.active === false ? 'Inactive' : 'Active'}</td>
                  <td className="action-buttons">
                    <button className="btn-secondary" onClick={() => openBuilder(provider)}><Edit className="icon" /> Edit</button>
                    <button className={provider.active === false ? 'btn-primary' : 'btn-danger'} onClick={() => toggleProvider(provider)}>
                      {provider.active === false ? 'Enable' : 'Disable'}
                    </button>
                  </td>
                </tr>
              ))}
              {!providers.length && <tr><td colSpan="7">{loading ? 'Loading providers...' : 'No insurance providers configured.'}</td></tr>}
            </tbody>
          </table>
        </div>

        <InsuranceClaimsPanel />
      </div>

      {showBuilder && (
        <div className="modal-overlay" onClick={() => setShowBuilder(false)}>
          <div className="modal-content builder-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header builder-modal-header">
              <div>
                <p className="modal-kicker">Insurance</p>
                <h2>{editingProvider ? 'Edit Provider' : 'Insurance Provider Builder'}</h2>
              </div>
              <button className="modal-close" onClick={() => setShowBuilder(false)}><XCircle className="icon" /></button>
            </div>
            <div className="modal-body">
              <div className="builder-form-grid">
                <label>Name<input value={form.name} onChange={(e) => updateField('name', e.target.value)} /></label>
                <label>Code<input value={form.code} onChange={(e) => updateField('code', e.target.value.toUpperCase())} /></label>
                <label>Display Name<input value={form.displayName} onChange={(e) => updateField('displayName', e.target.value)} /></label>
                <label>Email<input type="email" value={form.email} onChange={(e) => updateField('email', e.target.value)} /></label>
                <label>Phone<input value={form.phone} onChange={(e) => updateField('phone', e.target.value)} /></label>
                <label>Claims Email<input type="email" value={form.claimsEmail} onChange={(e) => updateField('claimsEmail', e.target.value)} /></label>
                <label>Claims Phone<input value={form.claimsPhone} onChange={(e) => updateField('claimsPhone', e.target.value)} /></label>
                <label>Website<input value={form.website} onChange={(e) => updateField('website', e.target.value)} /></label>
                <label>Commission Rate (new)<input type="number" step="0.005" min="0" max="1" value={form.commissionRate} onChange={(e) => updateField('commissionRate', e.target.value)} /></label>
                <label>Commission Rate (renewals)<input type="number" step="0.005" min="0" max="1" value={form.renewalCommissionRate} onChange={(e) => updateField('renewalCommissionRate', e.target.value)} /></label>
                <label>Claims Delivery<select value={form.claimsMethod} onChange={(e) => updateField('claimsMethod', e.target.value)}><option value="email">Email</option><option value="api">Insurer API (email fallback)</option></select></label>
                <label>Claims CC Emails<input value={form.claimsCcEmails} onChange={(e) => updateField('claimsCcEmails', e.target.value)} placeholder="ops@insurer.co.zw, ..." /></label>
                <label>Claims API Endpoint<input value={form.claimsApiEndpoint} onChange={(e) => updateField('claimsApiEndpoint', e.target.value)} placeholder="Optional" /></label>
                <label>Priority<input type="number" value={form.priority} onChange={(e) => updateField('priority', e.target.value)} /></label>
                <label>Description<textarea value={form.description} onChange={(e) => updateField('description', e.target.value)} rows={3} /></label>
              </div>

              <div className="builder-section-heading">
                <h3>Products And Rates</h3>
                <button className="btn-secondary" onClick={() => updateField('products', [...form.products, { ...emptyInsuranceProduct }])}>Add Product</button>
              </div>

              {form.products.map((product, index) => (
                <div className="builder-product-card" key={index}>
                  <div className="builder-form-grid">
                    <label>Product Code<input value={product.productCode} onChange={(e) => updateProduct(index, 'productCode', e.target.value.toUpperCase())} /></label>
                    <label>Product Name<input value={product.productName} onChange={(e) => updateProduct(index, 'productName', e.target.value)} /></label>
                    <label>Coverage<select value={product.coverageType} onChange={(e) => updateProduct(index, 'coverageType', e.target.value)}><option value="basic">Basic</option><option value="standard">Standard</option><option value="comprehensive">Comprehensive</option><option value="premium">Premium</option></select></label>
                    <label>Premium Rate<input type="number" step="0.001" value={product.premiumRate} onChange={(e) => updateProduct(index, 'premiumRate', e.target.value)} /></label>
                    <label>Coverage %<input type="number" value={product.coveragePercentage} onChange={(e) => updateProduct(index, 'coveragePercentage', e.target.value)} /></label>
                    <label>Min Premium<input type="number" value={product.minPremium} onChange={(e) => updateProduct(index, 'minPremium', e.target.value)} /></label>
                    <label>Excess<input type="number" value={product.excessAmount} onChange={(e) => updateProduct(index, 'excessAmount', e.target.value)} /></label>
                    <label>Max Cover<input type="number" value={product.maxCoverage} onChange={(e) => updateProduct(index, 'maxCoverage', e.target.value)} /></label>
                    <label>Claim Days<input type="number" value={product.claimProcessingDays} onChange={(e) => updateProduct(index, 'claimProcessingDays', e.target.value)} /></label>
                    <label>Cargo Types<input value={product.cargoTypes} onChange={(e) => updateProduct(index, 'cargoTypes', e.target.value)} placeholder="general, agricultural" /></label>
                    <label>Exclusions<textarea value={product.exclusions} onChange={(e) => updateProduct(index, 'exclusions', e.target.value)} rows={2} /></label>
                  </div>
                  <button className="btn-danger" onClick={() => updateField('products', form.products.filter((_, productIndex) => productIndex !== index))}>Remove Product</button>
                </div>
              ))}
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" onClick={() => setShowBuilder(false)}>Cancel</button>
              <button className="btn-primary" onClick={saveProvider}>Save Provider</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

// ============ Insurance Claims (Palmtrent review -> insurer) ============
const insuranceClaimStatusLabels = {
  draft: 'Draft',
  submitted: 'Submitted',
  under_review: 'Palmtrent review',
  additional_info_required: 'Info requested',
  approved_for_submission: 'Approved, not sent',
  submitted_to_insurer: 'With insurer',
  insurer_approved: 'Insurer approved',
  insurer_partially_approved: 'Insurer part-approved',
  insurer_rejected: 'Insurer rejected',
  rejected: 'Rejected by Palmtrent',
  paid: 'Paid by insurer',
  withdrawn: 'Withdrawn',
  closed: 'Closed'
};

const insuranceClaimFilters = {
  review: 'submitted,under_review,additional_info_required,approved_for_submission',
  insurer: 'submitted_to_insurer,insurer_approved,insurer_partially_approved',
  closed: 'paid,insurer_rejected,rejected,withdrawn,closed',
  all: ''
};

const formatClaimMoney = (value) => (value || value === 0 ? `$${Number(value).toFixed(2)}` : '-');
const formatClaimDate = (value) => (value ? new Date(value).toLocaleString() : '-');

const insurerStatusSummary = (claim) => {
  const insurer = claim.insurer || {};
  if (insurer.payment?.amount) return `Paid ${formatClaimMoney(insurer.payment.amount)} (ref ${insurer.payment.reference})`;
  if (insurer.decision?.outcome === 'rejected') return `Rejected: ${insurer.decision.reason || 'no reason recorded'}`;
  if (insurer.decision?.outcome) return `${insurer.decision.outcome.replace(/_/g, ' ')} ${formatClaimMoney(insurer.decision.approvedAmount)}`;
  if (insurer.submittedAt) return `Sent ${formatClaimDate(insurer.submittedAt)}`;
  if (insurer.lastSubmissionStatus === 'failed') return 'Delivery failed';
  return 'Not sent';
};

const emptyClaimActionForm = {
  notes: '',
  infoRequested: '',
  reason: '',
  outcome: 'approved',
  approvedAmount: '',
  insurerReference: '',
  decisionReason: '',
  payAmount: '',
  payReference: '',
  payMethod: 'bank_transfer',
  payDate: ''
};

const InsuranceClaimsPanel = () => {
  const [claims, setClaims] = useState([]);
  const [filter, setFilter] = useState('review');
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState('');
  const [selected, setSelected] = useState(null);
  const [claimPackage, setClaimPackage] = useState(null);
  const [actionForm, setActionForm] = useState(emptyClaimActionForm);
  const [busy, setBusy] = useState(false);

  const loadClaims = useCallback(async () => {
    setLoading(true);
    try {
      const status = insuranceClaimFilters[filter];
      const response = await adminAPI.getInsuranceClaims({ limit: 50, ...(status ? { status } : {}) });
      setClaims(response.data?.claims || []);
    } catch (error) {
      setMessage(error.message || 'Unable to load insurance claims.');
    } finally {
      setLoading(false);
    }
  }, [filter]);

  useEffect(() => {
    loadClaims();
  }, [loadClaims]);

  const openClaim = async (claimId) => {
    setActionForm(emptyClaimActionForm);
    setClaimPackage(null);
    try {
      const [claimResponse, packageResponse] = await Promise.all([
        adminAPI.getClaim(claimId),
        adminAPI.getInsuranceClaimPackage(claimId).catch(() => null)
      ]);
      setSelected(claimResponse.data);
      setClaimPackage(packageResponse?.data || null);
    } catch (error) {
      setMessage(error.message || 'Unable to open claim.');
    }
  };

  const updateAction = (field, value) => setActionForm(current => ({ ...current, [field]: value }));

  const runAction = async (request) => {
    setBusy(true);
    try {
      const response = await request();
      setMessage(response.message || 'Claim updated.');
      await openClaim(selected._id);
      await loadClaims();
    } catch (error) {
      setMessage(error.message || 'Unable to update claim.');
    } finally {
      setBusy(false);
    }
  };

  const review = (action) => runAction(() => adminAPI.reviewInsuranceClaim(selected._id, {
    action,
    notes: actionForm.notes,
    infoRequested: actionForm.infoRequested,
    reason: actionForm.reason
  }));

  const status = selected?.status;
  const inReview = ['submitted', 'under_review', 'additional_info_required'].includes(status);
  const checklist = claimPackage?.package?.checklist;
  const channel = claimPackage?.channel;

  return (
    <div className="data-table-container" style={{ marginTop: 24 }}>
      <div className="filters-bar">
        <h3 className="section-title">Insurance Claims</h3>
        <select className="filter-select" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="review">Awaiting Palmtrent review</option>
          <option value="insurer">With insurer</option>
          <option value="closed">Closed</option>
          <option value="all">All</option>
        </select>
        <button className="btn-secondary" onClick={loadClaims}><RefreshCw className="icon" /> Refresh</button>
      </div>
      <p className="page-subtitle">Palmtrent reviews claims and sends approved ones to the insurer. The insurer decides and pays the claimant; record what the insurer reports here.</p>
      <AdminNotice message={message} onClose={() => setMessage('')} />
      <table className="data-table">
        <thead><tr><th>Claim</th><th>Booking</th><th>Claimant</th><th>Insurer</th><th>Claimed</th><th>Status</th><th>Insurer status</th><th>Actions</th></tr></thead>
        <tbody>
          {claims.map(claim => (
            <tr key={claim._id}>
              <td><strong>{claim.claimReference}</strong><br /><small>{claim.incident?.type}</small></td>
              <td>{claim.booking?.bookingReference || '-'}</td>
              <td>{claim.claimant?.name || claim.claimant?.user?.name || '-'}<br /><small>{claim.claimant?.role}</small></td>
              <td>{claim.insurer?.providerName || claim.policy?.providerName || '-'}</td>
              <td>{formatClaimMoney(claim.cargo?.claimedValue)}</td>
              <td><span className={`status-badge status-${String(claim.status).replace(/_/g, '-')}`}>{insuranceClaimStatusLabels[claim.status] || claim.status}</span></td>
              <td><small>{insurerStatusSummary(claim)}</small></td>
              <td className="action-buttons">
                <button className="btn-secondary" onClick={() => openClaim(claim._id)}><Eye className="icon" /> Manage</button>
              </td>
            </tr>
          ))}
          {!claims.length && <tr><td colSpan="8">{loading ? 'Loading claims...' : 'No insurance claims in this view.'}</td></tr>}
        </tbody>
      </table>

      {selected && (
        <div className="modal-overlay" onClick={() => setSelected(null)}>
          <div className="modal-content builder-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header builder-modal-header">
              <div>
                <p className="modal-kicker">Insurance claim</p>
                <h2>{selected.claimReference} - {insuranceClaimStatusLabels[status] || status}</h2>
              </div>
              <button className="modal-close" onClick={() => setSelected(null)}><XCircle className="icon" /></button>
            </div>
            <div className="modal-body">
              <div className="detail-grid">
                <div><span>Claimant</span><strong>{selected.claimant?.name || '-'} ({selected.claimant?.role})</strong></div>
                <div><span>Booking</span><strong>{selected.booking?.bookingReference || '-'}</strong></div>
                <div><span>Policy</span><strong>{selected.policy?.policyNumber || '-'}</strong></div>
                <div><span>Insurer</span><strong>{selected.insurer?.providerName || selected.policy?.providerName || '-'}</strong></div>
                <div><span>Incident</span><strong>{selected.incident?.type} on {formatClaimDate(selected.incident?.dateOccurred)}</strong></div>
                <div><span>Claimed</span><strong>{formatClaimMoney(selected.cargo?.claimedValue)}</strong></div>
                <div><span>Insurer reference</span><strong>{selected.insurer?.claimReference || '-'}</strong></div>
                <div><span>Insurer decision due</span><strong>{formatClaimDate(selected.sla?.insurerDecisionDue)}</strong></div>
                <div><span>Escrow</span><strong>{(selected.metadata?.escrowRelease?.status || selected.metadata?.escrowHold?.status || 'n/a').replace(/_/g, ' ')}</strong></div>
              </div>
              <p>{selected.incident?.description}</p>

              <h3>Evidence</h3>
              <ul>
                {(selected.documents || []).map((document, index) => (
                  <li key={index}><a href={resolveApiUrl(document.url)} target="_blank" rel="noreferrer">{document.type}: {document.name || document.url}</a></li>
                ))}
                {!selected.documents?.length && <li>No documents uploaded.</li>}
              </ul>

              {checklist && (
                <>
                  <h3>Package for insurer</h3>
                  <p>
                    Photos: {checklist.photos ? 'yes' : 'missing'} | POD: {checklist.proofOfDelivery ? 'yes' : 'missing'} | GPS: {checklist.gpsTrack ? 'yes' : 'missing'} | Police report: {checklist.policeReport === 'not_applicable' ? 'n/a' : checklist.policeReport ? 'yes' : 'missing'} | Driver statement: {checklist.driverStatement ? 'yes' : 'missing'}
                  </p>
                  <p><small>Sends to: {channel?.email || 'no claims email configured'}{channel?.method === 'api' ? ' (API configured, email fallback)' : ''}</small></p>
                </>
              )}

              {!!selected.insurer?.submissions?.length && (
                <>
                  <h3>Deliveries to insurer</h3>
                  <ul>
                    {selected.insurer.submissions.map((submission, index) => (
                      <li key={index}>{formatClaimDate(submission.sentAt)} - {submission.method} to {submission.recipient || '-'}: {submission.status}{submission.error ? ` (${submission.error})` : ''}</li>
                    ))}
                  </ul>
                </>
              )}

              {inReview && (
                <div className="builder-form-grid">
                  <label>Review Notes<textarea rows={2} value={actionForm.notes} onChange={(e) => updateAction('notes', e.target.value)} /></label>
                  <label>Information Needed<textarea rows={2} value={actionForm.infoRequested} onChange={(e) => updateAction('infoRequested', e.target.value)} /></label>
                  <label>Rejection Reason<textarea rows={2} value={actionForm.reason} onChange={(e) => updateAction('reason', e.target.value)} /></label>
                </div>
              )}

              {status === 'submitted_to_insurer' && (
                <div className="builder-form-grid">
                  <label>Insurer Decision<select value={actionForm.outcome} onChange={(e) => updateAction('outcome', e.target.value)}><option value="approved">Approved</option><option value="partially_approved">Partially approved</option><option value="rejected">Rejected</option></select></label>
                  {actionForm.outcome !== 'rejected' && <label>Settlement Amount<input type="number" value={actionForm.approvedAmount} onChange={(e) => updateAction('approvedAmount', e.target.value)} /></label>}
                  <label>Insurer Claim Reference<input value={actionForm.insurerReference} onChange={(e) => updateAction('insurerReference', e.target.value)} /></label>
                  <label>{actionForm.outcome === 'rejected' ? 'Rejection Reason' : 'Notes'}<textarea rows={2} value={actionForm.decisionReason} onChange={(e) => updateAction('decisionReason', e.target.value)} /></label>
                </div>
              )}

              {['insurer_approved', 'insurer_partially_approved'].includes(status) && (
                <div className="builder-form-grid">
                  <label>Amount Paid<input type="number" value={actionForm.payAmount} placeholder={selected.insurer?.decision?.approvedAmount} onChange={(e) => updateAction('payAmount', e.target.value)} /></label>
                  <label>Payment Reference<input value={actionForm.payReference} onChange={(e) => updateAction('payReference', e.target.value)} /></label>
                  <label>Payment Method<select value={actionForm.payMethod} onChange={(e) => updateAction('payMethod', e.target.value)}><option value="bank_transfer">Bank transfer</option><option value="ecocash">EcoCash</option><option value="other">Other</option></select></label>
                  <label>Paid On<input type="date" value={actionForm.payDate} onChange={(e) => updateAction('payDate', e.target.value)} /></label>
                </div>
              )}
            </div>
            <div className="modal-actions">
              {status === 'submitted' && <button className="btn-secondary" disabled={busy} onClick={() => review('start')}>Start Review</button>}
              {inReview && <button className="btn-secondary" disabled={busy} onClick={() => review('request_info')}>Request Info</button>}
              {inReview && <button className="btn-danger" disabled={busy} onClick={() => review('reject')}>Reject</button>}
              {['submitted', 'under_review'].includes(status) && <button className="btn-primary" disabled={busy} onClick={() => review('approve')}>Approve &amp; Send to Insurer</button>}
              {['approved_for_submission', 'submitted_to_insurer'].includes(status) && (
                <button className="btn-secondary" disabled={busy} onClick={() => runAction(() => adminAPI.submitInsuranceClaimToInsurer(selected._id))}>
                  {status === 'approved_for_submission' ? 'Send to Insurer' : 'Re-send Package'}
                </button>
              )}
              {status === 'submitted_to_insurer' && (
                <button className="btn-primary" disabled={busy} onClick={() => runAction(() => adminAPI.recordInsurerDecision(selected._id, {
                  outcome: actionForm.outcome,
                  approvedAmount: actionForm.outcome === 'rejected' ? undefined : Number(actionForm.approvedAmount),
                  insurerReference: actionForm.insurerReference,
                  reason: actionForm.outcome === 'rejected' ? actionForm.decisionReason : undefined,
                  notes: actionForm.outcome === 'rejected' ? undefined : actionForm.decisionReason
                }))}>Record Insurer Decision</button>
              )}
              {['insurer_approved', 'insurer_partially_approved'].includes(status) && (
                <button className="btn-primary" disabled={busy} onClick={() => runAction(() => adminAPI.recordInsurerPayment(selected._id, {
                  amount: Number(actionForm.payAmount || selected.insurer?.decision?.approvedAmount),
                  reference: actionForm.payReference,
                  method: actionForm.payMethod,
                  paidAt: actionForm.payDate || undefined
                }))}>Record Insurer Payment</button>
              )}
              <button className="btn-secondary" onClick={() => setSelected(null)}>Close</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// ============ Reviews View ============
const ReviewsView = () => {
  const [reviews, setReviews] = useState([]);

  useEffect(() => {
    const loadReviews = async () => {
      try {
        const response = await adminAPI.getRatings({ limit: 50 });
        setReviews((response.data || []).map(rating => ({
          id: rating._id,
          reviewer: rating.rater?.user?.fullName || rating.rater?.user?.email || 'N/A',
          reviewee: rating.ratee?.user?.fullName || rating.ratee?.user?.email || 'N/A',
          rating: rating.overallRating || 0,
          comment: rating.review?.text || '',
          bookingRef: rating.booking?.bookingReference || rating.booking?.bookingId || 'N/A',
          date: rating.createdAt
        })));
      } catch (error) {
        console.error('Failed to load reviews:', error);
        setReviews([]);
      }
    };
    loadReviews();
  }, []);

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Reviews</h1>
            <p className="page-subtitle">Platform ratings and feedback</p>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <div className="reviews-list">
          {reviews.map((review) => (
            <div key={review.id} className="review-card">
              <div className="review-header">
                <div className="review-parties">
                  <span className="reviewer">{review.reviewer}</span>
                  <span className="arrow">→</span>
                  <span className="reviewee">{review.reviewee}</span>
                </div>
                <div className="review-rating">
                  {[...Array(5)].map((_, i) => (
                    <Star key={i} className={`icon star ${i < review.rating ? 'filled' : ''}`} />
                  ))}
                </div>
              </div>
              <p className="review-comment">{review.comment}</p>
              <div className="review-footer">
                <span className="booking-ref">{review.bookingRef}</span>
                <span className="review-date">{new Date(review.date).toLocaleDateString()}</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </>
  );
};

const INTEGRATION_FIELDS = {
  paynow: [
    { key: 'integrationId', label: 'Integration ID' },
    { key: 'integrationKey', label: 'Integration Key', secret: true },
    { key: 'resultUrl', label: 'Result URL' },
    { key: 'returnUrl', label: 'Return URL' }
  ],
  openapiAfrica: [
    { key: 'baseUrl', label: 'Base URL' },
    { key: 'publicUniqueId', label: 'Public Unique ID' },
    { key: 'returnUrl', label: 'Return URL' },
    { key: 'currency', label: 'Currency' }
  ],
  ecocashOpenApi: [
    { key: 'mode', label: 'Mode (sandbox/live)' },
    { key: 'baseUrl', label: 'Base URL' },
    { key: 'statusEndpoint', label: 'Status Endpoint' },
    { key: 'merchantCode', label: 'Merchant/Biller Code' },
    { key: 'apiKey', label: 'API Key', secret: true },
    { key: 'bearerToken', label: 'Bearer Token', secret: true },
    { key: 'webhookSecret', label: 'Webhook Secret', secret: true },
    { key: 'reconcileLimit', label: 'Reconcile Limit' },
    { key: 'reconcileMinIntervalMs', label: 'Minimum Lookup Interval (ms)' },
    { key: 'reconcileDelayMs', label: 'Delay Between Lookups (ms)' }
  ],
  googleMaps: [
    { key: 'apiKey', label: 'API Key (Geocoding, Places, Directions, Distance Matrix)', secret: true }
  ],
  emergencyDispatch: [
    { key: 'baseUrl', label: 'Dispatch API URL' },
    { key: 'apiKey', label: 'Dispatch API Key', secret: true },
    { key: 'callbackUrl', label: 'Callback URL' },
    { key: 'supportPhone', label: 'Palmtrent SOS Support Phone' },
    { key: 'dispatchTimeoutMs', label: 'Dispatch Timeout (ms)' },
    { key: 'responderRadiusMeters', label: 'Responder Radius (meters)' },
    { key: 'responderBroadcastLimit', label: 'Responder Broadcast Limit' },
    { key: 'towBaseFee', label: 'Tow Base Fee (USD)' },
    { key: 'towPerKmFee', label: 'Tow Distance Rate (USD per km)' },
    { key: 'mechanicBaseFee', label: 'Mechanic Base Fee (USD)' },
    { key: 'towAssistanceFee', label: 'Default Tow Assistance Fee (USD)' },
    { key: 'mechanicAssistanceFee', label: 'Default Mechanic Assistance Fee (USD)' }
  ],
  whatsapp: [
    { key: 'phoneNumberId', label: 'Phone Number ID' },
    { key: 'businessAccountId', label: 'Business Account ID' },
    { key: 'accessToken', label: 'Access Token', secret: true },
    { key: 'verifyToken', label: 'Verify Token', secret: true }
  ],
  firebase: [
    { key: 'serviceAccountJson', label: 'Service Account JSON', secret: true, multiline: true }
  ],
  storage: [
    { key: 'driver', label: 'Driver' },
    { key: 'bucket', label: 'Bucket' },
    { key: 'region', label: 'Region' },
    { key: 'baseUrl', label: 'Base URL' },
    { key: 'accessKeyId', label: 'Access Key ID', secret: true },
    { key: 'secretAccessKey', label: 'Secret Access Key', secret: true }
  ],
  email: [
    { key: 'host', label: 'SMTP Host' },
    { key: 'port', label: 'SMTP Port' },
    { key: 'user', label: 'SMTP User' },
    { key: 'pass', label: 'SMTP Password', secret: true },
    { key: 'from', label: 'From Address' }
  ],
  uploadScanner: [
    { key: 'scanCommand', label: 'Scan Command' }
  ]
};

// ============ Emergency SOS View ============
const EmergencyView = () => {
  const [emergencies, setEmergencies] = useState([]);
  const [responders, setResponders] = useState([]);
  const [filterStatus, setFilterStatus] = useState('active');
  const [message, setMessage] = useState('');

  const loadEmergencies = useCallback(async () => {
    try {
      const [emergencyResponse, responderResponse] = await Promise.all([
        adminAPI.getEmergencies({ status: filterStatus, limit: 100 }),
        adminAPI.getEmergencyResponders({ verification: 'all' })
      ]);
      setEmergencies(emergencyResponse.data || []);
      setResponders(responderResponse.data || []);
    } catch (error) {
      setMessage(error.message || 'Unable to load SOS requests.');
      setEmergencies([]);
    }
  }, [filterStatus]);

  useEffect(() => {
    loadEmergencies();
  }, [loadEmergencies]);

  const updateEmergency = async (emergency, action) => {
    try {
      if (action === 'acknowledge') await adminAPI.acknowledgeEmergency(emergency._id);
      if (action === 'dispatch') await adminAPI.dispatchEmergencyResponder(emergency._id, { responderType: 'support_team', notes: 'Manual admin dispatch' });
      if (action === 'resolve') await adminAPI.resolveEmergency(emergency._id, { notes: 'Resolved by Palmtrent admin' });
      setMessage(`SOS ${action} complete.`);
      await loadEmergencies();
    } catch (error) {
      setMessage(error.message || `Unable to ${action} SOS.`);
    }
  };

  const verifyResponder = async (responder, status) => {
    try {
      await adminAPI.verifyEmergencyResponder(responder._id, { status, notes: `Marked ${status} by admin` });
      setMessage(`Responder ${status}.`);
      await loadEmergencies();
    } catch (error) {
      setMessage(error.message || 'Unable to update responder verification.');
    }
  };

  const decideQuote = async (emergency, responseItem, decision) => {
    const responderId = responseItem?.responder?._id || responseItem?.responder || responseItem?.user?._id || responseItem?.user;
    if (!responderId) {
      setMessage('Unable to identify the quoted responder.');
      return;
    }
    try {
      if (decision === 'accept') await adminAPI.acceptEmergencyQuote(emergency._id, responderId);
      if (decision === 'reject') await adminAPI.rejectEmergencyQuote(emergency._id, responderId, 'Rejected by Palmtrent admin.');
      setMessage(`Roadside quote ${decision === 'accept' ? 'accepted' : 'rejected'}.`);
      await loadEmergencies();
    } catch (error) {
      setMessage(error.message || 'Unable to update roadside quote.');
    }
  };

  const activeCount = emergencies.filter(item => ['triggered', 'acknowledged', 'responding', 'on_scene'].includes(item.status)).length;

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">SOS Control</h1>
            <p className="page-subtitle">{activeCount} active emergency request(s)</p>
          </div>
          <div className="topbar-right">
            <button className="btn-secondary" onClick={loadEmergencies}>
              <RefreshCw className="icon" /> Refresh
            </button>
            <select value={filterStatus} onChange={(event) => setFilterStatus(event.target.value)} className="filter-select">
              <option value="active">Active</option>
              <option value="all">All</option>
              <option value="resolved">Resolved</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={message} onClose={() => setMessage('')} />

        <div className="stats-grid">
          <StatCard title="Active SOS" value={activeCount} icon={<AlertCircle className="icon" />} color="error" />
          <StatCard title="Roadside Providers" value={responders.length} icon={<Truck className="icon" />} color="primary" />
          <StatCard title="Pending Provider Verification" value={responders.filter(item => item.verification?.status === 'pending').length} icon={<Clock className="icon" />} color="accent" />
        </div>

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <h3>Emergency Requests</h3>
              <p>Accident and medical SOS can be sent to the configured external dispatch API. Breakdown SOS is broadcast to nearby verified providers.</p>
            </div>
          </div>
          <div className="data-table-container">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Type</th>
                  <th>User</th>
                  <th>Phone</th>
                  <th>Location</th>
                  <th>Status</th>
                  <th>Assistance Billing</th>
                  <th>Routing</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {emergencies.map((emergency) => {
                  const pendingQuote = (emergency.response?.responders || []).find(item => item.status === 'quote_submitted' && item.quote?.total);
                  return (
                    <tr key={emergency._id}>
                      <td style={{ textTransform: 'capitalize' }}>{String(emergency.emergencyType || '').replace(/_/g, ' ')}</td>
                      <td>{emergency.triggeredBy?.fullName || 'N/A'}</td>
                      <td>{emergency.contactPhone || emergency.triggeredBy?.phone || 'N/A'}</td>
                      <td>{emergency.location?.address || emergency.location?.coordinates?.join(', ') || 'N/A'}</td>
                      <td><span className={`status-badge status-${emergency.status}`}>{emergency.status}</span></td>
                      <td>
                        {pendingQuote ? (
                          <>
                            <strong>{pendingQuote.quote.currency || 'USD'} {Number(pendingQuote.quote.total || 0).toFixed(2)}</strong>
                            <br />
                            <small>Pending quote approval / {pendingQuote.quote.serviceType?.replace(/_/g, ' ')}</small>
                            {pendingQuote.quote.distanceKm ? (
                              <>
                                <br />
                                <small>{Number(pendingQuote.quote.distanceKm).toFixed(1)} km towing distance</small>
                              </>
                            ) : null}
                            <div className="table-actions">
                              <button className="action-btn success" title="Accept quote" onClick={() => decideQuote(emergency, pendingQuote, 'accept')}><Check className="icon" /></button>
                              <button className="action-btn danger" title="Reject quote" onClick={() => decideQuote(emergency, pendingQuote, 'reject')}><XCircle className="icon" /></button>
                            </div>
                          </>
                        ) : (
                          <>
                            <strong>{emergency.billing?.amount ? `${emergency.billing.currency || 'USD'} ${Number(emergency.billing.amount || 0).toFixed(2)}` : 'N/A'}</strong>
                            <br />
                            <small>{emergency.billing?.amount ? (emergency.billing?.paymentStatus || 'pending') : 'not_required'}{emergency.billing?.providerEarnings ? ` / payout ${Number(emergency.billing.providerEarnings).toFixed(2)}` : ''}</small>
                            {emergency.billing?.paymentSource && (
                              <>
                                <br />
                                <small>{emergency.billing.paymentSource.replace(/_/g, ' ')}</small>
                              </>
                            )}
                          </>
                        )}
                      </td>
                      <td>
                        <div>{emergency.response?.externalDispatch?.status || 'not_required'}</div>
                        <small>{(emergency.response?.responders || []).length} provider(s)</small>
                      </td>
                      <td>
                        <div className="table-actions">
                          <button className="action-btn" title="Acknowledge" onClick={() => updateEmergency(emergency, 'acknowledge')}><Check className="icon" /></button>
                          <button className="action-btn" title="Dispatch support" onClick={() => updateEmergency(emergency, 'dispatch')}><Truck className="icon" /></button>
                          <button className="action-btn success" title="Resolve" onClick={() => updateEmergency(emergency, 'resolve')}><CheckCircle className="icon" /></button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {emergencies.length === 0 && (
                  <tr><td colSpan="8">No SOS requests found.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <h3>Roadside Providers</h3>
              <p>Approve tow operators and mechanics before they receive live SOS broadcasts.</p>
            </div>
          </div>
          <div className="data-table-container">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Services</th>
                  <th>Phone</th>
                  <th>Availability</th>
                  <th>Verification</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {responders.map((responder) => (
                  <tr key={responder._id}>
                    <td>{responder.businessName || responder.user?.fullName || 'N/A'}</td>
                    <td>{(responder.serviceTypes || []).join(', ')}</td>
                    <td>{responder.phone || responder.user?.phone || 'N/A'}</td>
                    <td>{responder.availability?.status || 'offline'}</td>
                    <td>{responder.verification?.status || 'pending'}</td>
                    <td>
                      <div className="table-actions">
                        <button className="action-btn success" onClick={() => verifyResponder(responder, 'approved')}><Check className="icon" /></button>
                        <button className="action-btn danger" onClick={() => verifyResponder(responder, 'rejected')}><XCircle className="icon" /></button>
                      </div>
                    </td>
                  </tr>
                ))}
                {responders.length === 0 && (
                  <tr><td colSpan="6">No roadside providers registered.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </>
  );
};

// ============ Safety Reports View ============
// Incident reports from the app: filter, inspect (photos, location, linked trip, reporter even
// when anonymous) and acknowledge / resolve / dismiss. Notes are sent to the reporter.

const SAFETY_SEVERITIES = ['low', 'medium', 'high', 'critical'];
const SAFETY_STATUSES = ['open', 'acknowledged', 'resolved', 'dismissed'];
const SAFETY_SEVERITY_COLORS = { low: '#16a34a', medium: '#d97706', high: '#ea580c', critical: '#dc2626' };

const SafetyIncidentPhoto = ({ url }) => {
  const [src, setSrc] = useState('');

  useEffect(() => {
    let objectUrl = '';
    let cancelled = false;
    adminAPI.getSafetyPhoto(url)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url]);

  return (
    <a href={src || resolveApiUrl(url)} target="_blank" rel="noreferrer" title="Open photo">
      {src ? (
        <img src={src} alt="Incident evidence" style={{ width: 120, height: 90, objectFit: 'cover', borderRadius: 6, border: '1px solid #e5e7eb' }} />
      ) : (
        <span className="btn-secondary"><Eye className="icon" /> Photo</span>
      )}
    </a>
  );
};

// ============ Depots View ============
const EMPTY_DEPOT_FORM = { name: '', code: '', city: '', address: '', phone: '', latitude: '', longitude: '' };

const depotFormFrom = (depot) => ({
  name: depot.name || '',
  code: depot.code || '',
  city: depot.city || '',
  address: depot.address || '',
  phone: depot.phone || '',
  latitude: depot.coordinates?.latitude ?? '',
  longitude: depot.coordinates?.longitude ?? ''
});

const DepotsView = () => {
  const [depots, setDepots] = useState([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [editing, setEditing] = useState(null); // null = closed, 'new' or a depot
  const [form, setForm] = useState(EMPTY_DEPOT_FORM);
  const [saving, setSaving] = useState(false);
  const [showClosed, setShowClosed] = useState(false);

  const loadDepots = useCallback(async () => {
    setLoading(true);
    try {
      const response = await courierAPI.getAllDepots();
      setDepots(response.data || []);
    } catch (error) {
      setMessage(error.message || 'Unable to load depots.');
      setDepots([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDepots();
  }, [loadDepots]);

  const openForm = (depot) => {
    setEditing(depot || 'new');
    setForm(depot ? depotFormFrom(depot) : EMPTY_DEPOT_FORM);
  };

  const setField = (key, value) => setForm(prev => ({ ...prev, [key]: value }));

  const saveDepot = async () => {
    if (!form.name.trim() || !form.code.trim() || !form.city.trim()) {
      setMessage('Name, code and city are required.');
      return;
    }
    const latitude = form.latitude === '' ? null : Number(form.latitude);
    const longitude = form.longitude === '' ? null : Number(form.longitude);
    if ((latitude === null) !== (longitude === null) || [latitude, longitude].some(value => value !== null && !Number.isFinite(value))) {
      setMessage('Enter both latitude and longitude as numbers, or leave both empty.');
      return;
    }
    const payload = {
      name: form.name,
      code: form.code,
      city: form.city,
      address: form.address,
      phone: form.phone,
      ...(latitude !== null ? { coordinates: { latitude, longitude } } : {})
    };
    setSaving(true);
    try {
      if (editing === 'new') {
        await courierAPI.createDepot(payload);
        setMessage(`Depot ${payload.name} added.`);
      } else {
        await courierAPI.updateDepot(editing._id, payload);
        setMessage(`Depot ${payload.name} saved.`);
      }
      setEditing(null);
      await loadDepots();
    } catch (error) {
      setMessage(error.message || 'Unable to save the depot.');
    } finally {
      setSaving(false);
    }
  };

  const setDepotOpen = async (depot, isActive) => {
    const question = isActive
      ? `Reopen ${depot.name}? It will appear again when clerks book parcels.`
      : `Close ${depot.name}? It will no longer appear when booking parcels. Parcels already booked through it are not affected.`;
    if (!window.confirm(question)) return;
    try {
      const response = await courierAPI.updateDepot(depot._id, { isActive });
      setMessage(response.warning || (isActive ? `${depot.name} reopened.` : `${depot.name} closed.`));
      await loadDepots();
    } catch (error) {
      setMessage(error.message || 'Unable to update the depot.');
    }
  };

  const openCount = depots.filter(depot => depot.isActive !== false).length;
  const shown = showClosed ? depots : depots.filter(depot => depot.isActive !== false);

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Depots</h1>
            <p className="page-subtitle">{openCount} open depot(s) where clerks book in and release bus parcels</p>
          </div>
          <div className="topbar-right">
            <button className="btn-secondary" onClick={loadDepots} disabled={loading}>
              <RefreshCw className="icon" /> Refresh
            </button>
            <button className="btn-secondary" onClick={() => window.open('/courier', '_blank', 'noopener')}>
              <Package className="icon" /> Open Courier Desk
            </button>
            <button className="btn-primary" onClick={() => openForm(null)}>
              <MapPin className="icon" /> Add Depot
            </button>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={message} onClose={() => setMessage('')} />

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <h3>All Depots</h3>
              <p>Assign clerks to a depot under Users (Platform Access: Clerk). A clerk only sees parcels leaving from or arriving at their depot.</p>
            </div>
            <label className="checkbox-row">
              <input type="checkbox" checked={showClosed} onChange={(event) => setShowClosed(event.target.checked)} />
              <span>Show closed depots</span>
            </label>
          </div>
          <div className="data-table-container">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Name</th>
                  <th>City</th>
                  <th>Address</th>
                  <th>Phone</th>
                  <th>Clerks</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {shown.map(depot => (
                  <tr key={depot._id}>
                    <td><span className="booking-ref">{depot.code}</span></td>
                    <td>{depot.name}</td>
                    <td>{depot.city}</td>
                    <td>{depot.address || '-'}</td>
                    <td>{depot.phone || '-'}</td>
                    <td>{depot.clerkCount || 0}</td>
                    <td>
                      <span className={`status-badge status-${depot.isActive === false ? 'suspended' : 'active'}`}>
                        {depot.isActive === false ? 'closed' : 'open'}
                      </span>
                    </td>
                    <td>
                      <div className="table-actions">
                        <button className="action-btn" title="Edit depot" onClick={() => openForm(depot)}><Edit className="icon" /></button>
                        {depot.isActive === false ? (
                          <button className="action-btn success" title="Reopen depot" onClick={() => setDepotOpen(depot, true)}><CheckCircle className="icon" /></button>
                        ) : (
                          <button className="action-btn danger" title="Close depot" onClick={() => setDepotOpen(depot, false)}><Ban className="icon" /></button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {shown.length === 0 && (
                  <tr><td colSpan="8">{loading ? 'Loading...' : 'No depots yet. Use Add Depot to create the first one.'}</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {editing && (
        <div className="modal-overlay" onClick={() => setEditing(null)}>
          <div className="modal-content user-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <h2>{editing === 'new' ? 'Add Depot' : `Edit ${editing.name}`}</h2>
              <button className="modal-close" onClick={() => setEditing(null)}><XCircle className="icon" /></button>
            </div>
            <div className="modal-body">
              <div className="settings-form compact-form">
                <label>Depot Name *</label>
                <input value={form.name} placeholder="Harare Roadport" onChange={(event) => setField('name', event.target.value)} />

                <label>Code *</label>
                <input value={form.code} placeholder="HRE01" onChange={(event) => setField('code', event.target.value.toUpperCase())} />
                <small>Short and unique. It is printed on parcel labels.</small>

                <label>City *</label>
                <input value={form.city} onChange={(event) => setField('city', event.target.value)} />

                <label>Address</label>
                <input value={form.address} onChange={(event) => setField('address', event.target.value)} />

                <label>Phone</label>
                <input value={form.phone} placeholder="+263..." onChange={(event) => setField('phone', event.target.value)} />

                <label>Latitude and Longitude</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input value={form.latitude} placeholder="-17.8292" onChange={(event) => setField('latitude', event.target.value)} />
                  <input value={form.longitude} placeholder="31.0522" onChange={(event) => setField('longitude', event.target.value)} />
                </div>
                <small>Optional. Used as the pickup point when a parcel is delivered on from this depot. In Google Maps, right-click the depot and click the numbers to copy them.</small>
              </div>
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" onClick={() => setEditing(null)}>Cancel</button>
              <button className="btn-primary" onClick={saveDepot} disabled={saving}>{saving ? 'Saving...' : 'Save Depot'}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

const SafetyReportsView = () => {
  const [reports, setReports] = useState([]);
  const [types, setTypes] = useState([]);
  const [summary, setSummary] = useState({ open: 0, critical: 0 });
  const [filters, setFilters] = useState({ status: 'open', severity: 'all', incidentType: 'all' });
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [selected, setSelected] = useState(null);
  const [notes, setNotes] = useState('');
  const [internalNotes, setInternalNotes] = useState('');
  const [saving, setSaving] = useState(false);

  const typeLabel = useCallback((key) => (
    types.find(item => item.key === key)?.label || String(key || 'incident').replace(/_/g, ' ')
  ), [types]);

  const loadReports = useCallback(async () => {
    setLoading(true);
    try {
      const params = { limit: 100 };
      Object.entries(filters).forEach(([key, value]) => {
        if (value && value !== 'all') params[key] = value;
      });
      const response = await adminAPI.getSafetyIncidents(params);
      setReports(response.data || []);
      setSummary(response.summary || { open: 0, critical: 0 });
    } catch (error) {
      setMessage(error.message || 'Unable to load safety reports.');
      setReports([]);
    } finally {
      setLoading(false);
    }
  }, [filters]);

  useEffect(() => {
    loadReports();
  }, [loadReports]);

  useEffect(() => {
    adminAPI.getSafetyIncidentTypes()
      .then(response => setTypes(response.data?.types || []))
      .catch(() => {});
  }, []);

  const openReport = (report) => {
    setSelected(report);
    setNotes(report.resolution?.notes || '');
    setInternalNotes(report.resolution?.internalNotes || '');
  };

  const updateReport = async (status) => {
    if (!selected) return;
    if (['resolved', 'dismissed'].includes(status) && !notes.trim()) {
      setMessage('Add feedback for the reporter before closing the report.');
      return;
    }
    setSaving(true);
    try {
      await adminAPI.updateSafetyReport(selected._id, { status, notes, internalNotes });
      setMessage(`Report marked ${status}. The reporter has been notified.`);
      setSelected(null);
      await loadReports();
    } catch (error) {
      setMessage(error.message || 'Unable to update the report.');
    } finally {
      setSaving(false);
    }
  };

  const setFilter = (key, value) => setFilters(prev => ({ ...prev, [key]: value }));
  const coordinatesOf = (report) => {
    const [lng, lat] = report.location?.coordinates || [];
    return Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0) ? { lat, lng } : null;
  };

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Safety Reports</h1>
            <p className="page-subtitle">{summary.open} open incident report(s), {summary.critical} critical</p>
          </div>
          <div className="topbar-right">
            <button className="btn-secondary" onClick={loadReports} disabled={loading}>
              <RefreshCw className="icon" /> Refresh
            </button>
            <select value={filters.incidentType} onChange={(event) => setFilter('incidentType', event.target.value)} className="filter-select">
              <option value="all">All types</option>
              {types.map(type => <option key={type.key} value={type.key}>{type.label}</option>)}
            </select>
            <select value={filters.severity} onChange={(event) => setFilter('severity', event.target.value)} className="filter-select">
              <option value="all">All severities</option>
              {SAFETY_SEVERITIES.map(item => <option key={item} value={item}>{item}</option>)}
            </select>
            <select value={filters.status} onChange={(event) => setFilter('status', event.target.value)} className="filter-select">
              <option value="all">All statuses</option>
              {SAFETY_STATUSES.map(item => <option key={item} value={item}>{item}</option>)}
            </select>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={message} onClose={() => setMessage('')} />

        <div className="stats-grid">
          <StatCard title="Open Reports" value={summary.open} icon={<Shield className="icon" />} color="primary" />
          <StatCard title="Critical Open" value={summary.critical} icon={<AlertCircle className="icon" />} color="error" />
          <StatCard title="Shown" value={reports.length} icon={<FileText className="icon" />} color="accent" />
        </div>

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <h3>Incident Reports</h3>
              <p>Each report opens a safety support ticket. Emergencies are handled in SOS Control; anonymous reporters are only visible here.</p>
            </div>
          </div>
          <div className="data-table-container">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Reported</th>
                  <th>Type</th>
                  <th>Severity</th>
                  <th>Reporter</th>
                  <th>Trip</th>
                  <th>Ticket</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {reports.map(report => (
                  <tr key={report._id}>
                    <td>{new Date(report.createdAt).toLocaleString()}</td>
                    <td>{typeLabel(report.incidentType)}</td>
                    <td style={{ color: SAFETY_SEVERITY_COLORS[report.severity], fontWeight: 600, textTransform: 'capitalize' }}>{report.severity}</td>
                    <td>
                      {report.reporter?.fullName || 'N/A'}
                      {report.anonymous && <><br /><small>Anonymous to other parties</small></>}
                    </td>
                    <td>{report.shipment?.bookingReference || report.booking?.bookingReference || '-'}</td>
                    <td>{report.supportTicket?.ticketReference || '-'}</td>
                    <td><span className={`status-badge status-${report.status}`}>{report.status}</span></td>
                    <td>
                      <div className="table-actions">
                        <button className="action-btn" title="View details" onClick={() => openReport(report)}><Eye className="icon" /></button>
                      </div>
                    </td>
                  </tr>
                ))}
                {reports.length === 0 && (
                  <tr><td colSpan="8">{loading ? 'Loading...' : 'No safety reports match these filters.'}</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {selected && (
        <div className="modal-overlay" onClick={() => setSelected(null)}>
          <div className="modal-content user-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <h2>{typeLabel(selected.incidentType)}</h2>
              <button className="modal-close" onClick={() => setSelected(null)}><XCircle className="icon" /></button>
            </div>
            <div className="modal-body">
              <p className="page-subtitle">
                <span style={{ color: SAFETY_SEVERITY_COLORS[selected.severity], fontWeight: 600, textTransform: 'capitalize' }}>{selected.severity}</span>
                {' · '}<span className={`status-badge status-${selected.status}`}>{selected.status}</span>
                {' · occurred '}{new Date(selected.occurredAt || selected.createdAt).toLocaleString()}
              </p>

              <h3>Reporter</h3>
              <p>
                {selected.reporter?.fullName || 'Unknown'} ({selected.reporter?.userType || 'user'})
                {selected.reporter?.phone ? ` · ${selected.reporter.phone}` : ''}
                {selected.reporter?.email ? ` · ${selected.reporter.email}` : ''}
              </p>
              {selected.anonymous && <p className="page-subtitle">Filed anonymously: do not reveal the reporter to the driver, transporter or shipper.</p>}

              <h3>What happened</h3>
              <p style={{ whiteSpace: 'pre-wrap' }}>{selected.description}</p>
              {(selected.guidedAnswers || []).map((item, index) => (
                <p key={index}><strong>{item.question}</strong><br />{item.answer}</p>
              ))}

              <h3>Location</h3>
              <p>
                {selected.location?.address || 'No address'}
                {coordinatesOf(selected) && (
                  <>
                    {' · '}
                    <a href={`https://www.google.com/maps?q=${coordinatesOf(selected).lat},${coordinatesOf(selected).lng}`} target="_blank" rel="noreferrer">
                      <MapPin className="icon" /> {coordinatesOf(selected).lat.toFixed(5)}, {coordinatesOf(selected).lng.toFixed(5)}
                    </a>
                  </>
                )}
              </p>

              <h3>Linked trip</h3>
              <p>
                {selected.shipment
                  ? `Shipment ${selected.shipment.bookingReference || selected.shipment._id} (${selected.shipment.status || 'unknown'})`
                  : selected.booking ? `Booking ${selected.booking.bookingReference || selected.booking._id}` : 'Not linked to a trip'}
                {selected.vehicle?.registrationNumber ? ` · Vehicle ${selected.vehicle.registrationNumber}` : ''}
                {selected.supportTicket?.ticketReference ? ` · Ticket ${selected.supportTicket.ticketReference} (${selected.supportTicket.status})` : ''}
              </p>
              {selected.claimGuidance?.message && <p className="page-subtitle">{selected.claimGuidance.message}</p>}

              <h3>Photos</h3>
              {(selected.attachments || []).length ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {selected.attachments.map(url => <SafetyIncidentPhoto key={url} url={url} />)}
                </div>
              ) : <p>No photos attached.</p>}

              {(selected.history || []).length > 0 && (
                <>
                  <h3>History</h3>
                  {(selected.history || []).map((entry, index) => (
                    <p key={index} className="page-subtitle">
                      {new Date(entry.at).toLocaleString()} · {entry.status}{entry.note ? ` · ${entry.note}` : ''}
                    </p>
                  ))}
                </>
              )}

              <div className="settings-form verification-notes">
                <label>Feedback to the reporter</label>
                <textarea value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="What was found and what action was taken. Sent to the reporter." />
                <label>Internal notes (admins only)</label>
                <textarea value={internalNotes} onChange={(event) => setInternalNotes(event.target.value)} placeholder="Investigation notes, follow-ups, people contacted." />
              </div>
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" onClick={() => setSelected(null)} disabled={saving}>Close</button>
              <button className="btn-secondary" onClick={() => updateReport('acknowledged')} disabled={saving}>Acknowledge</button>
              <button className="btn-danger" onClick={() => updateReport('dismissed')} disabled={saving}>Dismiss</button>
              <button className="btn-success" onClick={() => updateReport('resolved')} disabled={saving}>Resolve</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

// ============ Support View ============
const SupportView = () => {
  const [tickets, setTickets] = useState([]);
  const [filterStatus, setFilterStatus] = useState('open');
  const [selectedTicket, setSelectedTicket] = useState(null);
  const [replyText, setReplyText] = useState('');
  const [message, setMessage] = useState('');

  const loadTickets = useCallback(async () => {
    try {
      const response = await adminAPI.getSupportTickets(filterStatus === 'all' ? {} : { status: filterStatus });
      setTickets(response.data || []);
    } catch (error) {
      setMessage(error.message || 'Unable to load support tickets.');
      setTickets([]);
    }
  }, [filterStatus]);

  useEffect(() => {
    loadTickets();
  }, [loadTickets]);

  const updateTicketStatus = async (ticket, status) => {
    try {
      await adminAPI.updateSupportTicket(ticket._id, { status });
      setMessage(`Ticket ${ticket.ticketReference} marked ${status}.`);
      await loadTickets();
      if (selectedTicket?._id === ticket._id) {
        setSelectedTicket(null);
      }
    } catch (error) {
      setMessage(error.message || 'Unable to update ticket.');
    }
  };

  const sendReply = async () => {
    if (!selectedTicket || !replyText.trim()) return;
    try {
      const response = await adminAPI.replyToSupportTicket(selectedTicket._id, replyText.trim());
      setSelectedTicket(response.data);
      setReplyText('');
      setMessage(`Reply added to ${selectedTicket.ticketReference}.`);
      await loadTickets();
    } catch (error) {
      setMessage(error.message || 'Unable to add reply.');
    }
  };

  const statusBadge = (status) => {
    const config = {
      open: { class: 'status-open', label: 'Open' },
      pending: { class: 'status-pending', label: 'Pending' },
      resolved: { class: 'status-resolved', label: 'Resolved' },
      closed: { class: 'status-closed', label: 'Closed' }
    };
    const current = config[status] || config.open;
    return <span className={`status-badge ${current.class}`}>{current.label}</span>;
  };

  const priorityBadge = (priority) => {
    const config = {
      urgent: { class: 'priority-high', label: 'Urgent' },
      high: { class: 'priority-high', label: 'High' },
      normal: { class: 'priority-medium', label: 'Normal' },
      low: { class: 'priority-low', label: 'Low' }
    };
    const current = config[priority] || config.normal;
    return <span className={`priority-badge ${current.class}`}>{current.label}</span>;
  };

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Support</h1>
            <p className="page-subtitle">{tickets.filter(ticket => !['resolved', 'closed'].includes(ticket.status)).length} active tickets</p>
          </div>
          <div className="topbar-right">
            <button className="btn-secondary" onClick={loadTickets}>
              <RefreshCw className="icon" /> Refresh
            </button>
            <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="filter-select">
              <option value="all">All Status</option>
              <option value="open">Open</option>
              <option value="pending">Pending</option>
              <option value="resolved">Resolved</option>
              <option value="closed">Closed</option>
            </select>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <AdminNotice message={message} onClose={() => setMessage('')} />

        <div className="stats-grid stats-grid-4">
          <StatCard title="Open" value={tickets.filter(ticket => ticket.status === 'open').length} icon={<MessageSquare className="icon" />} color="error" />
          <StatCard title="Pending" value={tickets.filter(ticket => ticket.status === 'pending').length} icon={<Clock className="icon" />} color="accent" />
          <StatCard title="Resolved" value={tickets.filter(ticket => ticket.status === 'resolved').length} icon={<CheckCircle className="icon" />} color="success" />
          <StatCard title="Urgent" value={tickets.filter(ticket => ticket.priority === 'urgent').length} icon={<AlertCircle className="icon" />} color="error" />
        </div>

        <div className="data-table-container">
          <table className="data-table">
            <thead>
              <tr>
                <th>Ticket</th>
                <th>Requester</th>
                <th>Category</th>
                <th>Priority</th>
                <th>Status</th>
                <th>Created</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {tickets.map(ticket => (
                <tr key={ticket._id}>
                  <td>
                    <div className="user-info">
                      <div className="user-details">
                        <span className="user-name">{ticket.ticketReference}</span>
                        <span className="user-email">{ticket.subject}</span>
                      </div>
                    </div>
                  </td>
                  <td>
                    <div className="user-details">
                      <span className="user-name">{ticket.requester?.fullName || ticket.contact?.name || 'N/A'}</span>
                      <span className="user-email">{ticket.requester?.email || ticket.contact?.email || ''}</span>
                    </div>
                  </td>
                  <td>{ticket.category}</td>
                  <td>{priorityBadge(ticket.priority)}</td>
                  <td>{statusBadge(ticket.status)}</td>
                  <td>{ticket.createdAt ? new Date(ticket.createdAt).toLocaleString() : 'N/A'}</td>
                  <td>
                    <div className="table-actions">
                      <button className="action-btn" title="View" onClick={() => setSelectedTicket(ticket)}>
                        <Eye className="icon" />
                      </button>
                      {!['resolved', 'closed'].includes(ticket.status) && (
                        <button className="action-btn success" title="Resolve" onClick={() => updateTicketStatus(ticket, 'resolved')}>
                          <Check className="icon" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {tickets.length === 0 && (
                <tr>
                  <td colSpan="7">No support tickets found.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {selectedTicket && (
        <div className="modal-overlay" onClick={() => setSelectedTicket(null)}>
          <div className="modal-content dispute-modal" onClick={(event) => event.stopPropagation()}>
            <div className="modal-header">
              <h2>{selectedTicket.ticketReference}</h2>
              <button className="modal-close" onClick={() => setSelectedTicket(null)}>
                <XCircle className="icon" />
              </button>
            </div>
            <div className="modal-body">
              <div className="dispute-full-details">
                <div className="detail-row">
                  <label>Status:</label>
                  <span>{statusBadge(selectedTicket.status)}</span>
                </div>
                <div className="detail-row">
                  <label>Requester:</label>
                  <span>{selectedTicket.requester?.fullName || selectedTicket.contact?.name || 'N/A'}</span>
                </div>
                <div className="detail-row">
                  <label>Message:</label>
                  <p>{selectedTicket.message}</p>
                </div>
              </div>

              <div className="resolution-form">
                <h3>Conversation</h3>
                {(selectedTicket.conversation || []).map((entry, index) => (
                  <div key={`${entry.createdAt || index}-${entry.authorRole}`} className="dispute-resolution">
                    <MessageSquare className="icon" />
                    <span>{entry.authorRole || 'user'}: {entry.message}</span>
                  </div>
                ))}
                <textarea
                  placeholder="Write a response..."
                  rows={4}
                  value={replyText}
                  onChange={(event) => setReplyText(event.target.value)}
                />
              </div>

              <div className="modal-actions">
                <button className="btn-secondary" onClick={() => updateTicketStatus(selectedTicket, 'pending')}>Mark Pending</button>
                <button className="btn-secondary" onClick={() => updateTicketStatus(selectedTicket, 'closed')}>Close</button>
                <button className="btn-primary" onClick={sendReply}>Send Reply</button>
              </div>
            </div>
          </div>
        </div>
      )}

    </>
  );
};

// ============ Settings View ============
// Pricing inputs not covered by Monetization > Commission Rules. Rates are stored
// as fractions and shown as percentages.
const PRICING_SECTIONS = [
  {
    title: 'Fares',
    note: 'Base transport fee per km by vehicle class, and the minimum fare for any trip.',
    fields: [
      ['baseRates.bakkie', 'Bakkie (USD/km)', 'usd'],
      ['baseRates.3ton', '3 ton (USD/km)', 'usd'],
      ['baseRates.7ton', '7 ton (USD/km)', 'usd'],
      ['baseRates.10ton', '10 ton (USD/km)', 'usd'],
      ['baseRates.20ton', '20 ton (USD/km)', 'usd'],
      ['baseRates.truck_tractor', 'Truck tractor (USD/km)', 'usd'],
      ['minimumTransportFee', 'Minimum fare (USD)', 'usd']
    ]
  },
  {
    title: 'Credit terms',
    note: 'Added on top of the platform fee for invoice (corporate) bookings.',
    fields: [
      ['platformFees.corporateNet30.surcharge', 'Net 30 surcharge (%)', 'percent'],
      ['platformFees.corporateNet60.surcharge', 'Net 60 surcharge (%)', 'percent'],
      ['platformFees.corporateNet90.surcharge', 'Net 90 surcharge (%)', 'percent']
    ]
  },
  {
    title: 'Cash jobs',
    note: 'After a cash job is delivered, the transporter has this long to remit the commission before they are blocked from new jobs.',
    fields: [['cashCommission.graceHours', 'Commission grace period (hours)', 'number']]
  },
  {
    title: 'Cancellations',
    note: 'When a shipper cancels after a transporter has been assigned, this share of the fare is kept and the rest is refunded. The transporter receives their share of the kept amount and Palmtrent keeps the remainder. Cancelling before a transporter is assigned, or by an admin, is always a full refund.',
    fields: [
      ['cancellation.lateFeeRate', 'Late cancellation fee (% of fare)', 'percent'],
      ['cancellation.transporterShare', 'Transporter share of the fee (%)', 'percent']
    ]
  },
  {
    title: 'Corporate teams',
    note: 'A corporate account with an active plan gets the seats on its plan (set per plan in Monetization). Accounts without a plan get this many seats, counting the account owner. Existing members are never removed; only new invitations are refused once the account is full.',
    fields: [['corporate.seatsWithoutPlan', 'Seats without a plan', 'number']]
  },
  {
    title: 'Bus parcels (courier)',
    note: 'What senders pay at the depot: base fee plus a rate per kg (rounded up, minimum 1 kg), plus the delivery charge when the parcel goes to an address. The transporter who delivers it is paid the share below, but never less than the minimum. Senders pay at hand-in: in full, or this deposit when the recipient pays the balance on collection.',
    fields: [
      ['courier.baseFee', 'Base fee (USD)', 'usd'],
      ['courier.ratePerKg', 'Rate per kg (USD)', 'usd'],
      ['courier.deliverySurcharge', 'Delivery to address (USD)', 'usd'],
      ['courier.lastMileShare', 'Transporter share of parcel fee (%)', 'percent'],
      ['courier.lastMileMinimum', 'Minimum transporter payment (USD)', 'usd'],
      ['courier.payForwardDepositRate', 'Pay-forward deposit at hand-in (%)', 'percent']
    ]
  },
  {
    title: 'Job offers',
    note: 'Each batch of transporters has this long to respond before the next batch is alerted. The shipper is told once if no transporter accepts in time (0 hours turns the notice off).',
    fields: [
      ['offers.windowMinutes', 'Response window (minutes)', 'number'],
      ['offers.batchSize', 'Transporters per batch', 'number'],
      ['offers.shipperNoticeHours', 'Notify shipper after (hours)', 'number']
    ]
  },
  {
    title: 'Insurance',
    fields: [
      ['insurance.baseRate', 'Cargo insurance rate (% of value)', 'percent'],
      ['insurance.crossBorderRate', 'Cross-border insurance rate (%)', 'percent'],
      ['insurance.minimumPremium', 'Minimum premium (USD)', 'usd']
    ]
  },
  {
    title: 'Cross-border',
    note: 'With uploads required, the driver cannot confirm pickup until every required document is uploaded and none is rejected. With it off, shippers may hand paper copies to the driver instead.',
    fields: [
      ['crossBorder.requireDocumentsBeforePickup', 'Require document uploads before pickup', 'toggle'],
      ['crossBorder.baseSurcharge', 'Border surcharge (USD)', 'usd'],
      ['crossBorder.documentationFee', 'Documentation fee (USD)', 'usd'],
      ['crossBorder.insurancePremium', 'Yellow Card premium (USD)', 'usd'],
      ['crossBorder.platformFeeIncrease', 'Extra platform fee (%)', 'percent']
    ]
  },
  {
    title: 'Adjustments',
    fields: [
      ['fuelSurcharge.rate', 'Fuel surcharge (%)', 'percent'],
      ['urgency.sameDay', 'Same-day premium (%)', 'percent'],
      ['urgency.nextDay', 'Next-day premium (%)', 'percent'],
      ['urgency.express', 'Express premium (%)', 'percent'],
      ['volumeDiscounts.threeToFour', '3-4 vehicles discount (%)', 'percent'],
      ['volumeDiscounts.fiveToNine', '5-9 vehicles discount (%)', 'percent'],
      ['volumeDiscounts.tenPlus', '10+ vehicles discount (%)', 'percent'],
      ['returnLoadDiscount', 'Return load discount (%)', 'percent']
    ]
  }
];

const getPath = (object, path) => path.split('.').reduce((value, key) => value?.[key], object);

const setPath = (object, path, value) => {
  const keys = path.split('.');
  const copy = { ...object };
  let cursor = copy;
  keys.slice(0, -1).forEach(key => {
    cursor[key] = { ...(cursor[key] || {}) };
    cursor = cursor[key];
  });
  cursor[keys[keys.length - 1]] = value;
  return copy;
};

const PricingSettings = () => {
  const [config, setConfig] = useState(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  const loadConfig = useCallback(async () => {
    try {
      const response = await adminAPI.getPricingConfig();
      setConfig(response.data || {});
    } catch (error) {
      setMessage(error.message || 'Unable to load pricing settings');
    }
  }, []);

  useEffect(() => { loadConfig(); }, [loadConfig]);

  const displayValue = (path, kind) => {
    const value = getPath(config, path);
    if (value === undefined || value === null || value === '') return '';
    return kind === 'percent' ? Math.round(Number(value) * 10000) / 100 : value;
  };

  const updateField = (path, kind, raw) => {
    const number = raw === '' ? '' : Number(raw);
    const stored = kind === 'percent' && number !== '' ? number / 100 : number;
    setConfig(current => setPath(current, path, stored));
  };

  const save = async () => {
    // A cleared box would be saved as null and break quoting for that fee
    const invalid = PRICING_SECTIONS.flatMap(section => section.fields)
      .filter(([path, , kind]) => {
        if (kind === 'toggle') return false;
        const value = getPath(config, path);
        if (value === undefined || value === null) return false;
        return value === '' || !Number.isFinite(Number(value)) || Number(value) < 0;
      })
      .map(([, label]) => label);
    if (invalid.length) {
      setMessage(`Enter a number (0 or more) for: ${invalid.join(', ')}`);
      return;
    }
    // Shares of a whole cannot be more than 100%
    const overHundred = PRICING_SECTIONS.flatMap(section => section.fields)
      .filter(([path, , kind]) => kind === 'percent' && ['cancellation.', 'courier.payForwardDepositRate'].some(prefix => path.startsWith(prefix)))
      .filter(([path]) => Number(getPath(config, path)) > 1)
      .map(([, label]) => label);
    if (overHundred.length) {
      setMessage(`These cannot be more than 100%: ${overHundred.join(', ')}`);
      return;
    }
    if (Number(getPath(config, 'corporate.seatsWithoutPlan')) < 1) {
      setMessage('Seats without a plan must be at least 1 (the account owner).');
      return;
    }
    try {
      setSaving(true);
      setMessage('');
      // Whole top-level sections are sent so the server keeps sibling values
      const sections = [...new Set(PRICING_SECTIONS.flatMap(section => section.fields.map(([path]) => path.split('.')[0])))];
      const payload = Object.fromEntries(sections.map(key => [key, config[key]]));
      const response = await adminAPI.updatePricingConfig(payload);
      setConfig(response.data || config);
      setMessage(response.message || 'Pricing settings saved');
    } catch (error) {
      setMessage(error.message || 'Unable to save pricing settings');
    } finally {
      setSaving(false);
    }
  };

  if (!config) {
    return <div className="settings-section"><p>{message || 'Loading pricing settings...'}</p></div>;
  }

  return (
    <>
      <div className="settings-section">
        <p>
          Platform fees per payment method and the transporter commission are set in
          Monetization &gt; Commission Rules. Changes here apply to new quotes and bookings.
        </p>
        <AdminNotice message={message} onClose={() => setMessage('')} />
      </div>
      {PRICING_SECTIONS.map(section => (
        <div className="settings-section" key={section.title}>
          <h3>{section.title}</h3>
          {section.note && <p>{section.note}</p>}
          <div className="settings-grid">
            {section.fields.map(([path, label, kind]) => (
              kind === 'toggle' ? (
                <div className="setting-item" key={path}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={getPath(config, path) === true}
                      onChange={event => setConfig(current => setPath(current, path, event.target.checked))}
                    />
                    <span>{label}</span>
                  </label>
                </div>
              ) : (
                <div className="setting-item" key={path}>
                  <label>{label}</label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={displayValue(path, kind)}
                    onChange={event => updateField(path, kind, event.target.value)}
                  />
                </div>
              )
            ))}
          </div>
        </div>
      ))}
      <button className="btn-primary" onClick={save} disabled={saving}>
        {saving ? 'Saving...' : 'Save Pricing'}
      </button>
      <CrossBorderDestinationFees />
    </>
  );
};

const DESTINATION_FEES = [
  ['crossBorderSurcharge', 'Border surcharge'],
  ['documentationHandling', 'Documentation'],
  ['customsClearanceFee', 'Customs clearance'],
  ['transitPermitFee', 'Transit permit'],
  ['yellowCardInsurance', 'Yellow Card']
];

// Per-destination cross-border fees (USD). These are what cross-border bookings are
// charged; the global cross-border values above apply only when no destination is named.
const CrossBorderDestinationFees = () => {
  const [destinations, setDestinations] = useState([]);
  const [savingCode, setSavingCode] = useState(null);
  const [message, setMessage] = useState('');

  const loadDestinations = useCallback(async () => {
    try {
      const response = await adminAPI.getCrossBorderDestinations();
      setDestinations(response.data || []);
    } catch (error) {
      setMessage(error.message || 'Unable to load cross-border destinations');
    }
  }, []);

  useEffect(() => { loadDestinations(); }, [loadDestinations]);

  // Adds the default SADC destinations that are missing; never overwrites edited fees
  const seedDefaults = async () => {
    try {
      setSavingCode('seed');
      const response = await adminAPI.seedCrossBorderDestinations();
      setMessage(response.message || 'Default destinations added');
      await loadDestinations();
    } catch (error) {
      setMessage(error.message || 'Unable to add default destinations');
    } finally {
      setSavingCode(null);
    }
  };

  const updateDestination = (countryCode, changes) => {
    setDestinations(current => current.map(destination => (
      destination.countryCode === countryCode ? { ...destination, ...changes } : destination
    )));
  };

  const updateFee = (destination, field, value) => {
    updateDestination(destination.countryCode, {
      pricing: { ...(destination.pricing || {}), [field]: value === '' ? '' : Number(value) }
    });
  };

  const saveDestination = async (destination) => {
    try {
      setSavingCode(destination.countryCode);
      setMessage('');
      const pricing = Object.fromEntries(DESTINATION_FEES.map(([field]) => [field, Number(destination.pricing?.[field] || 0)]));
      await adminAPI.updateCrossBorderDestination(destination.countryCode, { pricing, isActive: destination.isActive });
      setMessage(`${destination.countryName} saved`);
    } catch (error) {
      setMessage(error.message || `Unable to save ${destination.countryName}`);
    } finally {
      setSavingCode(null);
    }
  };

  return (
    <div className="settings-section">
      <h3>Cross-border fees by destination (USD)</h3>
      <p>Charged on cross-border bookings to each country. The border, documentation, customs and transit fees are platform revenue; the Yellow Card premium goes to the insurer.</p>
      <AdminNotice message={message} onClose={() => setMessage('')} />
      {destinations.length === 0 && <p>No destinations yet.</p>}
      <button className="btn-secondary" onClick={seedDefaults} disabled={savingCode === 'seed'}>
        {savingCode === 'seed' ? 'Adding...' : 'Add default destinations'}
      </button>
      {destinations.map(destination => (
        <div key={destination.countryCode} className="settings-section">
          <h4>{destination.flag} {destination.countryName} ({destination.countryCode})</h4>
          <div className="settings-grid">
            {DESTINATION_FEES.map(([field, label]) => (
              <div className="setting-item" key={field}>
                <label>{label}</label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={destination.pricing?.[field] ?? ''}
                  onChange={event => updateFee(destination, field, event.target.value)}
                />
              </div>
            ))}
            <div className="setting-item">
              <label>Accepting bookings</label>
              <input
                type="checkbox"
                checked={destination.isActive !== false}
                onChange={event => updateDestination(destination.countryCode, { isActive: event.target.checked })}
              />
            </div>
          </div>
          <button className="btn-primary" onClick={() => saveDestination(destination)} disabled={savingCode === destination.countryCode}>
            {savingCode === destination.countryCode ? 'Saving...' : `Save ${destination.countryName}`}
          </button>
        </div>
      ))}
    </div>
  );
};

const SettingsView = () => {
  const [activeSettingsTab, setActiveSettingsTab] = useState('preferences');
  const [integrations, setIntegrations] = useState([]);
  const [integrationForms, setIntegrationForms] = useState({});
  const [loadingIntegrations, setLoadingIntegrations] = useState(true);
  const [savingProvider, setSavingProvider] = useState(null);
  const [testingProvider, setTestingProvider] = useState(null);
  const [integrationMessage, setIntegrationMessage] = useState('');
  const [preferences, setPreferences] = useState({
    platformSettings: {
      platformCommissionRate: 15,
      minimumBookingAmount: 50,
      autoCancelTimeoutHours: 24
    },
    notifications: {
      email: true,
      smsAlerts: false
    }
  });
  const [savingPreferences, setSavingPreferences] = useState(false);
  const [seedingReferenceData, setSeedingReferenceData] = useState(false);
  const [seedingVehicleModels, setSeedingVehicleModels] = useState(false);

  useEffect(() => {
    loadIntegrations();
    loadPreferences();
  }, []);

  const loadPreferences = async () => {
    try {
      const response = await adminAPI.getPreferences();
      const data = response.data || {};
      setPreferences({
        platformSettings: {
          platformCommissionRate: data.platformSettings?.platformCommissionRate ?? 15,
          minimumBookingAmount: data.platformSettings?.minimumBookingAmount ?? 50,
          autoCancelTimeoutHours: data.platformSettings?.autoCancelTimeoutHours ?? 24
        },
        notifications: {
          email: data.notifications?.email !== false,
          smsAlerts: data.notifications?.smsAlerts === true
        }
      });
    } catch (error) {
      setIntegrationMessage(error.message || 'Unable to load admin preferences');
    }
  };

  const updateNotificationPreference = (field, value) => {
    setPreferences(current => ({
      ...current,
      notifications: {
        ...current.notifications,
        [field]: value
      }
    }));
  };

  const savePreferences = async () => {
    try {
      setSavingPreferences(true);
      setIntegrationMessage('');
      const response = await adminAPI.updatePreferences(preferences);
      setIntegrationMessage(response.message || 'Admin preferences saved');
      await loadPreferences();
    } catch (error) {
      setIntegrationMessage(error.message || 'Unable to save admin preferences');
    } finally {
      setSavingPreferences(false);
    }
  };

  const waitForSeedJob = async (jobId, successMessageBuilder) => {
    let attempts = 0;
    const maxAttempts = 120;

    while (attempts < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      attempts += 1;

      const response = await adminAPI.getSeedJob(jobId);
      const job = response.data || {};

      if (job.status === 'completed') {
        setIntegrationMessage(successMessageBuilder(job.result || {}));
        return;
      }

      if (job.status === 'failed') {
        throw new Error(job.error || 'Seed job failed');
      }

      setIntegrationMessage(`${job.label || 'Seed'} is still running...`);
    }

    throw new Error('Seed is still running. Please wait a minute and refresh Settings to check again.');
  };

  const seedReferenceData = async () => {
    try {
      setSeedingReferenceData(true);
      setIntegrationMessage('');
      const response = await adminAPI.seedReferenceData();
      const job = response.data || {};
      setIntegrationMessage(response.message || 'Reference data seed started');
      await waitForSeedJob(job.id || 'reference-data', (summary) => (
        `Reference data seeded successfully (${summary.vehicleTypes || 0} vehicle types, ${summary.vehicleMakes || 0} makes, ${summary.cargoTypes || 0} cargo types, ${summary.trailerTypes || 0} trailer types)`
      ));
    } catch (error) {
      setIntegrationMessage(error.message || 'Unable to seed reference data');
    } finally {
      setSeedingReferenceData(false);
    }
  };

  const seedVehicleModels = async () => {
    try {
      setSeedingVehicleModels(true);
      setIntegrationMessage('');
      const response = await adminAPI.seedVehicleModels();
      const job = response.data || {};
      setIntegrationMessage(response.message || 'Vehicle and trailer model seed started');
      await waitForSeedJob(job.id || 'vehicle-models', (summary) => (
        `Vehicle and trailer models seeded successfully (${summary.makesProcessed || 0} makes, ${summary.modelsSeeded || 0} models processed)`
      ));
    } catch (error) {
      setIntegrationMessage(error.message || 'Unable to seed vehicle and trailer models');
    } finally {
      setSeedingVehicleModels(false);
    }
  };

  const loadIntegrations = async () => {
    try {
      setLoadingIntegrations(true);
      const response = await adminAPI.getIntegrations();
      const records = response.data || [];
      setIntegrations(records);
      setIntegrationForms(records.reduce((forms, integration) => {
        forms[integration.provider] = {
          enabled: integration.enabled,
          settings: { ...(integration.settings || {}) }
        };
        return forms;
      }, {}));
    } catch (error) {
      setIntegrationMessage(error.message || 'Unable to load integration settings');
    } finally {
      setLoadingIntegrations(false);
    }
  };

  const updateIntegrationForm = (provider, field, value) => {
    setIntegrationForms((current) => ({
      ...current,
      [provider]: {
        ...current[provider],
        settings: {
          ...(current[provider]?.settings || {}),
          [field]: value
        }
      }
    }));
  };

  const toggleIntegration = (provider, enabled) => {
    setIntegrationForms((current) => ({
      ...current,
      [provider]: {
        ...current[provider],
        enabled
      }
    }));
  };

  const saveIntegration = async (integration) => {
    try {
      setSavingProvider(integration.provider);
      setIntegrationMessage('');
      const form = integrationForms[integration.provider] || { settings: {}, enabled: false };
      const payload = {
        enabled: form.enabled,
        settings: {}
      };

      (INTEGRATION_FIELDS[integration.provider] || []).forEach((field) => {
        const value = form.settings?.[field.key];
        if (field.secret && (!value || value === '********')) return;
        payload.settings[field.key] = value;
      });

      await adminAPI.updateIntegration(integration.provider, payload);
      setIntegrationMessage(`${integration.label} settings saved`);
      await loadIntegrations();
    } catch (error) {
      setIntegrationMessage(error.message || 'Unable to save integration settings');
    } finally {
      setSavingProvider(null);
    }
  };

  const testIntegration = async (integration) => {
    try {
      setTestingProvider(integration.provider);
      setIntegrationMessage('');
      const response = await adminAPI.testIntegration(integration.provider);
      setIntegrationMessage(response.message || `${integration.label} configuration looks ready`);
      await loadIntegrations();
    } catch (error) {
      setIntegrationMessage(error.message || `${integration.label} configuration needs attention`);
      await loadIntegrations();
    } finally {
      setTestingProvider(null);
    }
  };

  return (
    <>
      <div className="admin-topbar">
        <div className="topbar-content">
          <div className="topbar-left">
            <h1 className="page-title">Settings</h1>
            <p className="page-subtitle">Platform configuration</p>
          </div>
        </div>
      </div>

      <div className="admin-content">
        <div className="settings-sections">
          <AdminNotice message={integrationMessage} onClose={() => setIntegrationMessage('')} />

          <div className="settings-tabs">
            {[
              { id: 'preferences', label: 'Preferences' },
              { id: 'pricing', label: 'Pricing' },
              { id: 'setup', label: 'Production Setup' },
              { id: 'integrations', label: 'Integration Keys' }
            ].map(tab => (
              <button
                key={tab.id}
                className={`settings-tab ${activeSettingsTab === tab.id ? 'active' : ''}`}
                onClick={() => setActiveSettingsTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {activeSettingsTab === 'preferences' && (
            <>
          <div className="settings-section">
            <h3>Admin alerts</h3>
            <p>Alerts about failed pre-trip checks, safety alerts, overdue corporate invoices and failed courier deliveries. They always appear in the app; choose where else you receive them. These settings are yours only.</p>
            <div className="settings-toggle-list">
              <div className="toggle-item">
                <span>Email me admin alerts</span>
                <input
                  type="checkbox"
                  checked={preferences.notifications.email}
                  onChange={event => updateNotificationPreference('email', event.target.checked)}
                />
              </div>
              <div className="toggle-item">
                <span>Text (SMS) me admin alerts</span>
                <input
                  type="checkbox"
                  checked={preferences.notifications.smsAlerts}
                  onChange={event => updateNotificationPreference('smsAlerts', event.target.checked)}
                />
              </div>
            </div>
          </div>

          <button className="btn-primary" onClick={savePreferences} disabled={savingPreferences}>
            {savingPreferences ? 'Saving...' : 'Save Changes'}
          </button>
            </>
          )}

          {activeSettingsTab === 'pricing' && <PricingSettings />}

          {activeSettingsTab === 'setup' && (
          <div className="settings-section">
            <div className="settings-section-header">
              <div>
                <h3>Production Reference Setup</h3>
                <p>Load vehicle types, cargo recommendations, trailer types, makes, and models used by fleet forms.</p>
              </div>
            </div>
            <div className="setup-action-grid">
              <div className="setup-action-card">
                <h4>Core Reference Data</h4>
                <p>Seeds cargo types, vehicle types, trailer types, payment options, insurance options, cities, and rules.</p>
                <button
                  className="btn-secondary"
                  onClick={seedReferenceData}
                  disabled={seedingReferenceData}
                >
                  <RefreshCw className={`icon ${seedingReferenceData ? 'spinning' : ''}`} />
                  {seedingReferenceData ? 'Seeding...' : 'Seed Reference Data'}
                </button>
              </div>
              <div className="setup-action-card">
                <h4>Vehicle & Trailer Models</h4>
                <p>Seeds truck, bakkie, van, trailer, and wood carrier makes and models for add/update fleet forms.</p>
                <button
                  className="btn-secondary"
                  onClick={seedVehicleModels}
                  disabled={seedingVehicleModels}
                >
                  <RefreshCw className={`icon ${seedingVehicleModels ? 'spinning' : ''}`} />
                  {seedingVehicleModels ? 'Seeding...' : 'Seed Vehicle Models'}
                </button>
              </div>
            </div>
          </div>
          )}

          {activeSettingsTab === 'integrations' && (
          <div className="settings-section">
            <div className="settings-section-header">
              <div>
                <h3>Integration Keys</h3>
                <p>Manage provider credentials used by the backend services.</p>
              </div>
              <button className="btn-secondary" onClick={loadIntegrations} disabled={loadingIntegrations}>
                <RefreshCw className="icon" />
                Refresh
              </button>
            </div>

            {loadingIntegrations ? (
              <div className="settings-empty">Loading integration settings...</div>
            ) : (
              <div className="integration-list">
                {integrations.map((integration) => {
                  const fields = INTEGRATION_FIELDS[integration.provider] || [];
                  const form = integrationForms[integration.provider] || { settings: {}, enabled: false };
                  const statusClass = `integration-status status-${integration.status}`;

                  return (
                    <div key={integration.provider} className="integration-card">
                      <div className="integration-card-header">
                        <div>
                          <h4>{integration.label}</h4>
                          <span className="integration-category">{integration.category}</span>
                        </div>
                        <div className="integration-header-actions">
                          <span className={statusClass}>
                            {integration.status?.replace('_', ' ') || 'not configured'}
                          </span>
                          <label className="switch-control">
                            <input
                              type="checkbox"
                              checked={Boolean(form.enabled)}
                              onChange={(event) => toggleIntegration(integration.provider, event.target.checked)}
                            />
                            <span>Enabled</span>
                          </label>
                        </div>
                      </div>

                      <div className="integration-fields">
                        {fields.map((field) => {
                          const value = form.settings?.[field.key] || '';
                          const isConfiguredSecret = field.secret && value === '********';
                          return (
                            <div key={field.key} className="setting-item">
                              <label>
                                {field.label}
                                {integration.requiredFields?.includes(field.key) && <span className="required-dot">Required</span>}
                              </label>
                              {field.multiline ? (
                                <textarea
                                  rows="4"
                                  value={isConfiguredSecret ? '' : value}
                                  placeholder={isConfiguredSecret ? 'Configured. Enter a new value to replace it.' : ''}
                                  onChange={(event) => updateIntegrationForm(integration.provider, field.key, event.target.value)}
                                />
                              ) : (
                                <input
                                  type={field.secret ? 'password' : 'text'}
                                  value={isConfiguredSecret ? '' : value}
                                  placeholder={isConfiguredSecret ? 'Configured. Enter a new value to replace it.' : ''}
                                  onChange={(event) => updateIntegrationForm(integration.provider, field.key, event.target.value)}
                                />
                              )}
                              {field.secret && integration.configuredFields?.includes(field.key) && (
                                <small className="fleet-form-hint">Saved securely in encrypted integration settings.</small>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      <div className="integration-footer">
                        <div className="integration-test">
                          {integration.lastTestStatus === 'passed' ? (
                            <CheckCircle className="icon success" />
                          ) : (
                            <AlertCircle className="icon warning" />
                          )}
                          <span>{integration.lastTestMessage || 'No configuration check has been run yet.'}</span>
                        </div>
                        <div className="integration-actions">
                          <button
                            className="btn-secondary"
                            onClick={() => testIntegration(integration)}
                            disabled={testingProvider === integration.provider}
                          >
                            <Check className="icon" />
                            {testingProvider === integration.provider ? 'Checking...' : 'Check'}
                          </button>
                          <button
                            className="btn-primary"
                            onClick={() => saveIntegration(integration)}
                            disabled={savingProvider === integration.provider}
                          >
                            {savingProvider === integration.provider ? 'Saving...' : 'Save'}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          )}
        </div>
      </div>
    </>
  );
};

// ============ Shared Components ============
const NavItem = ({ icon, label, active, badge, sidebarOpen, onClick }) => (
  <button
    className={`nav-item ${active ? 'nav-item-active' : ''}`}
    onClick={onClick}
  >
    <span className="nav-icon">{icon}</span>
    {sidebarOpen && (
      <>
        <span className="nav-label">{label}</span>
        {badge && <span className="nav-badge">{badge}</span>}
      </>
    )}
  </button>
);

// ============ Pop-up messages ============
// Every admin screen shows its results and errors in this pop-up, so they are
// seen even when the page is scrolled. Problems stay until OK is clicked;
// confirmations close by themselves after a few seconds.
const NOTICE_PROBLEM = /\b(unable|cannot|can't|could not|couldn't|failed|fail|error|missing|required|invalid|denied|not allowed|not found|no longer|must|choose|enter|add feedback|please|too (short|long|many)|already exists|expired|forbidden|only admins|not permitted|needs attention|not configured)\b/i;
const NOTICE_DONE = /\b(saved|created|added|approved|rejected|sent|reopened|closed|marked|recorded|deleted|removed|updated|notified|assigned|resolved|suspended|reactivated|refunded|released|copied|exported|done|success|successfully|verified|cancelled|dismissed|escalated|submitted|paid|issued|checked|ready|confirmed|extended|enabled|disabled|started)\b/i;

const noticeToneOf = (text) => {
  if (NOTICE_PROBLEM.test(text)) return 'problem';
  if (NOTICE_DONE.test(text)) return 'done';
  return 'info';
};

const NOTICE_TITLES = { problem: 'Action needed', done: 'Done', info: 'Notice' };

const AdminNotice = ({ message, onClose }) => {
  const text = typeof message === 'string' ? message : (message?.message || '');
  const tone = text ? noticeToneOf(text) : 'info';
  // Screens pass a new onClose on every render; keep the latest without restarting the timer
  const closeRef = React.useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!text) return undefined;
    const close = () => closeRef.current();
    const onKey = (event) => { if (event.key === 'Escape' || event.key === 'Enter') close(); };
    window.addEventListener('keydown', onKey);
    // Short confirmations close by themselves; longer ones may say something to act on
    const timer = tone === 'done' && text.length <= 60 ? setTimeout(close, 5000) : null;
    return () => {
      window.removeEventListener('keydown', onKey);
      if (timer) clearTimeout(timer);
    };
  }, [text, tone]);

  if (!text) return null;
  // "Cannot approve: missing A, B, C" reads better as a list
  const missingMatch = text.match(/^(.*?\bmissing)\s+(.+?)\.?$/i);
  const missingItems = missingMatch ? missingMatch[2].split(/,\s+/).filter(Boolean) : [];
  const missingList = missingItems.length > 1
    ? { intro: `${missingMatch[1].replace(/^Cannot approve:\s*/i, 'This cannot be approved yet. It is ')}:`, items: missingItems }
    : null;
  const Icon = tone === 'problem' ? AlertCircle : tone === 'done' ? CheckCircle : MessageSquare;
  return (
    <div className="admin-notice-overlay" onClick={onClose}>
      <div className={`admin-notice admin-notice-${tone}`} role={tone === 'problem' ? 'alertdialog' : 'status'} aria-live="assertive" onClick={(event) => event.stopPropagation()}>
        <div className="admin-notice-head">
          <Icon className="icon" />
          <h3>{NOTICE_TITLES[tone]}</h3>
        </div>
        {missingList ? (
          <>
            <p className="admin-notice-text">{missingList.intro}</p>
            <ul className="admin-notice-list">
              {missingList.items.map(item => <li key={item}>{item}</li>)}
            </ul>
          </>
        ) : (
          <p className="admin-notice-text">{text}</p>
        )}
        <div className="admin-notice-actions">
          <button className="btn-primary" onClick={onClose} autoFocus>OK</button>
        </div>
      </div>
    </div>
  );
};

const StatCard = ({ title, value, change, icon, color, alert }) => {
  const colorClass = `stat-card-${color}`;

  return (
    <div className={`stat-card ${colorClass}`}>
      <div className="stat-header">
        <div className="stat-icon-wrapper">{icon}</div>
        {change != null && (
          <div className={`stat-change ${change >= 0 ? 'positive' : 'negative'}`}>
            {change >= 0 ? <TrendingUp className="icon" /> : <TrendingDown className="icon" />}
            {Math.abs(change)}%
          </div>
        )}
      </div>
      <p className="stat-title">{title}</p>
      <p className={`stat-value ${alert ? 'stat-alert' : ''}`}>{value}</p>
    </div>
  );
};

const ActiveJobCard = ({ job }) => {
  const statusConfig = {
    in_transit: { class: 'status-in-transit', label: 'In Transit' },
    loading: { class: 'status-loading', label: 'Loading' },
    awaiting_pickup: { class: 'status-awaiting', label: 'Awaiting Pickup' },
    pending_payment: { class: 'status-awaiting', label: 'Pending Payment' },
    payment_confirmed: { class: 'status-awaiting', label: 'Payment Confirmed' },
    finding_transporter: { class: 'status-awaiting', label: 'Finding Transporter' },
    matched: { class: 'status-awaiting', label: 'Matched' },
    transporter_assigned: { class: 'status-loading', label: 'Assigned' },
    confirmed: { class: 'status-loading', label: 'Confirmed' },
    en_route_pickup: { class: 'status-loading', label: 'En Route' },
    picked_up: { class: 'status-loading', label: 'Picked Up' },
    in_progress: { class: 'status-in-transit', label: 'In Progress' },
    arrived_delivery: { class: 'status-in-transit', label: 'Arrived' },
    delivered: { class: 'status-in-transit', label: 'Delivered' },
    completed: { class: 'status-in-transit', label: 'Completed' }
  };
  const status = statusConfig[job.status] || {
    class: 'status-awaiting',
    label: job.status?.replace(/_/g, ' ') || 'Pending'
  };

  return (
    <div className="job-card">
      <div className="job-header">
        <span className="job-id">{job.id}</span>
        <span className={`job-status ${status.class}`}>{status.label}</span>
      </div>
      <div className="job-route">
        <MapPin className="icon" />
        <span>{job.route}</span>
      </div>
      <div className="job-details">
        <span>Driver: {job.driver}</span>
        <span>ETA: {job.eta}</span>
      </div>
      <div className="job-progress">
        <div className="progress-bar">
          <div className="progress-fill" style={{ width: `${job.progress}%` }} />
        </div>
        <div className="progress-text">{job.progress}%</div>
      </div>
    </div>
  );
};

const ActivityItem = ({ activity }) => {
  const typeIcons = {
    booking: <Package className="icon" />,
    payment: <DollarSign className="icon" />,
    delivery: <CheckCircle className="icon" />,
    user: <Users className="icon" />,
    dispute: <AlertCircle className="icon" />
  };

  return (
    <div className="activity-item">
      <div className="activity-icon">{typeIcons[activity.type]}</div>
      <div className="activity-content">
        <p className="activity-event">{activity.event}</p>
        <p className="activity-user">{activity.user}</p>
        <p className="activity-time">{activity.time}</p>
      </div>
    </div>
  );
};

const MetricCard = ({ title, value, target, status }) => (
  <div className="metric-card">
    <p className="metric-title">{title}</p>
    <div className="metric-value-section">
      <p className="metric-value">{value}</p>
      {status === 'good' && <CheckCircle className="icon success" />}
    </div>
    <p className="metric-target">Target: {target}</p>
  </div>
);

export default AdminDashboard;
