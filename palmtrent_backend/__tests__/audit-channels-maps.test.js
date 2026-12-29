jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../services/integrationSettingsService', () => ({
  getIntegrationConfig: jest.fn().mockResolvedValue({ apiKey: 'test-key' })
}));

const axios = require('axios');
const googleMapsService = require('../services/googleMapsService');
const addressSearchService = require('../services/addressSearchService');
const routesController = require('../controllers/routesController');

const HARARE = { latitude: -17.8292, longitude: 31.0522 };
const BULAWAYO = { latitude: -20.1539, longitude: 28.5833 };

const denied = () => Object.assign(new Error('Request failed with status code 403'), {
  response: { status: 403, data: { error: { status: 'PERMISSION_DENIED', message: 'Routes API has not been used in project 123 before or it is disabled.' } } }
});

const legacyDirections = {
  status: 'OK',
  routes: [{
    summary: 'A5',
    overview_polyline: { points: '' },
    legs: [{ distance: { value: 439000 }, duration: { value: 18000 }, steps: [] }]
  }]
};

function response() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

const originalEnv = process.env.NODE_ENV;

beforeEach(() => {
  jest.clearAllMocks();
  googleMapsService.resetApiAvailability();
  process.env.NODE_ENV = originalEnv;
});

afterAll(() => {
  process.env.NODE_ENV = originalEnv;
});

describe('routes via the Routes API', () => {
  test('computeRoutes is called with the key and field mask headers and parsed', async () => {
    axios.post.mockResolvedValue({
      data: {
        routes: [{
          distanceMeters: 439512,
          duration: '19000s',
          staticDuration: '18000s',
          polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' },
          legs: [{
            distanceMeters: 439512,
            duration: '19000s',
            staticDuration: '18000s',
            steps: [{ distanceMeters: 100, staticDuration: '20s', navigationInstruction: { maneuver: 'TURN_LEFT', instructions: 'Turn left onto Samora Machel Ave' } }]
          }]
        }]
      }
    });

    const result = await googleMapsService.calculateRoute(HARARE, BULAWAYO);

    const [url, body, config] = axios.post.mock.calls[0];
    expect(url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
    expect(body.origin).toEqual({ location: { latLng: HARARE } });
    expect(body.travelMode).toBe('DRIVE');
    expect(config.headers['X-Goog-Api-Key']).toBe('test-key');
    expect(config.headers['X-Goog-FieldMask']).toContain('routes.distanceMeters');
    expect(axios.get).not.toHaveBeenCalled();

    expect(result.success).toBe(true);
    expect(result.data.distance.kilometers).toBe('439.51');
    expect(result.data.duration.seconds).toBe(18000);
    expect(result.data.trafficDuration).toBe(19000);
    expect(result.data.geometry.coordinates.length).toBe(2);
    expect(result.data.legs[0].steps[0]).toMatchObject({ maneuver: 'turn-left', name: 'Samora Machel Ave' });
    expect(result.data.isFallback).toBe(false);
  });

  test('a project without the Routes API falls back to the legacy Directions API, then stops asking', async () => {
    axios.post.mockRejectedValue(denied());
    axios.get.mockResolvedValue({ data: legacyDirections });

    const first = await googleMapsService.calculateRoute(HARARE, BULAWAYO);
    expect(first.success).toBe(true);
    expect(first.data.distance.meters).toBe(439000);
    expect(axios.get.mock.calls[0][0]).toBe('https://maps.googleapis.com/maps/api/directions/json');

    await googleMapsService.calculateRoute(HARARE, BULAWAYO);
    expect(axios.post).toHaveBeenCalledTimes(1);
  });

  test('with neither API enabled, development gets an estimate rather than an error', async () => {
    axios.post.mockRejectedValue(denied());
    axios.get.mockResolvedValue({ data: { status: 'REQUEST_DENIED', error_message: 'This API project is not authorized to use this API.' } });

    const result = await googleMapsService.calculateRoute(HARARE, BULAWAYO);
    expect(result.success).toBe(true);
    expect(result.data.isFallback).toBe(true);
  });

  test('production reports the failure instead of guessing', async () => {
    process.env.NODE_ENV = 'production';
    axios.post.mockRejectedValue(denied());
    axios.get.mockResolvedValue({ data: { status: 'OVER_QUERY_LIMIT' } });

    const result = await googleMapsService.calculateRoute(HARARE, BULAWAYO);
    expect(result.success).toBe(false);
  });

  test('computeRouteMatrix fills the matrix and leaves unroutable pairs empty', async () => {
    axios.post.mockResolvedValue({
      data: [
        { originIndex: 0, destinationIndex: 0, distanceMeters: 439000, duration: '18000s', condition: 'ROUTE_EXISTS' },
        { originIndex: 0, destinationIndex: 1, condition: 'ROUTE_NOT_FOUND' }
      ]
    });

    const result = await googleMapsService.getDistanceMatrix([HARARE], [BULAWAYO, { address: 'Nowhere' }]);
    expect(axios.post.mock.calls[0][0]).toBe('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix');
    expect(axios.post.mock.calls[0][1].destinations[1]).toEqual({ waypoint: { address: 'Nowhere' } });
    expect(result.data.matrix[0][0].distance.meters).toBe(439000);
    expect(result.data.matrix[0][0].duration.seconds).toBe(18000);
    expect(result.data.matrix[0][1]).toBeNull();
  });
});

describe('places via the Places API (New)', () => {
  test('autocomplete predictions', async () => {
    axios.post.mockResolvedValue({
      data: {
        suggestions: [{
          placePrediction: {
            placeId: 'ChIJ-1',
            text: { text: '19 Mashingwe St, Harare, Zimbabwe' },
            structuredFormat: { mainText: { text: '19 Mashingwe St' }, secondaryText: { text: 'Harare, Zimbabwe' } },
            types: ['street_address']
          }
        }]
      }
    });

    const result = await googleMapsService.autocomplete('19 Mashingwe', { countries: ['ZW'] });
    const [url, body, config] = axios.post.mock.calls[0];
    expect(url).toBe('https://places.googleapis.com/v1/places:autocomplete');
    expect(body.includedRegionCodes).toEqual(['zw']);
    expect(config.headers['X-Goog-FieldMask']).toContain('suggestions.placePrediction.placeId');
    expect(result.data[0]).toMatchObject({ placeId: 'ChIJ-1', placeName: '19 Mashingwe St', secondaryText: 'Harare, Zimbabwe', coordinates: null });
  });

  test('autocomplete falls back to the legacy API when Places (New) is not enabled', async () => {
    axios.post.mockRejectedValue(denied());
    axios.get.mockResolvedValue({ data: { status: 'OK', predictions: [{ place_id: 'ChIJ-2', description: 'Mabvuku, Harare' }] } });

    const result = await googleMapsService.autocomplete('Mabvuku');
    expect(axios.get.mock.calls[0][0]).toBe('https://maps.googleapis.com/maps/api/place/autocomplete/json');
    expect(result.data[0].placeId).toBe('ChIJ-2');
  });

  test('place details', async () => {
    axios.get.mockResolvedValue({
      data: {
        id: 'ChIJ-1',
        formattedAddress: '19 Mashingwe St, Harare, Zimbabwe',
        displayName: { text: '19 Mashingwe St' },
        location: { latitude: -17.84, longitude: 31.166 },
        addressComponents: [
          { longText: 'Harare', shortText: 'Harare', types: ['locality'] },
          { longText: 'Zimbabwe', shortText: 'ZW', types: ['country'] }
        ]
      }
    });

    const details = await googleMapsService.getPlaceDetails('ChIJ-1');
    expect(axios.get.mock.calls[0][0]).toBe('https://places.googleapis.com/v1/places/ChIJ-1');
    expect(axios.get.mock.calls[0][1].headers['X-Goog-FieldMask']).toContain('location');
    expect(details).toMatchObject({ lat: -17.84, lng: 31.166, context: { city: 'Harare', countryCode: 'ZW' } });
  });
});

describe('address search resilience', () => {
  test('a quota failure is not cached as "no such address"', async () => {
    axios.post.mockRejectedValue(denied());
    axios.get.mockImplementation(async (url) => {
      if (url.includes('geocode')) return { data: { status: 'OVER_QUERY_LIMIT' } };
      if (url.includes('autocomplete')) return { data: { status: 'OVER_QUERY_LIMIT' } };
      return { data: [] }; // OpenStreetMap: nothing either
    });

    await expect(addressSearchService.searchAddresses('Mutare')).resolves.toEqual([]);
    const geocodeCalls = () => axios.get.mock.calls.filter(([url]) => url.includes('geocode')).length;
    const before = geocodeCalls();

    await addressSearchService.searchAddresses('Mutare');
    expect(geocodeCalls()).toBeGreaterThan(before);
  }, 15000);
});

describe('routes controller', () => {
  test('rejects coordinates that are not numbers', async () => {
    const res = response();
    await routesController.reverseGeocode({ query: { lat: 'abc', lng: '31' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('an oversized distance matrix is refused before Google is billed', async () => {
    const points = Array.from({ length: 20 }, () => HARARE);
    const res = response();
    await routesController.getDistanceMatrix({ body: { origins: points, destinations: points } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(axios.post).not.toHaveBeenCalled();
  });
});
