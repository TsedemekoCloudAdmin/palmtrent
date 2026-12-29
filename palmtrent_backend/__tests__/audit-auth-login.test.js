jest.mock('../models/User', () => ({
  findOne: jest.fn()
}));

jest.mock('../models/Driver', () => ({}));
jest.mock('../models/VerificationCode', () => ({}));
jest.mock('../models/PasswordReset', () => ({}));

jest.mock('../middleware/auth', () => ({
  generateToken: jest.fn(() => 'jwt-token')
}));

jest.mock('../utils/sendSMS', () => ({ sendVerificationSMS: jest.fn() }));
jest.mock('../utils/sendEmail', () => ({ sendPasswordResetEmail: jest.fn() }));

const User = require('../models/User');
const { login } = require('../controllers/authController');

const createRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn()
});

const selectable = (value) => ({ select: jest.fn().mockResolvedValue(value) });

const account = (overrides = {}) => ({
  _id: 'user-1',
  email: 'sam@example.com',
  status: 'active',
  failedLoginAttempts: 0,
  comparePassword: jest.fn().mockResolvedValue(false),
  save: jest.fn().mockResolvedValue(),
  ...overrides
});

beforeEach(() => {
  jest.clearAllMocks();
});

test('a wrong password counts towards the lockout', async () => {
  const user = account({ failedLoginAttempts: 3 });
  User.findOne.mockReturnValue(selectable(user));
  const res = createRes();

  await login({ body: { email: 'sam@example.com', password: 'wrong-password' } }, res);

  expect(res.status).toHaveBeenCalledWith(401);
  expect(user.failedLoginAttempts).toBe(4);
  expect(user.save).toHaveBeenCalled();
});

test('the tenth wrong password locks the account for 15 minutes', async () => {
  const user = account({ failedLoginAttempts: 9 });
  User.findOne.mockReturnValue(selectable(user));
  const res = createRes();

  await login({ body: { email: 'sam@example.com', password: 'wrong-password' } }, res);

  expect(user.lockUntil.getTime()).toBeGreaterThan(Date.now() + 14 * 60 * 1000);
});

test('a locked account is refused without checking the password', async () => {
  const user = account({ lockUntil: new Date(Date.now() + 5 * 60 * 1000) });
  User.findOne.mockReturnValue(selectable(user));
  const res = createRes();

  await login({ body: { email: 'sam@example.com', password: 'right-password' } }, res);

  expect(user.comparePassword).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(429);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'ACCOUNT_LOCKED' }));
});

test('account status is not revealed to someone without the password', async () => {
  const user = account({ status: 'suspended' });
  User.findOne.mockReturnValue(selectable(user));
  const res = createRes();

  await login({ body: { email: 'sam@example.com', password: 'wrong-password' } }, res);

  expect(res.json).toHaveBeenCalledWith({ success: false, message: 'Invalid credentials' });
});

test('a successful sign-in clears the failure counter', async () => {
  const user = account({ failedLoginAttempts: 4, comparePassword: jest.fn().mockResolvedValue(true) });
  User.findOne.mockReturnValue(selectable(user));
  const res = createRes();

  await login({ body: { email: 'sam@example.com', password: 'right-password' } }, res);

  expect(user.failedLoginAttempts).toBe(0);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, token: 'jwt-token' }));
});

test('accounts stored with Gmail dots stripped can still sign in with the typed address', async () => {
  const user = account({ email: 'johndoe@gmail.com', comparePassword: jest.fn().mockResolvedValue(true) });
  User.findOne
    .mockReturnValueOnce(selectable(null))
    .mockReturnValueOnce(selectable(user));
  const res = createRes();

  await login({ body: { email: 'John.Doe@gmail.com', password: 'right-password' } }, res);

  expect(User.findOne).toHaveBeenNthCalledWith(1, { email: 'john.doe@gmail.com' });
  expect(User.findOne).toHaveBeenNthCalledWith(2, { email: 'johndoe@gmail.com' });
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
});
