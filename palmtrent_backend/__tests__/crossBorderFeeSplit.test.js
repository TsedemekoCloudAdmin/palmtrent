jest.mock('../services/monetizationService', () => ({
  calculateShipmentFees: jest.fn().mockResolvedValue({ rule: null })
}));
jest.mock('../models/PricingConfig', () => ({
  findOne: jest.fn(),
  create: jest.fn()
}));
jest.mock('../models/CrossBorderDestination', () => ({
  findOne: jest.fn()
}));

const PricingConfig = require('../models/PricingConfig');
const CrossBorderDestination = require('../models/CrossBorderDestination');
const monetizationService = require('../services/monetizationService');
const pricingService = require('../services/pricingService');

function pricingConfig(overrides = {}) {
  return {
    _id: 'config-1',
    baseRates: { '7ton': 1 },
    minimumTransportFee: 0,
    distanceMultipliers: { under50km: 1, over1000km: 1 },
    volumeDiscounts: { threeToFour: 0, fiveToNine: 0, tenPlus: 0 },
    urgency: {},
    fuelSurcharge: { enabled: false, rate: 0 },
    specialCargo: { fragile: 0, refrigerated: 0, hazmat: 0, oversized: 0 },
    peakSeason: { enabled: false },
    returnLoadDiscount: 0,
    insurance: { baseRate: 0.0045, minimumPremium: 15, crossBorderRate: 0.025 },
    platformFees: { digital: { rate: 0.12, description: 'Digital' } },
    crossBorder: { baseSurcharge: 70, documentationFee: 40, insurancePremium: 60, platformFeeIncrease: 0 },
    transportCommission: { enabled: false },
    ...overrides
  };
}

function crossBorderBooking(distance, extra = {}) {
  return {
    route: { distance },
    vehicleType: '7ton',
    paymentMethod: 'digital',
    isCrossBorder: true,
    crossBorder: { enabled: true, destinationCountry: 'ZA' },
    ...extra
  };
}

const sumOfParts = totals => totals.transporterTotal + totals.platformTotal + totals.insuranceTotal;

beforeEach(() => {
  jest.clearAllMocks();
  monetizationService.calculateShipmentFees.mockResolvedValue({ rule: null });
  PricingConfig.findOne.mockResolvedValue(pricingConfig());
});

test('matches the PDF example: transporter gets the transport fee, insurer the Yellow Card premium', async () => {
  CrossBorderDestination.findOne.mockResolvedValue({
    countryCode: 'ZA',
    pricing: { crossBorderSurcharge: 50, documentationHandling: 0, yellowCardInsurance: 80, customsClearanceFee: 0, transitPermitFee: 0 }
  });

  const result = await pricingService.calculatePricing(crossBorderBooking(800));

  // Base 800 + border 50 + insurance 80 + 12% platform fee (111.60) = 1041.60
  expect(result.breakdown.crossBorderFees).toEqual(expect.objectContaining({
    baseSurcharge: 50,
    insurancePremium: 80,
    total: 130,
    platformTotal: 50,
    source: 'destination',
    destinationCountry: 'ZA'
  }));
  expect(result.breakdown.transporterGrossEarnings).toBe(800);
  expect(result.totals.total).toBe(1042);
  expect(result.totals.transporterTotal).toBe(800);
  expect(result.totals.insuranceTotal).toBe(80);
  expect(result.totals.platformTotal).toBe(162);
  expect(sumOfParts(result.totals)).toBe(result.totals.total);
  expect(result.feeAllocation.transporter.amount).toBe(800);
  expect(result.feeAllocation.platform.amount).toBe(162);
  expect(result.feeAllocation.insurance.amount).toBe(80);
  expect(CrossBorderDestination.findOne).toHaveBeenCalledWith({ countryCode: 'ZA', isActive: true });
});

test('commission is charged on the transport fee only and border/documentation fees go to the platform', async () => {
  PricingConfig.findOne.mockResolvedValue(pricingConfig({
    transportCommission: { enabled: true, rate: 0.1, minimumCommission: 0 }
  }));
  CrossBorderDestination.findOne.mockResolvedValue({
    countryCode: 'BW',
    pricing: { crossBorderSurcharge: 50, documentationHandling: 30, yellowCardInsurance: 50, customsClearanceFee: 0, transitPermitFee: 0 }
  });

  const result = await pricingService.calculatePricing(crossBorderBooking(1000, {
    crossBorder: { enabled: true, destinationCountry: 'BW' }
  }));

  // Platform fee 12% of (1000 + 130) = 135.60; commission 10% of 1000 = 100
  expect(result.breakdown.transporterCommission).toBe(100);
  expect(result.totals.transporterTotal).toBe(900);
  expect(result.totals.insuranceTotal).toBe(50);
  expect(result.totals.total).toBe(1266);
  expect(result.totals.platformTotal).toBe(316); // 135.60 + 100 + 50 + 30, rounded
  expect(sumOfParts(result.totals)).toBe(result.totals.total);
  expect(result.feeAllocation.platform.breakdown.crossBorderFees).toBe(80);
});

test('customs clearance and transit permit fees are platform revenue, not transporter earnings', async () => {
  CrossBorderDestination.findOne.mockResolvedValue({
    countryCode: 'MZ',
    pricing: { crossBorderSurcharge: 55, documentationHandling: 35, yellowCardInsurance: 50, customsClearanceFee: 10, transitPermitFee: 5 }
  });

  const result = await pricingService.calculatePricing(crossBorderBooking(500, {
    crossBorder: { enabled: true, destinationCountry: 'MZ' }
  }));

  expect(result.breakdown.crossBorderFees.total).toBe(155);
  expect(result.breakdown.crossBorderFees.platformTotal).toBe(105);
  expect(result.totals.transporterTotal).toBe(500);
  expect(result.totals.insuranceTotal).toBe(50);
  expect(sumOfParts(result.totals)).toBe(result.totals.total);
});

test('falls back to the global PricingConfig fees when no active destination is named', async () => {
  CrossBorderDestination.findOne.mockResolvedValue(null);

  const result = await pricingService.calculatePricing(crossBorderBooking(400, {
    crossBorder: { enabled: true, destinationCountry: 'XX' }
  }));

  expect(result.breakdown.crossBorderFees).toEqual(expect.objectContaining({
    baseSurcharge: 70,
    documentationFee: 40,
    insurancePremium: 60,
    total: 170,
    platformTotal: 110,
    source: 'config'
  }));
  expect(result.totals.transporterTotal).toBe(400);
  expect(result.totals.insuranceTotal).toBe(60);
  expect(sumOfParts(result.totals)).toBe(result.totals.total);
});

test('passes only the transport fee to a matched monetization commission rule', async () => {
  CrossBorderDestination.findOne.mockResolvedValue({
    countryCode: 'ZA',
    pricing: { crossBorderSurcharge: 50, documentationHandling: 30, yellowCardInsurance: 50 }
  });

  await pricingService.calculatePricing(crossBorderBooking(800));

  // Second call prices the transporter commission
  expect(monetizationService.calculateShipmentFees).toHaveBeenLastCalledWith(800, 800, expect.any(Object));
});

test('domestic bookings carry no cross-border fees and keep the existing split', async () => {
  const result = await pricingService.calculatePricing({ route: { distance: 300 }, vehicleType: '7ton', paymentMethod: 'digital' });

  expect(CrossBorderDestination.findOne).not.toHaveBeenCalled();
  expect(result.breakdown.crossBorderFees.total).toBe(0);
  expect(result.totals.transporterTotal).toBe(300);
  expect(result.totals.platformTotal).toBe(36);
  expect(result.totals.total).toBe(336);
});
