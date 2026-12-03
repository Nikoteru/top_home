const session = require('express-session');

const ADMIN_SESSION_TTL_MS = 30 * 60 * 1000;
const ADMIN_SESSION_COOKIE = 'ladoga.sid';

function createAdminSession({ store, secret, isProduction = false }) {
  if (!store || typeof secret !== 'string' || !secret.trim()) {
    throw new Error('Для сессий администратора нужны хранилище и SESSION_SECRET.');
  }
  return session({
    name: ADMIN_SESSION_COOKIE,
    store,
    secret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProduction,
      maxAge: ADMIN_SESSION_TTL_MS,
    },
  });
}

module.exports = { createAdminSession, ADMIN_SESSION_TTL_MS, ADMIN_SESSION_COOKIE };
