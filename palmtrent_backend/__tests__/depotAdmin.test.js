jest.mock('../models/Depot', () => ({ find: jest.fn(), findById: jest.fn(), create: jest.fn() }));
jest.mock('../models/User', () => ({ aggregate: jest.fn(), countDocuments: jest.fn() }));
jest.mock('../models/CourierShipment', () => ({}));
jest.mock('../models/Booking', () => ({}));
jest.mock('../services/notificationService', () => ({ notify: jest.fn() }));
jest.mock('../utils/sendSMS', () => ({ sendSMS: jest.fn() }));

const Depot = require('../models/Depot');
const User = require('../models/User');
const courier = require('../controllers/courierController');

const admin = { id: 'admin1', userType: 'admin', platformRole: 'admin' };
const clerk = { id: 'clerk1', userType: 'admin', platformRole: 'clerk', depot: 'd1' };

const mockRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const sorted = (rows) => ({ sort: jest.fn(() => Promise.resolve(rows)) });

describe('depot management', () => {
  beforeEach(() => jest.clearAllMocks());

  it('lists only open depots for clerks, even when they ask for all', async () => {
    Depot.find.mockReturnValue(sorted([{ _id: 'd1', name: 'Harare' }]));
    const res = mockRes();
    await courier.listDepots({ user: clerk, query: { all: '1' } }, res);
    expect(Depot.find).toHaveBeenCalledWith({ isActive: true });
    expect(res.json.mock.calls[0][0].myDepot).toBe('d1');
    expect(User.aggregate).not.toHaveBeenCalled();
  });

  it('gives admins every depot with clerk counts', async () => {
    Depot.find.mockReturnValue(sorted([
      { _id: 'd1', name: 'Harare', isActive: true },
      { _id: 'd2', name: 'Mutare', isActive: false }
    ]));
    User.aggregate.mockResolvedValue([{ _id: 'd1', count: 3 }]);
    const res = mockRes();
    await courier.listDepots({ user: admin, query: { all: '1' } }, res);
    expect(Depot.find).toHaveBeenCalledWith({});
    const data = res.json.mock.calls[0][0].data;
    expect(data.map(d => d.clerkCount)).toEqual([3, 0]);
  });

  it('creates a depot from allowed fields only', async () => {
    Depot.create.mockImplementation(data => Promise.resolve({ _id: 'd3', ...data }));
    const res = mockRes();
    await courier.createDepot({ user: admin, body: { name: ' Gweru ', code: 'gwe01', city: 'Gweru', createdBy: 'someone', isActive: 'false', clerkCount: 9 } }, res);
    const saved = Depot.create.mock.calls[0][0];
    expect(saved).toEqual({ name: 'Gweru', code: 'gwe01', city: 'Gweru', isActive: false, createdBy: 'admin1' });
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('refuses a new depot without name, code and city', async () => {
    const res = mockRes();
    await courier.createDepot({ user: admin, body: { name: 'Gweru' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(Depot.create).not.toHaveBeenCalled();
  });

  it('stops clerks changing depots', async () => {
    const res = mockRes();
    await courier.updateDepot({ user: clerk, params: { id: 'd1' }, body: { name: 'X' } }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(Depot.findById).not.toHaveBeenCalled();
  });

  it('edits a depot and warns when closing one that still has clerks', async () => {
    const depot = { _id: 'd1', name: 'Harare', isActive: true, save: jest.fn().mockResolvedValue() };
    Depot.findById.mockResolvedValue(depot);
    User.countDocuments.mockResolvedValue(2);
    const res = mockRes();
    await courier.updateDepot({ user: admin, params: { id: 'd1' }, body: { isActive: false, phone: '+263 77' } }, res);
    expect(depot.isActive).toBe(false);
    expect(depot.phone).toBe('+263 77');
    expect(depot.save).toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].warning).toMatch(/2 clerk/);
  });

  it('refuses to blank a required field and reports a duplicate code', async () => {
    const res = mockRes();
    await courier.updateDepot({ user: admin, params: { id: 'd1' }, body: { code: '  ' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);

    const depot = { _id: 'd1', save: jest.fn().mockRejectedValue(Object.assign(new Error('dup'), { code: 11000 })) };
    Depot.findById.mockResolvedValue(depot);
    const dupRes = mockRes();
    await courier.updateDepot({ user: admin, params: { id: 'd1' }, body: { code: 'BYO01' } }, dupRes);
    expect(dupRes.status).toHaveBeenCalledWith(400);
    expect(dupRes.json.mock.calls[0][0].message).toBe('A depot with this code already exists');
  });
});
