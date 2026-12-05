require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const path = require('path');
const crypto = require('crypto');

const publicRoutes = require('./src/routes/public');
const adminRoutes = require('./src/routes/admin');
const database = require('./src/data/database');
const { createSessionStore } = require('./src/data/sessionStore');
const { createAdminSession, ADMIN_SESSION_TTL_MS } = require('./src/middleware/adminSession');

const app = express();
const PORT = process.env.PORT || 3000;
const BIND_HOST = process.env.APP_BIND_HOST || undefined;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
if (process.env.APP_TRUST_PROXY === 'loopback') app.set('trust proxy', 'loopback');

// Стандартные защитные HTTP-заголовки (X-Content-Type-Options, X-Frame-Options,
// скрытие заголовка X-Powered-By и т.д.). CSP пока отключаем: страницы
// используют встроенные <script>-блоки, и включать политику без переработки
// шаблонов под nonce/hash значило бы либо сломать сайт, либо дать пустую CSP.
app.use(helmet({ contentSecurityPolicy: false }));

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// SESSION_SECRET обязателен для подписи сессионных cookie. Если его не
// задали в .env — используем случайный секрет на время работы процесса
// (сессии слетят при перезапуске), а не предсказуемую строку по умолчанию:
// захардкоженный секрет позволил бы подделать cookie администратора.
const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) {
  console.warn(
    '⚠ SESSION_SECRET не задан в .env — используется временный случайный секрет. ' +
      'Добавьте свой SESSION_SECRET в .env, иначе все сессии обнулятся при перезапуске сервера.'
  );
}

const sessionStore = createSessionStore({ ttlMs: ADMIN_SESSION_TTL_MS });
app.use(createAdminSession({ store: sessionStore, secret: sessionSecret, isProduction: IS_PRODUCTION }));

app.use('/api/support-chat', require('./src/routes/supportChat').createPublicSupportChatRouter({ secret: sessionSecret, isProduction: IS_PRODUCTION }));

app.use('/', publicRoutes);
app.use('/admin', adminRoutes);

app.use((req, res) => {
  res.status(404).send('Страница не найдена');
});

// Общий обработчик ошибок — не отдаём стек вызовов и внутренние детали
// клиенту (даже если кто-то забудет NODE_ENV=production на проде).
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.status === 409) return res.status(409).send(err.message);
  console.error(err);
  res.status(500).send('Что-то пошло не так. Попробуйте ещё раз позже.');
});

database.assertReady().then(() => sessionStore.ensureReady()).then(() => {
  app.listen(PORT, BIND_HOST, () => {
    console.log(`Сайт запущен: http://localhost:${PORT}`);
    console.log(`Админка:      http://localhost:${PORT}/admin`);
    console.log(database.enabled ? 'Хранилище: PostgreSQL' : 'Хранилище: JSON');
  });
}).catch(async (error) => {
  console.error('Не удалось запустить сайт.', error.code ? `Ошибка PostgreSQL ${error.code}.` : error.message);
  process.exitCode = 1;
  await database.close();
});
