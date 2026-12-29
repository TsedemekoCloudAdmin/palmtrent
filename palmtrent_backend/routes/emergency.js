const express = require('express');
const router = express.Router();
const {
  triggerSOS,
  updateLocation,
  cancelEmergency,
  getEmergencyHistory,
  getEmergencyDecisions,
  getEmergencyStatus,
  getEmergencyContacts,
  updateEmergencyContacts,
  getActiveEmergencies,
  acknowledgeEmergency,
  dispatchResponder,
  resolveEmergency,
  getAdminEmergencies,
  getResponderProfile,
  upsertResponderProfile,
  updateResponderAvailability,
  getResponderRequests,
  respondToEmergency,
  acceptRoadsideQuote,
  rejectRoadsideQuote,
  createEmergencyPayment,
  getAdminResponders,
  verifyResponder
} = require('../controllers/emergencyController');
const { protect, authorize, requirePlatformAdmin } = require('../middleware/auth');

// Clerks are courier-desk agents (bus parcels only); SOS operations and
// responder verification need a platform administrator.
const platformAdmin = [authorize('admin'), requirePlatformAdmin];

// All routes require authentication
router.use(protect);

// User routes
router.post('/sos', triggerSOS);
router.get('/contacts', getEmergencyContacts);
router.put('/contacts', updateEmergencyContacts);
router.get('/history', getEmergencyHistory);
router.get('/decisions', getEmergencyDecisions);
router.get('/admin/active', ...platformAdmin, getActiveEmergencies);
router.get('/admin/list', ...platformAdmin, getAdminEmergencies);
router.get('/admin/responders', ...platformAdmin, getAdminResponders);
router.put('/admin/responders/:id/verify', ...platformAdmin, verifyResponder);
router.get('/responders/me', getResponderProfile);
router.put('/responders/me', upsertResponderProfile);
router.put('/responders/me/availability', updateResponderAvailability);
router.get('/responders/requests', getResponderRequests);
router.get('/:id', getEmergencyStatus);
router.put('/:id/location', updateLocation);
router.put('/:id/cancel', cancelEmergency);
router.post('/:id/payment', createEmergencyPayment);
router.put('/:id/quotes/:responderId/accept', acceptRoadsideQuote);
router.put('/:id/quotes/:responderId/reject', rejectRoadsideQuote);
router.put('/:id/respond', respondToEmergency);

// Admin/Support routes
router.put('/:id/acknowledge', ...platformAdmin, acknowledgeEmergency);
router.put('/:id/dispatch', ...platformAdmin, dispatchResponder);
router.put('/:id/resolve', ...platformAdmin, resolveEmergency);

module.exports = router;
