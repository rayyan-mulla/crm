const express = require('express');
const router = express.Router();
const reportsController = require('../controllers/reportsController');
const { can } = require('../middlewares/auth');

router.get('/', can('reports', 'view'), reportsController.getReports);
router.get('/pdf', can('reports', 'view'), reportsController.exportReportsPDF);

module.exports = router;
