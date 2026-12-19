'use strict';

const assert = require('assert');
const HTTPServer = require('../types/server');

function fakeResponse () {
  const headers = { 'x-powered-by': 'Express' };
  return {
    headers,
    header (name, value) { headers[String(name).toLowerCase()] = value; return this; },
    setHeader (name, value) { headers[String(name).toLowerCase()] = value; },
    getHeader (name) { return headers[String(name).toLowerCase()]; },
    removeHeader (name) { delete headers[String(name).toLowerCase()]; }
  };
}

describe('security.poweredBy', function () {
  this.timeout(20000);

  it('names @fabric/http by default', function () {
    const server = new HTTPServer({ listen: false });
    const res = fakeResponse();
    let called = 0;
    server._headerMiddleware({ headers: {} }, res, () => called++);
    assert.strictEqual(called, 1);
    assert.strictEqual(res.headers['x-powered-by'], '@fabric/http');
  });

  it('names no stack, Express included, when false', function () {
    const server = new HTTPServer({ listen: false, security: { poweredBy: false } });
    const res = fakeResponse();
    let called = 0;
    server._headerMiddleware({ headers: {} }, res, () => called++);
    assert.strictEqual(called, 1);
    assert.strictEqual(res.headers['x-powered-by'], undefined);
  });
});
