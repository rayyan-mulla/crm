const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/vendorPaymentController');
const { isLoggedIn, can } = require('../middlewares/auth');

const M = 'vendorPayments';
router.use(isLoggedIn);

router.get('/', can(M, 'view'), ctrl.index);
router.get('/new', can(M, 'create'), ctrl.newForm);
router.post('/', can(M, 'create'), ctrl.create);
router.get('/bills-by-vendor/:vendorId', can(M, 'create', 'edit'), ctrl.getBillsByVendor);
router.get('/export/:format', can(M, 'view'), ctrl.exportData);
router.post('/bulk-pay', can(M, 'create'), ctrl.bulkPay);
router.post('/bulk-delete', can(M, 'delete'), ctrl.bulkDelete);
router.get('/:id', can(M, 'view'), ctrl.view);
router.get('/:id/edit', can(M, 'edit'), ctrl.editForm);
router.post('/:id/update', can(M, 'edit'), ctrl.update);
router.post('/:id/delete', can(M, 'delete'), ctrl.delete);

module.exports = router;
