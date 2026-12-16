// routes/warehouse.js — packing (packed stock, boxes) and dispatch
const express = require('express');
const router = express.Router();
const packing = require('../controllers/packingController');
const dispatch = require('../controllers/dispatchController');
const { isLoggedIn, can } = require('../middlewares/auth');

router.use(isLoggedIn);

router.get('/packing', can('packing', 'view'), packing.stock);
router.get('/packing/new', can('packing', 'create'), packing.packForm);
router.post('/packing', can('packing', 'create'), packing.pack);

router.get('/boxes', can('packing', 'view'), packing.boxes);
router.get('/boxes/labels', can('packing', 'view'), packing.labels);
router.get('/boxes/:boxId/label', can('packing', 'view'), packing.labels);
router.post('/boxes/:boxId/unpack', can('packing', 'delete'), packing.unpack);

router.get('/dispatches', can('dispatches', 'view'), dispatch.list);
router.get('/dispatches/export/:format', can('dispatches', 'view'), dispatch.exportList);
router.get('/dispatches/party-search', can('dispatches', 'create'), dispatch.searchParties);
router.get('/dispatches/new', can('dispatches', 'create'), dispatch.newForm);
router.post('/dispatches', can('dispatches', 'create'), dispatch.create);
router.get('/dispatches/:id', can('dispatches', 'view'), dispatch.view);
router.get('/dispatches/:id/slip', can('dispatches', 'view'), dispatch.dispatchSlipPdf);
router.get('/dispatches/:id/packing-list', can('dispatches', 'view'), dispatch.packingListPdf);
router.get('/dispatches/:id/labels', can('dispatches', 'view'), dispatch.boxLabelsPdf);
router.get('/dispatches/:id/edit', can('dispatches', 'edit'), dispatch.editForm);
router.post('/dispatches/:id/edit', can('dispatches', 'edit'), dispatch.update);
router.post('/dispatches/:id/delivered', can('dispatches', 'edit'), dispatch.markDelivered);
router.post('/dispatches/:id/cancel', can('dispatches', 'delete'), dispatch.cancel);

module.exports = router;
