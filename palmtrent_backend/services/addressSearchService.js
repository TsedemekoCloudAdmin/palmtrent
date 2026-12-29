/**
 * Address Search Service
 *
 * Resolves the free-text pickup/delivery addresses shippers type into real
 * coordinates.
 *
 * Google Maps is the primary provider: it maps the streets of Zimbabwe's
 * high-density suburbs, so "19 Mashingwe St, Mabvuku, Harare, Zimbabwe" comes
 * back as a real point. OpenStreetMap (queried through Nominatim) is consulted
 * as a second opinion whenever Google cannot name the street that was typed,
 * and the two result sets are merged and ranked.
 *
 * When the exact query finds nothing the query is progressively relaxed —
 * street abbreviations are expanded, the country suffix is dropped, then the
 * house number, then the street itself — and the house number is re-attached to
 * whichever street matched, so the shipper still sees the address they typed
 * even when only the street could be located.
 *
 * For partially typed input (autocomplete while typing) Google Places
 * predictions are added. Those carry a placeId but no coordinates; the client
 * resolves the coordinates through /routes/place/:placeId once one is picked.
 */

const axios = require('axios');
const googleMapsService = require('./googleMapsService');

// Countries PalmTrent operates in / routes through.
const SEARCH_COUNTRY_CODES = ['zw', 'za', 'bw', 'zm', 'mz', 'na'];

const COUNTRY_ALIASES = {
  zimbabwe: 'zw',
  zim: 'zw',
  zw: 'zw',
  'south africa': 'za',
  rsa: 'za',
  za: 'za',
  botswana: 'bw',
  bw: 'bw',
  zambia: 'zm',
  zm: 'zm',
  mozambique: 'mz',
  mz: 'mz',
  namibia: 'na',
  na: 'na',
  malawi: 'mw',
  mw: 'mw'
};

// Abbreviations people actually type into the booking form.
const STREET_SUFFIXES = {
  st: 'Street',
  str: 'Street',
  rd: 'Road',
  ave: 'Avenue',
  av: 'Avenue',
  dr: 'Drive',
  drv: 'Drive',
  cres: 'Crescent',
  cr: 'Crescent',
  cl: 'Close',
  ln: 'Lane',
  hwy: 'Highway',
  blvd: 'Boulevard',
  ext: 'Extension'
};

// Results scoring more than this below the best one are noise (a same-sounding
// place in another province) rather than a genuine alternative.
const SCORE_SPREAD = 0.35;

// Nominatim's usage policy allows at most 1 request/second from an application.
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const NOMINATIM_REVERSE_URL = 'https://nominatim.openstreetmap.org/reverse';
const NOMINATIM_MIN_INTERVAL_MS = 1100;
const NOMINATIM_TIMEOUT_MS = 6000;

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;

const cache = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const cached = async (provider, query, loader) => {
  const key = `${provider}:${query.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return hit.data;
  }

  const data = await loader();

  // null means the provider failed (quota, denied key, timeout): answer with
  // nothing now, but do not remember it as 'no such address' for ten minutes
  if (data === null || data === undefined) return [];

  if (cache.size >= CACHE_MAX_ENTRIES) {
    // Map preserves insertion order, so the first key is the oldest entry.
    cache.delete(cache.keys().next().value);
  }
  cache.set(key, { at: Date.now(), data });
  return data;
};

// ============ Query normalisation ============

/**
 * Expand street abbreviations inside one comma-separated part of an address.
 * The first token is left alone so a suburb literally called "St Marys" or a
 * house number is never rewritten.
 */
const normalizePart = (part) => {
  const tokens = part.split(/\s+/).filter(Boolean);

  return tokens
    .map((token, index) => {
      if (index === 0) return token;
      const bare = token.replace(/\.$/, '').toLowerCase();
      const expanded = STREET_SUFFIXES[bare];
      return expanded || token;
    })
    .join(' ');
};

const splitParts = (raw) =>
  String(raw)
    .split(',')
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map(normalizePart);

/**
 * Build progressively looser versions of the typed address, most specific
 * first. Each variant records the house number it dropped (if any) so the
 * caller can put it back on the matched street.
 */
const buildVariants = (raw) => {
  const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];

  const parts = splitParts(cleaned);
  if (!parts.length) return [];

  // Strip a trailing country name — Google and Nominatim are already scoped by
  // country code, and an extra "Zimbabwe" on the end hurts more than it helps.
  const lastPart = parts[parts.length - 1].toLowerCase();
  const countryCode = COUNTRY_ALIASES[lastPart] || null;
  const core = countryCode && parts.length > 1 ? parts.slice(0, -1) : parts;

  const houseMatch = core[0] ? core[0].match(/^(\d+[a-zA-Z]?)\s+(.+)$/) : null;
  const houseNumber = houseMatch ? houseMatch[1] : null;

  const variants = [];
  const add = (partsList, precision) => {
    const query = partsList.filter(Boolean).join(', ');
    if (!query) return;
    if (variants.some((variant) => variant.query.toLowerCase() === query.toLowerCase())) return;
    variants.push({ query, precision, countryCode, houseNumber });
  };

  // When the country was recognised it is passed to the providers as a country
  // code, so repeating it inside the query string only costs a round trip.
  if (!countryCode) add(parts, 'exact');
  add(core, 'exact');
  if (houseMatch) {
    // "19 Mashingwe Street, Mabvuku, Harare" -> "Mashingwe Street, Mabvuku, Harare"
    add([houseMatch[2], ...core.slice(1)], 'street');
  }
  if (core.length > 1) {
    // Some streets in Zimbabwe's high-density suburbs are on no map at all, so
    // the suburb is sometimes the most precise thing that can be located.
    add(core.slice(1), 'area');
  }

  return variants;
};

/**
 * Break the typed address into the pieces used for matching and ranking: the
 * street line, the town it is in, and the country if one was named.
 */
const buildQueryProfile = (rawQuery) => {
  const parts = splitParts(String(rawQuery || '').replace(/\s+/g, ' ').trim());
  if (!parts.length) return null;

  const lastPart = parts[parts.length - 1].toLowerCase();
  const countryCode = COUNTRY_ALIASES[lastPart] || null;
  const core = countryCode && parts.length > 1 ? parts.slice(0, -1) : parts;

  const text = core[0];
  if (!text) return null;

  const houseMatch = text.match(/^(\d+[a-zA-Z]?)\s+(.+)$/);
  const streetText = houseMatch ? houseMatch[2] : text;

  return {
    text,
    countryCode,
    houseNumber: houseMatch ? houseMatch[1] : null,
    tokens: scoreTokens(rawQuery),
    streetTokens: scoreTokens(streetText),
    // The last part before the country — "Harare" in "… , Mabvuku, Harare".
    cityTokens: scoreTokens(core[core.length - 1])
  };
};

const countriesFor = (countryCode) =>
  (countryCode ? [countryCode] : SEARCH_COUNTRY_CODES).map((code) => code.toUpperCase());

// ============ Providers ============

const toNumber = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const hasCoordinates = (result) => result.lat !== null && result.lng !== null;

const searchWithGoogle = async (query, countryCode) => {
  try {
    const result = await googleMapsService.searchLocations(query, {
      countries: countriesFor(countryCode),
      limit: 8
    });

    if (!result || !result.success || !Array.isArray(result.data)) return null;

    return result.data
      .map((feature) => {
        const lat = toNumber(feature.coordinates?.latitude);
        const lng = toNumber(feature.coordinates?.longitude);
        if (lat === null || lng === null) return null;

        return {
          address: feature.address || feature.placeName || query,
          placeName: feature.placeName || '',
          placeId: feature.placeId || null,
          city: feature.context?.city || feature.context?.locality || feature.context?.neighborhood || '',
          region: feature.context?.region || '',
          country: feature.context?.country || '',
          countryCode: feature.context?.countryCode || '',
          lat,
          lng,
          type: feature.type || 'location',
          relevance: toNumber(feature.relevance) ?? 0.5,
          // getFallbackSearch() marks its hard-coded city list this way; those
          // are city centres, not the address that was asked for.
          source: feature.isFallback ? 'estimated' : 'google',
          approximate: Boolean(feature.isFallback)
        };
      })
      .filter(Boolean);
  } catch (error) {
    console.error('Google address search error:', error.message);
    return null;
  }
};

/**
 * Places Autocomplete predictions for what has been typed so far. They have no
 * coordinates yet — the client fetches those once the shipper picks one.
 */
const autocompleteWithGoogle = async (query, countryCode) => {
  try {
    const result = await googleMapsService.autocomplete(query, {
      countries: countriesFor(countryCode),
      limit: 6
    });

    if (!result || !result.success || !Array.isArray(result.data)) return null;

    return result.data
      .filter((prediction) => prediction.placeId && prediction.address)
      .map((prediction) => ({
        address: prediction.address,
        placeName: prediction.placeName || '',
        placeId: prediction.placeId,
        city: prediction.secondaryText ? prediction.secondaryText.split(',')[0].trim() : '',
        region: '',
        country: '',
        countryCode: '',
        lat: null,
        lng: null,
        type: prediction.type || 'location',
        relevance: 0.6,
        source: 'google',
        approximate: false
      }));
  } catch (error) {
    console.error('Google autocomplete error:', error.message);
    return null;
  }
};

let nominatimQueue = Promise.resolve();
let lastNominatimAt = 0;

/** Serialise Nominatim calls to at most one per NOMINATIM_MIN_INTERVAL_MS. */
const scheduleNominatim = (task) => {
  const run = nominatimQueue.then(async () => {
    const waitFor = NOMINATIM_MIN_INTERVAL_MS - (Date.now() - lastNominatimAt);
    if (waitFor > 0) await sleep(waitFor);
    lastNominatimAt = Date.now();
    return task();
  });

  // Keep the chain alive even if this task rejects.
  nominatimQueue = run.then(() => undefined, () => undefined);
  return run;
};

const nominatimUserAgent = () =>
  process.env.NOMINATIM_USER_AGENT ||
  `PalmTrent-Transport/1.0 (${process.env.NOMINATIM_CONTACT_EMAIL || 'support@palmtrent.com'})`;

const searchWithNominatim = async (query, countryCode) =>
  scheduleNominatim(async () => {
    try {
      const response = await axios.get(NOMINATIM_URL, {
        params: {
          q: query,
          format: 'jsonv2',
          addressdetails: 1,
          limit: 8,
          countrycodes: (countryCode ? [countryCode] : SEARCH_COUNTRY_CODES).join(',')
        },
        headers: { 'User-Agent': nominatimUserAgent() },
        timeout: NOMINATIM_TIMEOUT_MS
      });

      if (!Array.isArray(response.data)) return [];

      return response.data
        .map((result) => {
          const lat = toNumber(result.lat);
          const lng = toNumber(result.lon);
          if (lat === null || lng === null) return null;

          const details = result.address || {};
          return {
            address: result.display_name,
            placeName: result.name || String(result.display_name).split(',')[0],
            placeId: null,
            city: details.city || details.town || details.village || details.municipality || '',
            region: details.state || '',
            country: details.country || '',
            countryCode: (details.country_code || '').toUpperCase(),
            lat,
            lng,
            type: result.type || 'location',
            // Nominatim's importance is 0..1 but skews low; treat it as a mild
            // signal rather than a Google-style relevance score.
            relevance: Math.min(1, (toNumber(result.importance) ?? 0.2) + 0.5),
            source: 'nominatim',
            approximate: false
          };
        })
        .filter(Boolean);
    } catch (error) {
      console.error('Nominatim address search error:', error.message);
      return null;
    }
  });

// ============ Merging and ranking ============

const normalizeAddressKey = (address) =>
  String(address || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const coordKey = (result) =>
  hasCoordinates(result) ? `${result.lat.toFixed(4)},${result.lng.toFixed(4)}` : null;

const IGNORED_SCORE_TOKENS = new Set([
  ...Object.keys(COUNTRY_ALIASES),
  ...Object.values(STREET_SUFFIXES).map((suffix) => suffix.toLowerCase()),
  ...Object.keys(STREET_SUFFIXES)
]);

const scoreTokens = (raw) =>
  String(raw || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !IGNORED_SCORE_TOKENS.has(token));

const scoreResult = (result, profile) => {
  const haystack = normalizeAddressKey(result.address);
  const tokens = profile?.tokens || [];
  const matched = tokens.filter((token) => haystack.includes(token)).length;

  let score = tokens.length ? matched / tokens.length : 0.5;
  score += (result.relevance || 0) * 0.2;

  if (result.precision === 'exact') score += 0.15;
  else if (result.precision === 'street') score += 0.05;
  else if (result.precision === 'area') score -= 0.05;

  if (result.approximate) score -= 0.1;
  if (result.source === 'estimated') score -= 0.4;
  // A prediction still needs a second request to be placed on the map.
  if (!hasCoordinates(result)) score -= 0.05;

  // A street with the right name in the wrong town is worse than useless — the
  // region is full of streets named after the same people.
  if (profile?.cityTokens.length && !profile.cityTokens.every((token) => haystack.includes(token))) {
    score -= 0.5;
  }

  const resultCountry = (result.countryCode || '').toLowerCase();
  if (resultCountry) {
    if (profile?.countryCode) {
      if (resultCountry !== profile.countryCode) score -= 0.5;
    } else if (resultCountry !== 'zw') {
      // No country was named, and this is a Zimbabwean operator.
      score -= 0.4;
    }
  }

  return score;
};

/**
 * Does this result name both the street and the town the shipper typed? A hit
 * on the street alone is not enough — "Samora Machel Street, Durban" must not
 * count as having found "Samora Machel Avenue, Harare".
 */
const matchesTypedAddress = (result, profile) => {
  if (!profile || !profile.streetTokens.length) return true;
  const haystack = normalizeAddressKey(result.address);
  return [...profile.streetTokens, ...profile.cityTokens].every((token) =>
    haystack.includes(token)
  );
};

/**
 * Reconcile a provider's answer with what the shipper actually typed.
 *
 * When a street is on no map, "19 Mashingwe Street, Mabvuku, Harare" comes
 * back as plain "Mabvuku, Harare". Dropping the shipper's text would leave the
 * driver with a suburb and nothing else, so it is kept and the result is
 * marked as coarser than it reads:
 *
 *   exact  - the provider matched the street (and number, if one was given)
 *   street - the street matched, the house number is not mapped
 *   area   - only the suburb/city matched; the street line is the shipper's own
 */
const alignToTypedAddress = (result, lead) => {
  if (!lead || !lead.text) return { ...result, precision: 'exact' };

  const haystack = normalizeAddressKey(result.address);
  const streetMatched =
    lead.streetTokens.length > 0 && lead.streetTokens.every((token) => haystack.includes(token));

  if (!streetMatched) {
    return {
      ...result,
      address: `${lead.text}, ${result.address}`,
      approximate: true,
      precision: 'area'
    };
  }

  const numberMatched =
    !lead.houseNumber || new RegExp(`(^|\\s)${lead.houseNumber}(\\s|$)`).test(haystack);

  if (!numberMatched) {
    return {
      ...result,
      address: `${lead.houseNumber} ${result.address}`,
      approximate: true,
      precision: 'street'
    };
  }

  return { ...result, precision: 'exact' };
};

/**
 * Search for addresses across every configured provider, relaxing the query
 * until something is found.
 *
 * @param {string} rawQuery - Address as typed by the user
 * @param {object} options  - { limit }
 * @returns {Promise<Array>} Ranked, de-duplicated matches
 */
const searchAddresses = async (rawQuery, options = {}) => {
  const limit = options.limit || 8;
  const variants = buildVariants(rawQuery);
  if (!variants.length) return [];

  const collected = [];
  const seenCoords = new Set();
  const seenAddresses = new Set();

  const collect = (results, variant) => {
    for (const result of results) {
      const byCoord = coordKey(result);
      const byAddress = normalizeAddressKey(result.address);
      if ((byCoord && seenCoords.has(byCoord)) || seenAddresses.has(byAddress)) continue;

      if (byCoord) seenCoords.add(byCoord);
      seenAddresses.add(byAddress);
      collected.push({ ...result, precision: variant.precision });
    }
  };

  const profile = buildQueryProfile(rawQuery);
  const found = () => collected.some((result) => matchesTypedAddress(result, profile));

  // Google Geocoding is billed per request, so the variants are tried most
  // specific first and the search stops as soon as one names the typed street.
  for (const variant of variants) {
    const results = await cached('google', variant.query, () =>
      searchWithGoogle(variant.query, variant.countryCode)
    );
    collect(results, variant);
    if (found()) break;
  }

  // Nothing Google geocoded names the street that was typed. Ask Places for
  // predictions of what is being typed (the shipper may still be mid-word) and
  // OpenStreetMap for streets Google has not mapped. Nominatim calls are
  // throttled to one per second, so they are fired together and the area-level
  // variant is skipped — Google already covers suburbs and cities well.
  if (!found()) {
    const [lead] = variants;
    const osmVariants = variants.filter((variant) => variant.precision !== 'area');

    const [predictions, ...osmRounds] = await Promise.all([
      cached('google-autocomplete', lead.query, () =>
        autocompleteWithGoogle(lead.query, lead.countryCode)
      ),
      ...osmVariants.map((variant) =>
        cached('nominatim', variant.query, () =>
          searchWithNominatim(variant.query, variant.countryCode)
        )
      )
    ]);

    osmRounds.forEach((results, index) => collect(results, osmVariants[index]));
    collect(predictions, lead);
  }

  // Rank on what the providers actually returned, then restore the shipper's
  // own wording — otherwise every result would score alike once the typed
  // street line is pasted back on.
  const ranked = collected
    .map((result) => ({ result, score: scoreResult(result, profile) }))
    .sort((a, b) => b.score - a.score);

  if (!ranked.length) return [];

  const floor = ranked[0].score - SCORE_SPREAD;
  return ranked
    .filter((entry, index) => index === 0 || entry.score >= floor)
    .slice(0, limit)
    .map(({ result }) => {
      const aligned = alignToTypedAddress(result, profile);
      return {
        ...aligned,
        coordinates: hasCoordinates(aligned)
          ? { latitude: aligned.lat, longitude: aligned.lng }
          : null
      };
    });
};

/**
 * Resolve a single address to its best match with coordinates.
 *
 * @param {string} rawQuery
 * @returns {Promise<object|null>}
 */
const resolveAddress = async (rawQuery) => {
  const results = await searchAddresses(rawQuery, { limit: 5 });
  if (!results.length) return null;

  let best = results[0];

  // The top match may be an autocomplete prediction; place it on the map.
  if (!hasCoordinates(best) && best.placeId) {
    const details = await googleMapsService.getPlaceDetails(best.placeId);
    if (details) {
      best = {
        ...best,
        lat: details.lat,
        lng: details.lng,
        coordinates: details.coordinates,
        city: best.city || details.context?.city || '',
        region: best.region || details.context?.region || '',
        country: best.country || details.context?.country || '',
        countryCode: best.countryCode || details.context?.countryCode || ''
      };
    }
  }

  if (!hasCoordinates(best)) {
    best = results.find(hasCoordinates) || null;
  }
  if (!best) return null;

  return {
    address: best.address,
    placeName: best.placeName,
    placeId: best.placeId || null,
    coordinates: { latitude: best.lat, longitude: best.lng },
    context: {
      city: best.city,
      region: best.region,
      country: best.country,
      countryCode: best.countryCode
    },
    approximate: Boolean(best.approximate),
    source: best.source,
    allResults: results.map((result) => ({
      address: result.address,
      placeName: result.placeName,
      placeId: result.placeId || null,
      coordinates: result.coordinates,
      approximate: Boolean(result.approximate),
      source: result.source
    }))
  };
};

// ============ Reverse lookup ============

/** How specific an address string is, used to pick the better of two answers. */
const detailLevel = (address) =>
  String(address || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean).length;

const reverseWithNominatim = async (latitude, longitude) =>
  scheduleNominatim(async () => {
    try {
      const response = await axios.get(NOMINATIM_REVERSE_URL, {
        params: {
          lat: latitude,
          lon: longitude,
          format: 'jsonv2',
          addressdetails: 1,
          zoom: 18
        },
        headers: { 'User-Agent': nominatimUserAgent() },
        timeout: NOMINATIM_TIMEOUT_MS
      });

      const result = response.data;
      if (!result || !result.display_name) return null;

      const details = result.address || {};
      const houseAndRoad = [details.house_number, details.road].filter(Boolean).join(' ');

      return {
        address: result.display_name,
        placeName: houseAndRoad || result.name || details.suburb || '',
        city: details.city || details.town || details.village || details.municipality || '',
        region: details.state || '',
        country: details.country || '',
        countryCode: (details.country_code || '').toUpperCase(),
        hasStreet: Boolean(details.road),
        source: 'nominatim'
      };
    } catch (error) {
      console.error('Nominatim reverse lookup error:', error.message);
      return null;
    }
  });

/**
 * Turn coordinates into the most specific address available.
 *
 * Google answers with a street address where it has one, and with a plus code
 * or just "Harare, Zimbabwe" where it does not — useless as a pickup address —
 * so OpenStreetMap is consulted whenever the Google answer has no street in it.
 *
 * @param {number} latitude
 * @param {number} longitude
 * @returns {Promise<object|null>}
 */
const reverseLookup = async (latitude, longitude) => {
  let best = null;

  try {
    const result = await googleMapsService.reverseGeocode(latitude, longitude);
    if (result?.success && result.data?.address && !result.data.isFallback) {
      const data = result.data;
      const plusCode = typeof data.isPlusCode === 'boolean'
        ? data.isPlusCode
        : googleMapsService.isPlusCode(data.address);
      best = {
        address: data.address,
        placeName: data.placeName || '',
        placeId: data.placeId || null,
        city: data.context?.city || data.context?.locality || '',
        region: data.context?.region || '',
        country: data.context?.country || '',
        countryCode: data.context?.countryCode || '',
        hasStreet: !plusCode && (
          typeof data.hasStreet === 'boolean'
            ? data.hasStreet
            : Boolean(data.context?.street) || /^\d/.test(data.address)
        ),
        source: 'google'
      };
    }
  } catch (error) {
    console.error('Google reverse lookup error:', error.message);
  }

  if (best?.hasStreet && detailLevel(best.address) >= 3) return best;

  const osm = await reverseWithNominatim(latitude, longitude);
  if (!osm) return best;
  if (!best) return osm;

  // Prefer whichever answer actually names a street, then whichever is richer.
  if (osm.hasStreet && !best.hasStreet) return osm;
  if (best.hasStreet && !osm.hasStreet) return best;
  return detailLevel(osm.address) > detailLevel(best.address) ? osm : best;
};

module.exports = {
  searchAddresses,
  resolveAddress,
  reverseLookup,
  // Exported for tests.
  buildVariants
};
