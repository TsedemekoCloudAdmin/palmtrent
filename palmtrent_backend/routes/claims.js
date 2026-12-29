// routes/claims.js
const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const {
  createDispute,
  createClaim,
  uploadDocument,
  submitClaim,
  getClaim,
  getMyClaims,
  addCommunication,
  withdrawClaim,
  adminUpdateStatus,
  adminGetClaims,
  adminReviewClaim,
  adminSubmitToInsurer,
  adminRecordInsurerDecision,
  adminRecordInsurerPayment,
  adminGetClaimPackage
} = require('../controllers/claimsController');
const { protect, requirePlatformAdmin } = require('../middleware/auth');

const claimsDir = path.join(__dirname, '..', 'uploads', 'claims');
fs.mkdirSync(claimsDir, { recursive: true });

const evidenceUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, claimsDir),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '') || '.jpg';
      cb(null, `${req.user.id}-evidence-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
    }
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 10 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|jpg|png|webp)$|^application\/pdf$/.test(file.mimetype)) return cb(null, true);
    cb(new Error('Only JPEG, PNG, WebP, and PDF evidence files are allowed'));
  }
});

// All routes require authentication
router.use(protect);

// Compatibility endpoint for the mobile dispute form
router.post('/', evidenceUpload.array('evidence', 10), createDispute);

// User routes
router.get('/me', getMyClaims);
router.get('/my', getMyClaims);
router.post('/booking/:bookingId', createClaim);

// Admin routes must be registered before /:claimId
// Clerks (courier-desk agents) must not review or settle claims and disputes.
router.get('/admin/all', requirePlatformAdmin, adminGetClaims);
router.put('/admin/:claimId/status', requirePlatformAdmin, adminUpdateStatus);

// Insurance claims: Palmtrent review, then the insurer decides and pays.
// Insurers have no webhook yet; admins record what the insurer reports.
router.get('/admin/:claimId/package', requirePlatformAdmin, adminGetClaimPackage);
router.post('/admin/:claimId/review', requirePlatformAdmin, adminReviewClaim);
router.post('/admin/:claimId/insurer/submit', requirePlatformAdmin, adminSubmitToInsurer);
router.post('/admin/:claimId/insurer/decision', requirePlatformAdmin, adminRecordInsurerDecision);
router.post('/admin/:claimId/insurer/payment', requirePlatformAdmin, adminRecordInsurerPayment);

router.get('/:claimId', getClaim);
router.post('/:claimId/documents', uploadDocument);
router.post('/:claimId/submit', submitClaim);
router.post('/:claimId/message', addCommunication);
router.post('/:claimId/withdraw', withdrawClaim);

module.exports = router;
