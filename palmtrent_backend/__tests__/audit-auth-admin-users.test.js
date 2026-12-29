jest.setTimeout(30000);

jest.mock('../models/User', () => ({
  findById: jest.fn(),
  find: jest.fn(),
  exists: jest.fn(),
  countDocuments: jest.fn(),
  create: jest.fn()
}));

jest.mock('../models/Booking', () => ({
  aggregate: jest.fn()
}));

jest.mock('../services/auditService', () => ({
  recordAudit: jest.fn()
}));

const User = require('../models/User');
const Booking = require('../models/Booking');
const { recordAudit } = require('../services/auditService');
const { updateUser, createUser, getUsers } = require('../controllers/adminController');

const response = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn()
});

const admin = { _id: 'admin-1', userType: 'admin', platformRole: 'admin' };

const target = (overrides = {}) => ({
  _id: 'user-2',
  fullName: 'Tina Transporter',
  email: 'tina@example.com',
  userType: 'transporter',
  roles: ['transporter'],
  status: 'active',
  verification: { status: 'pending', isVerified: false },
  set: jest.fn(),
  save: jest.fn().mockResolvedValue(),
  ...overrides
});

beforeEach(() => {
  jest.clearAllMocks();
});

test('updateUser cannot approve a verification by mass-assigning the verification object', async () => {
  const user = target();
  User.findById.mockResolvedValue(user);
  const res = response();

  await updateUser({
    params: { id: 'user-2' },
    user: admin,
    body: {
      governmentId: '63-123456A00',
      verification: { status: 'approved', isVerified: true, personalInfo: { idNumber: '63-123456A00' } }
    }
  }, res);

  expect(user.verification).toEqual({ status: 'pending', isVerified: false });
  expect(user.set).toHaveBeenCalledWith('verification.personalInfo.idNumber', '63-123456A00');
  expect(user.governmentId).toBe('63-123456A00');
  expect(res.status).toHaveBeenCalledWith(200);
});

test('updateUser keeps isActive in step with status and writes an audit entry', async () => {
  const user = target({ isActive: true });
  User.findById.mockResolvedValue(user);
  const res = response();

  await updateUser({ params: { id: 'user-2' }, user: admin, body: { status: 'suspended' } }, res);

  expect(user.status).toBe('suspended');
  expect(user.isActive).toBe(false);
  expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({
    action: 'user.updated',
    before: expect.objectContaining({ status: 'active' }),
    after: expect.objectContaining({ status: 'suspended' })
  }));
});

test('updateUser rejects an unknown user type instead of failing with a 500', async () => {
  User.findById.mockResolvedValue(target());
  const res = response();

  await updateUser({ params: { id: 'user-2' }, user: admin, body: { userType: 'superuser' } }, res);

  expect(res.status).toHaveBeenCalledWith(400);
});

test('an administrator cannot change their own access', async () => {
  User.findById.mockResolvedValue(target({ _id: 'admin-1', userType: 'admin', platformRole: 'admin' }));
  const res = response();

  await updateUser({ params: { id: 'admin-1' }, user: admin, body: { userType: 'shipper', platformRole: null } }, res);

  expect(res.status).toHaveBeenCalledWith(400);
});

test('only a main administrator can edit a main administrator account', async () => {
  const mainAdmin = target({ _id: 'main-1', userType: 'admin', platformRole: 'main_admin' });
  User.findById.mockResolvedValue(mainAdmin);
  User.exists.mockResolvedValue({ _id: 'main-1' });
  const res = response();

  await updateUser({ params: { id: 'main-1' }, user: admin, body: { status: 'suspended' } }, res);

  expect(res.status).toHaveBeenCalledWith(403);
  expect(mainAdmin.save).not.toHaveBeenCalled();
});

test('an administrator cannot appoint a main administrator once one exists', async () => {
  User.exists.mockResolvedValue({ _id: 'main-1' });
  const res = response();

  await createUser({
    user: admin,
    body: {
      fullName: 'New Boss',
      email: 'boss@example.com',
      phone: '+263771234567',
      password: 'password123',
      userType: 'admin',
      platformRole: 'main_admin'
    }
  }, res);

  expect(res.status).toHaveBeenCalledWith(403);
  expect(User.create).not.toHaveBeenCalled();
});

test('getUsers treats the search text literally, so phone numbers with "+" work', async () => {
  const query = {
    select: jest.fn(() => query),
    sort: jest.fn(() => query),
    skip: jest.fn(() => query),
    limit: jest.fn(() => Promise.resolve([]))
  };
  User.find.mockReturnValue(query);
  User.countDocuments.mockResolvedValue(0);
  Booking.aggregate.mockResolvedValue([]);
  const res = response();

  await getUsers({ query: { search: '+263771' } }, res);

  const filter = User.find.mock.calls[0][0];
  const phoneClause = filter.$and[0].$or.find(clause => clause.phone);
  expect(phoneClause.phone.$regex).toBe('\\+263771');
  expect(() => new RegExp(phoneClause.phone.$regex)).not.toThrow();
  expect(res.status).toHaveBeenCalledWith(200);
});

test('admin list endpoints cap the page size', async () => {
  const query = {
    select: jest.fn(() => query),
    sort: jest.fn(() => query),
    skip: jest.fn(() => query),
    limit: jest.fn(() => Promise.resolve([]))
  };
  User.find.mockReturnValue(query);
  User.countDocuments.mockResolvedValue(0);
  Booking.aggregate.mockResolvedValue([]);
  const res = response();

  await getUsers({ query: { limit: '100000', page: 'abc' } }, res);

  expect(query.limit).toHaveBeenCalledWith(200);
  expect(query.skip).toHaveBeenCalledWith(0);
});
