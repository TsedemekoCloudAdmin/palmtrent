jest.setTimeout(30000);

jest.mock('../models/VerificationCode', () => ({
  findOne: jest.fn(),
  deleteMany: jest.fn(),
  create: jest.fn()
}));

jest.mock('../utils/sendSMS', () => ({ sendVerificationSMS: jest.fn().mockResolvedValue(true) }));
jest.mock('../utils/sendEmail', () => ({ sendVerificationEmail: jest.fn().mockResolvedValue(true) }));

const express = require('express');
const http = require('http');
const VerificationCode = require('../models/VerificationCode');
const { sendVerificationSMS } = require('../utils/sendSMS');
const { sendVerificationCode, verifyCode } = require('../controllers/verificationController');
const { validateVerificationCode } = require('../middleware/validation');

const createRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn()
});

function post(app, body) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const payload = JSON.stringify(body);
      const req = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path: '/verify',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
      }, (res) => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => server.close(() => resolve({ status: res.statusCode, body: JSON.parse(raw) })));
      });
      req.on('error', error => server.close(() => reject(error)));
      req.write(payload);
      req.end();
    });
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.DISABLE_SMS_DELIVERY;
});

test('verifyCode never queries with a non-string code', async () => {
  const res = createRes();

  await verifyCode({ body: { phone: '+263771234567', code: { $ne: '' } } }, res);

  expect(VerificationCode.findOne).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(400);
});

test('the verify route rejects an operator object as the code', async () => {
  const app = express();
  app.use(express.json());
  app.post('/verify', validateVerificationCode, (req, res) => res.json({ success: true }));

  const rejected = await post(app, { phone: '+263771234567', code: { $ne: '' } });
  const accepted = await post(app, { phone: '+263771234567', code: '123456' });

  expect(rejected.status).toBe(400);
  expect(accepted.status).toBe(200);
});

test('send-code refuses a new code within a minute of the last one', async () => {
  VerificationCode.findOne.mockResolvedValue({ _id: 'recent-code' });
  const res = createRes();

  await sendVerificationCode({ body: { phone: '+263771234567' } }, res);

  expect(res.status).toHaveBeenCalledWith(429);
  expect(VerificationCode.create).not.toHaveBeenCalled();
  expect(sendVerificationSMS).not.toHaveBeenCalled();
});

test('send-code issues a code when none was sent recently', async () => {
  VerificationCode.findOne.mockResolvedValue(null);
  const res = createRes();

  await sendVerificationCode({ body: { phone: '+263771234567' } }, res);

  expect(VerificationCode.create).toHaveBeenCalled();
  expect(sendVerificationSMS).toHaveBeenCalled();
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
});
