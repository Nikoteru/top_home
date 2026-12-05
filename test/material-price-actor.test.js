const assert = require('node:assert/strict');
const test = require('node:test');
const { resolveMaterialPriceActor } = require('../src/utils/materialPriceActor');

test('price author uses the authenticated login snapshot and ignores body/header identities', async () => {
  const req = {
    session: { isAdmin: true, adminRole: 'superadmin', adminUsername: 'verified-login' },
    body: { actor: { type: 'robot' }, username: 'forged-login', adminRole: 'admin' },
    headers: { 'x-user': 'forged-login' },
  };
  const actor = await resolveMaterialPriceActor(req, {
    getAdmin: () => { throw new Error('A verified login does not need an account lookup'); },
  });
  assert.deepEqual(actor, { type: 'user', id: 'superadmin', role: 'superadmin', username: 'verified-login' });
  req.session.adminUsername = 'renamed-login';
  assert.equal(actor.username, 'verified-login', 'An existing event author must remain a snapshot');
});

test('legacy authenticated sessions resolve the account server-side without logging out', async () => {
  const calls = [];
  const req = { session: { isAdmin: true, adminRole: 'admin' } };
  const actor = await resolveMaterialPriceActor(req, { getAdmin: async (role) => {
    calls.push(role);
    return { username: 'existing-account' };
  } });
  assert.deepEqual(calls, ['admin']);
  assert.deepEqual(actor, { type: 'user', id: 'admin', role: 'admin', username: 'existing-account' });
  assert.equal(req.session.isAdmin, true);
  assert.deepEqual(await resolveMaterialPriceActor({ session: { isAdmin: true } }, {
    getAdmin: (role) => { assert.equal(role, 'admin'); return { username: 'legacy-account' }; },
  }), { type: 'user', id: 'admin', role: 'admin', username: 'legacy-account' });
});

test('unverified or unavailable identities are never assigned a fabricated user or robot', async () => {
  for (const session of [undefined, {}, { isAdmin: false, adminUsername: 'unverified' },
    { isAdmin: true, adminRole: 'forged-role', adminUsername: 'unverified' }]) {
    assert.deepEqual(await resolveMaterialPriceActor({ session }, {
      getAdmin: () => { throw new Error('No account lookup for an unauthenticated request'); },
    }), { type: 'unknown' });
  }
  assert.deepEqual(await resolveMaterialPriceActor({ session: { isAdmin: true, adminRole: 'admin' } }, {
    getAdmin: () => null,
  }), { type: 'unknown' });
});
