jest.mock('../models/User', () => ({
  findById: jest.fn()
}));

const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { protect, requirePlatformAdmin, generateToken } = require('../middleware/auth');

const SECRET = 'test-secret-'.padEnd(40, 'x');

const response = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn()
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.JWT_SECRET = SECRET;
  delete process.env.JWT_EXPIRES_IN;
});

describe('generateToken', () => {
  test('still issues an expiring token when JWT_EXPIRES_IN is not set', () => {
    const decoded = jwt.verify(generateToken('user-1'), SECRET);
    expect(decoded.id).toBe('user-1');
    expect(decoded.exp - decoded.iat).toBe(7 * 24 * 60 * 60);
  });
});

describe('protect', () => {
  test('rejects a session issued before the password was reset', async () => {
    const iat = Math.floor(Date.now() / 1000) - 3600;
    const token = jwt.sign({ id: 'user-1', iat }, SECRET);
    User.findById.mockResolvedValue({ _id: 'user-1', status: 'active', passwordChangedAt: new Date() });
    const res = response();
    const next = jest.fn();

    await protect({ headers: { authorization: `Bearer ${token}` }, originalUrl: '/api/v1/auth/me' }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'SESSION_EXPIRED' }));
  });

  test('accepts a session issued after the password change', async () => {
    const token = jwt.sign({ id: 'user-1' }, SECRET);
    User.findById.mockResolvedValue({
      _id: 'user-1',
      status: 'active',
      passwordChangedAt: new Date(Date.now() - 60 * 60 * 1000)
    });
    const req = { headers: { authorization: `Bearer ${token}` }, originalUrl: '/api/v1/bookings' };
    const next = jest.fn();

    await protect(req, response(), next);

    expect(next).toHaveBeenCalled();
    expect(req.user._id).toBe('user-1');
  });

  test('rejects suspended accounts even with a valid token', async () => {
    const token = jwt.sign({ id: 'user-1' }, SECRET);
    User.findById.mockResolvedValue({ _id: 'user-1', status: 'suspended' });
    const res = response();
    const next = jest.fn();

    await protect({ headers: { authorization: `Bearer ${token}` }, originalUrl: '/api/v1/bookings' }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });
});

describe('requirePlatformAdmin', () => {
  const run = (user) => {
    const res = response();
    const next = jest.fn();
    requirePlatformAdmin({ user }, res, next);
    return { res, next };
  };

  test('a clerk cannot use the admin console', () => {
    const { res, next } = run({ userType: 'clerk', platformRole: 'clerk', isPlatformStaff: true });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('a customer account holding the clerk platform role is refused too', () => {
    const { next } = run({ userType: 'shipper', platformRole: 'clerk', isPlatformStaff: true });
    expect(next).not.toHaveBeenCalled();
  });

  test('administrators and main administrators are allowed', () => {
    expect(run({ userType: 'admin', platformRole: 'admin' }).next).toHaveBeenCalled();
    expect(run({ userType: 'shipper', platformRole: 'main_admin' }).next).toHaveBeenCalled();
    expect(run({ userType: 'admin' }).next).toHaveBeenCalled();
  });
});
