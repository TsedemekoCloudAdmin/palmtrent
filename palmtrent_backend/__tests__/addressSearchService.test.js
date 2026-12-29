const axios = require('axios');

jest.mock('axios');
jest.mock('../services/googleMapsService', () => ({
  searchLocations: jest.fn(),
  autocomplete: jest.fn(),
  getPlaceDetails: jest.fn(),
  reverseGeocode: jest.fn(),
  isPlusCode: (text) => /^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,}/i.test(String(text || '').trim())
}));

const googleMapsService = require('../services/googleMapsService');
const addressSearchService = require('../services/addressSearchService');

const nominatimHit = (overrides = {}) => ({
  lat: '-17.8399',
  lon: '31.1656',
  display_name: 'Mashingwe Street, Mabvuku, Harare, Zimbabwe',
  name: 'Mashingwe Street',
  type: 'residential',
  importance: 0.3,
  address: { road: 'Mashingwe Street', suburb: 'Mabvuku', city: 'Harare', country: 'Zimbabwe', country_code: 'zw' },
  ...overrides
});

const googleHit = (overrides = {}) => ({
  placeId: 'ChIJ-mashingwe',
  address: '19 Mashingwe St, New Mabvuku, Harare, Zimbabwe',
  placeName: '19 Mashingwe Street',
  coordinates: { latitude: -17.8401, longitude: 31.1660 },
  type: 'street_address',
  relevance: 1,
  context: { street: 'Mashingwe Street', streetNumber: '19', neighborhood: 'New Mabvuku', city: 'Harare', country: 'Zimbabwe', countryCode: 'ZW' },
  ...overrides
});

describe('addressSearchService.buildVariants', () => {
  it('relaxes a full Zimbabwean street address step by step', () => {
    const variants = addressSearchService.buildVariants('19 Mashingwe St,Mabvuku,Harare, Zimbabwe');

    // The country is passed to the providers as a code, so it is dropped from
    // the query string rather than searched for twice.
    expect(variants.map((v) => v.query)).toEqual([
      '19 Mashingwe Street, Mabvuku, Harare',
      'Mashingwe Street, Mabvuku, Harare',
      'Mabvuku, Harare'
    ]);
    expect(variants.every((v) => v.countryCode === 'zw')).toBe(true);
    expect(variants.map((v) => v.precision)).toEqual(['exact', 'street', 'area']);
  });

  it('leaves a bare place name alone', () => {
    expect(addressSearchService.buildVariants('Bulawayo')).toEqual([
      { query: 'Bulawayo', precision: 'exact', countryCode: null, houseNumber: null }
    ]);
  });

  it('ignores blank input', () => {
    expect(addressSearchService.buildVariants('   ')).toEqual([]);
  });
});

describe('addressSearchService.searchAddresses', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // The service caches by query, so vary the suburb between tests.
    googleMapsService.searchLocations.mockResolvedValue({ success: true, data: [] });
    googleMapsService.autocomplete.mockResolvedValue({ success: true, data: [] });
    axios.get.mockResolvedValue({ data: [] });
  });

  it('returns the Google street address with exact precision when Google maps it', async () => {
    googleMapsService.searchLocations.mockResolvedValue({ success: true, data: [googleHit()] });

    const results = await addressSearchService.searchAddresses('19 Mashingwe St, New Mabvuku, Harare, Zimbabwe');

    expect(results).toHaveLength(1);
    expect(results[0].address).toBe('19 Mashingwe St, New Mabvuku, Harare, Zimbabwe');
    expect(results[0].coordinates).toEqual({ latitude: -17.8401, longitude: 31.1660 });
    expect(results[0].precision).toBe('exact');
    expect(results[0].approximate).toBe(false);
    expect(results[0].source).toBe('google');
    // Google named the street, so the looser variants were never sent.
    expect(googleMapsService.searchLocations).toHaveBeenCalledTimes(1);
    expect(axios.get).not.toHaveBeenCalled();
    expect(googleMapsService.autocomplete).not.toHaveBeenCalled();
  });

  it('re-attaches the house number when only the street is mapped', async () => {
    axios.get.mockImplementation((url, config) => {
      // Only the house-number-free variant resolves.
      if (config.params.q === 'Mashingwe Street, Mabvuku, Harare') {
        return Promise.resolve({ data: [nominatimHit()] });
      }
      return Promise.resolve({ data: [] });
    });

    const results = await addressSearchService.searchAddresses('19 Mashingwe St, Mabvuku, Harare, Zimbabwe');

    expect(results).toHaveLength(1);
    expect(results[0].address).toBe('19 Mashingwe Street, Mabvuku, Harare, Zimbabwe');
    expect(results[0].coordinates).toEqual({ latitude: -17.8399, longitude: 31.1656 });
    expect(results[0].precision).toBe('street');
    expect(results[0].approximate).toBe(true);
  });

  it('keeps the typed street line when only the suburb exists on the map', async () => {
    // What a geocoder answers for an unmapped Mabvuku street: the suburb.
    googleMapsService.searchLocations.mockResolvedValue({
      success: true,
      data: [{
        placeId: 'ChIJ-mabvuku',
        address: 'Mabvuku, Harare, Zimbabwe',
        placeName: 'Mabvuku',
        coordinates: { latitude: -17.8347, longitude: 31.1877 },
        type: 'sublocality',
        relevance: 0.537,
        context: { neighborhood: 'Mabvuku', city: 'Harare', country: 'Zimbabwe', countryCode: 'ZW' }
      }]
    });
    axios.get.mockResolvedValue({ data: [] });

    const results = await addressSearchService.searchAddresses('21 Chidhau St, Mabvuku, Harare');

    // The shipper's own wording survives so the driver still has the street.
    expect(results[0].address).toBe('21 Chidhau Street, Mabvuku, Harare, Zimbabwe');
    expect(results[0].coordinates).toEqual({ latitude: -17.8347, longitude: 31.1877 });
    // ...but the coordinates are the suburb, and say so.
    expect(results[0].precision).toBe('area');
    expect(results[0].approximate).toBe(true);
  });

  it('does not call OpenStreetMap when Google is confident', async () => {
    googleMapsService.searchLocations.mockResolvedValue({
      success: true,
      data: [{
        placeId: 'ChIJ-kwekwe',
        address: 'Kwekwe, Zimbabwe',
        placeName: 'Kwekwe',
        coordinates: { latitude: -18.9281, longitude: 29.8147 },
        type: 'locality',
        relevance: 1,
        context: { city: 'Kwekwe', country: 'Zimbabwe', countryCode: 'ZW' }
      }]
    });

    const results = await addressSearchService.searchAddresses('Kwekwe');

    expect(axios.get).not.toHaveBeenCalled();
    expect(results[0].source).toBe('google');
    expect(results[0].approximate).toBe(false);
  });

  it('offers Places predictions without coordinates while the shipper is still typing', async () => {
    googleMapsService.autocomplete.mockResolvedValue({
      success: true,
      data: [{
        placeId: 'ChIJ-chizhanje',
        address: 'Chizhanje Road, Mabvuku, Harare, Zimbabwe',
        placeName: 'Chizhanje Road',
        secondaryText: 'Mabvuku, Harare, Zimbabwe',
        type: 'route',
        coordinates: null
      }]
    });

    const results = await addressSearchService.searchAddresses('Chizhanje Ro, Mabvuku, Harare');

    expect(results).toHaveLength(1);
    expect(results[0].address).toBe('Chizhanje Road, Mabvuku, Harare, Zimbabwe');
    expect(results[0].placeId).toBe('ChIJ-chizhanje');
    expect(results[0].coordinates).toBeNull();
    expect(results[0].source).toBe('google');
  });

  it('ranks the result that matches the most of the typed address first', async () => {
    googleMapsService.searchLocations.mockResolvedValue({
      success: true,
      data: [{
        placeId: 'ChIJ-harare',
        address: 'Harare, Zimbabwe',
        placeName: 'Harare',
        coordinates: { latitude: -17.8292, longitude: 31.0522 },
        type: 'locality',
        relevance: 0.6,
        context: { city: 'Harare', countryCode: 'ZW' }
      }]
    });
    axios.get.mockResolvedValue({
      data: [nominatimHit({ display_name: 'Chizhanje Road, Mabvuku, Harare, Zimbabwe', lat: '-17.8401', lon: '31.1700' })]
    });

    const results = await addressSearchService.searchAddresses('Chizhanje Road, Mabvuku, Harare');

    expect(results[0].address).toBe('Chizhanje Road, Mabvuku, Harare, Zimbabwe');
  });

  it('returns nothing rather than throwing when every provider fails', async () => {
    googleMapsService.searchLocations.mockRejectedValue(new Error('google down'));
    googleMapsService.autocomplete.mockRejectedValue(new Error('google down'));
    axios.get.mockRejectedValue(new Error('nominatim down'));

    await expect(addressSearchService.searchAddresses('Nowhere Street, Ruwa')).resolves.toEqual([]);
  });
});

describe('addressSearchService.resolveAddress', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    googleMapsService.searchLocations.mockResolvedValue({ success: true, data: [] });
    googleMapsService.autocomplete.mockResolvedValue({ success: true, data: [] });
    axios.get.mockResolvedValue({ data: [] });
  });

  it('fetches place details when the best match is a prediction', async () => {
    googleMapsService.autocomplete.mockResolvedValue({
      success: true,
      data: [{
        placeId: 'ChIJ-msasa',
        address: 'Msasa Industrial, Harare, Zimbabwe',
        placeName: 'Msasa Industrial',
        secondaryText: 'Harare, Zimbabwe',
        type: 'sublocality',
        coordinates: null
      }]
    });
    googleMapsService.getPlaceDetails.mockResolvedValue({
      placeId: 'ChIJ-msasa',
      address: 'Msasa Industrial, Harare, Zimbabwe',
      lat: -17.8531,
      lng: 31.1198,
      coordinates: { latitude: -17.8531, longitude: 31.1198 },
      context: { city: 'Harare', country: 'Zimbabwe', countryCode: 'ZW' }
    });

    const resolved = await addressSearchService.resolveAddress('Msasa Indus, Harare');

    expect(googleMapsService.getPlaceDetails).toHaveBeenCalledWith('ChIJ-msasa');
    expect(resolved.coordinates).toEqual({ latitude: -17.8531, longitude: 31.1198 });
    expect(resolved.context.countryCode).toBe('ZW');
  });
});

describe('addressSearchService.reverseLookup', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('prefers the provider that can name the street', async () => {
    googleMapsService.reverseGeocode.mockResolvedValue({
      success: true,
      data: { address: 'Harare, Zimbabwe', placeName: 'Harare', context: { city: 'Harare' }, hasStreet: false, isPlusCode: false }
    });
    axios.get.mockResolvedValue({ data: nominatimHit() });

    const result = await addressSearchService.reverseLookup(-17.8399, 31.1656);

    expect(result.source).toBe('nominatim');
    expect(result.address).toBe('Mashingwe Street, Mabvuku, Harare, Zimbabwe');
  });

  it('treats a plus code as no street and asks OpenStreetMap', async () => {
    googleMapsService.reverseGeocode.mockResolvedValue({
      success: true,
      data: { address: '5R9V+XX Harare, Zimbabwe', placeName: 'Harare', context: { city: 'Harare' }, hasStreet: false, isPlusCode: true }
    });
    axios.get.mockResolvedValue({ data: nominatimHit() });

    const result = await addressSearchService.reverseLookup(-17.8399, 31.1656);

    expect(result.source).toBe('nominatim');
  });

  it('keeps the Google street address without asking OpenStreetMap', async () => {
    googleMapsService.reverseGeocode.mockResolvedValue({
      success: true,
      data: {
        address: '19 Mashingwe St, New Mabvuku, Harare, Zimbabwe',
        placeName: '19 Mashingwe Street',
        context: { street: 'Mashingwe Street', streetNumber: '19', city: 'Harare', countryCode: 'ZW' },
        hasStreet: true,
        isPlusCode: false
      }
    });

    const result = await addressSearchService.reverseLookup(-17.8401, 31.1660);

    expect(axios.get).not.toHaveBeenCalled();
    expect(result.source).toBe('google');
    expect(result.address).toBe('19 Mashingwe St, New Mabvuku, Harare, Zimbabwe');
  });

  it('keeps the Google answer when OpenStreetMap has nothing', async () => {
    googleMapsService.reverseGeocode.mockResolvedValue({
      success: true,
      data: { address: 'Harare, Zimbabwe', placeName: 'Harare', context: { city: 'Harare' }, hasStreet: false, isPlusCode: false }
    });
    axios.get.mockResolvedValue({ data: {} });

    const result = await addressSearchService.reverseLookup(-17.8292, 31.0522);

    expect(result.source).toBe('google');
    expect(result.address).toBe('Harare, Zimbabwe');
  });
});
