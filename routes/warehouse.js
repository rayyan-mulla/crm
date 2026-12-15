// routes/warehouse.js — packing (packed stock, boxes) and dispatch. Admins only.
const express = require('express');
const router = express.Router();
const packing = require('../controllers/packingController');
const dispatch = require('../controllers/dispatchController');
const { isAdmin } = require('../middlewares/auth');

router.use(isAdmin);

router.get('/packing', packing.stock);
router.get('/packing/new', packing.packForm);
router.post('/packing', packing.pack);

router.get('/boxes', packing.boxes);
router.get('/boxes/labels', packing.labels);
router.get('/boxes/:boxId/label', packing.labels);
router.post('/boxes/:boxId/unpack', packing.unpack);

router.get('/dispatches', dispatch.list);
router.get('/dispatches/export/:format', dispatch.exportList);
router.get('/dispatches/party-search', dispatch.searchParties);
router.get('/dispatches/new', dispatch.newForm);
router.post('/dispatches', dispatch.create);
router.get('/dispatches/:id', dispatch.view);
router.get('/dispatches/:id/slip', dispatch.dispatchSlipPdf);
router.get('/dispatches/:id/packing-list', dispatch.packingListPdf);
router.get('/dispatches/:id/labels', dispatch.boxLabelsPdf);
router.get('/dispatches/:id/edit', dispatch.editForm);
router.post('/dispatches/:id/edit', dispatch.update);
router.post('/dispatches/:id/delivered', dispatch.markDelivered);
router.post('/dispatches/:id/cancel', dispatch.cancel);

module.exports = router;
