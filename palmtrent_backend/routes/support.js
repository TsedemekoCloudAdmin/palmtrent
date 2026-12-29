const express = require('express');
const router = express.Router();
const {
  createTicket,
  getMyTickets,
  getTicket,
  addReply,
  updateTicket
} = require('../controllers/supportController');
const { protect, requirePlatformAdmin } = require('../middleware/auth');

router.use(protect);

router.post('/tickets', createTicket);
router.get('/tickets', getMyTickets);
router.get('/tickets/:id', getTicket);
router.post('/tickets/:id/replies', addReply);
router.put('/tickets/:id', requirePlatformAdmin, updateTicket);

module.exports = router;
