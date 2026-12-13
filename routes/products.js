const express = require('express');
const router = express.Router();
const productController = require('../controllers/productController');
const { isAdmin } = require('../middlewares/auth');

router.use(isAdmin);

// List
router.get('/', productController.index);

// New
router.get('/new', productController.newForm);
router.post('/', productController.create);

// View
router.get('/:id', productController.view);

// Edit
router.get('/:id/edit', productController.editForm);
router.post('/:id', productController.update);

// Delete product
router.post('/:id/delete', productController.destroy);

// Delete a single color
router.post('/:id/colors/:colorId/delete', productController.deleteColor);

module.exports = router;
