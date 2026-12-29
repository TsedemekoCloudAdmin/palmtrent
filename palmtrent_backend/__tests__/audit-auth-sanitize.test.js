jest.setTimeout(30000);

const express = require('express');
const http = require('http');
const { sanitizeRequest, stripOperatorKeys } = require('../middleware/sanitize');

function post(app, path, body) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const payload = JSON.stringify(body);
      const req = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
      }, (res) => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => server.close(() => resolve(JSON.parse(raw))));
      });
      req.on('error', error => server.close(() => reject(error)));
      req.write(payload);
      req.end();
    });
  });
}

describe('NoSQL operator sanitizer', () => {
  test('removes $-prefixed keys at any depth and keeps ordinary data', () => {
    const input = {
      token: { $ne: null },
      email: 'a@b.co',
      nested: { list: [{ $gt: '' , ok: 1 }], $where: 'sleep(1000)' }
    };

    expect(stripOperatorKeys(input)).toEqual({
      token: {},
      email: 'a@b.co',
      nested: { list: [{ ok: 1 }] }
    });
  });

  test('an operator object in a JSON body never reaches the route handler', async () => {
    const app = express();
    app.use(express.json());
    app.use(sanitizeRequest);
    app.post('/reset', (req, res) => res.json({ body: req.body, query: req.query }));

    const result = await post(app, '/reset?code=1', { token: { $ne: null }, password: 'password123' });

    expect(result.body).toEqual({ token: {}, password: 'password123' });
    expect(result.query).toEqual({ code: '1' });
  });
});
