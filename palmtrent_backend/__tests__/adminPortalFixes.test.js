// Fixes from the admin portal review: admin checks by Platform Access,
// temporary staff passwords, the Dashboard's active jobs, pricing audit entries
// and admin alert preferences.
jest.setTimeout(30000);

jest.mock('../models/User', () => ({
  findById: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  exists: jest.fn(),
  countDocuments: jest.fn(),
  create: jest.fn()
}));
jest.mock('../models/Booking', () => ({
  aggregate: jest.fn(),
  find: jest.fn(),
  countDocuments: jest.fn()
}));
jest.mock('../models/AdminPreference', () => ({ find: jest.fn() }));
jest.mock('../models/PricingConfig', () => ({ findOne: jest.fn(), create: jest.fn() }));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../utils/sendSMS', () => ({ sendSMS: jest.fn(), sendVerificationSMS: jest.fn() }));

const User = require('../models/User');
const Booking = require('../models/Booking');
const AdminPreference = require('../models/AdminPreference');
const PricingConfig = require('../models/PricingConfig');
const { recordAudit } = require('../services/auditService');
const { sendSMS } = require('../utils/sendSMS');
const { isPlatformAdministrator } = require('../utils/platformAccess');
const { createUser, getBookings } = require('../controllers/adminController');
const { updatePricingConfig } = require('../controllers/bookingsController');
const notificationService = require('../services/notificationService');

const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

beforeEach(() => {
  jest.clearAllMocks();
});

describe('who counts as an administrator', () => {
  test('Platform Access decides, whatever the Primary Role', () => {
    expect(isPlatformAdministrator({ userType: 'shipper', platformRole: 'admin' })).toBe(true);
    expect(isPlatformAdministrator({ userType: 'transporter', platformRole: 'main_admin' })).toBe(true);
    expect(isPlatformAdministrator({ userType: 'admin' })).toBe(true);
  });

  test('clerks and customers are not administrators', () => {
    expect(isPlatformAdministrator({ userType: 'admin', platformRole: 'clerk' })).toBe(false);
    expect(isPlatformAdministrator({ userType: 'clerk', platformRole: 'clerk' })).toBe(false);
    expect(isPlatformAdministrator({ userType: 'shipper' })).toBe(false);
    expect(isPlatformAdministrator(null)).toBe(false);
  });

  test('an administrator whose Primary Role is not Admin can save pricing', async () => {
    const config = { _id: 'cfg', configName: 'default', toObject() { return { cancellation: { lateFeeRate: 0.2 } }; }, save: jest.fn() };
    PricingConfig.findOne.mockResolvedValue(config);
    const res = response();
    await updatePricingConfig({
      user: { _id: 'a1', id: 'a1', userType: 'shipper', platformRole: 'admin' },
      body: { cancellation: { lateFeeRate: 0.3 } }
    }, res);
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

test('staff created in the admin portal must change the temporary password', async () => {
  User.findOne = jest.fn().mockResolvedValue(null);
  User.exists.mockResolvedValue(null);
  User.create.mockResolvedValue({ _id: 'new-1', toObject: () => ({}) });
  const res = response();
  await createUser({
    user: { _id: 'admin-1', userType: 'admin', platformRole: 'main_admin' },
    body: { fullName: 'New Admin', email: 'new@example.com', phone: '+263771234567', password: 'password123', userType: 'admin', platformRole: 'admin' }
  }, res);
  expect(User.create).toHaveBeenCalledWith(expect.objectContaining({ mustChangePassword: true }));
});

test('the Dashboard asks for every active job status', async () => {
  const query = { populate: jest.fn(() => query), sort: jest.fn(() => query), skip: jest.fn(() => query), limit: jest.fn(() => Promise.resolve([])), lean: jest.fn(() => query), select: jest.fn(() => query) };
  Booking.find.mockReturnValue(query);
  Booking.countDocuments.mockResolvedValue(0);
  await getBookings({ query: { status: 'active', limit: 5 } }, response());
  const filter = Booking.find.mock.calls[0][0];
  expect(filter.status.$in).toEqual(expect.arrayContaining(['transporter_assigned', 'en_route_pickup', 'picked_up', 'in_transit', 'arrived_delivery']));
  expect(filter.status.$in).not.toContain('accepted');
});

test('several comma-separated statuses are matched together', async () => {
  const query = { populate: jest.fn(() => query), sort: jest.fn(() => query), skip: jest.fn(() => query), limit: jest.fn(() => Promise.resolve([])), lean: jest.fn(() => query), select: jest.fn(() => query) };
  Booking.find.mockReturnValue(query);
  Booking.countDocuments.mockResolvedValue(0);
  await getBookings({ query: { status: 'delivered, completed' } }, response());
  expect(Booking.find.mock.calls[0][0].status).toEqual({ $in: ['delivered', 'completed'] });
});

test('saving pricing records what changed in the audit log', async () => {
  let stored = { cancellation: { lateFeeRate: 0.2, transporterShare: 0.5 } };
  const config = {
    _id: 'cfg',
    configName: 'default',
    toObject: () => JSON.parse(JSON.stringify(stored)),
    save: jest.fn(async function save() { stored = { cancellation: this.cancellation }; })
  };
  PricingConfig.findOne.mockResolvedValue(config);
  await updatePricingConfig({
    user: { _id: 'a1', id: 'a1', userType: 'admin' },
    body: { cancellation: { lateFeeRate: 0.25, transporterShare: 0.5 } }
  }, response());

  expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({
    action: 'pricing.updated',
    metadata: { changedFields: ['cancellation.lateFeeRate'] }
  }));
});

test('admin alerts follow each admin\'s email and SMS choices', async () => {
  User.find.mockReturnValue({ select: jest.fn().mockResolvedValue([
    { _id: 'a1', email: 'a1@example.com', phone: '+263771111111' },
    { _id: 'a2', email: 'a2@example.com', phone: '+263772222222' }
  ]) });
  AdminPreference.find.mockReturnValue({ select: () => ({ lean: () => Promise.resolve([
    { user: 'a1', notifications: { email: false, smsAlerts: true, sms: true } },
    { user: 'a2', notifications: { email: true, sms: true } }
  ]) }) });
  const notify = jest.spyOn(notificationService, 'notify').mockResolvedValue({});
  const sendEmail = jest.spyOn(notificationService, 'sendEmail').mockResolvedValue({ success: true });

  await notificationService.notifyRole('admin', 'system_message', 'Pre-trip check failed', 'Truck ABC failed its check');

  // Admins are found by Platform Access, not only by Primary Role.
  expect(User.find.mock.calls[0][0].$or).toEqual(expect.arrayContaining([{ platformRole: { $in: ['main_admin', 'admin'] } }]));
  expect(notify).toHaveBeenCalledTimes(2);
  expect(sendEmail).toHaveBeenCalledTimes(1);
  expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'a2@example.com' }));
  // Only the admin who turned SMS alerts on is texted; the old "sms" flag is ignored.
  expect(sendSMS).toHaveBeenCalledTimes(1);
  expect(sendSMS).toHaveBeenCalledWith('+263771111111', expect.stringContaining('Pre-trip check failed'));
  sendEmail.mockRestore();
  notify.mockRestore();
});
