const express = require('express');
const router = express.Router();

const taxInvoiceController = require('../controllers/taxInvoiceController');
const { can } = require('../middlewares/auth');

router.get('/:id/pdf', can('invoices', 'view'), taxInvoiceController.downloadPdf);

router.post('/:id/delete', can('invoices', 'delete'), taxInvoiceController.deleteInvoice);

module.exports = router;
