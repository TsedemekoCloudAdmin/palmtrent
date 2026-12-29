jest.mock('../models/Shipment', () => ({
  findById: jest.fn()
}));
jest.mock('../models/Booking', () => ({
  findOneAndUpdate: jest.fn().mockResolvedValue(null)
}));
jest.mock('../services/notificationService', () => ({
  notifyShipmentStatus: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../services/auditService', () => ({ recordAudit: jest.fn() }));

const Shipment = require('../models/Shipment');
const { updateStatus } = require('../controllers/shipmentsController');

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function shipmentAt(status) {
  return {
    _id: 'shipment-1',
    transporter: 'transporter-1',
    status,
    schedule: {},
    statusHistory: [],
    save: jest.fn().mockResolvedValue(undefined)
  };
}

const request = (status) => ({
  params: { id: 'shipment-1' },
  body: { status },
  user: { id: 'transporter-1', _id: 'transporter-1', userType: 'transporter' }
});

beforeEach(() => {
  jest.clearAllMocks();
});

test.each([
  ['en_route_pickup', 'picked_up'],
  ['arrived_delivery', 'delivered']
])('moving %s to %s must go through the checklist endpoint', async (from, to) => {
  const shipment = shipmentAt(from);
  Shipment.findById.mockResolvedValue(shipment);
  const res = response();

  await updateStatus(request(to), res);

  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'CHECKLIST_REQUIRED' }));
  expect(shipment.save).not.toHaveBeenCalled();
});

test('other milestones still update directly', async () => {
  const shipment = shipmentAt('picked_up');
  Shipment.findById.mockResolvedValue(shipment);
  const res = response();

  await updateStatus(request('in_transit'), res);

  expect(shipment.save).toHaveBeenCalled();
  expect(shipment.status).toBe('in_transit');
});
