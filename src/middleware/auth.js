// Простой middleware: пускает дальше только залогиненного администратора.
// Если сессии нет — отправляем на страницу входа и запоминаем, куда человек шёл.
const { adminRole, managerCanAccess } = require('./adminAccess');

function requireAuth(req, res, next) {
  if (req.session && req.session.isAdmin) {
    const role = adminRole(req.session);
    if (!role || (role === 'manager' && !managerCanAccess(req))) return res.sendStatus(403);
    return next();
  }
  req.session.redirectTo = req.originalUrl;
  return res.redirect('/admin/login');
}

module.exports = { requireAuth };
