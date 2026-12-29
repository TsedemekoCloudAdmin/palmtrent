const express = require('express');
const router = express.Router();
const {
  calculateRoute,
  searchLocation,
  getPlaceDetails,
  reverseGeocode,
  geocode,
  optimizeRoute,
  getDistanceMatrix
} = require('../controllers/routesController');
const { protect } = require('../middleware/auth');

// All routes require authentication
router.use(protect);

// Route calculation (Google Maps Directions API)
router.post('/calculate', calculateRoute);

// Location search / autocomplete (Google Maps Geocoding API)
router.get('/search', searchLocation);

// Geocode address to coordinates (Google Maps Geocoding API)
router.get('/geocode', geocode);

// Place details by Google Place ID (Google Places Details API)
router.get('/place/:placeId', getPlaceDetails);

// Reverse geocoding - coordinates to address (Google Maps Geocoding API)
router.get('/reverse-geocode', reverseGeocode);

// Route optimization for multiple stops (Google Maps Directions API, optimize:true)
router.post('/optimize', optimizeRoute);

// Distance matrix between multiple points (Google Maps Distance Matrix API)
router.post('/distance-matrix', getDistanceMatrix);

module.exports = router;