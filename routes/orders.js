// routes/orders.js — B2C marketplace orders (Amazon / Flipkart / Shopify), entered manually
const express = require('express');
const router = express.Router();
const orderCtrl = require('../controllers/orderController');
const piController = require('../controllers/piController');
const taxInvoiceController = require('../controllers/taxInvoiceController');
const { can } = require('../middlewares/auth');

router.get('/', can('orders', 'view'), orderCtrl.list);
router.get('/export/:format', can('orders', 'view'), orderCtrl.exportList);
router.get('/new', can('orders', 'create'), orderCtrl.newForm);
router.post('/', can('orders', 'create'), orderCtrl.create);

router.get('/:orderId', can('orders', 'view'), orderCtrl.view);
router.get('/:orderId/edit', can('orders', 'edit'), orderCtrl.editForm);
router.post('/:orderId/edit', can('orders', 'edit'), orderCtrl.update);
router.post('/:orderId/status', can('orders', 'edit'), orderCtrl.updateStatus);
router.post('/:orderId/notes', can('orders', 'edit'), orderCtrl.updateNotes);
router.post('/:orderId/delete', can('orders', 'delete'), orderCtrl.remove);

// Proforma invoices (shared with leads)
router.get('/:orderId/pi', can('orders', 'view'), can('pis', 'view'), piController.history);
router.get('/:orderId/pi/create', can('orders', 'view'), can('pis', 'create'), piController.createForm);
router.post('/:orderId/pi/create', can('orders', 'view'), can('pis', 'create'), piController.create);
router.get('/:orderId/pi/:piId/pdf', can('pis', 'view'), piController.downloadPdf);
router.get('/:orderId/pi/:piId/edit', can('pis', 'edit'), piController.editForm);
router.post('/:orderId/pi/:piId/edit', can('pis', 'edit'), piController.update);
router.post('/:orderId/pi/:piId/delete', can('pis', 'delete'), piController.delete);

// Internal invoices generated from a PI
router.get('/:orderId/pi/:piId/invoices', can('invoices', 'view'), taxInvoiceController.invoiceHistory);
router.post('/:orderId/pi/:piId/invoices', can('invoices', 'create'), taxInvoiceController.generateFromPI);
router.get('/:orderId/pi/:piId/invoices/:invoiceId/edit', can('invoices', 'edit'), taxInvoiceController.editForm);
router.post('/:orderId/pi/:piId/invoices/:invoiceId/edit', can('invoices', 'edit'), taxInvoiceController.update);

module.exports = router;
