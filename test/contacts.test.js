const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');

const officePath = '/contacts/central-office';
const unescapeAttribute = (value) => value.replace(/&amp;/g, '&').replace(/&#34;|&quot;/g, '"');

function mapUrl(html) {
  const frame = html.match(/<iframe\b[^>]*src="([^"]+)"[^>]*>/);
  assert.ok(frame, 'the office page provides an embedded map');
  return new URL(unescapeAttribute(frame[1]));
}

function publicMain(html) {
  const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/);
  assert.ok(main, 'the public office page has its own main content');
  return main[1];
}

test('central-office contacts are editable, location-safe and use personal requisites with working enquiries', async (t) => {
  let state = structuredClone(require('../src/data/content.json'));
  state.contacts = {
    phone: '+7 (495) 123-45-67', email: 'office@example.test', address: 'Москва, Тестовая улица, 7',
    crmReference: 'preserve-contact-metadata',
  };
  const originalProjects = structuredClone(state.houses);
  const storedLeads = [];
  let saveCount = 0;
  const store = require('../src/data/store');
  const leads = require('../src/data/leadsStore');
  t.mock.method(store, 'getContent', async () => structuredClone(state));
  t.mock.method(store, 'saveContent', async (content) => { state = structuredClone(content); saveCount++; });
  t.mock.method(leads, 'getLeads', async () => []);
  t.mock.method(leads, 'addLead', async (lead) => { storedLeads.push(structuredClone(lead)); return lead; });

  const express = require('express');
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { isAdmin: req.get('x-test-admin') === '1', adminRole: 'admin' };
    next();
  });
  app.use('/admin', require('../src/routes/admin'));
  app.use('/', require('../src/routes/public'));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = { 'x-test-admin': '1' };
  const submitAdmin = (values, headers = adminHeaders) => fetch(origin + '/admin/contacts', {
    method: 'POST', redirect: 'manual', headers, body: new URLSearchParams(values),
  });
  let enquiryCount = 0;
  const submitEnquiry = (values) => {
    enquiryCount++;
    return fetch(origin + '/request', {
      method: 'POST', redirect: 'manual', body: new URLSearchParams({ returnTo: officePath, ...values }),
    });
  };

  const deniedRead = await fetch(origin + '/admin/contacts', { redirect: 'manual' });
  assert.equal(deniedRead.status, 302);
  assert.equal(deniedRead.headers.get('location'), '/admin/login');
  const deniedWrite = await submitAdmin({ phone: '+7 (495) 000-00-00' }, {});
  assert.equal(deniedWrite.status, 302);
  assert.equal(saveCount, 0, 'unauthenticated requests cannot change contact data');

  const alias = await fetch(origin + '/contacts', { redirect: 'manual' });
  assert.ok([301, 302, 308].includes(alias.status));
  assert.equal(alias.headers.get('location'), officePath);
  const legacyPage = await fetch(origin + officePath);
  assert.equal(legacyPage.status, 200, 'existing three-field contacts render without a migration');
  const legacyHtml = await legacyPage.text();
  assert.match(legacyHtml, /<h1\b[^>]*>\s*Контакты\s*<\/h1>/);
  assert.equal(mapUrl(legacyHtml).searchParams.get('q'), state.contacts.address);
  const header = legacyHtml.split('</header>')[0];
  assert.equal([...header.matchAll(/data-contacts-menu/g)].length, 2, 'desktop and mobile include the contacts submenu');
  for (const menu of header.split('data-contacts-menu').slice(1).map((part) => part.split('</details>')[0])) {
    assert.match(menu, /Центральный офис/);
    const officeLink = [...menu.matchAll(/<a\b[^>]*>/g)].map(([tag]) => tag).find((tag) => tag.includes(`href="${officePath}"`));
    assert.ok(officeLink, 'the central-office entry has a real destination');
    assert.match(officeLink, /aria-current="page"/);
  }

  const legacyRequisites = {
    companyName: 'Старая тестовая организация', kpp: '777777777', ogrn: '8888888888888',
    legalAddress: 'Старый адрес организации, 99', bankName: 'Тестовый банк прежних реквизитов',
  };
  state.contacts.requisites = structuredClone(legacyRequisites);
  const legacyRequisitesPage = await fetch(origin + officePath);
  assert.equal(legacyRequisitesPage.status, 200);
  const legacyMain = publicMain(await legacyRequisitesPage.text());
  assert.match(legacyMain, /Реквизиты физического лица/);
  assert.ok(legacyMain.includes(legacyRequisites.bankName), 'bank details remain usable without a person name');
  for (const field of ['companyName', 'kpp', 'ogrn', 'legalAddress']) {
    assert.ok(!legacyMain.includes(legacyRequisites[field]), `legacy ${field} is not published as personal data`);
  }

  const adminPage = await fetch(origin + '/admin/contacts', { headers: adminHeaders });
  assert.equal(adminPage.status, 200);
  const adminHtml = await adminPage.text();
  for (const name of [
    'latitude', 'longitude', 'mapZoom', 'requisites[fullName]', 'requisites[inn]', 'requisites[address]',
    'requisites[bankName]', 'requisites[bik]', 'requisites[account]', 'requisites[correspondentAccount]', 'requisites[description]',
  ]) {
    assert.ok(adminHtml.includes(`name="${name}"`), `editable ${name}`);
  }
  assert.match(adminHtml, /Реквизиты физического лица/);
  assert.match(adminHtml, /Счёт получателя/);
  for (const field of ['companyName', 'kpp', 'ogrn', 'legalAddress']) {
    assert.ok(!adminHtml.includes(`name="requisites[${field}]"`), `legacy ${field} is not editable`);
    assert.ok(!adminHtml.includes(legacyRequisites[field]), `legacy ${field} is not reused in a personal field`);
  }
  const fullNameInput = adminHtml.match(/<input\b(?=[^>]*name="requisites\[fullName\]")[^>]*>/)[0];
  assert.match(fullNameInput, /value=""/, 'the organisation name is not converted into a person name');
  assert.doesNotMatch(fullNameInput, /\brequired\b/, 'a person name remains optional');

  const newAddress = 'Москва, Тестовая улица, 19 <img src=x onerror=alert(1)>';
  const personFullName = 'Тестовый Получатель & Пример <script>alert(2)</script>';
  const personAddress = 'Тестоград, Условная улица, 4 <img src=x onerror=alert(2)>';
  const updated = await submitAdmin({
    phone: '+7 (495) 765-43-21', email: 'hello@example.test', address: newAddress,
    officeTitle: 'Центральный офис', pageIntro: 'Добро пожаловать <script>alert(1)</script>',
    hours: 'Пн–Пт 10:00–19:00', postalAddress: '101000, Москва, а/я 77',
    latitude: '55,7522', longitude: '37,6156', mapZoom: '17',
    directionsIntro: 'Выберите удобный маршрут',
    carDirections: 'Въезд со стороны площади.\nПарковка у входа.',
    transportDirections: 'От метро пешком пять минут.', directionsUrl: 'https://example.test/office-directions.pdf',
    'requisites[fullName]': `  ${personFullName}  `, 'requisites[inn]': '001234567890',
    'requisites[address]': `  ${personAddress}  `,
    'requisites[bankName]': 'Тестовый банк', 'requisites[bik]': '012345678',
    'requisites[account]': '01234567890123456789', 'requisites[correspondentAccount]': '09876543210987654321',
    'requisites[description]': 'Условное назначение платежа',
  });
  assert.equal(updated.status, 302);
  assert.equal(updated.headers.get('location'), '/admin/contacts?saved=1');
  assert.equal(saveCount, 1);
  assert.equal(state.contacts.crmReference, 'preserve-contact-metadata');
  assert.equal(Array.isArray(state.contacts.requisites), false, 'personal requisites are stored in one object');
  assert.equal(state.contacts.requisites.fullName, personFullName);
  assert.equal(state.contacts.requisites.address, personAddress, 'the personal address is separate from the office address');
  assert.equal(state.contacts.requisites.inn, '001234567890', 'identifiers retain leading zeroes');
  assert.equal(state.contacts.requisites.bik, '012345678');
  assert.equal(state.contacts.requisites.account, '01234567890123456789');
  assert.equal(state.contacts.requisites.correspondentAccount, '09876543210987654321');
  assert.deepEqual(state.houses, originalProjects, 'editing contacts does not change the projects');

  const published = await fetch(origin + officePath);
  assert.equal(published.status, 200);
  const publishedHtml = await published.text();
  const main = publicMain(publishedHtml);
  const escapedFullName = 'Тестовый Получатель &amp; Пример &lt;script&gt;alert(2)&lt;/script&gt;';
  assert.equal(main.split(escapedFullName).length - 1, 1, 'the escaped person name is displayed once');
  assert.ok(main.includes('Тестоград, Условная улица, 4 &lt;img src=x onerror=alert(2)&gt;'));
  assert.match(main, /Реквизиты физического лица/);
  assert.match(main, /Счёт получателя/);
  for (const field of ['companyName', 'kpp', 'ogrn', 'legalAddress']) {
    assert.ok(!main.includes(legacyRequisites[field]), `legacy ${field} stays hidden after saving personal requisites`);
  }
  assert.ok(main.includes('001234567890'));
  assert.ok(main.includes('Тестовый банк'));
  assert.ok(main.includes('012345678'));
  assert.ok(main.includes('01234567890123456789'));
  assert.ok(main.includes('09876543210987654321'));
  assert.ok(main.includes('Условное назначение платежа'));
  assert.ok(main.includes('Пн–Пт 10:00–19:00'));
  assert.ok(main.includes('Въезд со стороны площади.'));
  assert.ok(main.includes('От метро пешком пять минут.'));
  assert.ok(main.includes('https://example.test/office-directions.pdf'));
  assert.doesNotMatch(publishedHtml, /<img src=x onerror=alert\([12]\)>|<script>alert\([12]\)<\/script>/);
  const publishedMap = mapUrl(main);
  assert.equal(publishedMap.hostname, 'www.google.com');
  assert.equal(publishedMap.searchParams.get('q').replace(/\s+/g, ''), '55.7522,37.6156');
  assert.equal(publishedMap.searchParams.get('z'), '17');
  assert.equal(publishedMap.searchParams.get('output'), 'embed');

  const beforeInvalid = structuredClone(state);
  for (const badValues of [
    { latitude: '55', longitude: '' },
    { latitude: '91', longitude: '37' },
    { latitude: '55', longitude: '-181' },
    { mapZoom: 'Infinity' },
    { directionsUrl: 'javascript:alert(1)' },
    { 'requisites[fullName][invalid]': 'object' },
    { 'requisites[address][invalid]': 'object' },
    { 'requisites[fullName]': 'x'.repeat(301) },
    { 'requisites[address]': 'x'.repeat(1001) },
  ]) {
    const invalid = await submitAdmin({ phone: '+7 (495) 000-00-00', ...badValues });
    assert.equal(invalid.status, 400, JSON.stringify(badValues));
    assert.deepEqual(state, beforeInvalid, 'invalid contact updates are atomic');
  }
  assert.equal(saveCount, 1);

  const newFields = structuredClone(state.contacts);
  const oldForm = await submitAdmin({ phone: '+7 (495) 333-22-11', email: 'updated@example.test', address: 'Москва, Новый адрес, 5' });
  assert.equal(oldForm.status, 302);
  const expectedAfterOldForm = { ...newFields, phone: '+7 (495) 333-22-11', email: 'updated@example.test', address: 'Москва, Новый адрес, 5' };
  assert.deepEqual(state.contacts, expectedAfterOldForm, 'previously opened three-field forms preserve office settings and requisites');
  assert.equal(saveCount, 2);

  const clearedName = await submitAdmin({ 'requisites[fullName]': '' });
  assert.equal(clearedName.status, 302, 'a person name can be left blank');
  assert.equal(state.contacts.requisites.fullName, '');
  assert.equal(state.contacts.requisites.account, '01234567890123456789');
  const namelessMain = publicMain(await (await fetch(origin + officePath)).text());
  assert.ok(!namelessMain.includes(escapedFullName));
  assert.ok(namelessMain.includes('01234567890123456789'), 'bank details remain visible without a person name');
  assert.equal(saveCount, 3);

  const valid = await submitEnquiry({ name: '  Посетитель офиса  ', email: 'visitor@example.test', message: 'Хочу обсудить проект дома и время встречи.', consent: '1' });
  assert.equal(valid.status, 302);
  assert.equal(valid.headers.get('location'), `${officePath}?sent=1#form`);
  assert.equal(storedLeads.length, 1);
  assert.equal(storedLeads[0].name, 'Посетитель офиса');
  assert.match(storedLeads[0].details, /Центральный офис/);
  assert.match(storedLeads[0].details, /Хочу обсудить проект дома и время встречи\./);
  for (const invalidValues of [
    { name: 'Посетитель', email: 'visitor@example.test', message: 'Без согласия' },
    { name: 'Посетитель', email: 'visitor@example.test', message: 'x'.repeat(4001), consent: '1' },
    { name: 'Посетитель', email: 'visitor@example.test', 'message[invalid]': 'object', consent: '1' },
    { 'name[invalid]': 'object', email: 'visitor@example.test', consent: '1' },
    { name: 'Посетитель', 'phone[invalid]': 'object', email: 'visitor@example.test', consent: '1' },
    { name: 'Посетитель', phone: '+7 (900) 123-45-67', 'email[invalid]': 'object', consent: '1' },
  ]) {
    const invalid = await submitEnquiry(invalidValues);
    assert.equal(invalid.status, 302);
    assert.equal(invalid.headers.get('location'), `${officePath}?error=1#form`);
    assert.equal(storedLeads.length, 1, 'invalid enquiries are not persisted');
  }
  const callbackOnly = await submitEnquiry({ name: 'Запись на встречу', phone: '+7 (900) 123-45-67', consent: '1' });
  assert.equal(callbackOnly.status, 302);
  assert.equal(callbackOnly.headers.get('location'), `${officePath}?sent=1#form`);
  assert.equal(storedLeads.length, 2, 'a message is optional when requesting a callback');
  assert.match(storedLeads.at(-1).details, /Центральный офис/);
  assert.equal(enquiryCount, 8, 'the regression checks stay within the public form rate limit');
  const success = await fetch(origin + officePath + '?sent=1');
  assert.equal(success.status, 200);
  assert.match(await success.text(), /role="status"/);
  const error = await fetch(origin + officePath + '?error=1');
  assert.equal(error.status, 200);
  assert.match(await error.text(), /role="alert"/);
});

test('tiny and zero office coordinates survive an editor round trip without changing the map location', () => {
  const { getOfficeContacts, normalizeOfficeContacts, OfficeContactsValidationError } = require('../src/utils/officeContacts');
  const original = { phone: '+7 (495) 123-45-67', address: 'Адрес, который не должен заменить координаты' };
  const saved = normalizeOfficeContacts({ latitude: '0.0000001', longitude: '0', mapZoom: '15' }, original);
  const displayed = getOfficeContacts({ contacts: saved });
  const savedAgain = normalizeOfficeContacts({
    latitude: displayed.latitude, longitude: displayed.longitude, mapZoom: String(displayed.mapZoom),
  }, saved);
  const displayedAgain = getOfficeContacts({ contacts: savedAgain });
  for (const office of [displayed, displayedAgain]) {
    for (const [field, query] of [['mapEmbedUrl', 'q'], ['mapLinkUrl', 'query'], ['drivingUrl', 'destination'], ['transitUrl', 'destination']]) {
      const url = new URL(office[field]);
      const coordinates = url.searchParams.get(query).split(',').map(Number);
      assert.deepEqual(coordinates, [1e-7, 0], `${field} retains the exact configured location`);
    }
  }
  for (const [latitude, longitude] of [['Infinity', '0'], ['NaN', '0'], ['1e309', '0'], ['9.1e1', '0'], ['0', '-1.81e2']]) {
    assert.throws(() => normalizeOfficeContacts({ latitude, longitude }, savedAgain), OfficeContactsValidationError);
  }
});
