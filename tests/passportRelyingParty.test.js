'use strict';

const assert = require('assert');
const { FIXTURE_SEED } = require('@fabric/core/constants');
const { importSeed, deriveAccount } = require('@fabric/core/types/key');
const { signAssertion, pairwiseIdentityKey } = require('@fabric/core/types/passport');
const { fabricIdentityIdFromPubkeyHex } = require('@fabric/core/functions/fabricIdentitySchnorr');
const {
  hashSecret,
  createMemoryStore,
  createPassportRelyingParty
} = require('../functions/passportRelyingParty');

const SITE = 'https://site.example';
const OTHER_SITE = 'https://other.example';
const ACCOUNT = deriveAccount(importSeed(FIXTURE_SEED), { account: 0, network: 'regtest' });
// Passport signs in with one identity per site (core `pairwiseIdentityKey`).
const ACCOUNT_AT_SITE = pairwiseIdentityKey(ACCOUNT.identity.key, { origin: SITE });

function sign (issued, params = {}) {
  return signAssertion(Object.assign({
    challenge: issued.challenge,
    origin: issued.origin,
    signer: 'passport',
    network: 'regtest'
  }, params), ACCOUNT.identity.key).uri;
}

function party (settings = {}) {
  return createPassportRelyingParty(Object.assign({
    pinnedOrigins: [SITE],
    network: 'regtest',
    production: false
  }, settings));
}

describe('passportRelyingParty', function () {
  it('refuses to start in production without pinned origins', function () {
    assert.throws(() => createPassportRelyingParty({ production: true }), /pinnedOrigins/);
    assert.throws(() => createPassportRelyingParty({ production: true, pinnedOrigins: ['not a url'] }), /pinnedOrigins/);
  });

  it('keeps issuing for an origin that already holds many live challenges', async function () {
    const rp = party();
    const first = await rp.issueChallenge({ origin: SITE });
    for (let i = 0; i < 100; i++) await rp.issueChallenge({ origin: SITE });
    const last = await rp.issueChallenge({ origin: SITE });
    assert.strictEqual((await rp.redeem(first.bindingSecret, sign(first))).ok, true);
    assert.strictEqual((await rp.redeem(last.bindingSecret, sign(last))).ok, true);
  });

  it('limits unredeemed challenges per client, and frees one when it is redeemed', async function () {
    const rp = party({ pendingChallengesPerClient: 2 });
    const a = await rp.issueChallenge({ origin: SITE, client: 'a' });
    await rp.issueChallenge({ origin: SITE, client: 'a' });
    await assert.rejects(rp.issueChallenge({ origin: SITE, client: 'a' }), (err) => err.status === 429);
    assert.ok(await rp.issueChallenge({ origin: SITE, client: 'b' }), 'another client is unaffected');
    assert.strictEqual((await rp.redeem(a.bindingSecret, sign(a))).ok, true);
    assert.ok(await rp.issueChallenge({ origin: SITE, client: 'a' }), 'a redeemed challenge makes room');
  });

  it('keeps an identity to its own session quota, ending its oldest session', async function () {
    const rp = party({ sessionsPerIdentity: 2 });
    const tokens = [];
    for (let i = 0; i < 3; i++) {
      const issued = await rp.issueChallenge({});
      tokens.push((await rp.issueSession(await rp.redeem(issued.bindingSecret, sign(issued)))).token);
    }
    assert.strictEqual(await rp.readSession(tokens[0]), null, 'the oldest session ended');
    assert.ok(await rp.readSession(tokens[1]));
    assert.ok(await rp.readSession(tokens[2]));
    await rp.revokeSession(tokens[1]);
    const issued = await rp.issueChallenge({});
    const fourth = (await rp.issueSession(await rp.redeem(issued.bindingSecret, sign(issued)))).token;
    assert.ok(await rp.readSession(tokens[2]), 'a revoked session frees its slot');
    assert.ok(await rp.readSession(fourth));
  });

  it('issues challenges only for pinned origins', async function () {
    const rp = party({ pinnedOrigins: [SITE, OTHER_SITE] });
    assert.strictEqual((await rp.issueChallenge({ origin: `${SITE}/path` })).origin, SITE);
    await assert.rejects(rp.issueChallenge({ origin: 'https://evil.example' }), /not pinned/);
    await assert.rejects(rp.issueChallenge({}), /not pinned/);
    const single = party();
    assert.strictEqual((await single.issueChallenge({})).origin, SITE);
  });

  it('allows loopback origins only when nothing is pinned outside production', async function () {
    const rp = createPassportRelyingParty({ production: false });
    assert.strictEqual((await rp.issueChallenge({ origin: 'http://127.0.0.1:8080' })).origin, 'http://127.0.0.1:8080');
    await assert.rejects(rp.issueChallenge({ origin: SITE }), /not pinned/);
  });

  it('redeems an assertion once, with its binding secret', async function () {
    const rp = party();
    const issued = await rp.issueChallenge({});
    const assertion = sign(issued);
    const verified = await rp.redeem(issued.bindingSecret, assertion);
    assert.strictEqual(verified.ok, true, verified.error);
    assert.strictEqual(verified.origin, SITE);
    assert.strictEqual(verified.identity.pubkey, ACCOUNT_AT_SITE.pubkey);
    const again = await rp.redeem(issued.bindingSecret, assertion);
    assert.strictEqual(again.ok, false);
  });

  it('refuses a stolen assertion without the binding secret', async function () {
    const rp = party();
    const issued = await rp.issueChallenge({});
    const assertion = sign(issued);
    const attacker = await rp.issueChallenge({});
    assert.strictEqual((await rp.redeem(attacker.bindingSecret, assertion)).ok, false);
    assert.strictEqual((await rp.redeem('', assertion)).ok, false);
    assert.strictEqual((await rp.redeem('ff'.repeat(32), assertion)).ok, false);
  });

  it('lets exactly one of two concurrent redeems through', async function () {
    const rp = party();
    const issued = await rp.issueChallenge({});
    const assertion = sign(issued);
    const results = await Promise.all([
      rp.redeem(issued.bindingSecret, assertion),
      rp.redeem(issued.bindingSecret, assertion)
    ]);
    assert.strictEqual(results.filter((r) => r.ok).length, 1);
  });

  it('spends the challenge even when the assertion fails', async function () {
    const rp = party();
    const issued = await rp.issueChallenge({});
    const wrong = await rp.issueChallenge({});
    assert.strictEqual((await rp.redeem(issued.bindingSecret, sign(wrong))).ok, false);
    assert.strictEqual((await rp.redeem(issued.bindingSecret, sign(issued))).ok, false);
  });

  it('accepts a wallet disclosure only when the challenge asked for it', async function () {
    const rp = party();
    const plain = await rp.issueChallenge({});
    assert.throws(() => sign(plain, { disclose: ['wallet'], wallet: ACCOUNT.wallet }), /did not ask for wallet/);
    const asked = await rp.issueChallenge({ request: ['wallet'] });
    const ok = await rp.redeem(asked.bindingSecret, sign(asked, { disclose: ['wallet'], wallet: ACCOUNT.wallet }));
    assert.strictEqual(ok.ok, true, ok.error);
    assert.strictEqual(ok.wallet.segwit.xpub.slice(0, 4), 'tpub');
  });

  it('refuses a new record instead of dropping one already stored', async function () {
    const store = createMemoryStore({ max: 2 });
    await store.put('a', { n: 1, expiresAt: Date.now() + 60_000 });
    await store.put('b', { n: 2, expiresAt: Date.now() + 60_000 });
    await assert.rejects(() => store.put('c', { n: 3, expiresAt: Date.now() + 60_000 }), /too many pending records/);
    assert.strictEqual((await store.get('a')).n, 1);
    assert.strictEqual((await store.get('b')).n, 2);
    await store.put('a', { n: 4, expiresAt: Date.now() + 60_000 });
    assert.strictEqual((await store.get('a')).n, 4);
  });

  it('keeps sessions under hashed tokens and revokes them', async function () {
    const sessionStore = createMemoryStore();
    const keys = [];
    const put = sessionStore.put;
    sessionStore.put = async (key, value) => {
      keys.push(key);
      return put(key, value);
    };
    const rp = party({ sessionStore });
    const issued = await rp.issueChallenge({});
    const verified = await rp.redeem(issued.bindingSecret, sign(issued));
    const { token, session } = await rp.issueSession(verified, { member: 'm1' });
    assert.deepStrictEqual(keys, [hashSecret(token)]);
    assert.strictEqual(session.member, 'm1');
    assert.strictEqual((await rp.readSession(token)).identityId, fabricIdentityIdFromPubkeyHex(ACCOUNT_AT_SITE.pubkey));
    assert.strictEqual(await rp.readSession(keys[0]), null);
    const view = rp.sessionView(session);
    assert.strictEqual(JSON.stringify(view).includes(token), false);
    await rp.revokeSession(token);
    assert.strictEqual(await rp.readSession(token), null);
  });

  it('expires sessions', async function () {
    let clock = Date.now();
    const rp = party({ now: () => clock, sessionTtlMs: 1000 });
    const issued = await rp.issueChallenge({});
    const verified = await rp.redeem(issued.bindingSecret, sign(issued, { now: clock }));
    const { token } = await rp.issueSession(verified);
    clock += 1001;
    assert.strictEqual(await rp.readSession(token), null);
  });
});
