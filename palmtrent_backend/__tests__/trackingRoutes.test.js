const express = require('express');
const http = require('http');

let mockCurrentUser = { _id: 'shipper-1', id: 'shipper-1', userType: 'shipper' };

jest.mock('../middleware/auth', () => ({
  protect: (req, res, next) => {
    req.user = mockCurrentUser;
    next();
  }
}));

jest.mock('../models/Booking', () => ({
  findOne: jest.fn()
}));

jest.mock('../models/Shipment', () => ({
  findOne: jest.fn()
}));

jest.mock('../models/CourierShipment', () => ({
  findOne: jest.fn()
}));

const Booking = require('../models/Booking');
const Shipment = require('../models/Shipment');
const CourierShipment = require('../models/CourierShipment');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/tracking', require('../routes/tracking'));
  return app;
}

function request(app, method, path) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path,
        method
      }, (res) => {
        let raw = '';
        res.on('data', chunk => {
          raw += chunk;
        });
        res.on('end', () => {
          server.close(() => {
            resolve({
              status: res.statusCode,
              body: raw ? JSON.parse(raw) : null
            });
          });
        });
      });

      req.on('error', error => {
        server.close(() => reject(error));
      });
      req.end();
    });
  });
}

const mockPopulate = (model, doc) => {
  model.findOne.mockReturnValue({
    populate: jest.fn().mockResolvedValue(doc)
  });
};

describe('tracking routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCurrentUser = { _id: 'shipper-1', id: 'shipper-1', userType: 'shipper' };
  });

  test('public tracking returns the shipment payload without authentication', async () => {
    mockPopulate(Booking, null);
    mockPopulate(Shipment, {
      bookingReference: 'PT-2026-000001',
      status: 'in_transit',
      route: {
        pickup: { address: 'Harare' },
        delivery: { address: 'Bulawayo' }
      },
      tracking: [
        {
          event: 'picked_up',
          note: 'Cargo collected',
          timestamp: '2026-05-26T10:00:00.000Z'
        }
      ]
    });

    const response = await request(createApp(), 'GET', '/tracking/public/PT-2026-000001');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(expect.objectContaining({
      success: true,
      data: expect.objectContaining({
        reference: 'PT-2026-000001',
        status: 'in_transit',
        tracking: expect.arrayContaining([
          expect.objectContaining({ event: 'picked_up' })
        ])
      })
    }));
  });

  test('public tracking shows only what the page needs, never prices or contact details', async () => {
    mockPopulate(Booking, {
      bookingReference: 'PT-2026-000009',
      status: 'in_transit',
      shipper: 'shipper-9',
      totalAmount: 480,
      pricing: { totals: { total: 480 } },
      contact: { phone: '+263771234567' },
      route: { pickup: { address: 'Harare', contactPhone: '+263771' }, delivery: { address: 'Bulawayo' } },
      transporter: { _id: 't-1', fullName: 'Trans Porter', phone: '+263779999999', rating: 4.8 }
    });
    mockPopulate(Shipment, null);

    const response = await request(createApp(), 'GET', '/tracking/public/PT-2026-000009');

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      reference: 'PT-2026-000009',
      status: 'in_transit',
      route: { pickup: { address: 'Harare' }, delivery: { address: 'Bulawayo' } },
      transporter: { fullName: 'Trans Porter', rating: 4.8 },
      tracking: []
    });
  });

  test('public tracking finds bus parcels by their CR- reference without exposing the recipient', async () => {
    CourierShipment.findOne.mockResolvedValue({
      reference: 'CR-ABC',
      status: 'awaiting_collection',
      deliveryPreference: 'collection',
      packageCount: 2,
      originName: 'Harare Central Depot',
      destinationName: 'Bulawayo Depot',
      recipient: { name: 'Rita', phone: '+263772' },
      handover: { idNumber: '63-123456' },
      statusHistory: [{ status: 'arrived', at: '2026-12-29T10:00:00.000Z', location: 'Bulawayo Depot', note: 'Collected by Rita (ID 63-123456)' }]
    });

    const response = await request(createApp(), 'GET', '/tracking/public/cr-abc');

    expect(CourierShipment.findOne).toHaveBeenCalledWith({ reference: 'CR-ABC' });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      kind: 'courier',
      reference: 'CR-ABC',
      route: { pickup: { address: 'Harare Central Depot' }, delivery: { address: 'Bulawayo Depot' } }
    });
    expect(JSON.stringify(response.body)).not.toMatch(/Rita|63-123456|\+263772/);
  });

  test('public tracking accepts compact booking references pasted without the first dash', async () => {
    mockPopulate(Booking, null);
    mockPopulate(Shipment, {
      bookingReference: 'PT-2025-00123456',
      status: 'in_transit',
      tracking: []
    });

    const response = await request(createApp(), 'GET', '/tracking/public/PT2025-00123456');

    expect(Shipment.findOne).toHaveBeenCalledWith({
      $or: [
        { bookingReference: { $in: ['PT2025-00123456', 'PT202500123456', 'PT-2025-00123456'] } },
        { shipmentId: { $in: ['PT2025-00123456', 'PT202500123456', 'PT-2025-00123456'] } }
      ]
    });
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual(expect.objectContaining({
      reference: 'PT-2025-00123456'
    }));
  });

  test('authenticated tracking allows the booking shipper', async () => {
    mockPopulate(Booking, {
      bookingReference: 'PT-2026-000002',
      shipper: 'shipper-1',
      route: {
        pickup: { address: 'Mutare' },
        delivery: { address: 'Gweru' }
      }
    });
    mockPopulate(Shipment, {
      bookingReference: 'PT-2026-000002',
      shipper: 'shipper-1',
      status: 'en_route_pickup',
      tracking: []
    });

    const response = await request(createApp(), 'GET', '/tracking/PT-2026-000002');

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual(expect.objectContaining({
      reference: 'PT-2026-000002',
      status: 'en_route_pickup'
    }));
  });

  test('authenticated tracking blocks unrelated users', async () => {
    mockPopulate(Booking, {
      bookingReference: 'PT-2026-000003',
      shipper: 'other-shipper',
      transporter: { _id: 'other-transporter' }
    });
    mockPopulate(Shipment, {
      bookingReference: 'PT-2026-000003',
      shipper: 'other-shipper',
      transporter: { _id: 'other-transporter' },
      status: 'in_transit',
      tracking: []
    });

    const response = await request(createApp(), 'GET', '/tracking/PT-2026-000003');

    expect(response.status).toBe(403);
    expect(response.body).toEqual(expect.objectContaining({
      success: false,
      message: 'Not authorized to track this shipment'
    }));
  });
});
