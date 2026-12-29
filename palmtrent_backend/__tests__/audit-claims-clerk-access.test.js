// Clerks are courier-desk agents (bus parcels only). They are aliased to the
// 'admin' role, so admin-only claims, insurance and SOS routes must also run
// requirePlatformAdmin.
const mockHandler = () => jest.fn((req, res) => res.status(200).json({ success: true }));

jest.mock('../controllers/claimsController', () => new Proxy({}, {
  get: (target, name) => {
    if (!target[name]) target[name] = mockHandler();
    return target[name];
  }
}));
jest.mock('../controllers/emergencyController', () => new Proxy({}, {
  get: (target, name) => {
    if (!target[name]) target[name] = mockHandler();
    return target[name];
  }
}));
jest.mock('../controllers/insuranceController', () => new Proxy({}, {
  get: (target, name) => {
    if (!target[name]) target[name] = mockHandler();
    return target[name];
  }
}));
jest.mock('multer', () => {
  const multer = () => ({ array: () => (req, res, next) => next() });
  multer.diskStorage = () => ({});
  return multer;
});

const claimsRouter = require('../routes/claims');
const emergencyRouter = require('../routes/emergency');
const insuranceRouter = require('../routes/insurance');

function routeHandlers(router, method, path) {
  const layer = router.stack.find(entry => entry.route?.path === path && entry.route.methods[method]);
  if (!layer) throw new Error(`No route ${method.toUpperCase()} ${path}`);
  return layer.route.stack.map(entry => entry.handle);
}

async function run(handlers, user) {
  const req = { user, params: {}, body: {}, query: {} };
  const res = { statusCode: 200, status: jest.fn(function status(code) { this.statusCode = code; return this; }), json: jest.fn() };
  for (const handler of handlers) {
    let advanced = false;
    await handler(req, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return res;
}

const clerk = { id: 'clerk-1', userType: 'clerk', platformRole: 'clerk', isPlatformStaff: true };
const adminClerk = { id: 'clerk-2', userType: 'admin', platformRole: 'clerk' };
const admin = { id: 'admin-1', userType: 'admin', platformRole: 'admin' };

const protectedRoutes = [
  [claimsRouter, 'get', '/admin/all'],
  [claimsRouter, 'put', '/admin/:claimId/status'],
  [claimsRouter, 'get', '/admin/:claimId/package'],
  [claimsRouter, 'post', '/admin/:claimId/review'],
  [claimsRouter, 'post', '/admin/:claimId/insurer/submit'],
  [claimsRouter, 'post', '/admin/:claimId/insurer/decision'],
  [claimsRouter, 'post', '/admin/:claimId/insurer/payment'],
  [insuranceRouter, 'put', '/admin/providers/:id/claim-settings'],
  [emergencyRouter, 'get', '/admin/active'],
  [emergencyRouter, 'get', '/admin/list'],
  [emergencyRouter, 'get', '/admin/responders'],
  [emergencyRouter, 'put', '/admin/responders/:id/verify'],
  [emergencyRouter, 'put', '/:id/acknowledge'],
  [emergencyRouter, 'put', '/:id/dispatch'],
  [emergencyRouter, 'put', '/:id/resolve']
];

describe.each(protectedRoutes)('%#: platform-admin route', (router, method, path) => {
  test(`${method.toUpperCase()} ${path} refuses clerks`, async () => {
    for (const user of [clerk, adminClerk]) {
      const handlers = routeHandlers(router, method, path);
      const controller = handlers[handlers.length - 1];
      controller.mockClear();
      const res = await run(handlers, user);
      expect(res.statusCode).toBe(403);
      expect(controller).not.toHaveBeenCalled();
    }
  });

  test(`${method.toUpperCase()} ${path} still admits administrators`, async () => {
    const handlers = routeHandlers(router, method, path);
    const controller = handlers[handlers.length - 1];
    controller.mockClear();
    await run(handlers, admin);
    expect(controller).toHaveBeenCalled();
  });
});
