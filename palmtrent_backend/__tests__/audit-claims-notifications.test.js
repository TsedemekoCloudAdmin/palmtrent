jest.mock('axios', () => ({ post: jest.fn() }));
jest.mock('../models/User', () => ({
  findById: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({}),
  updateMany: jest.fn().mockResolvedValue({}),
  findByIdAndUpdate: jest.fn().mockResolvedValue({})
}));
jest.mock('../services/integrationSettingsService', () => ({
  getIntegrationConfig: jest.fn().mockResolvedValue({})
}));

const mongoose = require('mongoose');
const axios = require('axios');
const User = require('../models/User');
const notificationService = require('../services/notificationService');
const { registerDevice } = require('../controllers/notificationController');

const Notification = mongoose.models.Notification;

function selectable(value) {
  return { select: jest.fn().mockResolvedValue(value) };
}

function notificationDoc() {
  return { _id: { toString: () => 'notification-1' }, save: jest.fn().mockResolvedValue() };
}

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('notificationService.notify', () => {
  test('never throws into the caller when the in-app record cannot be saved', async () => {
    jest.spyOn(Notification, 'create').mockRejectedValue(new Error('validation failed'));
    jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(notificationService.notify('user-1', 'claim_update', 'T', 'B')).resolves.toBeNull();
  });

  test('never throws when push delivery blows up', async () => {
    const doc = notificationDoc();
    jest.spyOn(Notification, 'create').mockResolvedValue(doc);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    User.findById.mockReturnValue({ select: jest.fn().mockRejectedValue(new Error('db down')) });

    await expect(notificationService.notify('user-1', 'claim_update', 'T', 'B')).resolves.toBe(doc);
  });

  test('drops an Expo token that Expo reports as no longer registered', async () => {
    jest.spyOn(Notification, 'create').mockResolvedValue(notificationDoc());
    User.findById.mockReturnValue(selectable({ _id: 'user-1', expoPushToken: 'ExponentPushToken[dead]' }));
    axios.post.mockResolvedValue({
      data: { data: [{ status: 'error', message: 'not registered', details: { error: 'DeviceNotRegistered' } }] }
    });

    const result = await notificationService.notify('user-1', 'claim_update', 'T', 'B');

    expect(User.updateOne).toHaveBeenCalledWith(
      { _id: 'user-1', expoPushToken: 'ExponentPushToken[dead]' },
      { $set: { expoPushToken: null } }
    );
    expect(result.pushSent).toBe(false);
  });

  test('keeps a token after an ordinary push failure', async () => {
    jest.spyOn(Notification, 'create').mockResolvedValue(notificationDoc());
    jest.spyOn(console, 'error').mockImplementation(() => {});
    User.findById.mockReturnValue(selectable({ _id: 'user-1', expoPushToken: 'ExponentPushToken[ok]' }));
    axios.post.mockRejectedValue(new Error('network'));

    await notificationService.notify('user-1', 'claim_update', 'T', 'B');

    expect(User.updateOne).not.toHaveBeenCalled();
  });

  test('accepts the newer ExpoPushToken[...] format', () => {
    expect(notificationService.isExpoPushToken('ExpoPushToken[abc]')).toBe(true);
    expect(notificationService.isExpoPushToken('ExponentPushToken[abc]')).toBe(true);
    expect(notificationService.isExpoPushToken('fcm-token')).toBe(false);
  });

  test('FCM data payload values are all strings', () => {
    expect(notificationService.toFcmData({ amount: 12.5, ok: true, nested: { a: 1 }, none: null, id: 'x' }))
      .toEqual({ amount: '12.5', ok: 'true', nested: '{"a":1}', id: 'x' });
  });
});

describe('notification listing', () => {
  test('caps the page size and survives a non-numeric limit', async () => {
    const chain = { sort: jest.fn().mockReturnThis(), skip: jest.fn().mockReturnThis(), limit: jest.fn().mockResolvedValue([]) };
    jest.spyOn(Notification, 'find').mockReturnValue(chain);
    jest.spyOn(Notification, 'countDocuments').mockResolvedValue(0);

    const big = await notificationService.getUserNotifications('user-1', { page: 1, limit: 100000 });
    expect(chain.limit).toHaveBeenLastCalledWith(100);
    expect(big.pagination.limit).toBe(100);

    const junk = await notificationService.getUserNotifications('user-1', { page: NaN, limit: NaN });
    expect(chain.skip).toHaveBeenLastCalledWith(0);
    expect(junk.pagination.limit).toBe(20);
  });

  test('marking an invalid id as read is a not-found, not a crash', async () => {
    const spy = jest.spyOn(Notification, 'findOneAndUpdate');
    await expect(notificationService.markAsRead('not-an-id', 'user-1')).resolves.toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('registerDevice', () => {
  test('releases the token from any other account that used the same device', async () => {
    const res = response();

    await registerDevice({
      user: { id: 'user-2' },
      body: { expoPushToken: 'ExponentPushToken[shared-phone]' }
    }, res);

    expect(User.updateMany).toHaveBeenCalledWith(
      { _id: { $ne: 'user-2' }, expoPushToken: 'ExponentPushToken[shared-phone]' },
      { $set: { expoPushToken: null } }
    );
    expect(User.findByIdAndUpdate).toHaveBeenCalledWith('user-2', expect.objectContaining({
      expoPushToken: 'ExponentPushToken[shared-phone]'
    }));
    expect(res.status).toHaveBeenCalledWith(200);
  });

  test('rejects a non-string token', async () => {
    const res = response();
    await registerDevice({ user: { id: 'user-2' }, body: { pushToken: { $gt: '' } } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});
