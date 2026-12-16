// One-time migration to module-wise access: accounts without permissions get what their old role allowed.
// Old "admin" accounts get every module (user management stays with the Super Admin).
const User = require('../models/User');
const { allPermissions, legacyUserPermissions, isSuperAdmin } = require('./permissions');

module.exports = async function migratePermissions() {
  const users = await User.find({ permissions: { $exists: false } }).select('username role').lean();
  for (const u of users) {
    const permissions = isSuperAdmin(u) || u.role === 'admin' ? allPermissions() : legacyUserPermissions();
    await User.updateOne({ _id: u._id }, { $set: { permissions } });
  }
  if (users.length) console.log(`🔐 Module access set for ${users.length} existing user(s)`);
};
