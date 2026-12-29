jest.mock('../services/monetizationService', () => ({
  calculateShipmentFees: jest.fn().mockResolvedValue({ rule: null })
}));

const pricingService = require('../services/pricingService');
const monetizationService = require('../services/monetizationService');

const config = {
  platformFees: {
    digital: { rate: 0.12, description: 'Digital' },
    corporateNet30: { rate: 0.12, surcharge: 0.03, description: 'Net 30' },
    corporateNet60: { rate: 0.12, surcharge: 0.04, description: 'Net 60' },
    corporateNet90: { rate: 0.12, surcharge: 0.05, description: 'Net 90' }
  },
  crossBorder: { platformFeeIncrease: 0.02 }
};

beforeEach(() => {
  monetizationService.calculateShipmentFees.mockResolvedValue({ rule: null });
});

test.each([
  ['net_7', 0.15],
  ['net_30', 0.15],
  ['net_60', 0.16],
  ['net_90', 0.17],
  ['immediate', 0.12]
])('corporate invoice on %s terms charges %s', async (paymentTerms, expectedRate) => {
  const result = await pricingService.calculatePlatformFee(1000, 'corporate', false, config, { paymentTerms });

  expect(result.rate).toBeCloseTo(expectedRate);
  expect(result.platformFee).toBeCloseTo(1000 * expectedRate);
});

test('explicit net payment methods still map to their tier', async () => {
  const result = await pricingService.calculatePlatformFee(1000, 'net60', false, config, {});

  expect(result.rate).toBeCloseTo(0.16);
});

test('credit surcharge is added on top of a matched commission rule', async () => {
  monetizationService.calculateShipmentFees.mockResolvedValue({
    rule: { name: 'Corporate contract' },
    platformFeeRate: 0.10
  });

  const result = await pricingService.calculatePlatformFee(1000, 'corporate', false, config, { paymentTerms: 'net_60' });

  expect(result.rate).toBeCloseTo(0.14);
});

test('immediate digital payment is unaffected', async () => {
  const result = await pricingService.calculatePlatformFee(1000, 'ecocash', false, config, {});

  expect(result.rate).toBeCloseTo(0.12);
});
