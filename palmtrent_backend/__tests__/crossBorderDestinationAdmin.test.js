jest.mock('../models/CrossBorderDestination', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  updateOne: jest.fn()
}));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));

const CrossBorderDestination = require('../models/CrossBorderDestination');
const { recordAudit } = require('../services/auditService');
const { adminUpdateDestination, seedDestinations } = require('../controllers/crossBorderController');

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function destination() {
  return {
    _id: 'dest-za',
    countryCode: 'ZA',
    countryName: 'South Africa',
    isActive: true,
    pricing: { crossBorderSurcharge: 50, yellowCardInsurance: 50, documentationHandling: 30, customsClearanceFee: 0, transitPermitFee: 0 },
    save: jest.fn().mockResolvedValue(undefined)
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

test('admins update a destination fee and availability, with an audit record', async () => {
  const za = destination();
  CrossBorderDestination.findOne.mockResolvedValue(za);
  const res = response();

  await adminUpdateDestination({
    params: { countryCode: 'za' },
    body: { pricing: { crossBorderSurcharge: 65, documentationHandling: 25 }, isActive: false },
    user: { _id: 'admin-1', userType: 'admin' }
  }, res);

  expect(CrossBorderDestination.findOne).toHaveBeenCalledWith({ countryCode: 'ZA' });
  expect(za.pricing).toEqual(expect.objectContaining({ crossBorderSurcharge: 65, documentationHandling: 25, yellowCardInsurance: 50 }));
  expect(za.isActive).toBe(false);
  expect(za.save).toHaveBeenCalled();
  expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'cross_border.destination_updated', entityRef: 'ZA' }));
  expect(res.status).toHaveBeenCalledWith(200);
});

test('negative or non-numeric fees are rejected', async () => {
  const za = destination();
  CrossBorderDestination.findOne.mockResolvedValue(za);
  const res = response();

  await adminUpdateDestination({ params: { countryCode: 'ZA' }, body: { pricing: { transitPermitFee: -5 } }, user: {} }, res);

  expect(res.status).toHaveBeenCalledWith(400);
  expect(za.save).not.toHaveBeenCalled();
});

test('re-seeding only adds missing countries and never overwrites edited fees', async () => {
  CrossBorderDestination.updateOne.mockResolvedValue({ upsertedCount: 0 });
  CrossBorderDestination.find.mockReturnValue({ sort: jest.fn().mockResolvedValue([]) });
  const res = response();

  await seedDestinations({}, res);

  expect(CrossBorderDestination.updateOne).toHaveBeenCalled();
  for (const [filter, update, options] of CrossBorderDestination.updateOne.mock.calls) {
    expect(filter).toEqual({ countryCode: expect.any(String) });
    expect(Object.keys(update)).toEqual(['$setOnInsert']);
    expect(options).toEqual({ upsert: true });
  }
});
