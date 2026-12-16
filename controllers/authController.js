// controllers/authController.js
const User = require('../models/User');
const { landingPath, normalizePermissions, isSuperAdmin, toPlain, MODULE_GROUPS, ACTION_LABELS } = require('../utils/permissions');

exports.getLogin = (req, res) => {
  res.render('login', { error: null, username: '' });
};

exports.postLogin = async (req, res) => {
  const { username = '', password = '' } = req.body;
  try {
    const user = await User.findOne({ username: username.toLowerCase() });
    if (!user) {
      return res.render('login', { error: 'Invalid username or password', username });
    }

    const ok = await user.comparePassword(password);
    if (!ok) {
      return res.render('login', { error: 'Invalid username or password', username });
    }

    // store minimal user info in session
    req.session.user = {
      id: user._id.toString(),
      username: user.username,
      fullName: user.fullName,
      role: user.role
    };

    // Land on the first page the user can open
    return res.redirect(landingPath({ username: user.username, permissions: toPlain(user.permissions) }));
  } catch (err) {
    console.error(err);
    return res.render('login', { error: 'Server error. Try again.', username });
  }
};

exports.logout = (req, res) => {
  req.session.destroy(err => {
    // ignore error on destroy for simple flow
    res.clearCookie('connect.sid');
    res.redirect('/auth/login');
  });
};

/* ===============================
   USER MANAGEMENT (Super Admin)
   =============================== */
const str = (v) => (v === undefined || v === null ? '' : String(Array.isArray(v) ? v[0] : v).trim());

function renderUserForm(req, res, { mode, form, error = null, status = 200 }) {
  res.status(status).render('userForm', {
    mode,
    form,
    error,
    groups: MODULE_GROUPS,
    actionLabels: ACTION_LABELS,
    isSuperAdminAccount: isSuperAdmin(form),
    user: req.session.user,
    activePage: 'users',
    showBack: true
  });
}

exports.newUserForm = (req, res) => renderUserForm(req, res, { mode: 'create', form: { permissions: {} } });

exports.createUser = async (req, res) => {
  const form = {
    fullName: str(req.body.fullName).slice(0, 100),
    username: str(req.body.username).toLowerCase().slice(0, 50),
    email: str(req.body.email).toLowerCase().slice(0, 150),
    permissions: normalizePermissions(req.body.perm)
  };
  const password = str(req.body.password);
  const fail = (error) => renderUserForm(req, res, { mode: 'create', form, error, status: 400 });

  try {
    if (!form.fullName) return fail('Enter the full name.');
    if (!/^[a-z0-9._-]+$/.test(form.username)) return fail('Username can only use letters, numbers, dot, dash or underscore.');
    if (isSuperAdmin(form)) return fail('This username is reserved for the Super Admin.');
    if (password.length < 6) return fail('Password must be at least 6 characters.');
    if (await User.exists({ username: form.username })) return fail('Username already exists.');

    await User.create({ ...form, password, role: 'user' });
    res.redirect('/users?success=' + encodeURIComponent(`User ${form.username} created`));
  } catch (err) {
    console.error(err);
    fail('Error creating user.');
  }
};

exports.editUserForm = async (req, res) => {
  try {
    const doc = await User.findById(req.params.id).lean();
    if (!doc) return res.redirect('/users');
    renderUserForm(req, res, { mode: 'edit', form: { ...doc, permissions: toPlain(doc.permissions) } });
  } catch (err) {
    console.error(err);
    res.redirect('/users');
  }
};

exports.updateUser = async (req, res) => {
  try {
    const doc = await User.findById(req.params.id);
    if (!doc) return res.redirect('/users');

    const form = {
      _id: doc._id,
      username: doc.username,
      fullName: str(req.body.fullName).slice(0, 100),
      email: str(req.body.email).toLowerCase().slice(0, 150),
      permissions: isSuperAdmin(doc) ? toPlain(doc.permissions) : normalizePermissions(req.body.perm)
    };
    const password = str(req.body.password);
    const fail = (error) => renderUserForm(req, res, { mode: 'edit', form, error, status: 400 });
    if (!form.fullName) return fail('Enter the full name.');
    if (password && password.length < 6) return fail('Password must be at least 6 characters.');

    doc.fullName = form.fullName;
    doc.email = form.email;
    if (!isSuperAdmin(doc)) doc.permissions = form.permissions;
    if (password) doc.password = password;
    await doc.save();
    res.redirect('/users?success=' + encodeURIComponent(`User ${doc.username} updated`));
  } catch (err) {
    console.error(err);
    res.redirect('/users');
  }
};

const ACCESS_FILTERS = { super: 'Super Admin', with: 'Has module access', none: 'No access' };
const escapeRegex = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

exports.listUsers = async (req, res) => {
  try {
    const limit = [10, 25, 50, 100].includes(Number(req.query.limit)) ? Number(req.query.limit) : 25;
    const search = str(req.query.search).slice(0, 100);
    const access = ACCESS_FILTERS[str(req.query.access)] ? str(req.query.access) : '';
    const moduleKey = MODULE_GROUPS.some(g => g.modules.some(m => m.key === str(req.query.module))) ? str(req.query.module) : '';

    const filter = {};
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ fullName: rx }, { username: rx }, { email: rx }];
    }
    if (moduleKey) filter[`permissions.${moduleKey}.0`] = { $exists: true };

    let users = await User.find(filter).select('-password').sort({ createdAt: -1 }).lean();
    users.forEach(u => {
      u.isSuperAdmin = isSuperAdmin(u);
      const perms = toPlain(u.permissions);
      u.moduleLabels = MODULE_GROUPS.flatMap(g => g.modules).filter(m => (perms[m.key] || []).length).map(m => m.label);
    });
    if (access === 'super') users = users.filter(u => u.isSuperAdmin);
    if (access === 'with') users = users.filter(u => !u.isSuperAdmin && u.moduleLabels.length);
    if (access === 'none') users = users.filter(u => !u.isSuperAdmin && !u.moduleLabels.length);

    const total = users.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, parseInt(req.query.page, 10) || 1));

    res.render('users', {
      users: users.slice((page - 1) * limit, page * limit),
      page,
      limit,
      total,
      totalPages,
      accessFilters: ACCESS_FILTERS,
      moduleOptions: MODULE_GROUPS.flatMap(g => g.modules),
      query: req.query,
      user: req.session.user,
      activePage: 'users'
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server error');
  }
};

exports.deleteUser = async (req, res) => {
  try {
    const doc = await User.findById(req.params.id).select('username').lean();
    if (!doc) return res.redirect('/users');
    if (isSuperAdmin(doc)) return res.redirect('/users?error=' + encodeURIComponent("The Super Admin account can't be deleted"));
    await User.deleteOne({ _id: doc._id });
    res.redirect('/users?success=' + encodeURIComponent(`User ${doc.username} deleted`));
  } catch (err) {
    console.error(err);
    res.redirect('/users');
  }
};
