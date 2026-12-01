'use strict';

const assert = require('assert');
const FabricDistributedExecutionHTTP = require('../types/distributedExecutionHttp');

describe('types/distributedExecutionHttp', function () {
  it('bind registers routes when callbacks provided', function () {
    const routes = [];
    const server = {
      _addRoute (method, path, handler) {
        routes.push({ method, path });
      }
    };
    const mod = new FabricDistributedExecutionHTTP({
      getManifest: async () => ({ version: 1 }),
      getEpochStatus: async () => ({ ok: true }),
      listPendingBeaconEpochSignatures: async () => ({ type: 'PendingBeaconEpochSignatures', rounds: [] }),
      submitBeaconEpochSignature: async () => ({ status: 'success' }),
      getSidechainState: async () => ({ clock: 0 }),
      submitSidechainStatePatch: async () => ({ ok: true }),
      getSidechainJournal: async () => ({ entries: [] }),
      getSidechainSnapshots: async () => ({ snapshots: [] })
    });
    mod.bind(server);
    assert.ok(routes.some((r) => r.path === '/services/distributed/manifest'));
    assert.ok(routes.some((r) => r.path === '/services/distributed/epoch'));
    assert.ok(routes.some((r) => r.method === 'GET' && r.path === '/services/distributed/epoch/signatures'));
    assert.ok(routes.some((r) => r.method === 'POST' && r.path === '/services/distributed/epoch/signatures'));
    assert.ok(routes.some((r) => r.method === 'GET' && r.path === '/services/distributed/sidechain'));
    assert.ok(routes.some((r) => r.method === 'GET' && r.path === '/services/distributed/statechain'));
    assert.ok(routes.some((r) => r.method === 'POST' && r.path === '/services/distributed/sidechain/patches'));
    assert.ok(routes.some((r) => r.method === 'POST' && r.path === '/services/distributed/statechain/patches'));
    assert.ok(routes.some((r) => r.method === 'GET' && r.path === '/services/distributed/sidechain/journal'));
    assert.ok(routes.some((r) => r.method === 'GET' && r.path === '/services/distributed/statechain/journal'));
    assert.ok(routes.some((r) => r.method === 'GET' && r.path === '/services/distributed/sidechain/snapshots'));
    assert.ok(routes.some((r) => r.method === 'GET' && r.path === '/services/distributed/statechain/snapshots'));
  });

  it('serves a program, one debug step, and a contract block', async function () {
    const handlers = {};
    const server = {
      _addRoute (method, path, handler) {
        handlers[method + ' ' + path] = handler;
      }
    };
    const mod = new FabricDistributedExecutionHTTP({
      getProgram: async () => ({ kind: 'tapscript', scriptHex: '51' }),
      debugProgram: async (body) => ({ ok: true, op: 'OP_1', stack: ['01'], source: body.source }),
      submitContractBlock: async () => ({ ok: true, type: 'SIDECHAIN_STATE_PATCH' })
    });
    mod.bind(server);
    const res = {
      statusCode: 0,
      body: null,
      setHeader () {},
      status (code) { this.statusCode = code; return this; },
      send (text) { this.body = JSON.parse(text); }
    };
    await handlers['GET /services/distributed/program']({}, res);
    assert.strictEqual(res.body.scriptHex, '51');
    const debug = {
      statusCode: 0,
      body: null,
      setHeader () {},
      status (code) { this.statusCode = code; return this; },
      send (text) { this.body = JSON.parse(text); }
    };
    await handlers['POST /services/distributed/debug']({ body: { source: 'OP_1' } }, debug);
    assert.strictEqual(debug.statusCode, 200);
    assert.strictEqual(debug.body.op, 'OP_1');
    const block = {
      statusCode: 0,
      body: null,
      setHeader () {},
      status (code) { this.statusCode = code; return this; },
      send (text) { this.body = JSON.parse(text); }
    };
    await handlers['POST /services/distributed/sidechain/blocks']({ body: {} }, block);
    assert.strictEqual(block.body.type, 'SIDECHAIN_STATE_PATCH');
  });
});
