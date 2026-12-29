const express = require('express');
const http = require('http');
const mongoose = require('mongoose');

let mockCurrentUser = null;

jest.mock('../models/User', () => ({}));

jest.mock('../models/CorporateAccount', () => ({
  findOne: jest.fn()
}));

// Real authorize / requireCorporateRole; only token verification is replaced.
jest.mock('../middleware/auth', () => {
  const actual = jest.requireActual('../middleware/auth');
  return {
    ...actual,
    protect: (req, res, next) => {
      req.user = mockCurrentUser;
      next();
    }
  };
});

const CorporateAccount = require('../models/CorporateAccount');
const BookingTemplate = require('../models/BookingTemplate');

const oid = () => new mongoose.Types.ObjectId();

const OWNER = oid();
const MANAGER = oid();
const VIEWER = oid();
const AGENT = oid();
const SHIPPER = oid();
const STRANGER = oid();
const TRANSPORTER = oid();
const CORP = oid();

const users = {
  owner: { _id: OWNER, id: String(OWNER), userType: 'corporate', roles: ['corporate'], corporateAccount: CORP },
  manager: { _id: MANAGER, id: String(MANAGER), userType: 'corporate', roles: ['corporate'], corporateAccount: CORP },
  viewer: { _id: VIEWER, id: String(VIEWER), userType: 'corporate', roles: ['corporate'], corporateAccount: CORP },
  agent: { _id: AGENT, id: String(AGENT), userType: 'corporate', roles: ['corporate'], corporateAccount: CORP },
  shipper: { _id: SHIPPER, id: String(SHIPPER), userType: 'shipper', roles: ['shipper'] },
  stranger: { _id: STRANGER, id: String(STRANGER), userType: 'shipper', roles: ['shipper'] },
  transporter: { _id: TRANSPORTER, id: String(TRANSPORTER), userType: 'transporter', roles: ['transporter'] }
};

const corporateAccount = {
  _id: CORP,
  user: OWNER,
  settings: {
    allowedUsers: [
      { user: MANAGER, role: 'manager' },
      { user: VIEWER, role: 'viewer' },
      // A manager-created custom member who may book but is not a manager
      { user: AGENT, role: 'viewer', permissions: ['create_bookings', 'view_all_bookings'] }
    ]
  }
};

// ---- in-memory stand-in for the collection, holding real documents ----

let store = [];

const matches = (doc, filter) => Object.entries(filter).every(([key, expected]) => {
  const actual = doc.get(key);
  if (expected && typeof expected === 'object' && '$ne' in expected) {
    return String(actual) !== String(expected.$ne);
  }
  if (expected === null) return actual === null || actual === undefined;
  return String(actual) === String(expected);
});

const query = (result) => {
  const chain = {
    populate: () => chain,
    sort: () => chain,
    limit: () => chain,
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject)
  };
  return chain;
};

beforeEach(() => {
  store = [];
  mockCurrentUser = null;
  jest.restoreAllMocks();
  CorporateAccount.findOne.mockReset();
  CorporateAccount.findOne.mockImplementation(async (filter) => {
    const ids = filter.$or.map(clause => String(clause.user || clause['settings.allowedUsers.user']));
    const members = [String(corporateAccount.user), ...corporateAccount.settings.allowedUsers.map(m => String(m.user))];
    return ids.some(id => members.includes(id)) ? corporateAccount : null;
  });

  jest.spyOn(BookingTemplate, 'find').mockImplementation(filter => query(store.filter(doc => matches(doc, filter))));
  jest.spyOn(BookingTemplate, 'findOne').mockImplementation(filter => query(store.find(doc => matches(doc, filter)) || null));
  jest.spyOn(BookingTemplate, 'countDocuments').mockImplementation(async filter => store.filter(doc => matches(doc, filter)).length);
  jest.spyOn(BookingTemplate, 'create').mockImplementation(async (data) => {
    const doc = new BookingTemplate(data);
    await doc.validate();
    store.push(doc);
    return doc;
  });
  jest.spyOn(BookingTemplate, 'deleteOne').mockImplementation(async (filter) => {
    store = store.filter(doc => !matches(doc, filter));
    return { deletedCount: 1 };
  });
  jest.spyOn(BookingTemplate, 'findOneAndUpdate').mockImplementation(async (filter, update) => {
    const doc = store.find(item => matches(item, filter));
    if (!doc) return null;
    doc.usageCount += update.$inc.usageCount;
    doc.lastUsedAt = update.$set.lastUsedAt;
    return doc;
  });
  jest.spyOn(BookingTemplate.prototype, 'save').mockImplementation(async function save() {
    await this.validate();
    return this;
  });
});

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/booking-templates', require('../routes/bookingTemplates'));
  return app;
}

function request(method, path, body, as) {
  mockCurrentUser = users[as];
  const app = createApp();
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const payload = body ? JSON.stringify(body) : null;
      const req = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path,
        method,
        headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}
      }, (res) => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          server.close();
          resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null });
        });
      });
      req.on('error', (error) => {
        server.close();
        reject(error);
      });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

const templateBody = (overrides = {}) => ({
  name: 'Harare to Bulawayo maize',
  pickup: {
    address: '19 Mashingwe Street, Mabvuku, Harare',
    city: 'Harare',
    coordinates: { latitude: -17.83, longitude: 31.05 },
    contactPhone: '+263771234567'
  },
  delivery: {
    address: '5 Main Street, Bulawayo',
    city: 'Bulawayo',
    coordinates: { lat: -20.15, lng: 28.58 }
  },
  cargo: { type: 'Maize', weight: 5000, weightUnit: 'kg', value: 12000 },
  specialInstructions: 'Keep dry',
  vehicle: { vehicleType: 'Large Truck (6-10 tons)' },
  insurance: { required: true, optionId: 'ins-1', optionName: 'Agri cover' },
  preferredPaymentMethod: 'ecocash',
  ...overrides
});

describe('booking templates: creation and validation', () => {
  test('stores the reusable fields and never prices or dates', async () => {
    const res = await request('POST', '/booking-templates', templateBody({
      pricing: { total: 1 },
      amount: 1,
      totalAmount: 1,
      pickupDate: '2027-01-05',
      usageCount: 99,
      owner: String(STRANGER),
      corporateAccount: String(oid())
    }), 'shipper');

    expect(res.status).toBe(201);
    const saved = store[0].toObject();
    expect(saved.name).toBe('Harare to Bulawayo maize');
    expect(saved.pickup.coordinates).toEqual({ latitude: -17.83, longitude: 31.05 });
    expect(saved.delivery.coordinates).toEqual({ latitude: -20.15, longitude: 28.58 });
    expect(saved.cargo.weight).toBe(5000);
    expect(saved.insurance.required).toBe(true);
    expect(saved.preferredPaymentMethod).toBe('ecocash');
    // Server-owned fields come from the session, not the body
    expect(String(saved.owner)).toBe(String(SHIPPER));
    expect(saved.corporateAccount).toBeNull();
    expect(saved.usageCount).toBe(0);
    // Nothing price- or date-shaped survives
    ['pricing', 'amount', 'totalAmount', 'pickupDate', 'deliveryDate', 'price', 'quote'].forEach(field => {
      expect(saved).not.toHaveProperty(field);
    });
    // The schema itself has nowhere to put a price or a trip date (record timestamps aside)
    const recordFields = ['createdAt', 'updatedAt', 'updatedBy'];
    expect(Object.keys(BookingTemplate.schema.paths)
      .filter(path => !recordFields.includes(path))
      .some(path => /pric|amount|date|quote|fee|total/i.test(path)))
      .toBe(false);
  });

  test('rejects a template without a name or addresses', async () => {
    const res = await request('POST', '/booking-templates', { pickup: { city: 'Harare' } }, 'shipper');
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual(expect.arrayContaining([
      'name is required',
      'pickup address is required',
      'delivery address is required'
    ]));
    expect(store).toHaveLength(0);
  });

  test('rejects invalid coordinates, numbers and payment methods', async () => {
    const res = await request('POST', '/booking-templates', templateBody({
      pickup: { address: 'A', coordinates: { latitude: 120, longitude: 31 } },
      cargo: { weight: -5, weightUnit: 'stones' },
      preferredPaymentMethod: 'barter'
    }), 'shipper');
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual(expect.arrayContaining([
      'pickup coordinates are invalid',
      'cargo weight must be a number between 0 and 1000000000',
      expect.stringContaining('cargo weightUnit'),
      'preferredPaymentMethod is not a supported payment method'
    ]));
  });

  test('rejects duplicate names in the same scope, case-insensitively', async () => {
    await request('POST', '/booking-templates', templateBody(), 'shipper');
    const res = await request('POST', '/booking-templates', templateBody({ name: 'HARARE TO BULAWAYO MAIZE' }), 'shipper');
    expect(res.status).toBe(409);

    // Another shipper may reuse the name in their own scope
    const other = await request('POST', '/booking-templates', templateBody(), 'stranger');
    expect(other.status).toBe(201);
  });

  test('non-shipper roles cannot use templates', async () => {
    const res = await request('GET', '/booking-templates', null, 'transporter');
    expect(res.status).toBe(403);
  });
});

describe('booking templates: personal authorization', () => {
  test('owner can list, read, rename and delete; a stranger sees nothing', async () => {
    const created = await request('POST', '/booking-templates', templateBody(), 'shipper');
    const id = created.body.data._id;

    const list = await request('GET', '/booking-templates', null, 'shipper');
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].canEdit).toBe(true);
    expect(list.body.data[0]).not.toHaveProperty('nameKey');

    const strangerList = await request('GET', '/booking-templates', null, 'stranger');
    expect(strangerList.body.data).toHaveLength(0);

    expect((await request('GET', `/booking-templates/${id}`, null, 'stranger')).status).toBe(404);
    expect((await request('PUT', `/booking-templates/${id}`, { name: 'Mine now' }, 'stranger')).status).toBe(404);
    expect((await request('DELETE', `/booking-templates/${id}`, null, 'stranger')).status).toBe(404);
    expect((await request('POST', `/booking-templates/${id}/use`, null, 'stranger')).status).toBe(404);
    // A corporate user cannot reach a personal template either
    expect((await request('GET', `/booking-templates/${id}`, null, 'owner')).status).toBe(404);

    const renamed = await request('PUT', `/booking-templates/${id}`, { name: 'Weekly maize run' }, 'shipper');
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.name).toBe('Weekly maize run');
    // A rename leaves the route untouched
    expect(renamed.body.data.pickup.address).toBe('19 Mashingwe Street, Mabvuku, Harare');

    expect((await request('DELETE', `/booking-templates/${id}`, null, 'shipper')).status).toBe(200);
    expect(store).toHaveLength(0);
  });

  test('update ignores pricing sent by the client', async () => {
    const created = await request('POST', '/booking-templates', templateBody(), 'shipper');
    const res = await request('PUT', `/booking-templates/${created.body.data._id}`, {
      pricing: { total: 10 },
      totalAmount: 10
    }, 'shipper');
    expect(res.status).toBe(400);
    expect(store[0].toObject()).not.toHaveProperty('pricing');
  });

  test('malformed ids are treated as not found', async () => {
    expect((await request('GET', '/booking-templates/not-an-id', null, 'shipper')).status).toBe(404);
    expect((await request('POST', '/booking-templates/not-an-id/use', null, 'shipper')).status).toBe(404);
  });
});

describe('booking templates: corporate team sharing', () => {
  test('templates are shared across the team and hidden from outsiders', async () => {
    const created = await request('POST', '/booking-templates', templateBody(), 'manager');
    expect(created.status).toBe(201);
    expect(String(store[0].corporateAccount)).toBe(String(CORP));
    const id = created.body.data._id;

    for (const member of ['owner', 'manager', 'viewer', 'agent']) {
      const list = await request('GET', '/booking-templates', null, member);
      expect(list.body.data.map(t => t._id)).toEqual([id]);
      expect(list.body.meta.shared).toBe(true);
    }

    expect((await request('GET', '/booking-templates', null, 'shipper')).body.data).toHaveLength(0);
    expect((await request('GET', `/booking-templates/${id}`, null, 'stranger')).status).toBe(404);
  });

  test('viewers can use but not create, edit or delete', async () => {
    const created = await request('POST', '/booking-templates', templateBody(), 'manager');
    const id = created.body.data._id;

    expect((await request('POST', '/booking-templates', templateBody({ name: 'Viewer route' }), 'viewer')).status).toBe(403);
    expect((await request('PUT', `/booking-templates/${id}`, { name: 'x' }, 'viewer')).status).toBe(403);
    expect((await request('DELETE', `/booking-templates/${id}`, null, 'viewer')).status).toBe(403);

    const used = await request('POST', `/booking-templates/${id}/use`, null, 'viewer');
    expect(used.status).toBe(200);
    expect(used.body.data.usageCount).toBe(1);
    expect(used.body.data.canEdit).toBe(false);
  });

  test('a booking member edits their own templates; admins and managers edit any', async () => {
    const agentTemplate = await request('POST', '/booking-templates', templateBody({ name: 'Agent route' }), 'agent');
    expect(agentTemplate.status).toBe(201);
    const managerTemplate = await request('POST', '/booking-templates', templateBody({ name: 'Manager route' }), 'manager');

    // The agent is the creator of the first one only
    expect((await request('PUT', `/booking-templates/${agentTemplate.body.data._id}`, { name: 'Agent route 2' }, 'agent')).status).toBe(200);
    expect((await request('PUT', `/booking-templates/${managerTemplate.body.data._id}`, { name: 'Taken over' }, 'agent')).status).toBe(403);

    // The account owner (corporate admin) and a manager can change anyone's
    expect((await request('PUT', `/booking-templates/${agentTemplate.body.data._id}`, { name: 'Owner renamed' }, 'owner')).status).toBe(200);
    expect((await request('DELETE', `/booking-templates/${agentTemplate.body.data._id}`, null, 'manager')).status).toBe(200);
    expect(store.map(t => t.name)).toEqual(['Manager route']);
  });

  test('a user with a stale corporate link is refused', async () => {
    const res = await request('GET', '/booking-templates', null, 'stranger');
    expect(res.status).toBe(200);

    mockCurrentUser = null;
    users.stale = { ...users.stranger, corporateAccount: CORP };
    const stale = await request('GET', '/booking-templates', null, 'stale');
    expect(stale.status).toBe(403);
  });
});

describe('booking templates: use counter', () => {
  test('each use increments the counter and stamps lastUsedAt', async () => {
    const created = await request('POST', '/booking-templates', templateBody(), 'shipper');
    const id = created.body.data._id;
    expect(created.body.data.usageCount).toBe(0);
    expect(created.body.data.lastUsedAt).toBeNull();

    const first = await request('POST', `/booking-templates/${id}/use`, null, 'shipper');
    const second = await request('POST', `/booking-templates/${id}/use`, null, 'shipper');

    expect(first.body.data.usageCount).toBe(1);
    expect(second.body.data.usageCount).toBe(2);
    expect(new Date(second.body.data.lastUsedAt).getTime()).toBeGreaterThan(0);
    expect(store[0].usageCount).toBe(2);
    // Using a template returns the route for prefilling, still without prices
    expect(second.body.data.pickup.address).toBe('19 Mashingwe Street, Mabvuku, Harare');
    expect(second.body.data).not.toHaveProperty('pricing');
  });

  test('the counter cannot be set through create or update', async () => {
    const created = await request('POST', '/booking-templates', templateBody({ usageCount: 50 }), 'shipper');
    await request('PUT', `/booking-templates/${created.body.data._id}`, { name: 'Renamed', usageCount: 70, lastUsedAt: '2020-01-01' }, 'shipper');
    expect(store[0].usageCount).toBe(0);
    expect(store[0].lastUsedAt).toBeNull();
  });
});
