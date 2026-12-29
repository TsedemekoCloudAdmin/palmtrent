jest.mock('../models/User', () => ({
  findOne: jest.fn()
}));

jest.mock('../models/Driver', () => ({}));
jest.mock('../models/VerificationCode', () => ({}));

jest.mock('../models/PasswordReset', () => ({
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateMany: jest.fn()
}));

jest.mock('../middleware/auth', () => ({
  generateToken: jest.fn(() => 'jwt-token')
}));

jest.mock('../utils/generateCode', () => ({
  generateVerificationCode: jest.fn(),
  generateRandomToken: jest.fn(() => 'raw-reset-token')
}));

jest.mock('../utils/sendSMS', () => ({ sendVerificationSMS: jest.fn() }));
jest.mock('../utils/sendEmail', () => ({ sendPasswordResetEmail: jest.fn() }));

const crypto = require('crypto');
const User = require('../models/User');
const PasswordReset = require('../models/PasswordReset');
const { sendPasswordResetEmail } = require('../utils/sendEmail');
const { forgotPassword, resetPassword } = require('../controllers/authController');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

const createRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn()
});

const selectable = (value) => ({ select: jest.fn().mockResolvedValue(value) });

beforeEach(() => {
  jest.clearAllMocks();
  PasswordReset.updateMany.mockResolvedValue({});
});

describe('forgotPassword', () => {
  test('stores only a hash of the reset token and emails the raw token', async () => {
    User.findOne.mockResolvedValue({ _id: 'u1', email: 'sam@example.com', status: 'active' });
    sendPasswordResetEmail.mockResolvedValue(true);
    const res = createRes();

    await forgotPassword({ body: { email: 'Sam@Example.com' } }, res);

    expect(PasswordReset.updateMany).toHaveBeenCalledWith(
      { email: 'sam@example.com', used: false },
      { $set: { used: true } }
    );
    expect(PasswordReset.create).toHaveBeenCalledWith(expect.objectContaining({
      email: 'sam@example.com',
      token: sha256('raw-reset-token')
    }));
    expect(sendPasswordResetEmail).toHaveBeenCalledWith('sam@example.com', 'raw-reset-token');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('gives the same answer when delivery fails, so it does not reveal the account', async () => {
    User.findOne.mockResolvedValue({ _id: 'u1', email: 'sam@example.com', status: 'active' });
    sendPasswordResetEmail.mockResolvedValue(false);
    const res = createRes();

    await forgotPassword({ body: { email: 'sam@example.com' } }, res);

    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      message: 'If the email exists, a password reset link has been sent'
    });
  });
});

describe('resetPassword', () => {
  test('rejects a non-string token such as a { $ne: null } operator object', async () => {
    const res = createRes();

    await resetPassword({ body: { token: { $ne: null }, password: 'newpassword1' } }, res);

    expect(PasswordReset.findOneAndUpdate).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('claims the token atomically, clears the temporary-password flag and signs out old sessions', async () => {
    PasswordReset.findOneAndUpdate.mockResolvedValue({ email: 'sam@example.com', used: true });
    const user = { email: 'sam@example.com', status: 'active', mustChangePassword: true, save: jest.fn() };
    User.findOne.mockReturnValue(selectable(user));
    const res = createRes();

    await resetPassword({ body: { token: 'raw-reset-token', password: 'newpassword1' } }, res);

    const [filter, update] = PasswordReset.findOneAndUpdate.mock.calls[0];
    expect(filter.token).toEqual({ $in: [sha256('raw-reset-token'), 'raw-reset-token'] });
    expect(filter.used).toBe(false);
    expect(update).toEqual({ $set: { used: true } });
    expect(user.password).toBe('newpassword1');
    expect(user.mustChangePassword).toBe(false);
    expect(user.passwordChangedAt).toBeInstanceOf(Date);
    expect(user.save).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ success: true, message: 'Password reset successfully' });
  });

  test('a token that was already used is refused', async () => {
    PasswordReset.findOneAndUpdate.mockResolvedValue(null);
    const res = createRes();

    await resetPassword({ body: { token: 'raw-reset-token', password: 'newpassword1' } }, res);

    expect(User.findOne).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });
});
