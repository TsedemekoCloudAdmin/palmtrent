jest.mock('../models/User', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn()
}));
jest.mock('../models/Booking', () => ({}));
jest.mock('../models/CorporateReportSchedule', () => ({ updateMany: jest.fn() }));
jest.mock('../models/Invoice', () => ({}));
jest.mock('../models/CorporateAccount', () => ({ findOne: jest.fn() }));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));
jest.mock('../services/uploadFinalizationService', () => ({ finalizeUploadedFile: jest.fn() }));

const User = require('../models/User');
const CorporateAccount = require('../models/CorporateAccount');
const CorporateReportSchedule = require('../models/CorporateReportSchedule');
const { inviteUser, updateUser, removeUser } = require('../controllers/corporateController');

const response = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis()
});

const member = (id, role, permissions) => ({ user: { toString: () => id }, role, permissions });

describe('audit: corporate team management', () => {
  beforeEach(() => jest.clearAllMocks());

  test('removing someone who is not on the team leaves their account alone', async () => {
    const account = {
      _id: 'corp-1',
      user: 'owner-1',
      settings: { allowedUsers: [member('owner-1', 'admin')] },
      save: jest.fn()
    };
    CorporateAccount.findOne.mockResolvedValue(account);
    const res = response();

    await removeUser({ user: { id: 'owner-1', _id: 'owner-1' }, params: { userId: 'other-company-user' } }, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    expect(account.save).not.toHaveBeenCalled();
  });

  test('the account owner cannot be removed', async () => {
    const account = {
      _id: 'corp-1',
      user: 'owner-1',
      settings: { allowedUsers: [member('owner-1', 'admin'), member('admin-2', 'admin')] },
      save: jest.fn()
    };
    CorporateAccount.findOne.mockResolvedValue(account);
    const res = response();

    await removeUser({ user: { id: 'admin-2', _id: 'admin-2' }, params: { userId: 'owner-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(account.save).not.toHaveBeenCalled();
  });

  test('a removed member stops receiving scheduled reports', async () => {
    const account = {
      _id: 'corp-1',
      user: 'owner-1',
      settings: { allowedUsers: [member('owner-1', 'admin'), member('user-2', 'manager')] },
      save: jest.fn().mockResolvedValue()
    };
    CorporateAccount.findOne.mockResolvedValue(account);
    User.findOneAndUpdate.mockResolvedValue({ _id: 'user-2', email: 'Member@Example.com' });
    const res = response();

    await removeUser({ user: { id: 'owner-1', _id: 'owner-1' }, params: { userId: 'user-2' } }, res);

    expect(account.settings.allowedUsers).toHaveLength(1);
    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'user-2', corporateAccount: 'corp-1' },
      { $unset: { corporateAccount: 1 } },
      { new: true }
    );
    expect(CorporateReportSchedule.updateMany).toHaveBeenCalledWith(
      { corporateAccount: 'corp-1' },
      { $pull: { recipients: { $in: ['member@example.com', 'Member@Example.com'] } } }
    );
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('a manager with team access cannot promote anyone to admin', async () => {
    const target = member('user-3', 'viewer', ['view_all_bookings']);
    const account = {
      _id: 'corp-1',
      user: 'owner-1',
      settings: { allowedUsers: [member('mgr-2', 'manager', ['manage_team', 'view_all_bookings']), target] },
      save: jest.fn()
    };
    CorporateAccount.findOne.mockResolvedValue(account);
    const res = response();

    await updateUser({
      user: { id: 'mgr-2', _id: 'mgr-2' },
      params: { userId: 'user-3' },
      body: { role: 'admin' }
    }, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(target.role).toBe('viewer');
    expect(account.save).not.toHaveBeenCalled();
  });

  test('a manager cannot edit their own access', async () => {
    const self = member('mgr-2', 'manager', ['manage_team', 'view_all_bookings']);
    const account = {
      _id: 'corp-1',
      user: 'owner-1',
      settings: { allowedUsers: [self] },
      save: jest.fn()
    };
    CorporateAccount.findOne.mockResolvedValue(account);
    const res = response();

    await updateUser({
      user: { id: 'mgr-2', _id: 'mgr-2' },
      params: { userId: 'mgr-2' },
      body: { permissions: ['manage_team', 'view_reports', 'create_bookings'] }
    }, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(account.save).not.toHaveBeenCalled();
  });

  test('inviting someone who belongs to another corporate account is refused', async () => {
    const account = {
      _id: 'corp-1',
      user: 'owner-1',
      settings: { allowedUsers: [member('owner-1', 'admin')] },
      save: jest.fn()
    };
    const otherAccount = { _id: 'corp-9' };
    CorporateAccount.findOne
      .mockResolvedValueOnce(account)
      .mockResolvedValueOnce(otherAccount);
    const user = { _id: 'user-5', userType: 'corporate', corporateAccount: 'corp-9', save: jest.fn() };
    User.findOne.mockResolvedValue(user);
    const res = response();

    await inviteUser({
      user: { id: 'owner-1', _id: 'owner-1' },
      body: { email: 'someone@example.com', role: 'viewer' }
    }, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(user.save).not.toHaveBeenCalled();
    expect(account.save).not.toHaveBeenCalled();
  });
});
