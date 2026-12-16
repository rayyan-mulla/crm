// routes/leads.js
const express = require('express');
const router = express.Router();
const leadCtrl = require('../controllers/leadController');
const whatsappCtrl = require('../controllers/whatsappWebhookController');
const piController = require('../controllers/piController');
const taxInvoiceController = require('../controllers/taxInvoiceController');
const { can } = require('../middlewares/auth');
const Lead = require('../models/Lead')
const upload = require('../middlewares/upload');

// list leads (server-side filtering/pagination/sort)
router.get('/', can('leads', 'view'), leadCtrl.listLeads);

// manual create
router.get('/create', can('leads', 'create'), leadCtrl.getCreate);
router.post('/create', can('leads', 'create'), leadCtrl.postCreate);

// import from google (admin only)
router.get('/import/google', can('leads', 'import'), leadCtrl.importFromGoogle);

router.post("/import/excel", can('leads', 'import'), leadCtrl.uploadFromExcel);

router.get("/sample-excel", can('leads', 'import'), leadCtrl.sampleExcel);

// lead detail
router.get('/:id', can('leads', 'view'), leadCtrl.getLead);

router.post('/:id/delete', can('leads', 'delete'), leadCtrl.deleteLead);

// assign (admin)
router.post('/:id/assign', can('leads', 'assign'), leadCtrl.assignLead);

router.post('/bulk-assign', can('leads', 'assign'), leadCtrl.bulkAssignLeads);

router.post('/bulk-delete', can('leads', 'delete'), leadCtrl.bulkDeleteLeads);

// update status (assigned user or admin)
router.post('/:id/status', can('leads', 'edit'), leadCtrl.updateStatus);

// add note
router.post('/:id/note', can('leads', 'edit'), leadCtrl.addNote);

router.post('/:id/whatsapp-number', can('leads', 'edit'), async (req, res) => {
  const { id } = req.params;
  const { whatsappNumberId } = req.body;
  await Lead.findByIdAndUpdate(id, { whatsappNumberId });
  res.redirect(`/leads/${id}`);
});

router.post('/:id/whatsapp/send-text', can('leads', 'edit'), upload.array('mediaFile', 10), whatsappCtrl.sendText);

// Add new
router.get("/:id/requirement/add", can('leads', 'edit'), leadCtrl.requirementForm);
router.post("/:id/requirement/add", can('leads', 'edit'), leadCtrl.saveRequirement);

// Edit existing
router.get("/:id/requirement/:reqId/edit", can('leads', 'edit'), leadCtrl.requirementForm);
router.post("/:id/requirement/:reqId/edit", can('leads', 'edit'), leadCtrl.saveRequirement);

// Delete
router.post("/:id/requirement/:reqId/delete", can('leads', 'edit'), leadCtrl.deleteRequirement);

// Add this new route
router.post('/:id/alternate-number', can('leads', 'edit'), leadCtrl.saveAlternateNumber);

router.post('/:id/quantity', can('leads', 'edit'), leadCtrl.saveQuantity);

router.post('/:id/customer-type', can('leads', 'edit'), leadCtrl.saveCustomerType);

router.get('/export/pdf', can('leads', 'view'), leadCtrl.exportLeadsPdf);

router.get('/export/excel', can('leads', 'view'), leadCtrl.exportLeadsExcel);

router.get('/:id/pi', can('leads', 'view'), can('pis', 'view'), piController.history);

router.get('/:id/pi/create', can('leads', 'view'), can('pis', 'create'), piController.createForm);

router.post('/:id/pi/create', can('leads', 'view'), can('pis', 'create'), piController.create);

router.get('/:id/pi/:piId/pdf', can('pis', 'view'), piController.downloadPdf);

router.get('/:leadId/pi/:piId/edit', can('pis', 'edit'), piController.editForm);

router.post('/:leadId/pi/:piId/edit', can('pis', 'edit'), piController.update);

router.post('/:leadId/pi/:piId/delete', can('pis', 'delete'), piController.delete);

router.get('/:leadId/pi/:piId/invoices', can('invoices', 'view'), taxInvoiceController.invoiceHistory);

router.post('/:leadId/pi/:piId/invoices', can('invoices', 'create'), taxInvoiceController.generateFromPI);

router.get('/:leadId/pi/:piId/invoices/:invoiceId/edit', can('invoices', 'edit'), taxInvoiceController.editForm);

router.post('/:leadId/pi/:piId/invoices/:invoiceId/edit', can('invoices', 'edit'), taxInvoiceController.update);

module.exports = router;
