jest.mock('../models/User', () => ({
  findById: jest.fn()
}));

jest.mock('../models/Driver', () => ({}));
jest.mock('../models/VerificationCode', () => ({}));
jest.mock('../models/PasswordReset', () => ({}));

jest.mock('../middleware/auth', () => ({
  generateToken: jest.fn(() => 'fresh-jwt')
}));

jest.mock('../utils/sendSMS', () => ({ sendVerificationSMS: jest.fn() }));
jest.mock('../utils/sendEmail', () => ({ sendPasswordResetEmail: jest.fn() }));

const User = require('../models/User');
const { changePassword } = require('../controllers/authController');

const createRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn()
});

beforeEach(() => {
  jest.clearAllMocks();
});

test('changing the password signs out other sessions and returns a fresh token', async () => {
  const user = {
    _id: 'user-1',
    mustChangePassword: true,
    comparePassword: jest.fn().mockResolvedValue(true),
    save: jest.fn().mockResolvedValue()
  };
  User.findById.mockReturnValue({ select: jest.fn().mockResolvedValue(user) });
  const res = createRes();

  await changePassword({ user: { id: 'user-1' }, body: { currentPassword: 'temporary1', newPassword: 'newpassword1' } }, res);

  expect(user.password).toBe('newpassword1');
  expect(user.mustChangePassword).toBe(false);
  expect(user.passwordChangedAt).toBeInstanceOf(Date);
  expect(res.json).toHaveBeenCalledWith({
    success: true,
    message: 'Password changed successfully',
    token: 'fresh-jwt',
    data: { token: 'fresh-jwt' }
  });
});

test('a new password shorter than the model minimum is refused with a 400', async () => {
  const res = createRes();

  await changePassword({ user: { id: 'user-1' }, body: { currentPassword: 'temporary1', newPassword: 'short7c' } }, res);

  expect(User.findById).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(400);
});
