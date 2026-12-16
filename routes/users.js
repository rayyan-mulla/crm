const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { isSuperAdminOnly } = require('../middlewares/auth');

// User management is Super Admin only
router.use(isSuperAdminOnly);

router.get('/', authController.listUsers);
router.get('/:id/edit', authController.editUserForm);
router.post('/:id/edit', authController.updateUser);
router.post('/:id/delete', authController.deleteUser);

module.exports = router;
