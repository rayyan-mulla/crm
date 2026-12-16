const express = require('express');
const router = express.Router();
const controller = require('../controllers/sparePartCategoryController');
const { isLoggedIn, can } = require('../middlewares/auth');

const M = 'sparePartCategories';
router.use(isLoggedIn);

router.get('/', can(M, 'view'), controller.index);
router.get('/new', can(M, 'create'), controller.newForm);
router.post('/', can(M, 'create'), controller.create);
router.get('/:id/edit', can(M, 'edit'), controller.editForm);
router.post('/:id', can(M, 'edit'), controller.update);
router.post('/:id/delete', can(M, 'delete'), controller.destroy);

module.exports = router;
