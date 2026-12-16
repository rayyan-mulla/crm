const express = require('express');
const router = express.Router();
const productController = require('../controllers/productController');
const { isLoggedIn, can } = require('../middlewares/auth');

const M = 'products';
router.use(isLoggedIn);

router.get('/', can(M, 'view'), productController.index);
router.get('/new', can(M, 'create'), productController.newForm);
router.post('/', can(M, 'create'), productController.create);
router.get('/:id', can(M, 'view'), productController.view);
router.get('/:id/edit', can(M, 'edit'), productController.editForm);
router.post('/:id', can(M, 'edit'), productController.update);
router.post('/:id/delete', can(M, 'delete'), productController.destroy);
router.post('/:id/colors/:colorId/delete', can(M, 'edit'), productController.deleteColor);

module.exports = router;
