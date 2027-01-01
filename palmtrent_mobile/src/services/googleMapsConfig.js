// Google Maps setup for the mobile app — rendered through react-native-webview
// using the Google Maps JavaScript API. This avoids a native map SDK (which
// needs a native build) and works in any Expo build.
//
// Only ONE key is required: a Google Maps Platform key with the "Maps
// JavaScript API" enabled, set in app.json under expo.extra.googleMapsApiKey.
// Because the map HTML is loaded from a string, the WebView sends
// expo.extra.googleMapsReferrer as its origin — restrict the key to that
// HTTP referrer (or leave the key unrestricted by referrer and restrict it to
// the Maps JavaScript API instead).
//
// The address search, geocoding and routing calls go through the backend
// (see locationService.js) using the server-side key; this file only deals
// with drawing maps on screen.
import Constants from 'expo-constants';

const extra = Constants.expoConfig?.extra || {};

const isPlaceholder = (value) => {
  const text = String(value || '').trim().toUpperCase();
  return !text || text.includes('PLACEHOLDER') || text.includes('REPLACE') || text.startsWith('YOUR_');
};

// app.json's extra.googleMapsApiKey wins; while it is still the placeholder an
// EXPO_PUBLIC_GOOGLE_MAPS_API_KEY build env var (e.g. set in eas.json or as an
// EAS environment variable) is used instead, so the key need not be committed.
const apiKey = isPlaceholder(extra.googleMapsApiKey)
  ? (process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY || extra.googleMapsApiKey)
  : extra.googleMapsApiKey;

// Origin the WebView reports as the page URL. Used as the HTTP referrer for
// the Maps JavaScript API so the browser key can be restricted to it.
export const MAPS_WEBVIEW_BASE_URL = extra.googleMapsReferrer || 'https://maps.palmtrent.app/';

export const getGoogleMapsApiKey = () => apiKey;

export const isMapsConfigured = () => !isPlaceholder(apiKey);

// Kept for backwards compatibility with callers that used a global init.
// The WebView map needs no global initialization, so this is a no-op that just
// reports whether a usable key is present.
export const initMaps = () => isMapsConfigured();

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);

// Convert a { latitude, longitude } coord into a { lat, lng } pair, or null.
const toLatLng = (coord) => {
  if (!coord) return null;
  const lng = num(coord.longitude ?? coord.lng);
  const lat = num(coord.latitude ?? coord.lat);
  if (lng === null || lat === null) return null;
  return { lat, lng };
};

const HARARE = { lat: -17.8252, lng: 31.0335 };

const mapsScriptTag = () =>
  `<script async src="https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey || '')}&v=weekly&loading=async&callback=initMap&region=ZW&language=en"></script>`;

// Shared WebView `source` props so every map page reports the same origin.
// The same object must be handed back for the same page. A new `source`
// object on every render can make the WebView load the page again, which
// resets the map and (for the pin picker) re-reports the centre, starting yet
// another address lookup and render — the "Looking up address…" flicker.
const sourceCache = new Map();
const SOURCE_CACHE_LIMIT = 6;
export const mapsWebViewSource = (html) => {
  let source = sourceCache.get(html);
  if (!source) {
    source = { html, baseUrl: MAPS_WEBVIEW_BASE_URL };
    sourceCache.set(html, source);
    if (sourceCache.size > SOURCE_CACHE_LIMIT) sourceCache.delete(sourceCache.keys().next().value);
  }
  return source;
};

/**
 * Build the self-contained HTML document for a tracking map.
 * @param {object} opts
 * @param {object} opts.center       { latitude, longitude } initial center
 * @param {object} [opts.pickup]     { latitude, longitude } pickup marker
 * @param {object} [opts.delivery]   { latitude, longitude } delivery marker
 * @param {object} [opts.vehicle]    { latitude, longitude } current vehicle marker
 * @param {array}  [opts.path]       GeoJSON [lng, lat] pairs for the road route
 * @param {number} [opts.zoom]       initial zoom level
 * @returns {string} HTML string for a WebView `source={{ html }}`
 *
 * The document exposes window.updateVehicle(lng, lat) so the RN side can move the
 * vehicle marker and re-center the camera via WebView.injectJavaScript without a
 * full reload.
 */
export const buildTrackingMapHtml = ({ center, pickup, delivery, vehicle, path, zoom = 12 } = {}) => {
  const centerLatLng = toLatLng(center) || toLatLng(pickup) || toLatLng(delivery) || HARARE;
  const pickupLatLng = toLatLng(pickup);
  const deliveryLatLng = toLatLng(delivery);
  const vehicleLatLng = toLatLng(vehicle);
  const routePath = Array.isArray(path)
    ? path
        .map((pair) => (Array.isArray(pair) ? { lat: num(pair[1]), lng: num(pair[0]) } : null))
        .filter((point) => point && point.lat !== null && point.lng !== null)
    : [];

  const data = JSON.stringify({
    center: centerLatLng,
    zoom,
    pickup: pickupLatLng,
    delivery: deliveryLatLng,
    vehicle: vehicleLatLng,
    path: routePath
  });

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <style>
    body, html, #map { margin: 0; padding: 0; height: 100%; width: 100%; background: #e5e7eb; }
    #err { padding: 16px; font-family: sans-serif; color: #6b7280; }
  </style>
</head>
<body>
  <div id="map"></div>
  <script>
    var CFG = ${data};
    var map = null;
    var vehMarker = null;

    function fail(message) {
      document.body.innerHTML = '<div id="err">' + (message || 'Unable to load map.') + '</div>';
    }
    // Called by the Maps JS API when the key is invalid or blocked.
    window.gm_authFailure = function () { fail('Google Maps key was rejected.'); };

    function pinIcon(color) {
      return {
        path: google.maps.SymbolPath.CIRCLE,
        scale: 8,
        fillColor: color,
        fillOpacity: 1,
        strokeColor: '#ffffff',
        strokeWeight: 3
      };
    }
    function vehicleIcon() {
      return {
        path: google.maps.SymbolPath.CIRCLE,
        scale: 13,
        fillColor: '#0C2D48',
        fillOpacity: 1,
        strokeColor: '#ffffff',
        strokeWeight: 3
      };
    }

    window.initMap = function () {
      try {
        map = new google.maps.Map(document.getElementById('map'), {
          center: CFG.center,
          zoom: CFG.zoom,
          disableDefaultUI: true,
          clickableIcons: false,
          gestureHandling: 'greedy',
          mapTypeControl: false
        });

        if (CFG.pickup) new google.maps.Marker({ map: map, position: CFG.pickup, icon: pinIcon('#16a34a'), title: 'Pickup' });
        if (CFG.delivery) new google.maps.Marker({ map: map, position: CFG.delivery, icon: pinIcon('#dc2626'), title: 'Delivery' });

        var linePath = CFG.path && CFG.path.length > 1
          ? CFG.path
          : (CFG.pickup && CFG.delivery ? [CFG.pickup, CFG.delivery] : null);
        if (linePath) {
          var solid = CFG.path && CFG.path.length > 1;
          new google.maps.Polyline({
            map: map,
            path: linePath,
            geodesic: !solid,
            strokeColor: '#0C2D48',
            strokeOpacity: solid ? 0.9 : 0,
            strokeWeight: 3,
            icons: solid ? [] : [{
              icon: { path: 'M 0,-1 0,1', strokeOpacity: 1, strokeColor: '#0C2D48', scale: 3 },
              offset: '0',
              repeat: '14px'
            }]
          });
        }

        if (CFG.vehicle) {
          vehMarker = new google.maps.Marker({ map: map, position: CFG.vehicle, icon: vehicleIcon(), title: 'Vehicle', zIndex: 10 });
        }
      } catch (e) {
        fail();
      }
    };

    window.updateVehicle = function (lng, lat) {
      if (!map) return;
      var pos = { lat: Number(lat), lng: Number(lng) };
      if (!isFinite(pos.lat) || !isFinite(pos.lng)) return;
      if (vehMarker) { vehMarker.setPosition(pos); }
      else { vehMarker = new google.maps.Marker({ map: map, position: pos, icon: vehicleIcon(), title: 'Vehicle', zIndex: 10 }); }
      map.panTo(pos);
    };
    true;
  </script>
  ${mapsScriptTag()}
</body>
</html>`;
};

/**
 * Build the HTML for the pin-drop location picker.
 *
 * The pin is a fixed overlay at the centre of the screen and the map moves
 * underneath it — the same gesture ride-hailing apps use. That matters here
 * because some streets in Zimbabwe's high-density suburbs are on no map:
 * dropping a pin produces exact coordinates for an address no provider can
 * find by name.
 *
 * Messages posted to React Native:
 *   { type: 'ready' }                     map finished loading
 *   { type: 'moving' }                    user started dragging
 *   { type: 'moved', lat, lng }           gesture settled on a position
 *   { type: 'error', message }            map could not start
 *
 * Exposes window.recenter(lng, lat, zoom) so RN can jump the map to a fresh GPS fix.
 *
 * @param {object} opts
 * @param {object} [opts.center] { latitude, longitude } initial centre
 * @param {number} [opts.zoom]
 * @returns {string} HTML string for a WebView `source={{ html }}`
 */
export const buildLocationPickerHtml = ({ center, zoom = 16, reportOnLoad = true } = {}) => {
  const data = JSON.stringify({
    center: toLatLng(center) || HARARE,
    zoom,
    // False when RN is about to recentre on a GPS fix — stops the fallback
    // centre being reported and reverse-geocoded for nothing.
    reportOnLoad: reportOnLoad !== false
  });

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <style>
    body, html, #map { margin: 0; padding: 0; height: 100%; width: 100%; overflow: hidden; background: #e5e7eb; }
    /* The pin never moves — the map does. Sits above the map, ignores taps. */
    #pin { position: absolute; left: 50%; top: 50%; width: 32px; height: 44px;
           margin-left: -16px; margin-top: -44px; pointer-events: none; z-index: 5; }
    #pin .head { width: 32px; height: 32px; border-radius: 16px; background: #0C2D48;
                 border: 4px solid #fff; box-sizing: border-box;
                 box-shadow: 0 2px 6px rgba(0,0,0,0.35); }
    #pin .stem { width: 3px; height: 12px; background: #0C2D48; margin: 0 auto;
                 box-shadow: 0 1px 3px rgba(0,0,0,0.35); }
    /* Grows while dragging so it reads as "floating" above the ground. */
    #shadow { position: absolute; left: 50%; top: 50%; width: 12px; height: 5px;
              margin-left: -6px; margin-top: -3px; border-radius: 50%;
              background: rgba(0,0,0,0.28); z-index: 4; pointer-events: none;
              transition: transform 140ms ease-out; }
    #pin { transition: transform 140ms ease-out; }
    body.dragging #pin { transform: translateY(-8px); }
    body.dragging #shadow { transform: scale(1.5); }
    /* Address bubble above the pin, filled in by the app once it is known. */
    #label { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -100%);
             margin-top: -54px; max-width: 78%; z-index: 6; pointer-events: none;
             background: #fff; color: #0C2D48; border-radius: 10px; padding: 7px 11px;
             font: 600 13px/1.3 -apple-system, Roboto, sans-serif; text-align: center;
             box-shadow: 0 2px 8px rgba(0,0,0,0.25); display: none; }
    #label.pending { color: #6b7280; font-weight: 500; }
    #label:after { content: ''; position: absolute; left: 50%; bottom: -6px; margin-left: -6px;
                   border: 6px solid transparent; border-bottom: 0; border-top-color: #fff; }
    body.dragging #label { display: none !important; }
    #err { padding: 16px; font-family: sans-serif; color: #6b7280; }
  </style>
</head>
<body>
  <div id="map"></div>
  <div id="shadow"></div>
  <div id="pin"><div class="head"></div><div class="stem"></div></div>
  <div id="label"></div>
  <script>
    var CFG = ${data};
    var map = null;
    var loaded = false;
    var lastReported = null;

    // Called by the app with the address for the current pin position.
    window.setLabel = function (text, pending) {
      var el = document.getElementById('label');
      if (!el) return;
      el.textContent = text || '';
      el.className = pending ? 'pending' : '';
      el.style.display = text ? 'block' : 'none';
    };

    function send(payload) {
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify(payload));
      }
    }

    function fail(message) {
      document.body.innerHTML = '<div id="err">Unable to load the map.</div>';
      send({ type: 'error', message: message || 'Unable to load the map.' });
    }
    // Called by the Maps JS API when the key is invalid or blocked.
    window.gm_authFailure = function () { fail('Google Maps key was rejected.'); };

    function report() {
      if (!map) return;
      var c = map.getCenter();
      if (!c) return;
      var lat = c.lat(), lng = c.lng();
      // 'idle' also fires after a zoom or a tile redraw with the centre where
      // it was; only a real move (about 1 m) needs a new address.
      if (lastReported && Math.abs(lastReported.lat - lat) < 0.00001 && Math.abs(lastReported.lng - lng) < 0.00001) return;
      lastReported = { lat: lat, lng: lng };
      send({ type: 'moved', lat: lat, lng: lng });
    }

    window.initMap = function () {
      try {
        map = new google.maps.Map(document.getElementById('map'), {
          center: CFG.center,
          zoom: CFG.zoom,
          disableDefaultUI: true,
          clickableIcons: false,
          gestureHandling: 'greedy',
          mapTypeControl: false
        });

        map.addListener('dragstart', function () {
          document.body.classList.add('dragging');
          // The app clears the address on 'moving', so the next settle must
          // always report, even if the pin lands back where it was.
          lastReported = null;
          send({ type: 'moving' });
        });
        // 'idle' fires once the camera settles after any pan or zoom, and once
        // after the first render — that first one doubles as the ready signal.
        map.addListener('idle', function () {
          document.body.classList.remove('dragging');
          if (!loaded) {
            loaded = true;
            send({ type: 'ready' });
            if (CFG.reportOnLoad) report();
            return;
          }
          report();
        });
      } catch (e) {
        fail(String(e && e.message ? e.message : e));
      }
    };

    window.recenter = function (lng, lat, zoomTo) {
      if (!map) return;
      var pos = { lat: Number(lat), lng: Number(lng) };
      if (!isFinite(pos.lat) || !isFinite(pos.lng)) return;
      map.panTo(pos);
      if (Number(zoomTo)) map.setZoom(Number(zoomTo));
    };
    true;
  </script>
  ${mapsScriptTag()}
</body>
</html>`;
};
