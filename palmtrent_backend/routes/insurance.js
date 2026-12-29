const express = require('express');
const router = express.Router();
const { issuePolicy, renewPolicy, getMyPolicies, updateProviderClaimSettings } = require('../controllers/insuranceController');
const { protect, authorize, requirePlatformAdmin } = require('../middleware/auth');

router.use(protect);

router.get('/policies', getMyPolicies);
router.post('/policies/issue', issuePolicy);
router.post('/policies/:id/renew', renewPolicy);

router.put('/admin/providers/:id/claim-settings', authorize('admin'), requirePlatformAdmin, updateProviderClaimSettings);

module.exports = router;
