/**
 * Google Maps Platform Service
 *
 * Provides location services through Google Maps Platform:
 * - Geocoding (address to coordinates)            Geocoding API
 * - Reverse geocoding (coordinates to address)    Geocoding API
 * - Location search / autocomplete                 Geocoding + Places Autocomplete
 * - Place details (coordinates for a place id)     Places Details API
 * - Route calculation with distance and duration   Directions API
 * - Distance matrix                                 Distance Matrix API
 * - Multi-stop route optimisation                   Directions API (optimize:true)
 *
 * Google was chosen over Mapbox because Mapbox's address layer barely covers
 * Zimbabwe; Google resolves street addresses in Harare's high-density suburbs.
 *
 * Development and test environments can use estimate-based fallbacks when
 * Google Maps is not configured. Production fails closed unless explicitly
 * allowed via ALLOW_LOCATION_FALLBACK_IN_PRODUCTION.
 */

const axios = require('axios');
const { getIntegrationConfig } = require('./integrationSettingsService');

const GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const DIRECTIONS_URL = 'https://maps.googleapis.com/maps/api/directions/json';
const DISTANCE_MATRIX_URL = 'https://maps.googleapis.com/maps/api/distancematrix/json';
const AUTOCOMPLETE_URL = 'https://maps.googleapis.com/maps/api/place/autocomplete/json';
const PLACE_DETAILS_URL = 'https://maps.googleapis.com/maps/api/place/details/json';

const REQUEST_TIMEOUT_MS = 10000;

// Zimbabwe first, then the countries PalmTrent routes through.
const DEFAULT_COUNTRIES = ['ZW', 'ZA', 'BW', 'ZM', 'MZ', 'NA'];
// Places Autocomplete accepts at most five countries in its component filter.
const AUTOCOMPLETE_MAX_COUNTRIES = 5;
const REGION_BIAS = 'zw';

let activeApiKey = null;

const isProduction = () => process.env.NODE_ENV === 'production';
const allowLocationFallback = () => !isProduction() ||
  process.env.ALLOW_LOCATION_FALLBACK_IN_PRODUCTION === 'true';

const unavailableResult = (serviceName) => ({
  success: false,
  message: `${serviceName} requires Google Maps configuration in production`
});

const fallbackOrUnavailable = (serviceName, fallbackFactory) => {
  if (allowLocationFallback()) {
    return fallbackFactory();
  }
  return unavailableResult(serviceName);
};

const isPlaceholderKey = (key) => {
  const value = String(key || '').trim().toLowerCase();
  return !value || value.startsWith('your_') || value.startsWith('your-') || value.includes('replace');
};

/**
 * Resolve the API key from Admin > Settings > Integration Keys, falling back
 * to GOOGLE_MAPS_API_KEY. Returns null when no usable key is configured.
 */
const getApiKey = async () => {
  let configured = null;
  try {
    const config = await getIntegrationConfig('googleMaps');
    configured = config.apiKey;
  } catch (error) {
    console.error('Could not read Google Maps integration settings:', error.message);
  }
  const key = configured || process.env.GOOGLE_MAPS_API_KEY;
  if (isPlaceholderKey(key)) {
    if (activeApiKey !== null) {
      console.warn('GOOGLE_MAPS_API_KEY not set or using placeholder. Google Maps services are not configured.');
    }
    activeApiKey = null;
    return null;
  }
  if (key !== activeApiKey) {
    activeApiKey = key;
    console.log('Google Maps services initialized successfully.');
  }
  return key;
};

const isInitialized = () => activeApiKey !== null;

// ============ HTTP ============

/**
 * Call a Google Maps web service. Resolves to the JSON body when the status is
 * OK or ZERO_RESULTS; throws for quota / key / request errors so callers can
 * treat those as provider failures rather than "no results".
 */
const callGoogle = async (url, params, key) => {
  const response = await axios.get(url, {
    params: { ...params, key },
    timeout: REQUEST_TIMEOUT_MS
  });

  const body = response.data || {};
  if (body.status === 'OK' || body.status === 'ZERO_RESULTS' || body.status === 'NOT_FOUND') {
    return body;
  }

  const error = new Error(`Google Maps ${body.status || 'error'}: ${body.error_message || 'request failed'}`);
  error.status = body.status;
  throw error;
};

const countryList = (countries) =>
  (Array.isArray(countries) && countries.length ? countries : DEFAULT_COUNTRIES)
    .map((code) => String(code).toUpperCase());

const componentsFilter = (countries, max = Infinity) =>
  countryList(countries)
    .slice(0, max)
    .map((code) => `country:${code}`)
    .join('|');

// ============ Parsing ============

const COMPONENT_TYPE_MAP = {
  street_number: 'streetNumber',
  route: 'street',
  neighborhood: 'neighborhood',
  sublocality: 'neighborhood',
  sublocality_level_1: 'neighborhood',
  locality: 'city',
  postal_town: 'city',
  administrative_area_level_2: 'district',
  administrative_area_level_1: 'region',
  country: 'country',
  postal_code: 'postcode'
};

/**
 * Flatten Google's address_components into the structured context object the
 * rest of the platform expects ({ city, region, country, countryCode, ... }).
 */
const parseContext = (components) => {
  if (!Array.isArray(components)) return {};

  const parsed = {};
  components.forEach((component) => {
    const types = component.types || [];
    types.forEach((type) => {
      const field = COMPONENT_TYPE_MAP[type];
      if (!field || parsed[field]) return;
      parsed[field] = component.long_name;
      if (type === 'country') parsed.countryCode = String(component.short_name || '').toUpperCase();
    });
  });

  // Mapbox-era callers read `locality` when no city is present.
  if (!parsed.city && parsed.neighborhood) parsed.locality = parsed.neighborhood;

  return parsed;
};

// Google returns a plus code ("5R9V+XX Harare") when nothing is mapped at a
// point. That is not an address a driver can use.
const PLUS_CODE_PATTERN = /^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,}/i;
const isPlusCode = (text) => PLUS_CODE_PATTERN.test(String(text || '').trim());

const LOCATION_TYPE_RELEVANCE = {
  ROOFTOP: 1,
  RANGE_INTERPOLATED: 0.9,
  GEOMETRIC_CENTER: 0.7,
  APPROXIMATE: 0.5
};

/** The short, human label for a geocoding result. */
const placeNameFor = (result, context) => {
  const street = [context.streetNumber, context.street].filter(Boolean).join(' ');
  if (street) return street;
  const formatted = String(result.formatted_address || '');
  if (!isPlusCode(formatted)) return formatted.split(',')[0].trim();
  return context.neighborhood || context.city || context.region || formatted;
};

const parseGeocodeResult = (result) => {
  const location = result.geometry?.location;
  if (!location || !Number.isFinite(location.lat) || !Number.isFinite(location.lng)) return null;

  const context = parseContext(result.address_components);
  const locationType = result.geometry?.location_type;

  return {
    id: result.place_id,
    placeId: result.place_id,
    address: result.formatted_address,
    placeName: placeNameFor(result, context),
    coordinates: { latitude: location.lat, longitude: location.lng },
    context,
    type: result.types?.[0] || 'location',
    types: result.types || [],
    partialMatch: Boolean(result.partial_match),
    relevance: (LOCATION_TYPE_RELEVANCE[locationType] || 0.5) * (result.partial_match ? 0.8 : 1)
  };
};

/**
 * Keep only results inside the requested countries. Geocoding cannot filter on
 * more than one country per request, so the filter is applied afterwards.
 */
const inCountries = (parsed, countries) => {
  const allowed = countryList(countries);
  const code = parsed.context?.countryCode;
  return !code || allowed.includes(code);
};

const stripHtml = (html) => String(html || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

/** Decode a Google encoded polyline into GeoJSON [lng, lat] pairs. */
const decodePolyline = (encoded) => {
  const coordinates = [];
  if (!encoded) return coordinates;

  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);

    result = 0;
    shift = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);

    coordinates.push([lng / 1e5, lat / 1e5]);
  }

  return coordinates;
};

const formatDuration = (seconds) => {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes} mins`;
};

const distanceObject = (meters) => ({
  meters,
  kilometers: (meters / 1000).toFixed(2),
  miles: (meters / 1609.34).toFixed(2)
});

const durationObject = (seconds) => ({
  seconds,
  minutes: Math.round(seconds / 60),
  hours: (seconds / 3600).toFixed(2),
  formatted: formatDuration(seconds)
});

const latLngParam = (point) => `${Number(point.latitude ?? point.lat)},${Number(point.longitude ?? point.lng)}`;

// ============ Geocoding ============

/**
 * Geocode an address to coordinates
 * @param {string} address - The address to geocode
 * @param {object} options - { countries, limit }
 * @returns {Promise<object>} - Geocoded location with coordinates
 */
const geocode = async (address, options = {}) => {
  const key = await getApiKey();
  if (!key) {
    return fallbackOrUnavailable('Geocoding', () => getFallbackGeocode(address));
  }

  try {
    const countries = countryList(options.countries);
    const params = { address, region: REGION_BIAS, language: 'en' };
    // A single-country request can be filtered server side; a multi-country
    // one is filtered locally below.
    if (countries.length === 1) params.components = componentsFilter(countries);

    const body = await callGoogle(GEOCODE_URL, params, key);
    const results = (body.results || [])
      .map(parseGeocodeResult)
      .filter((parsed) => parsed && inCountries(parsed, countries))
      .slice(0, options.limit || 5);

    if (results.length > 0) {
      const [best] = results;
      return {
        success: true,
        data: {
          coordinates: best.coordinates,
          address: best.address,
          placeName: best.placeName,
          placeId: best.placeId,
          context: best.context,
          relevance: best.relevance,
          allResults: results.map((result) => ({
            coordinates: result.coordinates,
            address: result.address,
            placeName: result.placeName,
            placeId: result.placeId,
            relevance: result.relevance
          }))
        }
      };
    }

    return {
      success: false,
      message: 'No results found for the given address'
    };
  } catch (error) {
    console.error('Geocoding error:', error.message);
    return {
      success: false,
      message: 'Geocoding failed',
      error: error.message
    };
  }
};

/**
 * Reverse geocode coordinates to an address
 * @param {number} latitude - Latitude
 * @param {number} longitude - Longitude
 * @returns {Promise<object>} - Address information
 */
const reverseGeocode = async (latitude, longitude) => {
  const key = await getApiKey();
  if (!key) {
    return fallbackOrUnavailable('Reverse geocoding', () => getFallbackReverseGeocode(latitude, longitude));
  }

  try {
    const body = await callGoogle(GEOCODE_URL, {
      latlng: `${latitude},${longitude}`,
      language: 'en'
    }, key);

    const results = (body.results || []).map(parseGeocodeResult).filter(Boolean);
    if (!results.length) {
      return {
        success: false,
        message: 'No address found for the given coordinates'
      };
    }

    // Google lists the most specific match first. Skip plus-code-only entries
    // when a real address follows them.
    const best = results.find((result) => !isPlusCode(result.address)) || results[0];

    return {
      success: true,
      data: {
        address: best.address,
        placeName: best.placeName,
        placeId: best.placeId,
        coordinates: best.coordinates,
        context: best.context,
        hasStreet: Boolean(best.context.street),
        isPlusCode: isPlusCode(best.address)
      }
    };
  } catch (error) {
    console.error('Reverse geocoding error:', error.message);
    return {
      success: false,
      message: 'Reverse geocoding failed',
      error: error.message
    };
  }
};

/**
 * Search for locations by free text. Backed by the Geocoding API so every
 * result carries coordinates (Places Autocomplete does not).
 * @param {string} query - Search query
 * @param {object} options - { countries, limit, proximity }
 * @returns {Promise<object>} - Search results
 */
const searchLocations = async (query, options = {}) => {
  const key = await getApiKey();
  if (!key) {
    return fallbackOrUnavailable('Location search', () => getFallbackSearch(query));
  }

  try {
    const countries = countryList(options.countries);
    const params = { address: query, region: REGION_BIAS, language: 'en' };
    if (countries.length === 1) params.components = componentsFilter(countries);
    if (options.proximity?.latitude && options.proximity?.longitude) {
      // Bias towards the caller's position with a small viewport around it.
      const { latitude, longitude } = options.proximity;
      params.bounds = `${latitude - 0.25},${longitude - 0.25}|${latitude + 0.25},${longitude + 0.25}`;
    }

    const body = await callGoogle(GEOCODE_URL, params, key);
    const results = (body.results || [])
      .map(parseGeocodeResult)
      .filter((parsed) => parsed && inCountries(parsed, countries))
      .slice(0, options.limit || 10);

    return {
      success: true,
      data: results.map((result) => ({
        id: result.placeId,
        placeId: result.placeId,
        address: result.address,
        placeName: result.placeName,
        coordinates: result.coordinates,
        type: result.type,
        context: result.context,
        relevance: result.relevance,
        partialMatch: result.partialMatch
      }))
    };
  } catch (error) {
    console.error('Location search error:', error.message);
    return {
      success: false,
      message: 'Location search failed',
      error: error.message
    };
  }
};

/**
 * Places Autocomplete predictions for a partially typed address. Predictions
 * carry a placeId but no coordinates; resolve them with getPlaceDetails().
 * @param {string} input
 * @param {object} options - { countries, limit, proximity }
 */
const autocomplete = async (input, options = {}) => {
  const key = await getApiKey();
  if (!key) {
    return fallbackOrUnavailable('Location autocomplete', () => ({ success: true, data: [] }));
  }

  try {
    const params = {
      input,
      types: 'geocode',
      components: componentsFilter(options.countries, AUTOCOMPLETE_MAX_COUNTRIES),
      language: 'en'
    };
    if (options.proximity?.latitude && options.proximity?.longitude) {
      params.location = latLngParam(options.proximity);
      params.radius = options.radiusMeters || 50000;
    }
    if (options.sessionToken) params.sessiontoken = options.sessionToken;

    const body = await callGoogle(AUTOCOMPLETE_URL, params, key);

    return {
      success: true,
      data: (body.predictions || [])
        .slice(0, options.limit || 8)
        .map((prediction) => ({
          id: prediction.place_id,
          placeId: prediction.place_id,
          address: prediction.description,
          placeName: prediction.structured_formatting?.main_text || prediction.description,
          secondaryText: prediction.structured_formatting?.secondary_text || '',
          type: prediction.types?.[0] || 'location',
          coordinates: null
        }))
    };
  } catch (error) {
    console.error('Autocomplete error:', error.message);
    return {
      success: false,
      message: 'Location autocomplete failed',
      error: error.message
    };
  }
};

/**
 * Coordinates and formatted address for a Google place id.
 * @param {string} placeId
 * @returns {Promise<object|null>}
 */
const getPlaceDetails = async (placeId, options = {}) => {
  const key = await getApiKey();
  if (!key || !placeId) return null;

  try {
    const params = {
      place_id: placeId,
      fields: 'geometry,formatted_address,name,address_components,place_id',
      language: 'en'
    };
    if (options.sessionToken) params.sessiontoken = options.sessionToken;

    const body = await callGoogle(PLACE_DETAILS_URL, params, key);
    const result = body.result;
    const location = result?.geometry?.location;
    if (!location) return null;

    const context = parseContext(result.address_components);
    return {
      placeId: result.place_id || placeId,
      address: result.formatted_address,
      name: result.name,
      placeName: result.name || placeNameFor(result, context),
      lat: location.lat,
      lng: location.lng,
      coordinates: { latitude: location.lat, longitude: location.lng },
      context
    };
  } catch (error) {
    console.error('Place details error:', error.message);
    return null;
  }
};

// ============ Routing ============

const parseLeg = (leg) => ({
  distance: leg.distance?.value ?? 0,
  duration: leg.duration?.value ?? 0,
  durationInTraffic: leg.duration_in_traffic?.value,
  summary: [leg.start_address, leg.end_address].filter(Boolean).join(' → '),
  startAddress: leg.start_address,
  endAddress: leg.end_address,
  steps: (leg.steps || []).map((step) => ({
    instruction: stripHtml(step.html_instructions),
    distance: step.distance?.value ?? 0,
    duration: step.duration?.value ?? 0,
    maneuver: step.maneuver,
    name: stripHtml(step.html_instructions).split(' onto ').pop()
  }))
});

const parseRoute = (route) => {
  const legs = route.legs || [];
  const distance = legs.reduce((sum, leg) => sum + (leg.distance?.value || 0), 0);
  const duration = legs.reduce((sum, leg) => sum + (leg.duration?.value || 0), 0);
  const trafficDuration = legs.length && legs.every((leg) => leg.duration_in_traffic)
    ? legs.reduce((sum, leg) => sum + leg.duration_in_traffic.value, 0)
    : duration;

  return {
    distance,
    duration,
    trafficDuration,
    summary: route.summary,
    geometry: {
      type: 'LineString',
      coordinates: decodePolyline(route.overview_polyline?.points)
    },
    legs: legs.map(parseLeg),
    waypointOrder: route.waypoint_order || []
  };
};

/**
 * Calculate route between two or more points
 * @param {object} origin - Origin coordinates { latitude, longitude }
 * @param {object} destination - Destination coordinates { latitude, longitude }
 * @param {array} waypoints - Optional waypoints
 * @param {object} options - Route options
 * @returns {Promise<object>} - Route information with distance and duration
 */
const calculateRoute = async (origin, destination, waypoints = [], options = {}) => {
  const key = await getApiKey();
  if (!key) {
    return fallbackOrUnavailable('Route calculation', () => getFallbackRoute(origin, destination));
  }

  try {
    const params = {
      origin: latLngParam(origin),
      destination: latLngParam(destination),
      mode: 'driving',
      units: 'metric',
      region: REGION_BIAS,
      language: 'en',
      alternatives: options.alternatives ? 'true' : 'false'
    };
    if (waypoints.length) {
      params.waypoints = waypoints.map(latLngParam).join('|');
    }
    if (options.profile !== 'driving') {
      // Live traffic estimate — only returned when a departure time is given.
      params.departure_time = 'now';
    }

    const body = await callGoogle(DIRECTIONS_URL, params, key);

    if (body.routes && body.routes.length > 0) {
      const [route, ...alternatives] = body.routes.map(parseRoute);

      return {
        success: true,
        data: {
          distance: distanceObject(route.distance),
          duration: durationObject(route.duration),
          geometry: route.geometry,
          legs: route.legs.map((leg) => ({
            distance: leg.distance,
            duration: leg.duration,
            summary: leg.summary,
            steps: options.steps === false ? undefined : leg.steps
          })),
          trafficDuration: route.trafficDuration,
          alternatives: alternatives.map((alt) => ({
            distance: alt.distance,
            duration: alt.duration
          })),
          isFallback: false
        }
      };
    }

    return {
      success: false,
      message: 'No route found between the given points'
    };
  } catch (error) {
    console.error('Route calculation error:', error.message);
    return {
      success: false,
      message: 'Route calculation failed',
      error: error.message
    };
  }
};

/**
 * Calculate route from addresses (geocodes first, then calculates route)
 * @param {string} originAddress - Origin address
 * @param {string} destinationAddress - Destination address
 * @param {array} waypointAddresses - Optional waypoint addresses
 * @returns {Promise<object>} - Complete route information
 */
const calculateRouteFromAddresses = async (originAddress, destinationAddress, waypointAddresses = []) => {
  try {
    const originResult = await geocode(originAddress);
    if (!originResult.success) {
      return { success: false, message: `Could not find origin address: ${originAddress}` };
    }

    const destinationResult = await geocode(destinationAddress);
    if (!destinationResult.success) {
      return { success: false, message: `Could not find destination address: ${destinationAddress}` };
    }

    const waypoints = [];
    for (const address of waypointAddresses) {
      const wpResult = await geocode(address);
      if (wpResult.success) {
        waypoints.push({
          latitude: wpResult.data.coordinates.latitude,
          longitude: wpResult.data.coordinates.longitude,
          address: wpResult.data.address
        });
      }
    }

    const routeResult = await calculateRoute(
      originResult.data.coordinates,
      destinationResult.data.coordinates,
      waypoints
    );

    if (!routeResult.success) {
      return routeResult;
    }

    return {
      success: true,
      data: {
        origin: {
          address: originResult.data.address,
          coordinates: originResult.data.coordinates
        },
        destination: {
          address: destinationResult.data.address,
          coordinates: destinationResult.data.coordinates
        },
        waypoints,
        route: routeResult.data
      }
    };
  } catch (error) {
    console.error('Route from addresses error:', error.message);
    return {
      success: false,
      message: 'Failed to calculate route from addresses',
      error: error.message
    };
  }
};

/**
 * Distance matrix between multiple points (single Distance Matrix API call).
 * @param {array} origins - Array of origin coordinates
 * @param {array} destinations - Array of destination coordinates
 * @returns {Promise<object>} - Distance matrix
 */
const getDistanceMatrix = async (origins, destinations) => {
  const key = await getApiKey();
  if (!key) {
    return fallbackOrUnavailable('Distance matrix calculation', () => getFallbackDistanceMatrix(origins, destinations));
  }

  try {
    const body = await callGoogle(DISTANCE_MATRIX_URL, {
      origins: origins.map(latLngParam).join('|'),
      destinations: destinations.map(latLngParam).join('|'),
      mode: 'driving',
      units: 'metric',
      region: REGION_BIAS,
      language: 'en'
    }, key);

    const matrix = (body.rows || []).map((row) =>
      (row.elements || []).map((element) => {
        if (element.status !== 'OK') return null;
        return {
          distance: distanceObject(element.distance.value),
          duration: durationObject(element.duration.value)
        };
      })
    );

    return {
      success: true,
      data: {
        matrix,
        origins,
        destinations
      }
    };
  } catch (error) {
    console.error('Distance matrix error:', error.message);
    return {
      success: false,
      message: 'Distance matrix calculation failed',
      error: error.message
    };
  }
};

/**
 * Optimize the visiting order of multiple stops.
 * @param {object} origin - Starting point
 * @param {array} stops - Array of stops to visit
 * @param {object} options - { roundtrip | returnToStart }
 * @returns {Promise<object>} - Optimized route
 */
const optimizeRoute = async (origin, stops, options = {}) => {
  const key = await getApiKey();
  if (!key) {
    return { success: false, message: 'Optimization service not available' };
  }

  if (!Array.isArray(stops) || stops.length === 0) {
    return { success: false, message: 'At least one stop is required' };
  }

  try {
    const roundTrip = Boolean(options.roundtrip || options.returnToStart);
    // Google needs a fixed destination: the origin for a round trip, otherwise
    // the final stop. Every other stop is reordered by the API.
    const destination = roundTrip ? origin : stops[stops.length - 1];
    const reorderable = roundTrip ? stops : stops.slice(0, -1);

    const params = {
      origin: latLngParam(origin),
      destination: latLngParam(destination),
      mode: 'driving',
      units: 'metric',
      region: REGION_BIAS,
      language: 'en'
    };
    if (reorderable.length) {
      params.waypoints = `optimize:true|${reorderable.map(latLngParam).join('|')}`;
    }

    const body = await callGoogle(DIRECTIONS_URL, params, key);

    if (body.routes && body.routes.length > 0) {
      const route = parseRoute(body.routes[0]);
      const order = route.waypointOrder.length
        ? route.waypointOrder
        : reorderable.map((_, index) => index);

      const optimizedOrder = [
        { originalIndex: -1, name: 'origin', location: [origin.longitude, origin.latitude] },
        ...order.map((index) => ({
          originalIndex: index,
          name: `stop-${index + 1}`,
          location: [reorderable[index].longitude, reorderable[index].latitude]
        })),
        ...(roundTrip
          ? []
          : [{
              originalIndex: stops.length - 1,
              name: `stop-${stops.length}`,
              location: [destination.longitude, destination.latitude]
            }])
      ];

      return {
        success: true,
        data: {
          optimizedOrder,
          distance: {
            meters: route.distance,
            kilometers: (route.distance / 1000).toFixed(2)
          },
          duration: {
            seconds: route.duration,
            formatted: formatDuration(route.duration)
          },
          geometry: route.geometry,
          legs: route.legs
        }
      };
    }

    return {
      success: false,
      message: 'Could not optimize route'
    };
  } catch (error) {
    console.error('Route optimization error:', error.message);
    return {
      success: false,
      message: 'Route optimization failed',
      error: error.message
    };
  }
};

// ============ Fallback Functions (when Google Maps is not configured) ============

const getFallbackGeocode = (address) => {
  // Zimbabwe major cities fallback coordinates
  const cities = {
    'harare': { lat: -17.8292, lng: 31.0522 },
    'bulawayo': { lat: -20.1325, lng: 28.5804 },
    'mutare': { lat: -18.9707, lng: 32.6709 },
    'gweru': { lat: -19.4500, lng: 29.8167 },
    'kwekwe': { lat: -18.9281, lng: 29.8147 },
    'kadoma': { lat: -18.3333, lng: 29.9167 },
    'masvingo': { lat: -20.0744, lng: 30.8328 },
    'chinhoyi': { lat: -17.3667, lng: 30.2000 },
    'victoria falls': { lat: -17.9243, lng: 25.8572 },
    'beitbridge': { lat: -22.2167, lng: 30.0000 }
  };

  const lowerAddress = String(address || '').toLowerCase();
  for (const [city, coords] of Object.entries(cities)) {
    if (lowerAddress.includes(city)) {
      return {
        success: true,
        data: {
          coordinates: { latitude: coords.lat, longitude: coords.lng },
          address,
          placeName: city.charAt(0).toUpperCase() + city.slice(1),
          isFallback: true
        }
      };
    }
  }

  // Default to Harare center
  return {
    success: true,
    data: {
      coordinates: { latitude: -17.8292, longitude: 31.0522 },
      address,
      placeName: address,
      isFallback: true
    }
  };
};

const getFallbackReverseGeocode = (latitude, longitude) => ({
  success: true,
  data: {
    address: `${latitude.toFixed(4)}, ${longitude.toFixed(4)}`,
    coordinates: { latitude, longitude },
    isFallback: true
  }
});

const getFallbackRoute = (origin, destination) => {
  // Straight-line distance using the Haversine formula
  const R = 6371; // Earth's radius in km
  const dLat = (destination.latitude - origin.latitude) * Math.PI / 180;
  const dLon = (destination.longitude - origin.longitude) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(origin.latitude * Math.PI / 180) * Math.cos(destination.latitude * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const straightLineDistance = R * c;

  // Estimate road distance (typically 1.3-1.5x straight line)
  const roadDistance = straightLineDistance * 1.4;
  // Estimate duration based on average speed of 60 km/h
  const durationSeconds = (roadDistance / 60) * 3600;

  return {
    success: true,
    data: {
      distance: {
        meters: Math.round(roadDistance * 1000),
        kilometers: roadDistance.toFixed(2),
        miles: (roadDistance * 0.621371).toFixed(2)
      },
      duration: {
        seconds: Math.round(durationSeconds),
        minutes: Math.round(durationSeconds / 60),
        hours: (durationSeconds / 3600).toFixed(2),
        formatted: formatDuration(durationSeconds)
      },
      isFallback: true,
      isEstimate: true,
      estimateNote: 'Distance and duration are estimates. Configure Google Maps for accurate routing.'
    }
  };
};

const getFallbackSearch = (query) => {
  const cities = [
    { name: 'Harare', lat: -17.8292, lng: 31.0522, type: 'city' },
    { name: 'Bulawayo', lat: -20.1325, lng: 28.5804, type: 'city' },
    { name: 'Mutare', lat: -18.9707, lng: 32.6709, type: 'city' },
    { name: 'Gweru', lat: -19.4500, lng: 29.8167, type: 'city' },
    { name: 'Kwekwe', lat: -18.9281, lng: 29.8147, type: 'city' },
    { name: 'Kadoma', lat: -18.3333, lng: 29.9167, type: 'city' },
    { name: 'Masvingo', lat: -20.0744, lng: 30.8328, type: 'city' },
    { name: 'Chinhoyi', lat: -17.3667, lng: 30.2000, type: 'city' },
    { name: 'Victoria Falls', lat: -17.9243, lng: 25.8572, type: 'city' },
    { name: 'Beitbridge', lat: -22.2167, lng: 30.0000, type: 'city' },
    { name: 'Johannesburg, South Africa', lat: -26.2041, lng: 28.0473, type: 'city' },
    { name: 'Pretoria, South Africa', lat: -25.7461, lng: 28.1881, type: 'city' },
    { name: 'Durban, South Africa', lat: -29.8587, lng: 31.0218, type: 'city' },
    { name: 'Lusaka, Zambia', lat: -15.3875, lng: 28.3228, type: 'city' },
    { name: 'Gaborone, Botswana', lat: -24.6282, lng: 25.9231, type: 'city' },
    { name: 'Maputo, Mozambique', lat: -25.9692, lng: 32.5732, type: 'city' }
  ];

  const lowerQuery = String(query || '').toLowerCase();
  const results = cities
    .filter((city) => city.name.toLowerCase().includes(lowerQuery))
    .map((city) => ({
      address: city.name,
      placeName: city.name,
      coordinates: { latitude: city.lat, longitude: city.lng },
      type: city.type
    }));

  return {
    success: true,
    data: results.slice(0, 10).map((result) => ({ ...result, isFallback: true }))
  };
};

const getFallbackDistanceMatrix = (origins, destinations) => {
  const matrix = origins.map((origin) =>
    destinations.map((destination) => {
      const result = getFallbackRoute(origin, destination);
      return result.success ? result.data : null;
    })
  );

  return {
    success: true,
    data: { matrix, isEstimate: true, isFallback: true }
  };
};

module.exports = {
  geocode,
  reverseGeocode,
  searchLocations,
  autocomplete,
  getPlaceDetails,
  calculateRoute,
  calculateRouteFromAddresses,
  getDistanceMatrix,
  optimizeRoute,
  getApiKey,
  isInitialized,
  // Exported for tests.
  decodePolyline,
  parseContext,
  isPlusCode
};
