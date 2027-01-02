const mongoose = require('mongoose');
const User = require('../models/User');

const future = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

describe('verificationMissing on the user sent to the apps', () => {
  it('lists every mandatory item for a new transporter', () => {
    const json = new User({ fullName: 'New Transporter', email: 'new@example.com', userType: 'transporter' }).toJSON();
    expect(json.verificationMissing).toEqual(expect.arrayContaining([
      'National ID (front) or passport',
      'Selfie',
      'Police clearance certificate',
      'Driver licence number',
      'Driver licence class'
    ]));
    expect(json.password).toBeUndefined();
  });

  it('is empty once everything is uploaded', () => {
    const docs = ['national_id_front', 'national_id_back', 'driver_license_front', 'selfie', 'proof_of_address', 'police_clearance']
      .map(type => ({ type, url: `https://files.example/${type}.jpg` }));
    const user = new User({
      fullName: 'Ready Transporter',
      email: 'ready@example.com',
      userType: 'transporter',
      verification: { documents: docs, driverLicense: { number: 'DL123', expiryDate: future, classes: ['2'] } }
    });
    expect(user.toJSON().verificationMissing).toEqual([]);
  });

  it('is left off for other account types', () => {
    const json = new User({ fullName: 'A Shipper', email: 'shipper@example.com', userType: 'shipper' }).toJSON();
    expect(json).not.toHaveProperty('verificationMissing');
  });

  afterAll(() => mongoose.disconnect());
});
