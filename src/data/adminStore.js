// Accounts share the existing salted scrypt password format.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const defaultDatabase = require('./database');

const ROLES = Object.freeze(['admin', 'superadmin', 'manager']);
const MAX_USERNAME_LENGTH = 120;
const MAX_DISPLAY_NAME_LENGTH = 120;
const MAX_PASSWORD_LENGTH = 1024;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const [salt, hashHex] = stored.split(':');
  if (!salt || !hashHex) return false;
  const hash = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hashHex, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

function normalizeRole(role) {
  return role === undefined ? 'admin' : ROLES.includes(role) ? role : null;
}

function validUsername(username) {
  return typeof username === 'string' && username.trim().length > 0
    && username.length <= MAX_USERNAME_LENGTH && !/[\u0000-\u001f\u007f]/u.test(username);
}

function validNewPassword(password) {
  return typeof password === 'string' && password.length >= 8 && password.length <= MAX_PASSWORD_LENGTH;
}

function publicAccount(account) {
  if (!account) return null;
  const result = { username: account.username };
  if (typeof account.displayName === 'string') result.displayName = account.displayName;
  return result;
}

function verifyAccount(account, username, password) {
  return account?.username === username && verifyPassword(password, account.passwordHash);
}

function createAdminStore({ database = defaultDatabase, directory = __dirname } = {}) {
  const file = path.join(directory, 'admin.json');

  function defaultAdminAccount() {
    const username = process.env.ADMIN_USERNAME || 'admin';
    const password = process.env.ADMIN_PASSWORD || 'admin123';
    return { username, passwordHash: hashPassword(password) };
  }

  function saveAccounts(accounts) {
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(accounts, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }

  function readAccounts() {
    if (!fs.existsSync(file)) saveAccounts(defaultAdminAccount());
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  function fileAccount(accounts, role) {
    return role === 'admin' ? accounts : accounts[role];
  }

  function getAdminAccountsForImport() {
    const { superadmin, manager, ...admin } = fs.existsSync(file)
      ? JSON.parse(fs.readFileSync(file, 'utf8')) : defaultAdminAccount();
    const accounts = [{ id: 'admin', data: admin }];
    if (superadmin) accounts.push({ id: 'superadmin', data: superadmin });
    if (manager) accounts.push({ id: 'manager', data: manager });
    return accounts;
  }

  function getAdmin(role) {
    role = normalizeRole(role);
    if (!role) return null;
    if (database.enabled) return database.query('SELECT data FROM admin_accounts WHERE id = $1', [role])
      .then(({ rows }) => publicAccount(rows[0]?.data));
    return publicAccount(fileAccount(readAccounts(), role));
  }

  function verifyLogin(username, password) {
    if (typeof username !== 'string' || typeof password !== 'string') return null;
    if (database.enabled) return database.query(
      "SELECT id, data FROM admin_accounts WHERE data->>'username' = $1 ORDER BY id", [username],
    ).then(({ rows }) => rows.find(({ id, data }) => ROLES.includes(id) && verifyAccount(data, username, password))?.id ?? null);
    const accounts = readAccounts();
    return ROLES.find((role) => verifyAccount(fileAccount(accounts, role), username, password)) ?? null;
  }

  function applyCredentials(account, otherAccounts, { username, password, currentPassword }) {
    if (!account || (currentPassword !== undefined && !verifyPassword(currentPassword, account.passwordHash))) {
      return 'invalid-current-password';
    }
    const nextUsername = username.trim();
    if (otherAccounts.some((other) => other?.username === nextUsername)) return false;
    account.username = nextUsername;
    if (password) account.passwordHash = hashPassword(password);
    return true;
  }

  function updateCredentials(role, credentials) {
    role = normalizeRole(role);
    if (!role || !credentials || typeof credentials.username !== 'string' || !credentials.username.trim()
      || (credentials.password && typeof credentials.password !== 'string')) return false;
    if (database.enabled) return database.transaction(async (client) => {
      // Every credential change locks all account rows in the same order. The
      // current password is checked again after the lock, so stale requests fail.
      const { rows } = await client.query('SELECT id, data FROM admin_accounts ORDER BY id FOR UPDATE');
      const account = rows.find(({ id }) => id === role)?.data;
      const others = rows.filter(({ id }) => id !== role).map(({ data }) => data);
      const updated = applyCredentials(account, others, credentials);
      if (updated === true) await client.query('UPDATE admin_accounts SET data = $2::jsonb WHERE id = $1', [role, account]);
      return updated;
    });
    const accounts = readAccounts();
    const account = fileAccount(accounts, role);
    const others = ROLES.filter((other) => other !== role).map((other) => fileAccount(accounts, other));
    const updated = applyCredentials(account, others, credentials);
    if (updated === true) saveAccounts(accounts);
    return updated;
  }

  function updateProfile(role, profile) {
    role = normalizeRole(role);
    if (!role) return { status: 404, error: 'Учетная запись не найдена.' };
    if (!profile || typeof profile !== 'object' || Array.isArray(profile) || typeof profile.displayName !== 'string'
      || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(profile.displayName)) {
      return { status: 422, error: 'Укажите имя одной строкой длиной до 120 символов.' };
    }
    const displayName = profile.displayName.normalize('NFC').trim();
    if (displayName.length > MAX_DISPLAY_NAME_LENGTH) return { status: 422, error: 'Имя должно содержать не более 120 символов.' };

    function applyProfile(account) {
      if (!account) return { status: 404, error: 'Учетная запись не найдена.' };
      if (displayName) account.displayName = displayName;
      else delete account.displayName;
      return { username: account.username, displayName };
    }

    if (database.enabled) return database.transaction(async (client) => {
      // Share the credentials lock order so neither operation overwrites a
      // concurrent name or password change with an older account document.
      const { rows } = await client.query('SELECT id, data FROM admin_accounts ORDER BY id FOR UPDATE');
      const account = rows.find(({ id }) => id === role)?.data;
      const result = applyProfile(account);
      if (!result.status) await client.query('UPDATE admin_accounts SET data = $2::jsonb WHERE id = $1', [role, account]);
      return result;
    });
    const accounts = readAccounts();
    const result = applyProfile(fileAccount(accounts, role));
    if (!result.status) saveAccounts(accounts);
    return result;
  }

  function managerConflict(accounts, username) {
    if (accounts.some(({ id }) => id === 'manager')) return { status: 409, error: 'Учётная запись менеджера уже существует.' };
    if (accounts.some(({ data }) => data?.username === username)) return { status: 409, error: 'Этот логин уже занят.' };
    return null;
  }

  function createManagerAccount(credentials) {
    if (!credentials || !validUsername(credentials.username)) return { status: 422, error: 'Укажите логин длиной от 1 до 120 символов.' };
    if (!validNewPassword(credentials.password)) return { status: 422, error: 'Пароль должен содержать от 8 до 1024 символов.' };
    const username = credentials.username.trim();
    if (database.enabled) return database.transaction(async (client) => {
      // Row locks cannot protect an absent manager row. This lock serializes
      // creation with other creators and credential updates until commit.
      await client.query('LOCK TABLE admin_accounts IN EXCLUSIVE MODE');
      const { rows } = await client.query('SELECT id, data FROM admin_accounts ORDER BY id FOR UPDATE');
      const conflict = managerConflict(rows, username);
      if (conflict) return conflict;
      await client.query('INSERT INTO admin_accounts (id, data) VALUES ($1, $2::jsonb)',
        ['manager', { username, passwordHash: hashPassword(credentials.password) }]);
      return { id: 'manager', username };
    }).catch((error) => {
      if (error.code === '23505') return { status: 409, error: 'Учётная запись или логин уже существует.' };
      throw error;
    });
    const accounts = readAccounts();
    const rows = ROLES.filter((role) => fileAccount(accounts, role)).map((id) => ({ id, data: fileAccount(accounts, id) }));
    const conflict = managerConflict(rows, username);
    if (conflict) return conflict;
    accounts.manager = { username, passwordHash: hashPassword(credentials.password) };
    saveAccounts(accounts);
    return { id: 'manager', username };
  }

  return { getAdmin, verifyLogin, updateCredentials, updateProfile, getAdminAccountsForImport, createManagerAccount };
}

module.exports = { ...createAdminStore(), createAdminStore };
