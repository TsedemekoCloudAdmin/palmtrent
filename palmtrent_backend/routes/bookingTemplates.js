const express = require('express');
const router = express.Router();
const {
  listTemplates,
  getTemplate,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  useTemplate
} = require('../controllers/bookingTemplateController');
const { protect, authorize, requireCorporateRole } = require('../middleware/auth');

// Members of a corporate account share the account's templates. Any team role
// may read and use them; the controller decides who may create or change one.
// requireCorporateRole loads req.corporateAccount / req.corporateRole and
// rejects users whose corporate link is stale. Everyone else (individual
// shippers) works with personal templates.
const loadTemplateScope = (req, res, next) => {
  if (!req.user.corporateAccount) return next();
  return requireCorporateRole('admin', 'manager', 'viewer')(req, res, next);
};

router.use(protect);
router.use(authorize('shipper', 'corporate', 'admin'));
router.use(loadTemplateScope);

// GET /api/v1/booking-templates - Templates visible to the caller
router.get('/', listTemplates);

// POST /api/v1/booking-templates - Save a template (no prices or dates)
router.post('/', createTemplate);

// GET /api/v1/booking-templates/:id
router.get('/:id', getTemplate);

// PUT /api/v1/booking-templates/:id - Edit or rename (creator or corporate admin/manager)
router.put('/:id', updateTemplate);

// DELETE /api/v1/booking-templates/:id (creator or corporate admin/manager)
router.delete('/:id', deleteTemplate);

// POST /api/v1/booking-templates/:id/use - Count a use and return the template for prefilling
router.post('/:id/use', useTemplate);

module.exports = router;
