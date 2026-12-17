// routes/afterSales.js — returns and replacements for marketplace orders and B2B leads
const express = require('express');
const router = express.Router();
const returns = require('../controllers/returnController');
const replacements = require('../controllers/replacementController');
const { isLoggedIn, can, forbidden } = require('../middlewares/auth');

router.use(isLoggedIn);

// Order / lead picker used by both "new" forms
router.get('/party-search', (req, res, next) => (
  req.can('returns', 'create') || req.can('replacements', 'create') ? next() : forbidden(req, res)
), returns.searchParties);

router.get('/returns', can('returns', 'view'), returns.list);
router.get('/returns/export/:format', can('returns', 'view'), returns.exportList);
router.get('/returns/new', can('returns', 'create'), returns.newForm);
router.post('/returns', can('returns', 'create'), returns.create);
router.get('/returns/:id', can('returns', 'view'), returns.view);
router.get('/returns/:id/receipt', can('returns', 'view'), returns.receiptPdf);
router.get('/returns/:id/credit-note', can('returns', 'view'), returns.creditNotePdf);
router.get('/returns/:id/edit', can('returns', 'edit'), returns.editForm);
router.post('/returns/:id/edit', can('returns', 'edit'), returns.update);
router.post('/returns/:id/receive', can('returns', 'edit'), returns.receive);
router.post('/returns/:id/close', can('returns', 'edit'), returns.close);
router.post('/returns/:id/cancel', can('returns', 'delete'), returns.cancel);

router.get('/replacements', can('replacements', 'view'), replacements.list);
router.get('/replacements/export/:format', can('replacements', 'view'), replacements.exportList);
router.get('/replacements/new', can('replacements', 'create'), replacements.newForm);
router.post('/replacements', can('replacements', 'create'), replacements.create);
router.get('/replacements/:id', can('replacements', 'view'), replacements.view);
router.get('/replacements/:id/challan', can('replacements', 'view'), replacements.challanPdf);
router.get('/replacements/:id/collection-receipt', can('replacements', 'view'), replacements.collectionReceiptPdf);
router.get('/replacements/:id/edit', can('replacements', 'edit'), replacements.editForm);
router.post('/replacements/:id/edit', can('replacements', 'edit'), replacements.update);
router.post('/replacements/:id/ship', can('replacements', 'edit'), replacements.ship);
router.post('/replacements/:id/delivered', can('replacements', 'edit'), replacements.markDelivered);
router.post('/replacements/:id/collect', can('replacements', 'edit'), replacements.collect);
router.post('/replacements/:id/cancel', can('replacements', 'delete'), replacements.cancel);

module.exports = router;
