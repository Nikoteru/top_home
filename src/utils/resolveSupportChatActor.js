const adminStore = require('../data/adminStore');
const { adminRole } = require('../middleware/adminAccess');

// Fetch the current profile on every reply so already signed-in employees can
// change their public name without losing their session or rewriting history.
async function resolveSupportChatActor(req, { getAdmin = adminStore.getAdmin } = {}) {
  const role = adminRole(req.session);
  if (!role) return null;
  const account = await getAdmin(role);
  if (!account || typeof account.username !== 'string' || !account.username.trim()) return null;
  return { type: 'user', id: role, role, username: account.username,
    ...(typeof account.displayName === 'string' && account.displayName.trim() ? { displayName: account.displayName.trim() } : {}) };
}

module.exports = { resolveSupportChatActor };
