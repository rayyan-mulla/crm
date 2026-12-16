const express = require('express');
const router = express.Router();
const vendorController = require('../controllers/vendorController');
const { isLoggedIn, can } = require('../middlewares/auth');

const M = 'vendors';
router.use(isLoggedIn);

router.get('/', can(M, 'view'), vendorController.index);
router.get('/new', can(M, 'create'), vendorController.newForm);
router.post('/', can(M, 'create'), vendorController.create);
router.get('/:id', can(M, 'view'), vendorController.view);
router.get('/:id/edit', can(M, 'edit'), vendorController.editForm);
router.post('/:id', can(M, 'edit'), vendorController.update);
router.post('/:id/delete', can(M, 'delete'), vendorController.destroy);

module.exports = router;
