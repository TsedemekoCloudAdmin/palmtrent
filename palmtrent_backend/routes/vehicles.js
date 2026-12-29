const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { protect, requireRentalPermission } = require('../middleware/auth');

// Rental-desk staff need fleet:write to change vehicles; owners always pass.
const fleetWrite = requireRentalPermission('fleet:write');
const {
  getVehicles,
  getVehicle,
  createVehicle,
  updateVehicle,
  deleteVehicle,
  assignDriver,
  getAvailableForRental,
  updateRentalSettings,
  types,
  recommend,
  uploadVehiclePhoto,
  getVehiclePhotos,
  deleteVehiclePhoto,
  addVehicleDocument
} = require('../controllers/vehicleController');

// Configure multer for vehicle photo uploads
const vehicleUploadDir = path.join(__dirname, '../uploads/vehicles');
if (!fs.existsSync(vehicleUploadDir)) {
  fs.mkdirSync(vehicleUploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, vehicleUploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    cb(null, `vehicle-${req.params.id}-${uniqueSuffix}${path.extname(file.originalname)}`);
  }
});

const fileFilter = (req, file, cb) => {
  const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
  if (allowedTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file type. Only JPEG, PNG and WebP are allowed.'), false);
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 5 * 1024 * 1024 } // 5MB limit
});

router.route('/')
  .get(protect, getVehicles)
  .post(protect, fleetWrite, createVehicle);

router.route('/my-vehicles')
  .get(protect, getVehicles);

router.route('/available-for-rental')
  .get(getAvailableForRental);

router.route('/availability')
  .get(getAvailableForRental);

router.route('/types')
  .get(protect, types);

router.route('/recommend')
  .post(protect, recommend);

router.route('/:id')
  .get(protect, getVehicle)
  .put(protect, fleetWrite, updateVehicle)
  .delete(protect, fleetWrite, deleteVehicle);

router.route('/:id/status')
  .put(protect, fleetWrite, updateVehicle);

router.route('/:id/assign-driver')
  .post(protect, fleetWrite, assignDriver)
  .put(protect, fleetWrite, assignDriver);

router.route('/:id/rental-settings')
  .put(protect, fleetWrite, updateRentalSettings);

// Photo routes
router.route('/:id/photos')
  .get(protect, getVehiclePhotos)
  .post(protect, fleetWrite, upload.single('photo'), uploadVehiclePhoto);

router.route('/:id/photos/:photoType')
  .delete(protect, fleetWrite, deleteVehiclePhoto);

// Vehicle verification documents (license, roadworthy certificate, permits)
router.route('/:id/documents')
  .post(protect, fleetWrite, addVehicleDocument);

module.exports = router;
