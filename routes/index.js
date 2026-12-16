const express = require('express');
const router = express.Router();
const dashboardCtrl = require('../controllers/dashboardController');
const { isLoggedIn } = require('../middlewares/auth');
const { landingPath } = require('../utils/permissions');

// Users without the dashboard land on the first page they can open
router.get('/', isLoggedIn, (req, res, next) => {
  if (req.can && req.can('dashboard', 'view')) return next();
  res.redirect(landingPath(req.currentUser));
}, dashboardCtrl.getDashboard);

module.exports = router;
