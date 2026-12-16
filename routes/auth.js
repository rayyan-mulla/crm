const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { isSuperAdminOnly } = require('../middlewares/auth');

router.get('/login', authController.getLogin);
router.post('/login', authController.postLogin);

router.get('/logout', authController.logout);

router.get('/register', isSuperAdminOnly, authController.newUserForm);
router.post('/register', isSuperAdminOnly, authController.createUser);

module.exports = router;
