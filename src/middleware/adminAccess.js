const ADMIN_ROLES = Object.freeze(['admin', 'superadmin', 'manager']);

function adminRole(session) {
  if (session?.isAdmin !== true) return null;
  const role = session.adminRole === undefined ? 'admin' : session.adminRole;
  return ADMIN_ROLES.includes(role) ? role : null;
}

function adminLandingPath(session) {
  return adminRole(session) === 'manager' ? '/admin/requests' : '/admin/houses';
}

function managerCanAccess(req) {
  const original = req.originalUrl || `${req.baseUrl || ''}${req.path || '/'}`;
  let path;
  try { path = new URL(original, 'http://localhost').pathname; } catch { return false; }
  if (!/^\/admin(?:\/|$)/u.test(path)) return false;
  path = path.slice('/admin'.length) || '/';
  if (['GET', 'HEAD'].includes(req.method)) {
    return /^\/(?:login\/?|requests(?:\/(?:new|export\.xlsx))?\/?)?$/u.test(path)
      || /^\/support-chat(?:\/conversations(?:\/[^/]+\/messages)?)?\/?$/u.test(path)
      || /^\/settings\/?$/u.test(path);
  }
  if (req.method === 'POST') {
    return /^\/(?:login|logout|requests(?:\/[^/]+\/(?:status|comment|delete))?)\/?$/u.test(path)
      || /^\/settings\/profile\/?$/u.test(path)
      || /^\/support-chat\/conversations\/[^/]+\/(?:messages|read|status)\/?$/u.test(path);
  }
  return false;
}

function restrictAdminAccess(req, res, next) {
  if (!req.session?.isAdmin) return next();
  const role = adminRole(req.session);
  if (!role || (role === 'manager' && !managerCanAccess(req))) return res.sendStatus(403);
  return next();
}

module.exports = { ADMIN_ROLES, adminRole, adminLandingPath, managerCanAccess, restrictAdminAccess };
