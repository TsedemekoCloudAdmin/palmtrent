const express = require('express');
const router = express.Router();
const {
  getPreTripChecklistTemplate,
  getPreTripChecklistStatus,
  submitPreTripChecklist,
  getIncidentTypes,
  reportIncident,
  getMyIncidents,
  getIncident,
  getShipmentIncidents,
  adminGetIncidents,
  reportFatigue,
  reportSpeedAlert,
  getSafetyReports,
  resolveSafetyReport
} = require('../controllers/safetyController');
const { protect, requirePlatformAdmin } = require('../middleware/auth');

router.use(protect);

router.get('/pre-trip-checklist/template', getPreTripChecklistTemplate);
router.get('/pre-trip-checklist/:shipmentId', getPreTripChecklistStatus);
router.post('/pre-trip-checklist', submitPreTripChecklist);
router.get('/incidents/types', getIncidentTypes);
router.get('/incidents/mine', getMyIncidents);
router.get('/admin/incidents', requirePlatformAdmin, adminGetIncidents);
router.get('/shipments/:shipmentId/incidents', getShipmentIncidents);
router.post('/incidents', reportIncident);
router.get('/incidents/:id', getIncident);
router.post('/fatigue', reportFatigue);
router.post('/speed-alerts', reportSpeedAlert);
router.get('/reports', getSafetyReports);
router.put('/reports/:id/resolve', requirePlatformAdmin, resolveSafetyReport);

module.exports = router;
