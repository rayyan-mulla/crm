const express = require('express');
const router = express.Router();
const productionController = require('../controllers/productionController');
const { isLoggedIn, can } = require('../middlewares/auth');

const M = 'productions';
router.use(isLoggedIn);

router.get('/', can(M, 'view'), productionController.index);
router.get('/new', can(M, 'create'), productionController.renderForm);
router.post('/', can(M, 'create'), productionController.saveProduction);
router.get('/:id', can(M, 'view'), productionController.view);
router.get('/:id/edit', can(M, 'edit'), productionController.editForm);
router.post('/:id', can(M, 'edit'), productionController.update);
router.post('/:id/delete', can(M, 'delete'), productionController.delete);

module.exports = router;
