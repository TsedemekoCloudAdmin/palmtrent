const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

jest.mock('../services/auditService', () => ({ recordAudit: jest.fn().mockResolvedValue(null) }));
jest.mock('../utils/sendSMS', () => ({ sendVerificationSMS: jest.fn() }));
jest.mock('../utils/sendEmail', () => ({ sendPasswordResetEmail: jest.fn() }));

const User = require('../models/User');
const superUser = require('../services/superUserService');
const { protect, isPlatformAdministrator } = require('../middleware/auth');
const { login, changePassword, getMe } = require('../controllers/authController');
const { recordAudit } = require('../services/auditService');

const EMAIL = 'breakglass@palmtrent.test';
const PASSWORD = 'a-very-long-emergency-password';

const createRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

beforeEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  process.env.JWT_SECRET = 'test-secret';
  process.env.SUPERUSER_EMAIL = EMAIL;
  process.env.SUPERUSER_PASSWORD = PASSWORD;
  delete process.env.SUPERUSER_PASSWORD_HASH;
  superUser._resetFailures();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterAll(() => {
  delete process.env.SUPERUSER_EMAIL;
  delete process.env.SUPERUSER_PASSWORD;
  delete process.env.SUPERUSER_PASSWORD_HASH;
});

test('is disabled without an email, or with a password under 16 characters', () => {
  delete process.env.SUPERUSER_EMAIL;
  expect(superUser.isSuperUserEnabled()).toBe(false);
  process.env.SUPERUSER_EMAIL = EMAIL;
  process.env.SUPERUSER_PASSWORD = 'short';
  expect(superUser.isSuperUserEnabled()).toBe(false);
});

test('signs in with the environment credentials without touching the database', async () => {
  const findOne = jest.spyOn(User, 'findOne');
  const res = createRes();
  await login({ body: { email: ' BreakGlass@Palmtrent.test ', password: PASSWORD }, ip: '1.2.3.4', get: () => '' }, res);

  expect(findOne).not.toHaveBeenCalled();
  const body = res.json.mock.calls[0][0];
  expect(body.success).toBe(true);
  expect(isPlatformAdministrator(body.user)).toBe(true);
  expect(body.user.toJSON().isSuperUser).toBe(true);
  expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'super_user.login' }));
});

test('a wrong password gets the normal answer and ten failures lock it', async () => {
  for (let i = 0; i < 10; i += 1) {
    const res = createRes();
    await login({ body: { email: EMAIL, password: 'wrong-password-here' }, ip: '1.2.3.4' }, res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: 'Invalid credentials' });
  }
  const res = createRes();
  await login({ body: { email: EMAIL, password: PASSWORD }, ip: '1.2.3.4' }, res);
  expect(res.status).toHaveBeenCalledWith(429);
});

test('accepts a bcrypt hash instead of the plain password', async () => {
  delete process.env.SUPERUSER_PASSWORD;
  process.env.SUPERUSER_PASSWORD_HASH = await bcrypt.hash('hashed-password', 4);
  expect((await superUser.verifySuperUserPassword('hashed-password')).ok).toBe(true);
  expect((await superUser.verifySuperUserPassword(PASSWORD)).ok).toBe(false);
});

const runProtect = async (token) => {
  const req = { headers: { authorization: `Bearer ${token}` }, originalUrl: '/api/v1/admin/users' };
  const res = createRes();
  const next = jest.fn();
  await protect(req, res, next);
  return { req, res, next };
};

test('its token passes the access check as a main admin', async () => {
  const findById = jest.spyOn(User, 'findById');
  const { req, next } = await runProtect(superUser.generateSuperUserToken());
  expect(next).toHaveBeenCalled();
  expect(findById).not.toHaveBeenCalled();
  expect(req.user.isSuperUser).toBe(true);
  expect(req.user.platformRole).toBe('main_admin');
  expect(String(req.user._id)).toBe(superUser.SUPERUSER_ID);
});

test('changing or removing the credentials ends existing sessions', async () => {
  const token = superUser.generateSuperUserToken();
  process.env.SUPERUSER_PASSWORD = 'a-different-long-password';
  let result = await runProtect(token);
  expect(result.next).not.toHaveBeenCalled();
  expect(result.res.status).toHaveBeenCalledWith(401);

  process.env.SUPERUSER_PASSWORD = PASSWORD;
  delete process.env.SUPERUSER_EMAIL;
  result = await runProtect(token);
  expect(result.next).not.toHaveBeenCalled();
});

test('a forged token with the super user id but no fingerprint is refused', async () => {
  const forged = jwt.sign({ id: superUser.SUPERUSER_ID }, process.env.JWT_SECRET);
  const { next, res } = await runProtect(forged);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(401);
});

test('its profile cannot be changed and saving it writes nothing', async () => {
  const user = superUser.buildSuperUser();
  const res = createRes();
  await changePassword({ user, body: { currentPassword: 'x', newPassword: 'y' } }, res);
  expect(res.status).toHaveBeenCalledWith(400);

  const meRes = createRes();
  await getMe({ user }, meRes);
  expect(meRes.json.mock.calls[0][0].data.user).toBe(user);

  await expect(user.save()).resolves.toBe(user);
});

test('nobody can register with the super user email', async () => {
  const { register } = require('../controllers/authController');
  const findOne = jest.spyOn(User, 'findOne');
  const res = createRes();
  await register({ body: { email: EMAIL, phone: '0771234567', password: 'x', fullName: 'X', userType: 'shipper' } }, res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(findOne).not.toHaveBeenCalled();
});
