const express = require('express');
const router = express.Router();
const purchaseOrderController = require('../controllers/purchaseOrderController');
const { isLoggedIn, can } = require('../middlewares/auth');

const M = 'purchaseOrders';
router.use(isLoggedIn);

router.get('/', can(M, 'view'), purchaseOrderController.index);
router.get('/export/:format', can(M, 'view'), purchaseOrderController.exportList);
router.get('/new', can(M, 'create'), purchaseOrderController.newForm);
router.post('/', can(M, 'create'), purchaseOrderController.create);
router.get('/:id/pdf', can(M, 'view'), purchaseOrderController.downloadPdf);
router.get('/:id', can(M, 'view'), purchaseOrderController.view);
router.get('/:id/edit', can(M, 'edit'), purchaseOrderController.editForm);
router.post('/:id', can(M, 'edit'), purchaseOrderController.update);
router.post('/:id/delete', can(M, 'delete'), purchaseOrderController.delete);
router.get('/:id/validate', can(M, 'edit'), purchaseOrderController.validateForm);
router.post('/:id/validate', can(M, 'edit'), purchaseOrderController.validate);
router.post('/:id/short-close', can(M, 'edit'), purchaseOrderController.shortClose);

module.exports = router;
