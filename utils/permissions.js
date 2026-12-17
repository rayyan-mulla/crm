// Module-wise access control.
// The Super Admin (username "admin") can do everything and is the only one who manages users.
// Everyone else gets per-module actions chosen when the user is created/edited.

const SUPER_ADMIN_USERNAME = 'admin';

const ACTION_LABELS = { view: 'View', create: 'Create', edit: 'Edit', delete: 'Delete' };
const CRUD = ['view', 'create', 'edit', 'delete'];

// Grouped like the navbar. `actions` are the checkboxes shown; `extras` are module-specific extra rights.
const MODULE_GROUPS = [
  {
    label: 'Leads',
    modules: [
      { key: 'dashboard', label: 'Dashboard', actions: ['view'], extras: { team: "See all users' leads & performance" } },
      {
        key: 'leads', label: 'Leads', actions: CRUD,
        extras: { all: 'Work on all leads (not only assigned)', assign: 'Assign leads', import: 'Import leads (Google Sheet / Excel)' }
      },
      { key: 'reports', label: 'Reports', actions: ['view'] }
    ]
  },
  {
    label: 'Orders & Billing',
    modules: [
      { key: 'orders', label: 'Marketplace Orders', actions: CRUD },
      { key: 'pis', label: 'Proforma Invoices', actions: CRUD },
      { key: 'invoices', label: 'Tax Invoices', actions: CRUD, hint: ['Create = generate an invoice from a PI'] }
    ]
  },
  {
    label: 'Raw Materials',
    modules: [
      { key: 'spareParts', label: 'Spare Parts', actions: CRUD },
      { key: 'sparePartCategories', label: 'Spare Part Categories', actions: CRUD }
    ]
  },
  {
    label: 'Production',
    modules: [
      { key: 'productCategories', label: 'Product Categories', actions: CRUD },
      { key: 'subAssemblies', label: 'Sub Assemblies', actions: CRUD },
      { key: 'products', label: 'Products', actions: CRUD },
      { key: 'productions', label: 'Productions', actions: CRUD }
    ]
  },
  {
    label: 'Warehouse',
    modules: [
      { key: 'packing', label: 'Packed Stock & Boxes', actions: ['view', 'create', 'delete'], hint: ['Create = pack chairs', 'Delete = unpack a box'] },
      { key: 'dispatches', label: 'Dispatches', actions: CRUD, hint: ['Edit = includes marking delivered', 'Delete = cancel a dispatch'] }
    ]
  },
  {
    label: 'After-Sales',
    modules: [
      {
        key: 'returns', label: 'Returns', actions: CRUD,
        hint: ['Edit = includes receiving the goods and recording the refund', 'Delete = cancel a return']
      },
      {
        key: 'replacements', label: 'Replacements', actions: CRUD,
        hint: ['Edit = includes shipping, delivery and collecting the faulty item', 'Delete = cancel a replacement']
      }
    ]
  },
  {
    label: 'Purchasing',
    modules: [
      { key: 'vendors', label: 'Vendors', actions: CRUD },
      { key: 'purchaseOrders', label: 'Purchase Orders', actions: CRUD, hint: ['Edit = includes validating / short-closing'] },
      { key: 'vendorPayments', label: 'Vendor Payments', actions: CRUD }
    ]
  }
];

const MODULES = MODULE_GROUPS.flatMap(g => g.modules);
const MODULE_BY_KEY = Object.fromEntries(MODULES.map(m => [m.key, m]));
const allowedActions = (m) => [...m.actions, ...Object.keys(m.extras || {})];

// Pages a user lands on after login, in order of preference
const LANDING_PAGES = [
  ['dashboard', '/'], ['leads', '/leads'], ['orders', '/orders'], ['dispatches', '/warehouse/dispatches'],
  ['packing', '/warehouse/packing'], ['returns', '/after-sales/returns'], ['replacements', '/after-sales/replacements'],
  ['productions', '/production/productions'], ['products', '/production/products'],
  ['purchaseOrders', '/purchasing/purchase-orders'], ['vendors', '/purchasing/vendors'], ['vendorPayments', '/purchasing/vendor-payments'],
  ['spareParts', '/raw-materials/spare-parts'], ['sparePartCategories', '/raw-materials/spare-part-categories'],
  ['productCategories', '/production/product-categories'], ['subAssemblies', '/production/sub-assemblies'], ['reports', '/reports']
];

const isSuperAdmin = (user) => !!user && String(user.username || '').toLowerCase() === SUPER_ADMIN_USERNAME;

/** Plain { module: [actions] } from a Mongoose Map, plain object or nothing */
function toPlain(permissions) {
  if (!permissions) return {};
  if (permissions instanceof Map) return Object.fromEntries(permissions);
  if (typeof permissions.toObject === 'function') return permissions.toObject();
  return { ...permissions };
}

/**
 * Cleans permissions from a form: perm[<module>][] = action. Unknown modules/actions are dropped and
 * any action on a module implies View (you can't edit what you can't open).
 */
function normalizePermissions(raw = {}) {
  const result = {};
  for (const m of MODULES) {
    const given = raw[m.key];
    const list = Array.isArray(given) ? given : (given ? [given] : []);
    const actions = [...new Set(list.map(String).filter(a => allowedActions(m).includes(a)))];
    if (actions.length && !actions.includes('view')) actions.unshift('view');
    if (actions.length) result[m.key] = allowedActions(m).filter(a => actions.includes(a));
  }
  return result;
}

function userCan(user, moduleKey, action = 'view') {
  if (!user) return false;
  if (isSuperAdmin(user)) return true;
  const actions = toPlain(user.permissions)[moduleKey];
  return Array.isArray(actions) && actions.includes(action);
}

function landingPath(user) {
  if (isSuperAdmin(user)) return '/';
  const hit = LANDING_PAGES.find(([key]) => userCan(user, key, 'view'));
  return hit ? hit[1] : '/no-access';
}

const allPermissions = () => Object.fromEntries(MODULES.map(m => [m.key, allowedActions(m)]));

// What a normal "user" could do before module-wise access existed (used to migrate old accounts)
const legacyUserPermissions = () => ({
  dashboard: ['view'],
  leads: ['view', 'create', 'edit'],
  reports: ['view'],
  orders: ['view', 'create', 'edit'],
  pis: ['view', 'create', 'edit'],
  invoices: ['view', 'create']
});

const permissionCount = (user) => Object.values(toPlain(user && user.permissions)).filter(a => a && a.length).length;

module.exports = {
  SUPER_ADMIN_USERNAME,
  ACTION_LABELS,
  MODULE_GROUPS,
  MODULES,
  MODULE_BY_KEY,
  isSuperAdmin,
  normalizePermissions,
  userCan,
  landingPath,
  allPermissions,
  legacyUserPermissions,
  permissionCount,
  toPlain
};
