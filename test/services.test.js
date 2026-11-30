const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const { SERVICE_PAGES } = require('../src/data/services');

const servicePaths = [
  '/services/customer-journey',
  '/individual-planning',
  '/services/full-size-layouts',
  '/services/construction',
  '/services/construction/wood',
  '/services/construction/stone',
  '/services/engineering-systems',
  '/services/engineering-systems/heating',
  '/services/engineering-systems/external-networks',
  '/services/engineering-systems/ventilation',
  '/services/engineering-systems/water-supply',
  '/services/finishing',
  '/services/finishing/wood-painting',
  '/services/finishing/interior',
  '/services/finishing/exterior',
  '/services/finishing/stone-facades',
];

function serviceMenus(html) {
  return html.split('</header>')[0].split('data-services-menu').slice(1).map((menu) => menu.split('</details>')[0]);
}

function links(html) {
  return [...html.matchAll(/<a\b[^>]*>/g)].map(([tag]) => ({
    href: tag.match(/href="([^"]+)"/)[1],
    current: tag.includes('aria-current="page"'),
  }));
}

function attr(tag, name) {
  return tag.match(new RegExp(`${name}="([^"]+)"`))?.[1];
}

test('services have separate pages, accessible nested navigation and service-specific enquiries', async (t) => {
  const content = require('../src/data/content.json');
  const savedLeads = [];
  const store = require('../src/data/store');
  const leads = require('../src/data/leadsStore');
  t.mock.method(store, 'getContent', async () => structuredClone(content));
  t.mock.method(leads, 'addLead', async (lead) => savedLeads.push(lead));
  const express = require('express');
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use(express.urlencoded({ extended: true }));
  app.use('/', require('../src/routes/public'));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;

  const homepage = await fetch(origin + '/');
  assert.equal(homepage.status, 200);
  const header = (await homepage.text()).split('</header>')[0];
  const menus = serviceMenus(header);
  assert.equal(menus.length, 2, 'desktop and mobile navigation');
  assert.equal(new Set(servicePaths).size, 16);
  for (const menu of menus) {
    assert.deepEqual(links(menu).map(({ href }) => href), servicePaths);
    const toggles = [...menu.matchAll(/<button\b[^>]*data-services-toggle[^>]*>/g)].map(([tag]) => tag);
    assert.equal(toggles.length, 3, 'construction, engineering and finishing expand separately');
    for (const toggle of toggles) {
      assert.equal(attr(toggle, 'type'), 'button');
      assert.ok(attr(toggle, 'aria-label'));
      assert.equal(attr(toggle, 'aria-expanded'), 'false');
      const controlled = attr(toggle, 'aria-controls');
      assert.ok(controlled);
      const targets = [...header.matchAll(/<ul\b[^>]*>/g)].filter(([tag]) => attr(tag, 'id') === controlled);
      assert.equal(targets.length, 1, 'each toggle must control exactly one list across both menus');
      assert.match(targets[0][0], /\bhidden\b/);
    }
  }
  const ids = [...header.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id);
  assert.equal(ids.length, new Set(ids).size, 'desktop and mobile must not duplicate control IDs');
  assert.doesNotMatch(header, /href="\/individual-planning" class="main-nav__all/);

  for (const servicePath of servicePaths.filter((href) => href.startsWith('/services/'))) {
    const service = SERVICE_PAGES.find(({ href }) => href === servicePath);
    assert.ok(service, servicePath);
    const response = await fetch(origin + servicePath);
    assert.equal(response.status, 200, servicePath);
    const html = await response.text();
    assert.ok(html.includes(`<h1 id="service-title">${service.pageTitle || service.title}</h1>`), servicePath);
    assert.ok(html.includes(`name="returnTo" value="${servicePath}"`));
    for (const menu of serviceMenus(html)) {
      assert.match(menu, /<summary class="projects-menu__trigger is-active">Услуги/);
      assert.deepEqual(links(menu).filter(({ current }) => current).map(({ href }) => href), [servicePath]);
      const expanded = [...menu.matchAll(/<button\b[^>]*aria-expanded="true"[^>]*>/g)].map(([tag]) => tag);
      assert.equal(expanded.length, service.parent || service.children ? 1 : 0);
      if (expanded.length) {
        const listId = attr(expanded[0], 'aria-controls');
        const lists = [...menu.matchAll(/(<ul\b[^>]*>)([\s\S]*?)<\/ul>/g)];
        const activeList = lists.find(([, tag]) => attr(tag, 'id') === listId);
        assert.ok(activeList);
        assert.doesNotMatch(activeList[1], /\bhidden\b/);
        if (service.parent) assert.ok(links(activeList[2]).some(({ href, current }) => href === servicePath && current));
      }
    }
    const main = html.split('<main')[1].split('</main>')[0];
    if (service.parent) assert.ok(links(main).some(({ href }) => href === service.parent.href), 'child breadcrumb links to its parent');
    if (service.children) {
      assert.match(main, /Направления/);
      for (const child of service.children) assert.ok(links(main).some(({ href }) => href === child.href));
    }
  }
  const individual = await fetch(origin + '/individual-planning');
  assert.equal(individual.status, 200);
  assert.match(await individual.text(), /name="area"/);
  assert.equal((await fetch(origin + '/services/missing')).status, 404);
  assert.equal((await fetch(origin + '/services/land-selection')).status, 404);
  assert.equal((await fetch(origin + '/services/site-inspection')).status, 404);
  assert.equal((await fetch(origin + '/services/engineering-systems/missing')).status, 404);
  assert.equal((await fetch(origin + '/services/construction/wood/extra')).status, 404);

  // Representative parent and leaf pages retain the precise service in the lead.
  for (const [servicePath, title] of [
    ['/services/construction', 'Строительство'],
    ['/services/construction/wood', 'Строительство деревянных домов'],
    ['/services/engineering-systems/heating', 'Отопление'],
    ['/services/finishing/stone-facades', 'Отделка фасадов каменных домов'],
  ]) {
    const submitted = await fetch(origin + '/request', {
      method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ name: 'Клиент', email: 'client@example.com', returnTo: servicePath }),
    });
    assert.equal(submitted.status, 302);
    assert.equal(submitted.headers.get('location'), `${servicePath}?sent=1#form`);
    assert.equal(savedLeads.at(-1).details, `Услуга: ${title}`);
  }
  assert.equal(savedLeads.length, 4);
  const invalid = await fetch(origin + '/request', {
    method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ name: '', email: 'invalid', returnTo: '/services/engineering-systems/heating' }),
  });
  assert.equal(invalid.status, 302);
  assert.equal(invalid.headers.get('location'), '/services/engineering-systems/heating?error=1#form');
  assert.equal(savedLeads.length, 4);
  const errorPage = await fetch(origin + '/services/engineering-systems/heating?error=1');
  assert.equal(errorPage.status, 200);
  assert.match(await errorPage.text(), /id="toastError" role="alert"/);
  const successPage = await fetch(origin + '/services/construction/wood?sent=1');
  assert.equal(successPage.status, 200);
  assert.match(await successPage.text(), /id="toast" role="status"/);
});
