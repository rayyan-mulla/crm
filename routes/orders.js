// routes/orders.js — B2C marketplace orders (Amazon / Flipkart / Shopify), entered manually
const express = require('express');
const router = express.Router();
const orderCtrl = require('../controllers/orderController');
const piController = require('../controllers/piController');
const taxInvoiceController = require('../controllers/taxInvoiceController');
const { isLoggedIn, isAdmin } = require('../middlewares/auth');

router.get('/', isLoggedIn, orderCtrl.list);
router.get('/export/:format', isLoggedIn, orderCtrl.exportList);
router.get('/new', isLoggedIn, orderCtrl.newForm);
router.post('/', isLoggedIn, orderCtrl.create);

router.get('/:orderId', isLoggedIn, orderCtrl.view);
router.get('/:orderId/edit', isLoggedIn, orderCtrl.editForm);
router.post('/:orderId/edit', isLoggedIn, orderCtrl.update);
router.post('/:orderId/status', isLoggedIn, orderCtrl.updateStatus);
router.post('/:orderId/notes', isLoggedIn, orderCtrl.updateNotes);
router.post('/:orderId/delete', isAdmin, orderCtrl.remove);

// Proforma invoices (shared with leads)
router.get('/:orderId/pi', isLoggedIn, piController.history);
router.get('/:orderId/pi/create', isLoggedIn, piController.createForm);
router.post('/:orderId/pi/create', isLoggedIn, piController.create);
router.get('/:orderId/pi/:piId/pdf', isLoggedIn, piController.downloadPdf);
router.get('/:orderId/pi/:piId/edit', isLoggedIn, piController.editForm);
router.post('/:orderId/pi/:piId/edit', isLoggedIn, piController.update);
router.post('/:orderId/pi/:piId/delete', isAdmin, piController.delete);

// Internal invoices generated from a PI
router.get('/:orderId/pi/:piId/invoices', isLoggedIn, taxInvoiceController.invoiceHistory);
router.post('/:orderId/pi/:piId/invoices', isLoggedIn, taxInvoiceController.generateFromPI);
router.get('/:orderId/pi/:piId/invoices/:invoiceId/edit', isLoggedIn, taxInvoiceController.editForm);
router.post('/:orderId/pi/:piId/invoices/:invoiceId/edit', isLoggedIn, taxInvoiceController.update);

module.exports = router;
