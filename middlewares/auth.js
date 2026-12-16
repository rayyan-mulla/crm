const User = require('../models/User');
const { isSuperAdmin, userCan, landingPath, toPlain, MODULE_BY_KEY, ACTION_LABELS } = require('../utils/permissions');

const wantsJson = (req) => req.xhr || /json/i.test(req.get('accept') || '') || /json/i.test(req.get('content-type') || '');

function forbidden(req, res, message) {
  if (wantsJson(req)) return res.status(403).json({ error: message || 'You do not have access to this action' });
  return res.status(403).render('forbidden', {
    user: req.session.user,
    activePage: '',
    message: message || "You don't have access to this page or action.",
    homeUrl: landingPath(req.currentUser)
  });
}

/**
 * Loads the signed-in user's latest permissions on every request, so changes made by the Super Admin
 * apply immediately. Exposes req.currentUser, req.can() and `can` / `isSuperAdmin` for views.
 */
async function loadCurrentUser(req, res, next) {
  req.can = () => false;
  res.locals.can = req.can;
  res.locals.isSuperAdmin = false;
  const sessionUser = req.session && req.session.user;
  if (!sessionUser || !sessionUser.id) return next();

  try {
    const doc = await User.findById(sessionUser.id).select('fullName username permissions').lean();
    if (!doc) {
      // Account deleted while signed in
      return req.session.destroy(() => res.redirect('/auth/login'));
    }
    const current = { id: String(doc._id), username: doc.username, fullName: doc.fullName, permissions: toPlain(doc.permissions) };
    current.isSuperAdmin = isSuperAdmin(current);
    req.currentUser = current;
    req.can = (moduleKey, action) => userCan(current, moduleKey, action);
    sessionUser.fullName = doc.fullName;
    sessionUser.isSuperAdmin = current.isSuperAdmin;
    res.locals.can = req.can;
    res.locals.isSuperAdmin = current.isSuperAdmin;
    next();
  } catch (err) {
    next(err);
  }
}

// Ensure user is logged in
function isLoggedIn(req, res, next) {
  if (!req.session.user) {
    return res.redirect('/auth/login');
  }
  next();
}

// Super Admin only (user management)
function isSuperAdminOnly(req, res, next) {
  if (!req.session.user) return res.redirect('/auth/login');
  if (!req.currentUser || !req.currentUser.isSuperAdmin) return forbidden(req, res, 'Only the Super Admin can manage users.');
  next();
}

/** Route guard: can('leads', 'create'). Pass several actions to allow any of them. */
function can(moduleKey, ...actions) {
  const list = actions.length ? actions : ['view'];
  return (req, res, next) => {
    if (!req.session.user) return res.redirect('/auth/login');
    if (req.can && list.some(a => req.can(moduleKey, a))) return next();
    const m = MODULE_BY_KEY[moduleKey];
    const what = list.map(a => (ACTION_LABELS[a] || a).toLowerCase()).join(' / ');
    return forbidden(req, res, `You don't have ${what} access to ${m ? m.label : moduleKey}.`);
  };
}

// Kept so older imports keep working; now means Super Admin
const isAdmin = isSuperAdminOnly;

module.exports = { isLoggedIn, isAdmin, isSuperAdminOnly, can, loadCurrentUser, forbidden };
