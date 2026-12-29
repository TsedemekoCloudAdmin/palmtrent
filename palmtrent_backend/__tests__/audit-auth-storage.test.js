jest.setTimeout(30000);

jest.mock('../models/IntegrationSetting', () => {
  const Model = jest.fn(function IntegrationSetting(data) {
    Object.assign(this, data);
    this.save = jest.fn().mockResolvedValue(this);
  });
  Model.findOne = jest.fn();
  return Model;
});

const IntegrationSetting = require('../models/IntegrationSetting');
const storageService = require('../services/storageService');
const { updateIntegrationSetting } = require('../services/integrationSettingsService');

describe('upload filenames', () => {
  test('take the extension from the checked MIME type, not the client filename', () => {
    const name = storageService.generateFilename('invoice.html', 'user-1-', 'image/png');
    expect(name).toMatch(/^user-1-\d+-[0-9a-f]{16}\.png$/);
  });

  test('drop extensions that are not an allowed upload type', () => {
    expect(storageService.generateFilename('evil.svg', 'u-')).toMatch(/^u-\d+-[0-9a-f]{16}$/);
    expect(storageService.generateFilename('POD-1.pdf', 'pod-document-')).toMatch(/\.pdf$/);
  });
});

describe('integration settings', () => {
  const ORIGINAL_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  test('only fields the provider defines are stored', async () => {
    const doc = {
      provider: 'googleMaps',
      settings: {},
      encryptedSecrets: {},
      save: jest.fn().mockResolvedValue()
    };
    IntegrationSetting.findOne.mockResolvedValue(doc);

    await updateIntegrationSetting('googleMaps', {
      enabled: true,
      settings: { apiKey: 'maps-key-123', 'evil.key': 'x', $where: 'x', extra: 'y' }
    }, 'admin-1');

    expect(Object.keys(doc.settings)).toEqual([]);
    expect(Object.keys(doc.encryptedSecrets)).toEqual(['apiKey']);
    expect(doc.encryptedSecrets.apiKey).toMatch(/^v1:/);
  });
});
