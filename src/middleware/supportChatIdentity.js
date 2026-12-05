const crypto = require('node:crypto');

const COOKIE_AGE_MS = 180 * 24 * 60 * 60 * 1000;
const validPart = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
function equal(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const leftBytes = Buffer.from(left); const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && crypto.timingSafeEqual(leftBytes, rightBytes);
}
function createSupportChatIdentity({ secret, isProduction = false }) {
  if (typeof secret !== 'string' || !secret) throw new Error('Support chat requires a signing secret');
  const cookieName = isProduction ? '__Host-ladoga-chat' : 'ladoga.chat';
  const sign = (value) => crypto.createHmac('sha256', secret).update(value).digest('base64url');
  function read(req) {
    const values = (req.get('cookie') || '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(cookieName + '='));
    if (values.length !== 1) return null;
    let value;
    try { value = decodeURIComponent(values[0].slice(cookieName.length + 1)); } catch { return null; }
    const [token, signature, extra] = value.split('.');
    if (extra !== undefined || !validPart(token) || !validPart(signature) || !equal(signature, sign('cookie:' + token))) return null;
    return { token, key: crypto.createHash('sha256').update(token).digest('hex') };
  }
  function bootstrap(req, res, next) {
    let identity = read(req);
    if (!identity) {
      const token = crypto.randomBytes(32).toString('base64url');
      identity = { token, key: crypto.createHash('sha256').update(token).digest('hex') };
      res.cookie(cookieName, token + '.' + sign('cookie:' + token), { httpOnly: true, secure: isProduction, sameSite: 'lax', path: '/', maxAge: COOKIE_AGE_MS });
    }
    req.chatIdentity = identity;
    next();
  }
  function requireIdentity(req, res, next) {
    req.chatIdentity = read(req);
    if (!req.chatIdentity) return res.status(403).json({ error: 'Откройте чат заново, чтобы продолжить переписку.' });
    next();
  }
  function csrfToken(identity) { return sign('csrf:' + identity.token); }
  function requireCsrf(req, res, next) {
    if (!validPart(req.body?.csrfToken) || !equal(req.body.csrfToken, csrfToken(req.chatIdentity))) {
      return res.status(403).json({ error: 'Обновите чат перед отправкой сообщения.' });
    }
    next();
  }
  return { bootstrap, requireIdentity, requireCsrf, csrfToken, cookieName };
}

function sameOrigin(req, res, next) {
  const origin = req.get('origin');
  if (origin) {
    try {
      const url = new URL(origin);
      if (url.origin !== `${req.protocol}://${req.get('host')}`) return res.status(403).json({ error: 'Отправка разрешена только с этого сайта.' });
    } catch { return res.status(403).json({ error: 'Недопустимый источник запроса.' }); }
  }
  if (req.get('sec-fetch-site') === 'cross-site') return res.status(403).json({ error: 'Отправка разрешена только с этого сайта.' });
  next();
}

module.exports = { createSupportChatIdentity, sameOrigin, equal };
