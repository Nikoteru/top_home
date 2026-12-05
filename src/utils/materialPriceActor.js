const adminStore = require('../data/adminStore');

// Account IDs stay stable when a login changes. The login is copied into each
// event so a later rename cannot rewrite the author of an earlier change.
async function resolveMaterialPriceActor(req, { getAdmin = adminStore.getAdmin } = {}) {
  const session = req.session;
  if (session?.isAdmin !== true) return { type: 'unknown' };
  const role = session.adminRole || 'admin';
  if (!['admin', 'superadmin', 'manager'].includes(role)) return { type: 'unknown' };
  let username = session.adminUsername;
  if (typeof username !== 'string' || !username.trim()) {
    // Existing signed sessions predate the username field; resolve their
    // account on the server without requiring another login.
    username = (await getAdmin(role))?.username;
  }
  if (typeof username !== 'string' || !username.trim()) return { type: 'unknown' };
  return { type: 'user', id: role, role, username };
}

module.exports = { resolveMaterialPriceActor };
