/**
 * # Fabric HTTP Server
 * Implements an HTTP-capable server for a Fabric Application.
 */
'use strict';

// Constants
const {
  HTTP_SERVER_PORT,
  HTTPS_SERVER_PORT,
  MAXIMUM_PING,
  P2P_SESSION_ACK,
  WEBSOCKET_KEEPALIVE
} = require('../constants');

// Dependencies
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const merge = require('lodash.merge');
const pluralize = require('pluralize');

// TODO: remove Express entirely...
const express = require('express');
const session = require('express-session');
const flasher = require('express-flash');
// TODO: check with Riddle about this
const parsers = require('body-parser');
const monitor = require('fast-json-patch');
const extractor = require('express-bearer-token');
const stoppable = require('stoppable');

// GraphQL
// const { GraphQLSchema, GraphQLObjectType, GraphQLString } = require('graphql');
// const graphql = require('graphql-http/lib/use/http').createHandler;

// Pathing
const { pathToRegexp, parse: parsePath } = require('path-to-regexp');

// Fabric Core constants (AMP wire)
const { MAGIC_BYTES, HEADER_SIZE } = require('@fabric/core/constants');

// Fabric Types
const Actor = require('@fabric/core/types/actor');
const Collection = require('@fabric/core/types/collection');
const Key = require('@fabric/core/types/key');
// const Resource = require('@fabric/core/types/resource');
const Service = require('@fabric/core/types/service');
const Message = require('@fabric/core/types/message');
const Entity = require('@fabric/core/types/entity');
const State = require('@fabric/core/types/state');
const Peer = require('@fabric/core/types/peer');
const Store = require('@fabric/core/types/store');

// Internal Types
const FabricResource = require('./resource');
const auth = require('../middlewares/auth');
const payments = require('../middlewares/payments');

// Internal Components
// const App = require('./app');
// const Client = require('./client');
// const Component = require('./component');
// const Browser = require('./browser');
const SPA = require('./spa');
const { assertKnownComponents } = require('../functions/componentCatalog');

// Dependencies
const WebSocket = require('ws');
const messageTransport = require('../functions/fabricMessageTransport');
const jsonRpcTransport = require('../functions/fabricJsonRpcTransport');
const webrtcInterop = require('../functions/fabricWebRtcInterop');
const {
  PASSPORT_REQUEST_HEADER,
  isPassportPeerFrame,
  createPassportPeerHttp
} = require('../functions/passportPeer');
const { PASSPORT_REPLAY_LIMIT, PASSPORT_REPLAY_LIMIT_CODE } = require('../functions/passportPeerRequest');
const { originList, webSocketOriginAllowed } = require('../functions/webSocketOrigin');
const { attachFrameAncestors } = require('../functions/spaFrameAncestors');

/**
 * Key for the verified call context (`{ passport, connection }`) on a call
 * object. Calls are also built from client JSON, which cannot carry a Symbol
 * key, so only server code can vouch for a caller.
 * @private
 */
const CALL_CONTEXT = Symbol('FabricHTTPServer.callContext');

/** Body-parser `verify`: keep the bytes of a request signed as a Passport peer session. */
function keepSignedBody (req, res, buf) {
  if (req.headers && req.headers[PASSPORT_REQUEST_HEADER]) req.rawBody = Buffer.from(buf);
}
const { resolveJsonBodyLimitForRequest } = require('../functions/jsonBodyLimit');
const {
  buildApplicationResourceContract
} = require('../functions/applicationResourceContract');

/** First four bytes of every Fabric AMP frame on the wire (binary WebSocket payloads must match). */
const FABRIC_AMP_MAGIC = Buffer.from(
  MAGIC_BYTES.toString(16).padStart(8, '0'),
  'hex'
);

function bufferStartsWithFabricAmpMagic (buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf.subarray(0, 4).equals(FABRIC_AMP_MAGIC);
}

/**
 * Resolve `relativeCandidate` under `staticRoot` and reject `..` / absolute escape attempts.
 * @param {string} relativeCandidate
 * @param {string} staticRoot
 * @returns {string|null} Absolute path, or null if unsafe / invalid.
 */
function resolvedPathUnderStaticRoot (relativeCandidate, staticRoot) {
  if (relativeCandidate == null) return null;
  const s = path.basename(String(relativeCandidate)).trim();
  if (!s || s.includes('\0')) return null;
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(s)) return null;
  const root = String(staticRoot || '').trim();
  if (!root) return null;
  // s is a single vetted path segment; avoid path.join so security scanners do not treat s as tainted for join/resolve.
  const normRoot = path.normalize(root);
  const full = normRoot.endsWith(path.sep) ? normRoot + s : normRoot + path.sep + s;
  const rel = path.relative(normRoot, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

function safeFileComponent (input, fallback) {
  const candidate = path.basename(String(input || '')).trim();
  if (!candidate) return fallback;
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(candidate)) return fallback;
  return candidate;
}

/**
 * Concrete paths for `template`, one per combination of its optional groups,
 * with every parameter and wildcard set to a sample sha256 hex (blob routes
 * only answer 64-hex hashes).
 * @private
 */
function sampleRoutePaths (template) {
  const sample = '0123456789abcdef'.repeat(4);
  const expand = (tokens) => tokens.reduce((paths, token) => {
    if (token.type === 'group') {
      const inner = expand(token.tokens);
      return paths.flatMap((p) => [p].concat(inner.map((i) => p + i)));
    }
    const text = token.type === 'text' ? token.value : sample;
    return paths.map((p) => p + text);
  }, ['']);
  try {
    return expand(parsePath(template).tokens).slice(0, 256);
  } catch (_) {
    return [];
  }
}

/**
 * True when some request path could match both route templates.
 * @private
 */
function routeTemplatesOverlap (a, b) {
  const matchA = pathToRegexp(a).regexp;
  const matchB = pathToRegexp(b).regexp;
  return sampleRoutePaths(b).some((p) => matchA.test(p)) || sampleRoutePaths(a).some((p) => matchB.test(p));
}

function xmlEscape (value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * `express.send` can label theme fonts as `application/octet-stream`. With `X-Content-Type-Options: nosniff`
 * (set by many apps) Chromium/Electron may refuse to load @font-face resources; set explicit font MIME
 * types for common Fomantic (Semantic) theme files under /themes/…/assets/fonts/
 * @param {http.ServerResponse} res
 * @param {string} filePath
 */
function fabricHttpStaticSetHeaders (res, filePath) {
  if (!filePath) return;
  const ext = (path.extname(String(filePath)) || '').toLowerCase();
  if (ext === '.woff2') {
    res.setHeader('Content-Type', 'font/woff2');
  } else if (ext === '.woff') {
    res.setHeader('Content-Type', 'font/woff');
  } else if (ext === '.ttf') {
    res.setHeader('Content-Type', 'font/ttf');
  } else if (ext === '.eot') {
    res.setHeader('Content-Type', 'application/vnd.ms-fontobject');
  } else if (ext === '.otf') {
    res.setHeader('Content-Type', 'font/otf');
  } else if (ext === '.svg' && /[/\\]fonts[/\\]/.test(String(filePath))) {
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  }
}

/**
 * @param {http.ServerResponse} res
 * @param {string} filePath
 * @param {Function|null|undefined} [user] Callback `(res, filePath) => void`
 */
function mergeStaticSetHeaders (res, filePath, user) {
  if (typeof user === 'function') {
    try {
      user(res, filePath);
    } catch (_) { /* app hook should not take down static */ }
  }
  fabricHttpStaticSetHeaders(res, filePath);
}

/**
 * This package’s `assets/` (Fomantic **Fabric** theme, etc.): the second `express.static` root after the app’s `path`.
 * @returns {string|null}
 */
function resolveFabricHttpPackageAssetsDir () {
  try {
    const pkgRoot = path.join(__dirname, '..');
    const out = pkgRoot + path.sep + 'assets';
    const rel = path.relative(pkgRoot, out);
    if (rel.startsWith('..') || path.isAbsolute(rel) || rel !== 'assets') return null;
    return out;
  } catch (err) {
    return null;
  }
}

/**
 * True when the client’s first `Accept` is `text/html` (browser navigation / refresh), for SPA HTML shell.
 * @param {http.IncomingMessage} req
 * @returns {boolean}
 */
function acceptFirstHtmlNavigation (req) {
  const a = req.headers && req.headers.accept;
  if (typeof a !== 'string') return false;
  const first = a.split(',')[0].trim().toLowerCase().split(';')[0];
  return first === 'text/html';
}

function parseRequestPathname (rawUrl) {
  try {
    return new URL(rawUrl || '/', 'http://localhost').pathname || '/';
  } catch (_) {
    return '/';
  }
}

/**
 * Fabric Service for exposing an {@link Application} to clients over HTTP.
 * @extends Service
 */
class FabricHTTPServer extends Service {
  /**
   * Create an instance of the HTTP server.
   * @param {Object} [settings] Configuration values.
   * @param {String} [settings.name="FabricHTTPServer"] User-friendly name of this server.
   * @param {Number} [settings.port=9999] Port to listen for HTTP connections on.
   * @return {FabricHTTPServer} Fully-configured instance of the HTTP server.
   */
  constructor (settings = {}) {
    super(settings);

    // Assign defaults
    this.settings = merge({
      name: 'FabricHTTPServer',
      description: 'Service delivering a Fabric application across the HTTP protocol.',
      assets: 'assets',
      // TODO: document host as listening on all interfaces by default
      host: '0.0.0.0',
      key: null,
      path: './stores/server',
      port: HTTP_SERVER_PORT,
      listen: true,
      accessLog: 'access.log',
      resources: {},
      components: {},
      middlewares: {},
      redirects: {},
      routes: [],
      services: {
        audio: {
          address: '/devices/audio'
        }
      },
      seed: crypto.randomBytes(32).toString('hex'),
      sessions: false,
      state: {
        status: 'PAUSED'
      },
      websocket: {
        requireClientToken: false,
        clientToken: null
      },
      /** POST JSON-RPC over HTTP; same methods as WebSocket `JSONCall` when enabled. */
      jsonRpc: {
        enabled: false,
        // Canonical RPC endpoint for Fabric clients.
        paths: ['/services/rpc'],
        /** When true, HTTP JSON-RPC requires a verified bearer token (`request.authenticated`). */
        requireAuth: true
      },
      /** Passed to `express.static` (see `start()`). */
      static: {
        cacheSeconds: 0,
        dotfiles: 'ignore',
        etag: true,
        index: ['index.html'],
        fallthrough: true,
        immutable: false
      },
      spaFallback: false,
      spaFallbackExclude: null,
      spaFallbackIndex: 'index.html',
      /** When true, send `Access-Control-Allow-*` for browser clients. */
      cors: true,
      /** When true, use `compression` middleware if the package is installed. */
      compression: true,
      /** Sitemap generation settings for `/sitemap.xml`. */
      sitemap: {
        enabled: true,
        path: '/sitemap.xml',
        protocol: 'http',
        includeRoot: true,
        includeStaticIndex: true,
        includeCustomRoutes: true,
        includeResourceRoutes: true,
        includeJsonRpc: false,
        includeParameterized: false,
        urls: []
      },
      /**
       * HTTP 402 Payment Required — used only when routes mount `middlewares/payments`
       * and `enabled` is true (see `/services/test` when `exposePaymentTestRoute` is true).
       */
      payments: {
        enabled: false,
        amount: 0.01,
        currency: 'BTC',
        description: 'Fabric access',
        detail: 'Complete payment to continue.',
        /** When true with a BOLT11 on the invoice, add `WWW-Authenticate: L402 invoice="…"` (optional `macaroon`). */
        lightningL402: false,
        /** Full L402: base64 macaroon (optional; many deployments use header + bolt11 only first). */
        l402MacaroonBase64: null,
        /** Optional `{ documentId?, contentHashHex?, purchasePriceSats?, network? }` for `X-Fabric-Payment-Request`. */
        documentOffer: null,
        /** When true and `payments.enabled`, `GET /services/test` runs the payment wall before the demo body. */
        exposePaymentTestRoute: true
      },
      /** JSON-RPC `RegisterWebRTCPeer` / `ListWebRTCPeers` / `UnregisterWebRTCPeer` limits. */
      webrtc: {
        maxPeers: 256,
        idMaxLen: 128,
        labelMaxLen: 256,
        metaMaxJsonBytes: 16384,
        /**
         * When true, WebRTC registry RPC methods require a transport-authenticated call context
         * (`_isJsonRpcTransportAuthorized`) regardless of whether JSON-RPC auth is globally required.
         */
        requireTransportAuth: true
      },
      /**
       * Large JSON body limit for JSON-RPC / CreateDocument paths (override with
       * `FABRIC_HTTP_JSON_LIMIT`). Other routes use `jsonBodyLimitDefault` (100kb).
       */
      jsonBodyLimit: null,
      /** Default JSON body limit for non-large paths (`FABRIC_HTTP_JSON_LIMIT_DEFAULT`). */
      jsonBodyLimitDefault: null,
      /** Extra POST paths that may use `jsonBodyLimit` (always includes `/services/rpc`). */
      jsonBodyLargePaths: [],
      security: {
        resourceWriteAuthRequired: false
      }
    }, settings);

    this.settings.assets = settings.assets || settings.path || this.settings.assets || 'assets';
    this._webSocketOrigins = originList([].concat(
      (this.settings.websocket && this.settings.websocket.allowedOrigins) || [],
      (this.settings.passport && this.settings.passport.pinnedOrigins) || []
    ));

    this._rootKey = new Key(this.settings.key);

    this.connections = {};
    this.definitions = {};
    this.methods = {};
    this._methodOptions = {};
    /** Passport peer sessions (`functions/passportPeer`), when the host attaches one. */
    this._passportPeer = null;
    this._passportPeerHttp = null;
    this.stores = {};
    /** Resource instances keyed by name. */
    /** @type {Map<string, Resource>} */
    this.resources = new Map();
    this.subscriptions = new Map(); // Track subscriptions by path
    /**
     * Optional sync/async enricher for OPTIONS `/` Application Resource Contract.
     * Return `{ contract?, services?, status?, fabricCapabilities?, methods? }`.
     * @type {null|function(): (object|Promise<object>)}
     */
    this._optionsEnricher = null;

    // ## Fabric Agent
    // Establishes network connectivity with Fabric.  Manages peers, connections, and messages.
    this.agent = new Peer({
      listen: false,
      networking: true,
      peers: this.settings.peers,
      state: this.settings.state,
      upnp: false,
      xpub: this._rootKey.xpub
    });

    // this.browser = new Browser(this.settings);
    // TODO: compile & boot (load state) SPA (React + Redux?)
    this.app = new SPA(Object.assign({}, this.settings, {
      path: './stores/server-application'
    }));

    /* this.compiler = webpack({
      // webpack options
    }); */

    this.wss = null;
    this.http = null;
    this.graphQLSchema = null;
    this.collections = [];
    this.routes = [];
    this.customRoutes = [];
    if (settings.passportPeer) this.attachPassportPeer(settings.passportPeer);
    this.keys = new Set();
    this.accessLogStream = null;
    this.resourceRouteIndex = new Map();

    // Canonical local state store for all resources and non-resource paths.
    this.localStore = new Store({
      name: 'FabricHTTPServerStore',
      path: this.settings.path || './stores/server',
      persistent: false,
      verbosity: this.settings.verbosity
    });

    // Setup for Express application
    this.express = express();
    if (this.settings.security?.poweredBy === false) this.express.disable('x-powered-by');
    // TODO: enable cross-shard sessions
    this.sessions = session({
      resave: true,
      saveUninitialized: false,
      secret: this.settings.seed
    });

    // Local State Setup
    this._state = {
      actors: {},
      content: this.settings.state,
      history: [],
      messages: []
    };

    this.observer = monitor.observe(this._state.content);

    // Browser WebRTC peers (native RTCPeerConnection + WebSocket signaling from Hub).
    // The legacy npm `peer` ExpressPeerServer (PeerJS) was removed; register via Hub RPC / Bridge.
    this.webrtcPeers = new Map();
    /** peer id → unregister secret (from last successful Register) */
    /** @type {Map<string, string>} */
    this.webrtcPeerSecrets = new Map();

    return this;
  }

  get hostname () {
    return this.settings.hostname || 'localhost';
  }

  get interface () {
    return this.settings.interface || this.settings.host;
  }

  get link () {
    return `http://${this.settings.hostname}:${this.settings.port}`;
  }

  get port () {
    return this.settings.port || 9999;
  }

  /**
   * Get a list of WebRTC peers registered with this server (see Hub `RegisterWebRTCPeer`).
   * @returns {Array} Array of WebRTC peer objects
   */
  get webrtcPeerList () {
    return Array.from(this.webrtcPeers.values());
  }

  _normalizeCollectionPath (path) {
    if (typeof path !== 'string' || !path) return '/';
    if (path === '/') return '/';
    return path.endsWith('/') ? path.slice(0, -1) : path;
  }

  _matchResourceRoute (requestPath) {
    const normalized = this._normalizeCollectionPath(requestPath);
    for (let i = 0; i < this.routes.length; i++) {
      const route = this.routes[i];
      if (normalized.match(route.route)) {
        const meta = this.resourceRouteIndex.get(route.resource);
        return { route, resource: route.resource, meta };
      }
    }
    return null;
  }

  _deriveWebSocketAutoSubscriptions (rawUrl) {
    const pathname = this._normalizeCollectionPath(parseRequestPathname(rawUrl));
    if (pathname === '/') return ['/'];
    const match = this._matchResourceRoute(pathname);
    if (!match) return [pathname];
    const paths = new Set([pathname]);
    if (match.meta && match.meta.list) paths.add(match.meta.list);
    return Array.from(paths);
  }

  _subscriptionMatchesPath (subscriptionPath, changePath) {
    const sub = this._normalizeCollectionPath(subscriptionPath);
    const changed = this._normalizeCollectionPath(changePath);
    if (sub === '/') return true;
    if (sub === changed) return true;
    return changed.startsWith(`${sub}/`);
  }

  _subscriptionNeedsAuth (subscriptionPath) {
    const normalized = this._normalizeCollectionPath(subscriptionPath);
    if (normalized === '/') return false;
    const match = this._matchResourceRoute(normalized);
    if (!match || !match.resource) return false;
    const resource = this.resources.get(match.resource);
    if (!resource || typeof resource.requiresAuth !== 'function') return false;
    return resource.requiresAuth('GET') || resource.requiresAuth('HEAD') ||
      resource.requiresAuth('SEARCH') || resource.requiresAuth('META');
  }

  _isSubscriptionAllowed (subscriptionPath, transportAuthorized) {
    if (!this._subscriptionNeedsAuth(subscriptionPath)) return true;
    return transportAuthorized === true;
  }

  _filterAllowedSubscriptions (paths, transportAuthorized) {
    const out = [];
    for (let i = 0; i < paths.length; i++) {
      const sub = this._normalizeCollectionPath(paths[i]);
      if (this._isSubscriptionAllowed(sub, transportAuthorized)) out.push(sub);
    }
    return out;
  }

  _requiresAuthForResourceVerb (requestPath, verb) {
    const normalized = this._normalizeCollectionPath(requestPath);
    const match = this._matchResourceRoute(normalized);
    const resource = (match && match.resource) ? this.resources.get(match.resource) : null;
    const method = String(verb || '').toUpperCase();
    const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    const globalWriteAuth = this.settings.security && this.settings.security.resourceWriteAuthRequired === true;
    const resourceRequires = !!(resource && typeof resource.requiresAuth === 'function' && resource.requiresAuth(method));
    return resourceRequires || (globalWriteAuth && mutating);
  }

  _isResourceVerbAuthorized (requestPath, verb, transportAuthorized) {
    if (!this._requiresAuthForResourceVerb(requestPath, verb)) return true;
    return transportAuthorized === true;
  }

  async _syncResourceToLocalStore (resourceName) {
    const meta = this.resourceRouteIndex.get(resourceName);
    const store = this.stores[resourceName];
    if (!meta || !store) return;

    const listValue = store.map() || {};
    await this.localStore._PUT(meta.list, listValue);
    this._state.content[meta.address] = listValue;
    this._notifySubscribers(meta.list, listValue);
  }

  _summarizeInternalEvent (msg) {
    if (msg == null) return 'null';
    if (typeof msg !== 'object') return String(msg).slice(0, 96);
    const t = msg['@type'] || msg.type || 'object';
    const keys = Object.keys(msg);
    return `${t} keys=${keys.slice(0, 8).join(',')}${keys.length > 8 ? '…' : ''}`;
  }

  _broadcastStateUpdate () {
    // Do not JSON.stringify the full HTTPServer state on every resource mutation
    // (OpenSSF advisory floods OOMed Hub while this ran on every Create).
    if ((this.settings.verbosity || 0) < 5) return;
    // `StateUpdate` is not a registered type; it always went out as P2P_BASE_MESSAGE.
    const message = Message.fromVector(['P2P_BASE_MESSAGE', JSON.stringify({ type: 'StateUpdate', clock: this.clock })]);
    if (this._rootKey && this._rootKey.private) message.signWithKey(this._rootKey);
    this.broadcast(message);
  }

  async commit () {
    ++this.clock;

    this['@id'] = this.id;
    // TODO: define parent path
    // this['@parent'] = this.id;
    // this['@preimage'] = this.toString();
    this['@constructor'] = this.constructor;

    if (this.observer) {
      this['@changes'] = monitor.generate(this.observer);
    }

    if (this['@changes'] && this['@changes'].length) {
      const message = {
        '@type': 'Transaction',
        '@data': {
          changes: this['@changes'],
          clock: this.clock
        }
      };

      this.emit('changes', this['@changes']);
      this.emit('message', message);

      // No `Transaction` broadcast: `P2P_TRANSACTION` is deprecated (receivers
      // ignore it) and its JSON body has no layout. Subscribers get resource
      // changes through `_notifySubscribers`.
    }

    return this;
  }

  /**
   * Define a {@link Type} by name.
   * @param  {String} name       Human-friendly name of the type.
   * @param  {Definition} definition Configuration object for the type.
   * @return {FabricHTTPServer}            Instance of the configured server.
   */
  /**
   * Define a Resource on this server.  A single call wires up:
   *   - REST HTTP routes  (GET/HEAD/POST/PUT/PATCH/DELETE/SEARCH/OPTIONS/META)
   *   - A per-resource {@link Collection} store
   *   - WebSocket pub/sub channels for list and item paths
   *   - Schema-driven input validation at mutation boundaries
   *
   * @param {String} name          Singular PascalCase name, e.g. "Message".
   * @param {Object} [definition]  Resource descriptor.
   * @param {Object} [definition.properties]   JSON-Schema–style property map `{ field: { type, required, enum, default } }`.
   * @param {Object} [definition.routes]        Override default `{ list, view }` paths.
   * @param {Boolean} [definition.auth]         When true, all writes require `req.authenticated`.
   * @returns {Promise<FabricHTTPServer>}
   */
  /**
   * Define a Resource on this server.  A single call produces a {@link Resource} instance
   * that owns its store, schema, and all HTTP verb handlers.
   *
   * @param {String} name          Singular PascalCase name, e.g. `"Message"`.
   * @param {Object} [definition]  See {@link Resource} for full descriptor shape.
   * @returns {Promise<FabricHTTPServer>}
   */
  async define (name, definition = {}) {
    assertKnownComponents(definition);
    if (this.settings.verbosity >= 5) console.log('[HTTP:SERVER]', 'Defining:', name, definition);
    const server = this;

    const resource = new FabricResource(name, definition);
    // Routes match first-come, so a blob route must not share paths with any other resource's route.
    const blobOwner = resource.blobRoute && this.routes.find((r) => r.isBlob && r.resource !== name && routeTemplatesOverlap(r.path, resource.blobRoute));
    if (blobOwner) throw new Error(`[HTTP:SERVER] ${name} cannot mount ${resource.blobRoute}: ${blobOwner.resource} already prices blobs at ${blobOwner.path}`);
    const ownPaths = [resource.routes.view, resource.routes.list];
    const shadow = resource.blobRoute && ownPaths.find((p) => routeTemplatesOverlap(p, resource.blobRoute));
    if (shadow) throw new Error(`[HTTP:SERVER] ${name} cannot mount ${resource.blobRoute}: it overlaps its own ${shadow}`);
    const conflict = this.routes.map((r) => {
      if (r.resource === name) return null;
      if (resource.blobRoute && routeTemplatesOverlap(r.path, resource.blobRoute)) return { path: resource.blobRoute, other: r };
      const own = r.isBlob && ownPaths.find((p) => routeTemplatesOverlap(r.path, p));
      return own ? { path: own, other: r } : null;
    }).find(Boolean);
    if (conflict) throw new Error(`[HTTP:SERVER] ${name} cannot mount ${conflict.path}: it overlaps ${conflict.other.resource}'s ${conflict.other.path}`);
    this.resources.set(name, resource);

    // Back-compat: keep definitions/stores/collections in sync for existing code paths.
    this.stores[name] = resource.store;
    this.definitions[name] = resource;       // FabricResource IS the definition
    this.collections.push(resource.routes.list);
    this.keys.add(resource.routes.list);
    this.resourceRouteIndex.set(name, {
      list: resource.routes.list,
      view: resource.routes.view,
      address: resource.routes.list.split('/')[1]
    });

    resource.store.on('error', (error) => console.error('[HTTP:SERVER]', '[ERROR]', error));
    resource.store.on('warning', (warning) => console.warn('[HTTP:SERVER]', '[WARN]', warning));

    resource.store.on('message', async (message) => {
      switch (message['@type']) {
        case 'Create': {
          const entity = new Entity({ '@type': name, '@data': message['@data'] });
          if (this.settings.verbosity >= 4) console.log('[HTTP:SERVER]', `[${name}] created:`, entity.data);
          server.emit('message', entity.data);
          await server._syncResourceToLocalStore(name);
          server._notifySubscribers(resource.routes.list, entity.data);
          break;
        }
        case 'Transaction':
          await server._applyChanges(message['@data'].changes);
          await server._syncResourceToLocalStore(name);
          break;
        default:
          if (this.settings.verbosity >= 6) console.warn('[HTTP:SERVER]', `[${name}] unhandled message type:`, message['@type']);
      }
      server._broadcastStateUpdate();
    });

    resource.store.on('commit', () => server._broadcastStateUpdate());

    // Register list and view paths in the route-match table.
    this.routes.push({ path: resource.routes.view, route: pathToRegexp(resource.routes.view).regexp, resource: name, isView: true });
    this.routes.push({ path: resource.routes.list, route: pathToRegexp(resource.routes.list).regexp, resource: name, isView: false });
    if (resource.blobRoute) {
      this.routes.push({ path: resource.blobRoute, route: pathToRegexp(resource.blobRoute).regexp, resource: name, isView: true, isBlob: true });
    }

    // Mirror to SPA router; seed local store.
    await this.app.define(name, definition);
    const address = resource.routes.list.split('/')[1];
    this._state.content[address] = {};
    if (this.app && this.app._state) this.app._state[address] = {};
    await this.localStore._PUT(resource.routes.list, {});

    if (this.settings.verbosity >= 3) console.log('[HTTP:SERVER]', `Resource "${name}" → ${resource.routes.list}  ${resource.routes.view}`);
    return this;
  }

  async handleFabricMessage (message) {
    this.emit('debug', `Handling trusted Fabric message: ${message}`);
    // TODO: validation
    // TODO: migrate to Message instances throughout; buffer only transparently when sending to peers
    // Peer.broadcast expects a Buffer, not a Message instance
    // TODO: is that true?  Message instances seem to be the correct type...
    if (message && typeof message.toBuffer === 'function') {
      await this.agent.broadcast(message.toBuffer());
    } else if (Buffer.isBuffer(message)) {
      await this.agent.broadcast(message);
    } else {
      console.error('[SERVER]', 'Invalid message type passed to handleFabricMessage:', typeof message);
    }
  }

  broadcast (message) {
    let buf = null;
    if (Buffer.isBuffer(message)) {
      buf = message;
    } else if (message && typeof message.toBuffer === 'function') {
      buf = message.toBuffer();
    }
    if (!buf) {
      console.error('[SERVER] broadcast: expected Buffer or Message with toBuffer(), got:', typeof message);
      return;
    }

    const peers = Object.keys(this.connections);

    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];

      if (peer.status === 'connected') {
        // TODO: move send buffer here
      }

      try {
        this.connections[peer].send(buf);
      } catch (E) {
        console.error('Could not send message to peer:', E);
      }
    }
  }

  /**
   * Same authorization inputs as HTTP POST JSON-RPC: verified bearer (`req.authenticated`),
   * raw `Bearer` on the upgrade/request, or websocket client-token channels.
   * WebSocket handshake may also use `settings.websocket` client token (query / Bearer / Sec-WebSocket-Protocol).
   * @param {Object} req Node.js `IncomingMessage` (HTTP upgrade or Express `req`).
   * @returns {boolean}
   */
  _isJsonRpcTransportAuthorized (req) {
    if (!req) return false;
    let rpcAuthenticated = req.authenticated === true;
    if (!rpcAuthenticated && !req.token && req.headers && typeof req.headers.authorization === 'string') {
      const h = req.headers.authorization;
      if (h.startsWith('Bearer ')) req.token = h.slice(7).trim();
    }
    if (!rpcAuthenticated && req.token) {
      const secret = this.settings.tokenSecret || this.settings.seed;
      const verification = auth.verifyBearerToken(req.token, secret);
      rpcAuthenticated = verification.valid === true;
    }
    // Do not treat "websocket client token not configured" as JSON-RPC authorization:
    // `_verifyWebSocketClient` returns true when `requireClientToken` is off, which would
    // leave JSON-RPC open to any peer that can open a socket when `jsonRpc.requireAuth` is on.
    if (!rpcAuthenticated) {
      const wsCfg = this.settings.websocket || {};
      const wsSecret = wsCfg.clientToken || wsCfg.sharedSecret || null;
      const wsRequired = wsCfg.requireClientToken === true || wsCfg.requireClientToken === '1' || wsCfg.requireClientToken === 1;
      if (wsRequired && wsSecret) {
        rpcAuthenticated = this._verifyWebSocketClient({ req });
      }
    }
    return !!rpcAuthenticated;
  }

  /**
   * Add browser origins that may open a WebSocket when no `verifyOrigin` hook
   * is set. Passport mounts its pinned origins here.
   * @param {string[]|string} origins
   * @returns {FabricHTTPServer}
   */
  allowWebSocketOrigins (origins) {
    for (const origin of originList(origins)) this._webSocketOrigins.add(origin);
    return this;
  }

  /**
   * Which upgrade requests to accept by `Origin`. An embedding app's
   * `settings.websocket.verifyOrigin(req)` decides when it is set: only `true`
   * accepts, and a throw or a promise refuses. Without that hook, a missing
   * `Origin` (not a browser) and a page on this host are accepted, and any
   * other origin must be pinned (`passport.pinnedOrigins` or
   * `websocket.allowedOrigins`).
   * @param {Object} info `ws` verifyClient info (`{ origin, secure, req }`)
   * @returns {boolean}
   */
  _verifyWebSocketOrigin (info) {
    const wsCfg = this.settings.websocket || {};
    if (typeof wsCfg.verifyOrigin !== 'function') {
      return webSocketOriginAllowed(info && info.req, this._webSocketOrigins);
    }
    let ok = false;
    try {
      const verdict = wsCfg.verifyOrigin(info && info.req);
      // The hook is synchronous: a promise refuses the upgrade, and its rejection is handled.
      if (verdict && typeof verdict.then === 'function') verdict.then(null, () => {});
      ok = verdict === true;
    } catch (_) {
      ok = false;
    }
    if (!ok && (this.settings.verbosity || 0) >= 3) {
      console.warn('[SERVER] WebSocket handshake rejected by verifyOrigin');
    }
    return ok;
  }

  _verifyWebSocketClient (info) {
    const wsCfg = this.settings.websocket || {};
    const secret = wsCfg.clientToken || wsCfg.sharedSecret || null;
    const required = wsCfg.requireClientToken === true || wsCfg.requireClientToken === '1' || wsCfg.requireClientToken === 1;
    if (!required) return true;
    if (!secret) {
      if ((this.settings.verbosity || 0) >= 2) {
        console.warn('[SERVER] WebSocket handshake rejected: requireClientToken is set but neither websocket.clientToken nor websocket.sharedSecret is configured');
      }
      return false;
    }

    const req = info.req;
    let token = null;
    try {
      const rawUrl = req.url || '/';
      const u = new URL(rawUrl, 'http://localhost');
      token = u.searchParams.get('token') || u.searchParams.get('clientToken');
    } catch (e) {}

    const auth = req.headers && req.headers.authorization;
    if (!token && auth && typeof auth === 'string' && auth.startsWith('Bearer ')) {
      token = auth.slice(7).trim();
    }

    if (!token && req.headers && req.headers['sec-websocket-protocol']) {
      const protos = String(req.headers['sec-websocket-protocol']).split(',').map((s) => s.trim());
      for (let i = 0; i < protos.length; i++) {
        const p = protos[i];
        if (p.startsWith('fabric.token.')) {
          token = decodeURIComponent(p.slice('fabric.token.'.length));
          break;
        }
      }
    }

    const tokenDigest = crypto.createHash('sha256').update(String(token || '')).digest();
    const secretDigest = crypto.createHash('sha256').update(String(secret || '')).digest();
    const ok = crypto.timingSafeEqual(tokenDigest, secretDigest);
    if (!ok && (this.settings.verbosity || 0) >= 3) {
      console.warn('[SERVER] WebSocket handshake rejected: missing or invalid client token');
    }
    return ok;
  }

  debug (content) {
    if ((this.settings.verbosity || 0) < 4) return;
    console.debug('[FABRIC:EDGE]', (new Date().toISOString()), content);
  }

  log (content) {
    if ((this.settings.verbosity || 0) < 3) return;
    console.log('[FABRIC:EDGE]', (new Date().toISOString()), content);
  }

  trust (source) {
    super.trust(source);

    source.on('message', function (msg) {
      console.log('[HTTP:SERVER]', 'trusted source:', source.constructor.name, 'sent message:', msg);
    });
  }

  warn (content) {
    if ((this.settings.verbosity || 0) < 2) return;
    console.warn('[FABRIC:EDGE]', (new Date().toISOString()), content);
  }

  _addAllRoutes () {
    for (let i = 0; i < this.settings.routes.length; i++) {
      const route = this.settings.routes[i];

      // Validate route before adding
      if (!route || !route.method || typeof route.method !== 'string') {
        console.warn('[HTTP:SERVER]', 'Skipping invalid route in settings.routes:', route);
        continue;
      }

      // Support both 'route' and 'path' keys
      const path = route.route || route.path;
      if (!path || !route.handler) {
        console.warn('[HTTP:SERVER]', 'Skipping route with missing path or handler:', route);
        continue;
      }

      this._addRoute(route.method, path, route.handler);
    }

    return this;
  }

  _registerBitcoin (bitcoin) {
    this.bitcoin = bitcoin;
    return this;
  }

  /**
   * Register a JSON-RPC method.
   * @param {string} name
   * @param {Function} method
   * @param {Object} [options]
   * @param {boolean} [options.withContext] Call as `method(context, ...params)`, where
   *   `context` is `{ passport, transportAuthorized, connection }`: `passport` is the Passport
   *   peer session the call was signed for (`functions/passportPeer`), or null; `connection`
   *   is the WebSocket the call came in on, or null over HTTP. Both come only from
   *   `call[HTTPServer.CALL_CONTEXT]`, never from fields a client can put in a call.
   */
  _registerMethod (name, method, options = {}) {
    this.methods[name] = method.bind(this);
    this._methodOptions[name] = Object.assign({}, options);
  }

  /**
   * Answer Passport peer sign-ins on this server: on its WebSockets, on
   * `GET|POST /sessions/peer` (HTTP handshake), and on any request carrying
   * `X-Fabric-Request`, which then has `req.passportSession` (or gets 401).
   * @param {object} passportPeer From `createPassportPeer`.
   * @param {Object} [options] `createPassportPeerHttp` options; `routes: false` skips the routes.
   * @returns {HTTPServer}
   */
  attachPassportPeer (passportPeer, options = {}) {
    if (!passportPeer || typeof passportPeer.handleFrame !== 'function') throw new TypeError('attachPassportPeer: a Passport peer is required');
    this._passportPeer = passportPeer;
    this._passportPeerHttp = createPassportPeerHttp(passportPeer, options);
    if (options.routes !== false) this._passportPeerHttp.mount(this);
    return this;
  }

  /**
   * @returns {{ maxPeers: number, idMaxLen: number, labelMaxLen: number, metaMaxJsonBytes: number }}
   */
  _getWebRtcLimits () {
    const w = this.settings.webrtc || {};
    const maxPeers = Number(w.maxPeers);
    const idMax = Number(w.idMaxLen);
    const labelMax = Number(w.labelMaxLen);
    const metaMax = Number(w.metaMaxJsonBytes);
    return {
      maxPeers: Number.isFinite(maxPeers) && maxPeers > 0 ? Math.min(maxPeers, 100000) : 256,
      idMaxLen: Number.isFinite(idMax) && idMax > 0 ? Math.min(idMax, 512) : 128,
      labelMaxLen: Number.isFinite(labelMax) && labelMax >= 0 ? Math.min(labelMax, 1024) : 256,
      metaMaxJsonBytes: Number.isFinite(metaMax) && metaMax > 0 ? Math.min(metaMax, 1048576) : 16384
    };
  }

  _assertWebRtcPeerId (raw, maxLen) {
    if (raw == null || raw === '') throw new Error('RegisterWebRTCPeer: missing id (or peerId)');
    const id = String(raw).trim();
    if (!id || id.length > maxLen) {
      throw new Error(`RegisterWebRTCPeer: id length 1..${maxLen} required`);
    }
    for (let i = 0; i < id.length; i++) {
      const c = id.charCodeAt(i);
      if (c < 32 || c === 127) throw new Error('RegisterWebRTCPeer: id contains control characters');
    }
    return id;
  }

  _assertWebRtcUnregisterId (raw, maxLen) {
    if (raw == null || raw === '') throw new Error('UnregisterWebRTCPeer: missing id (or peerId)');
    const id = String(raw).trim();
    if (!id || id.length > maxLen) {
      throw new Error(`UnregisterWebRTCPeer: id length 1..${maxLen} required`);
    }
    for (let i = 0; i < id.length; i++) {
      const c = id.charCodeAt(i);
      if (c < 32 || c === 127) throw new Error('UnregisterWebRTCPeer: id contains control characters');
    }
    return id;
  }

  _normalizeWebRtcLabel (raw, maxLen) {
    if (raw == null || raw === '') return null;
    let s = String(raw);
    if (s.length > maxLen) s = s.slice(0, maxLen);
    return s;
  }

  /**
   * @param {unknown} raw
   * @param {number} maxBytes
   * @returns {Object|null} Clone via JSON round-trip
   */
  _normalizeWebRtcMeta (raw, maxBytes) {
    if (raw == null || raw === undefined) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('RegisterWebRTCPeer: meta / metadata must be a plain object or omitted');
    }
    const proto = Object.getPrototypeOf(raw);
    if (proto !== null && proto !== Object.prototype) {
      throw new Error('RegisterWebRTCPeer: meta / metadata must be a plain object or omitted');
    }
    const j = JSON.stringify(raw);
    if (j.length > maxBytes) {
      throw new Error('RegisterWebRTCPeer: meta / metadata JSON exceeds size limit');
    }
    return /** @type {Object} */ (JSON.parse(j));
  }

  _timingEqualUtf8 (a, b) {
    if (a == null || b == null) return false;
    const ab = Buffer.from(String(a), 'utf8');
    const bb = Buffer.from(String(b), 'utf8');
    if (ab.length !== bb.length) return false;
    return crypto.timingSafeEqual(ab, bb);
  }

  _rpcRegisterWebRtcPeer (reg) {
    const peer = reg && typeof reg === 'object' ? reg : {};
    const limits = this._getWebRtcLimits();
    const id = this._assertWebRtcPeerId(peer.id || peer.peerId, limits.idMaxLen);
    const existingSecret = this.webrtcPeerSecrets.get(id) || null;
    if (existingSecret) {
      const providedSecret = peer.secret != null ? String(peer.secret).trim() : '';
      if (!providedSecret || !this._timingEqualUtf8(providedSecret, existingSecret)) {
        throw new Error('RegisterWebRTCPeer: id already registered; valid secret required to update');
      }
    }
    if (this.webrtcPeers.size >= limits.maxPeers && !this.webrtcPeers.has(id)) {
      throw new Error('RegisterWebRTCPeer: peer registry full');
    }
    const label = this._normalizeWebRtcLabel(peer.label, limits.labelMaxLen);
    const meta = this._normalizeWebRtcMeta(
      peer.meta !== undefined ? peer.meta : peer.metadata,
      limits.metaMaxJsonBytes
    );
    const secret = crypto.randomBytes(24).toString('hex');
    this.webrtcPeerSecrets.set(id, secret);
    this.webrtcPeers.set(id, {
      id,
      label,
      meta,
      registeredAt: Date.now()
    });
    return { ok: true, id, total: this.webrtcPeers.size, secret };
  }

  _rpcUnregisterWebRtcPeer (reg) {
    const peer = reg && typeof reg === 'object' ? reg : {};
    const limits = this._getWebRtcLimits();
    const id = this._assertWebRtcUnregisterId(peer.id || peer.peerId, limits.idMaxLen);
    const secret = peer.secret != null ? String(peer.secret).trim() : '';
    if (!secret) {
      throw new Error('UnregisterWebRTCPeer: secret is required (value returned from RegisterWebRTCPeer)');
    }
    const expected = this.webrtcPeerSecrets.get(id);
    if (!expected || !this._timingEqualUtf8(secret, expected)) {
      throw new Error('UnregisterWebRTCPeer: invalid secret or unknown id');
    }
    this.webrtcPeerSecrets.delete(id);
    const ok = this.webrtcPeers.delete(id);
    return { ok, id, total: this.webrtcPeers.size };
  }

  _rpcListWebRtcPeers () {
    return { ok: true, peers: Array.from(this.webrtcPeers.values()) };
  }

  _isWebRtcRegistryMethod (methodName) {
    return webrtcInterop.isWebRtcRegistryMethod(methodName);
  }

  _handleAppMessage (msg) {
    console.trace('[HTTP:SERVER]', 'Internal app emitted message:', msg);
  }

  _handleCall (call) {
    if (!call || !call.method) throw new Error('Call requires "method" parameter.');
    const methodName = String(call.method);
    const webrtcCfg = this.settings.webrtc || {};
    if (webrtcCfg.requireTransportAuth === true && this._isWebRtcRegistryMethod(methodName)) {
      if (call._fabricTransportAuthorized !== true) {
        throw new Error('Unauthorized: WebRTC registry call requires transport auth');
      }
    }
    let params = call.params;
    if (params === undefined || params === null) params = [];
    if (!Array.isArray(params)) params = [params];
    if (!this.methods[methodName]) throw new Error(`Method "${methodName}" has not been registered.`);
    const options = (this._methodOptions && this._methodOptions[methodName]) || {};
    if (options.withContext) {
      const trusted = call[CALL_CONTEXT] || {};
      const context = { passport: trusted.passport || null, transportAuthorized: call._fabricTransportAuthorized === true, connection: trusted.connection || null };
      return this.methods[methodName].apply(this, [context].concat(params));
    }
    return this.methods[methodName].apply(this, params);
  }

  /**
   * Connection manager for WebSockets.  Called once the handshake is complete.
   * @param  {WebSocket} socket The associated WebSocket.
   * @param  {http.IncomingMessage} request Incoming HTTP request.
   * @return {WebSocket} Returns the connected socket.
   */
  _handleWebSocket (socket, request) {
    const server = this;

    // TODO: check security of common defaults for `sec-websocket-key` params
    // Chrome?  Firefox?  Safari?  Opera?  What defaults do they use?
    const buffer = Buffer.from(request.headers['sec-websocket-key'], 'base64');
    const handle = buffer.toString('hex');
    const player = new State({
      connection: buffer.toString('hex'),
      entropy: buffer.toString('hex')
    });

    const transportAuthorized = server._isJsonRpcTransportAuthorized(request);
    socket._fabricTransportAuthorized = transportAuthorized;

    // Initialize socket subscriptions
    socket.subscriptions = new Set();
    const autoSubscriptions = server._filterAllowedSubscriptions(
      server._deriveWebSocketAutoSubscriptions(request.url),
      transportAuthorized
    );
    for (let i = 0; i < autoSubscriptions.length; i++) {
      socket.subscriptions.add(autoSubscriptions[i]);
    }

    socket._resetKeepAlive = function () {
      clearInterval(socket._heartbeat);
      socket._heartbeat = setInterval(function () {
        const now = Date.now();
        const ping = Message.fromLegacyBody('P2P_PING', { nonce: now.toString() });

        // Sign the ping message before sending
        if (server._rootKey && server._rootKey.private) {
          ping.signWithKey(server._rootKey);
        }

        try {
          server._sendTo(handle, ping.toBuffer());
        } catch (exception) {
          console.error('could not ping peer:', handle, exception);
        }
      }, WEBSOCKET_KEEPALIVE);
    };

    socket._timeout = null;
    socket._resetKeepAlive();

    const jsonRpcCfg = this.settings.jsonRpc || {};
    // Align WS JSONCall with HTTP JSON-RPC: enforce transport auth only when HTTP JSON-RPC
    // is enabled and `requireAuth` is on. Otherwise leave JSONCall behavior unchanged for
    // servers that use WebSocket calls without registering POST `/services/rpc`.
    socket._fabricJsonRpcTransportAuthorized = (jsonRpcCfg.enabled === true && jsonRpcCfg.requireAuth === true)
      ? transportAuthorized
      : true;

    // Clean up memory when the connection has been safely closed (ideal case).
    socket.on('close', function () {
      clearInterval(socket._heartbeat);
      if (server._passportPeer) server._passportPeer.close(socket);
      // Clear subscriptions for this socket
      socket.subscriptions.clear();
      delete server.connections[player['@data'].connection];
    });

    // TODO: message handler on base class
    socket.on('message', async (msg) => {
      let message = null;
      let type = null;

      try {
        // Binary WebSocket frames MUST be Fabric AMP (`Message.toBuffer()`). WS is only a carrier.
        // JSON-shaped control messages MUST use **text** frames (UTF-8 string), not binary UTF-8 bytes.
        let payloadBuf = null;
        if (msg instanceof Buffer) {
          payloadBuf = msg;
        } else if (msg && msg.data instanceof Buffer) {
          payloadBuf = msg.data;
        }

        if (payloadBuf) {
          if (!bufferStartsWithFabricAmpMagic(payloadBuf)) {
            if ((server.settings.verbosity || 0) >= 2) {
              console.warn('[SERVER]', 'Ignoring WebSocket binary frame: not Fabric AMP magic.');
            }
            return;
          }
          if (payloadBuf.length < HEADER_SIZE) {
            if ((server.settings.verbosity || 0) >= 2) {
              console.warn('[SERVER]', 'Ignoring WebSocket binary frame: shorter than AMP header.');
            }
            return;
          }
          // Passport peer sign-in: answered on this socket before any transport gate.
          if (server._passportPeer && isPassportPeerFrame(payloadBuf)) {
            const outcome = await server._passportPeer.handleFrame(socket, payloadBuf);
            for (const reply of outcome.replies || []) socket.send(reply);
            if (outcome.session) {
              server.emit('passport:session', { session: outcome.session, resumed: !!outcome.resumed, connection: handle });
            }
            return;
          }
          message = Message.fromBuffer(payloadBuf);
        } else {
          const data = typeof msg === 'string' ? msg : msg.toString('utf8');
          const parsed = JSON.parse(data);
          if (parsed && typeof parsed === 'object' && !Buffer.isBuffer(parsed)) {
            const ctrl = messageTransport.extractTransportControlType(parsed);
            if (messageTransport.isNonCanonicalHeartbeatAlias(ctrl)) {
              if ((server.settings.verbosity || 0) >= 2) {
                console.warn('[SERVER]', 'Ignoring WebSocket text frame: canonical type is HEARTBEAT.');
              }
              return;
            }
          }
          // Extract type from parsed JSON if available (support both @type and type)
          if (parsed && (parsed.type || parsed['@type'])) {
            type = parsed.type || parsed['@type'];
          }
          // If it's a JSON object, create message from object, otherwise try fromRaw.
          // Plain JSON keepalives (`{"type":"HEARTBEAT"}`) must use {@link Message.fromVector}
          // — `new Message(parsed)` lacks preimage/hash and breaks Actor / receipts.
          if (parsed && typeof parsed === 'object' && !Buffer.isBuffer(parsed)) {
            const rawType = parsed.type || parsed['@type'];
            if (rawType === messageTransport.HEARTBEAT_TYPE) {
              const payload = parsed.body ?? parsed.data ?? parsed.content ?? parsed['@data'] ?? '';
              // A client JSON keepalive is a ping: carry it as a P2P_PING field
              // frame (its payload, or the time, as the nonce). Dispatch below
              // still uses the text frame's own `type`.
              message = Message.fromLegacyBody('P2P_PING', {
                nonce: typeof payload === 'string' && payload ? payload : String(Date.now())
              });
            } else {
              // Client JSON may name an app-level type with no opcode; carry it as
              // P2P_BASE_MESSAGE (what Message used to do silently) and dispatch on `type`.
              try {
                message = new Message(Object.assign({}, parsed, {
                  type: Message.isRegisteredType(rawType) ? rawType : 'P2P_BASE_MESSAGE'
                }));
              } catch (buildErr) {
                // e.g. an object body for a type with a field layout: refuse, don't throw.
                console.warn('[SERVER]', 'Refused JSON frame:', buildErr && buildErr.message ? buildErr.message : buildErr);
                return;
              }
            }
          } else {
            message = Message.fromRaw(parsed);
          }
        }

        if (!message) {
          console.error('Could not parse message:', msg);
          return;
        }

        // Use extracted type or fall back to message.type
        const messageType = type || message.type;

        // System messages (HEARTBEAT, Ping, Pong) may not have signatures.
        // `message.type` from `fromBuffer` is wire form (e.g. P2P_PING). Text JSON control types are canonical strings.
        if (!message.raw.signature.toString() && !messageTransport.isSystemMessageType(messageType)) {
          let headerForLog;
          try {
            headerForLog = message.header;
          } catch (headerErr) {
            headerForLog = `(header: ${headerErr.message})`;
          }
          console.trace('[SERVER]', 'Message has no signature:', message, headerForLog, message.body);
        }
        // if (!message.verify()) console.warn('[SERVER]', 'Message signature verification failed:', message);

        const obj = message.toObject();
        const actor = new Actor(obj);

        let local = null;
        const switchType = messageTransport.normalizeTransportType(messageType || message.type);

        // Use extracted messageType for switch statement
        switch (switchType) {
          case messageTransport.HEARTBEAT_TYPE:
            // HEARTBEAT messages are keepalive signals, no action needed
            if (server.settings.debug) console.debug('[SERVER]', 'Received HEARTBEAT from:', handle);
            break;
          case messageTransport.JSON_CALL_CANONICAL_TYPE:
            // console.trace('[SERVER]', 'received JSON call:', message.body);
            try {
              // Correlate denials/errors to the raw frame body (cheap SHA256 pair) before JSON.parse.
              const { hash } = jsonRpcTransport.computeWebSocketJsonCallHashPair(
                message.body == null ? '' : String(message.body)
              );
              // Reject JSON-RPC transport auth before parsing so public sockets cannot burn CPU on
              // attacker-controlled JSON.parse while still returning a hash clients can match.
              if (!socket._fabricJsonRpcTransportAuthorized) {
                const errBody = JSON.stringify(jsonRpcTransport.buildWebSocketJsonCallErrorBody({
                  hash,
                  code: -32001,
                  message: 'Unauthorized: valid bearer or client token required for JSON-RPC (same policy as POST /services/rpc)'
                }));
                const denied = Message.fromVector([messageTransport.JSON_CALL_CANONICAL_TYPE, errBody]);
                if (server._rootKey && server._rootKey.private) denied.signWithKey(server._rootKey);
                socket.send(denied.toBuffer());
                break;
              }

              const jsonCallPayload = jsonRpcTransport.parseWebSocketJsonCallBody(message.body);

              const wrtcCfg = server.settings.webrtc || {};
              if (
                server._isWebRtcRegistryMethod(jsonCallPayload.method) &&
                wrtcCfg.requireTransportAuth === true &&
                socket._fabricTransportAuthorized !== true
              ) {
                const errBody = JSON.stringify(jsonRpcTransport.buildWebSocketJsonCallErrorBody({
                  hash,
                  code: -32001,
                  message: 'Unauthorized: WebRTC registry JSONCall requires bearer or WebSocket client token (webrtc.requireTransportAuth)'
                }));
                const denied = Message.fromVector([messageTransport.JSON_CALL_CANONICAL_TYPE, errBody]);
                if (server._rootKey && server._rootKey.private) denied.signWithKey(server._rootKey);
                socket.send(denied.toBuffer());
                break;
              }

              let passportCaller = null;
              if (payloadBuf && server._passportPeer) {
                try {
                  passportCaller = await server._passportPeer.callerOf(socket, payloadBuf);
                } catch (refusal) {
                  if (!refusal || refusal.code !== PASSPORT_REPLAY_LIMIT) throw refusal;
                  const errBody = JSON.stringify(jsonRpcTransport.buildWebSocketJsonCallErrorBody({
                    hash,
                    code: PASSPORT_REPLAY_LIMIT_CODE,
                    message: refusal.message
                  }));
                  const denied = Message.fromVector([messageTransport.JSON_CALL_CANONICAL_TYPE, errBody]);
                  if (server._rootKey && server._rootKey.private) denied.signWithKey(server._rootKey);
                  socket.send(denied.toBuffer());
                  break;
                }
              }
              const result = await server._handleCall({
                hash: hash,
                method: jsonCallPayload.method,
                params: jsonCallPayload.params,
                _fabricTransportAuthorized: socket._fabricTransportAuthorized === true,
                [CALL_CONTEXT]: { passport: passportCaller, connection: socket }
              });

              if (server.settings.debug) {
                console.debug('[SERVER]', 'JSONCall completed:', jsonCallPayload.method);
              }

              this.commit();

              const callResultMessage = Message.fromVector([
                messageTransport.JSON_CALL_CANONICAL_TYPE,
                JSON.stringify(jsonRpcTransport.buildWebSocketJsonCallResultBody({ hash, result }))
              ]);
              if (this._rootKey && this._rootKey.private) callResultMessage.signWithKey(this._rootKey);

              socket.send(callResultMessage.toBuffer());
            } catch (exception) {
              console.error('[SERVER]', 'Could not parse JSON blob:', exception);
              try {
                const { hash } = jsonRpcTransport.computeWebSocketJsonCallHashPair(
                  message.body == null ? '' : String(message.body)
                );
                const errBody = JSON.stringify(jsonRpcTransport.buildWebSocketJsonCallErrorBody({
                  hash,
                  code: -32603,
                  message: (exception && exception.message) || 'JSONCall failed'
                }));
                const failed = Message.fromVector([messageTransport.JSON_CALL_CANONICAL_TYPE, errBody]);
                if (server._rootKey && server._rootKey.private) failed.signWithKey(server._rootKey);
                socket.send(failed.toBuffer());
              } catch (_) {
                // Best-effort error frame; avoid throwing out of the WS handler.
              }
            }
            break;
          case 'GET':
            {
              const targetPath = message['@data'] && message['@data']['path'];
              if (!server._isResourceVerbAuthorized(targetPath, 'GET', socket._fabricTransportAuthorized === true)) {
                if (server.settings.debug) {
                  console.debug('[SERVER]', 'Denied websocket GET (auth required):', targetPath);
                }
                break;
              }
              const answer = await server._GET(targetPath);
              console.log('answer:', answer);
              return answer;
            }
          case 'POST':
            {
              const targetPath = message['@data'] && message['@data']['path'];
              if (!server._isResourceVerbAuthorized(targetPath, 'POST', socket._fabricTransportAuthorized === true)) {
                if (server.settings.debug) {
                  console.debug('[SERVER]', 'Denied websocket POST (auth required):', targetPath);
                }
                break;
              }
              const link = await server._POST(targetPath, message['@data']['value']);
              console.log('[SERVER]', 'posted link:', link);
              break;
            }
          case 'PATCH':
            {
              const targetPath = message['@data'] && message['@data']['path'];
              if (!server._isResourceVerbAuthorized(targetPath, 'PATCH', socket._fabricTransportAuthorized === true)) {
                if (server.settings.debug) {
                  console.debug('[SERVER]', 'Denied websocket PATCH (auth required):', targetPath);
                }
                break;
              }
              const result = await server._PATCH(targetPath, message['@data']['value']);
              console.log('[SERVER]', 'patched:', result);
              break;
            }
          case messageTransport.PING_CANONICAL_TYPE:
            {
              const now = Date.now();
              local = Message.fromLegacyBody('P2P_PONG', { nonce: now.toString() });
              if (server._rootKey && server._rootKey.private) local.signWithKey(server._rootKey);
              let sendResult = null;
              try {
                sendResult = server._sendTo(handle, local.toBuffer());
              } catch (exception) {
                console.error('[FABRIC:EDGE]', '[SERVER]', 'Could not send Pong:', exception);
              }
              return sendResult;
            }
          case messageTransport.GENERIC_MESSAGE_TYPE:
            {
              // Fail closed: unauthenticated GenericMessage must not dispatch local calls or
              // peer-broadcast (handleFabricMessage). Prefer typed AMP / JSONCall on public hosts.
              if (socket._fabricTransportAuthorized !== true) {
                if (server.settings.debug) {
                  console.debug('[SERVER]', 'Denied websocket GenericMessage (transport auth required)');
                }
                break;
              }

              let msgData = null;

              try {
                msgData = JSON.parse(obj.data);
              } catch (exception) {}

              if (msgData) {
                const baseCall = msgData.data || {
                  method: 'GenericMessage',
                  params: [msgData.data]
                };
                if (baseCall && typeof baseCall === 'object') {
                  server.emit('call', Object.assign({}, baseCall, {
                    _fabricTransportAuthorized: true
                  }));
                } else {
                  server.emit('call', {
                    method: 'GenericMessage',
                    params: [baseCall],
                    _fabricTransportAuthorized: true
                  });
                }

                await server.handleFabricMessage(message);
              }
              break;
            }
          case messageTransport.PONG_CANONICAL_TYPE:
            {
              socket._resetKeepAlive();
              return;
            }
          case 'Call':
            {
              server.emit('call', {
                method: message['@data'].data.method,
                params: message['@data'].data.params,
                _fabricTransportAuthorized: socket._fabricTransportAuthorized === true
              });
              break;
            }
          case 'SUBSCRIBE':
            {
              const subscribePath = message['@data'];
              const normalizedPath = server._normalizeCollectionPath(subscribePath);
              if (!server._isSubscriptionAllowed(normalizedPath, socket._fabricTransportAuthorized === true)) {
                if (server.settings.debug) {
                  console.debug('[SERVER]', 'Denied subscription (auth required):', handle, 'path:', normalizedPath);
                }
                break;
              }
              socket.subscriptions.add(normalizedPath);
              if (server.settings.debug) console.debug('[SERVER]', 'Added subscription:', handle, 'to path:', subscribePath);
              break;
            }
          case 'UNSUBSCRIBE':
            {
              const unsubscribePath = message['@data'];
              socket.subscriptions.delete(server._normalizeCollectionPath(unsubscribePath));
              if (server.settings.debug) console.debug('[SERVER]', 'Removed subscription:', handle, 'from path:', unsubscribePath);
              break;
            }
          default:
            if (server.settings.debug) {
              console.debug('[SERVER]', 'WebSocket message type not handled in switch:', messageType || message.type);
            }
            break;
        }

        // Skip receipt for keepalive/system message types.
        if (messageTransport.isSystemMessageType(switchType)) return;

        // Send receipt of acknowledgement
        const receipt = Message.fromVector(['P2P_MESSAGE_RECEIPT', {
          '@type': 'Receipt',
          '@actor': handle,
          '@data': message,
          '@version': 1
        }]);

        if (!receipt) {
          if (server.settings.debug) {
            console.debug('[SERVER]', 'Could not build P2P_MESSAGE_RECEIPT; skipping send.');
          }
          return;
        }
        if (server._rootKey && server._rootKey.private) receipt.signWithKey(server._rootKey);
        socket.send(receipt.toBuffer());
      } catch (error) {
        console.debug('[SERVER]', 'Error handling message:', error);
        socket.close(1002);
      }
    });

    // set up an oracle, which listens to patches from server
    socket.oracle = server.on('patches', function (patches) {
      console.log('magic oracle patches:', patches);
    });

    // insert connection to library
    server.connections[player['@data'].connection] = socket;
    // server.players[player['@data'].connection] = player;

    const ack = Message.fromVector([P2P_SESSION_ACK, crypto.randomBytes(32).toString('hex')]);
    const raw = ack.toBuffer();
    // socket.send(raw);

    // send result
    /* socket.send(JSON.stringify({
      '@type': 'VerAck',
      '@version': 1
    })); */

    return socket;
  }

  _sendTo (actor, msg) {
    // Ensure only Fabric Message buffers are sent
    let payload = msg;

    if (!Buffer.isBuffer(msg)) {
      const message = Message.fromVector(['GenericMessage', JSON.stringify(msg)]);
      if (this._rootKey && this._rootKey.private) message.signWithKey(this._rootKey);
      payload = message.toBuffer();
    }

    const target = this.connections[actor];
    if (!target) throw new Error('No such target.');
    const result = target.send(payload);
    return {
      destination: actor,
      result: result
    };
  }

  // TODO: consolidate with Peer
  _relayFrom (actor, msg) {
    // Ensure only Fabric Message buffers are sent
    let payload = msg;

    if (!Buffer.isBuffer(msg)) {
      const message = Message.fromVector(['GenericMessage', JSON.stringify(msg)]);
      if (this._rootKey && this._rootKey.private) message.signWithKey(this._rootKey);
      payload = message.toBuffer();
    }

    let peers = Object.keys(this.connections).filter(key => {
      return key !== actor;
    });

    this.log(`relaying message from ${actor} to peers:`, peers);

    for (let i = 0; i < peers.length; i++) {
      try {
        this.connections[peers[i]].send(payload);
      } catch (E) {
        console.error('Could not relay to peer:', E);
      }
    }
  }

  /**
   * Special handler for first-page requests.
   * @param {HTTPRequest} req Incoming request.
   * @param {HTTPResponse} res Outgoing response.
   */
  _handleIndexRequest (req, res) {
    let html = '';

    if (this.app) {
      html = this.app.render(this.state);
    } else {
      html = '<fabric-application><fabric-card>Failed to load, as no application was available.</fabric-card></fabric-application>';
    }

    res.set('Content-Type', 'text/html');
    res.send(`${html}`);
  }

  /**
   * In-memory HTML shell for dual JSON/HTML routes. Set with {@link FabricHTTPServer#setApplicationHtml} or
   * `settings.applicationString` from the app constructor.
   * @returns {string}
   */
  getApplicationHtml () {
    if (typeof this._applicationHtml === 'string' && this._applicationHtml.length) {
      return this._applicationHtml;
    }
    const s = this.settings && this.settings.applicationString;
    return typeof s === 'string' ? s : '';
  }

  /**
   * @param {string} html - full document for `text/html` in {@link FabricHTTPServer#jsonOrShell} and
   *   {@link FabricHTTPServer#serveSpaShellIfHtmlNavigation}.
   */
  setApplicationHtml (html) {
    this._applicationHtml = typeof html === 'string' ? html : '';
  }

  /**
   * JSON for API clients, HTML application shell for `Accept: text/html` (e.g. SPA deep-link refresh on JSON routes).
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {Function} onJSON Async callback that writes the JSON body
   */
  jsonOrShell (req, res, onJSON) {
    const html = this.getApplicationHtml();
    const body = typeof html === 'string' && html
      ? html
      : '<!DOCTYPE html><html><body><p>Application shell not configured.</p></body></html>';
    return res.format({
      html: () => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(body);
      },
      json: async () => {
        try {
          await onJSON();
        } catch (error) {
          res.status(500).json({
            status: 'error',
            message: error && error.message ? error.message : String(error)
          });
        }
      }
    });
  }

  /**
   * Always JSON (no `Accept` negotiation). For API-only routes.
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {Function} onJSON Async callback that writes the JSON body
   */
  jsonOnly (req, res, onJSON) {
    return (async () => {
      try {
        await onJSON();
      } catch (error) {
        res.status(500).json({
          status: 'error',
          message: error && error.message ? error.message : String(error)
        });
      }
    })();
  }

  /**
   * If the request’s first `Accept` type is `text/html`, send the configured shell; otherwise return false.
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @returns {boolean} true if a response was sent
   */
  serveSpaShellIfHtmlNavigation (req, res) {
    if (!acceptFirstHtmlNavigation(req)) return false;
    const html = this.getApplicationHtml();
    if (typeof html !== 'string' || !html) return false;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
    return true;
  }

  /**
   * Register an enricher for `OPTIONS /` Application Resource Contract responses.
   * Used by Hub (and other apps) to attach Fabric contract identity, peering
   * service pointers, and live status (e.g. OracleAttestation).
   * @param {null|function(): (object|Promise<object>)} fn
   * @returns {FabricHTTPServer}
   */
  setOptionsEnricher (fn) {
    this._optionsEnricher = typeof fn === 'function' ? fn : null;
    return this;
  }

  /**
   * Build the Application Resource Contract document for `OPTIONS /`.
   * @param {object} [extra] Merged after enricher output
   * @returns {Promise<object>}
   */
  async buildOptionsApplicationContract (extra = {}) {
    let enrich = {};
    if (typeof this._optionsEnricher === 'function') {
      try {
        enrich = await this._optionsEnricher() || {};
      } catch (e) {
        this.emit('warning', `OPTIONS enricher: ${(e && e.message) || e}`);
        enrich = {};
      }
    }
    return buildApplicationResourceContract(this, Object.assign({}, enrich, extra || {}));
  }

  _handleOptionsRequest (req, res) {
    Promise.resolve(this.buildOptionsApplicationContract())
      .then((doc) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.status(200).json(doc);
      })
      .catch((e) => {
        // EventEmitter throws if `error` is emitted with zero listeners.
        if (this.listenerCount('error') > 0) {
          this.emit('error', e);
        } else {
          console.warn('[SERVER]', 'OPTIONS failed:', (e && e.message) || e);
        }
        res.status(500).json({
          '@type': 'Error',
          message: (e && e.message) || String(e)
        });
      });
  }

  _logMiddleware (req, res, next) {
    // TODO: double-check Apache spec
    const asApache = [
      `${req.hostname}:${this.settings.port}`,
      req.hostname,
      req.user,
      `"${req.method} ${req.path} HTTP/${req.httpVersion}"`,
      res.statusCode,
      res.getHeader('content-length')
    ].join(' ');

    // Write to access log file if stream is available
    if (this.accessLogStream) {
      this.accessLogStream.write(asApache + '\n');
    }

    // this.emit('log', asApache);

    return next();
  }

  _headerMiddleware (req, res, next) {
    const security = this.settings.security || {};
    const framePolicy = Object.prototype.hasOwnProperty.call(security, 'frameAncestors')
      ? security.frameAncestors
      : undefined;
    attachFrameAncestors(res, framePolicy === false ? false : framePolicy);
    // `security.poweredBy: false` names no stack at all, Express's own header included.
    if (security.poweredBy === false) res.removeHeader('X-Powered-By');
    else res.header('X-Powered-By', '@fabric/http');
    if (this.settings.cors) {
      res.header('Access-Control-Allow-Origin', '*');
      res.header('Access-Control-Allow-Headers', 'accept, content-type, authorization, x-fabric-identity, x-fabric-poll-secret');
      res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, DELETE, PATCH, HEAD');
      res.header(
        'Access-Control-Expose-Headers',
        'authorization, www-authenticate, x-fabric-payment-request'
      );
    }
    res.header('Allow', 'GET, POST, OPTIONS, PUT, DELETE, PATCH, HEAD, SEARCH');
    return next();
  }

  _redirectMiddleware (req, res, next) {
    if (Object.keys(this.settings.redirects).includes(req.path)) {
      return res.redirect(this.settings.redirects[req.path]);
    } else {
      return next();
    }
  }

  _verifyClient (info, done) {
    this.emit('debug', `[HTTP:SERVER] _verifyClient ${info}`);
    if (!this.settings.sessions) return done();
    this.sessions(info.req, {}, () => {
      // TODO: reject unknown (!info.req.session.identity)
      done();
    });
  }

  /**
   * Add a route manually.
   * @param {String} method  HTTP verb.
   * @param {String} path    HTTP route.
   * @param {Function} handler HTTP handler (req, res, next)
   */
  _addRoute (method, path, handler) {
    this.emit('debug', `[HTTP:SERVER] Adding route: ${path}`);
    this.customRoutes.push({ method, path, handler });
  }

  _roleMiddleware (req, res, next) {
    next();
  }

  /**
   * Resolve per-request JSON body-parser limit. Large bodies (Hub CreateDocument
   * base64) are restricted to JSON-RPC paths and `settings.jsonBodyLargePaths`.
   * @param {Object} req Express request.
   * @returns {string}
   * @private
   */
  _jsonBodyLimitForRequest (req) {
    return resolveJsonBodyLimitForRequest(this.settings, req, process.env);
  }

  /**
   * Register POST JSON-RPC endpoints that delegate to `_handleCall` (same surface as WebSocket JSONCall).
   * @private
   */
  _attachJsonRpcHttpRoutes () {
    const cfg = this.settings.jsonRpc;
    if (!cfg || cfg.enabled === false) return;

    const paths = Array.isArray(cfg.paths) && cfg.paths.length ? cfg.paths : ['/services/rpc'];
    const handler = async (req, res) => {
      try {
        const body = req && req.body ? req.body : {};
        const id = body.id != null ? body.id : null;
        if (cfg.requireAuth === true && !this._isJsonRpcTransportAuthorized(req)) {
          return res.status(401).json(jsonRpcTransport.buildJsonRpcErrorEnvelope({
            id,
            code: -32001,
            message: 'Unauthorized: valid bearer/session token required for JSON-RPC'
          }));
        }
        const method = body.method;
        const params = jsonRpcTransport.normalizeJsonRpcParams(body.params);

        if (!method) {
          res.status(400).json(jsonRpcTransport.buildJsonRpcErrorEnvelope({
            id,
            code: -32600,
            message: 'Invalid Request: method required'
          }));
          return;
        }

        let result = null;
        try {
          // Per-call auth only — never stash request context on the shared server
          // instance across `await` (concurrent HTTP JSON-RPC would race).
          const transportAuthorized = this._isJsonRpcTransportAuthorized(req) === true;
          result = await this._handleCall({
            method,
            params,
            _fabricTransportAuthorized: transportAuthorized,
            _fabricRemoteAddress: req && req.socket && req.socket.remoteAddress
              ? String(req.socket.remoteAddress)
              : '',
            [CALL_CONTEXT]: { passport: (req && req.passportSession) || null }
          });
        } catch (callErr) {
          if ((this.settings.verbosity || 0) >= 3) console.error('[HTTP:SERVER] RPC call error:', callErr);
          res.status(500).json(jsonRpcTransport.buildJsonRpcErrorEnvelope({
            id,
            code: -32603,
            message: callErr && callErr.message ? callErr.message : 'Internal error'
          }));
          return;
        }

        res.status(200).json(jsonRpcTransport.buildJsonRpcSuccessEnvelope({ id, result }));
      } catch (err) {
        console.error('[HTTP:SERVER] RPC handler error:', err);
        res.status(500).json(jsonRpcTransport.buildJsonRpcErrorEnvelope({
          id: null,
          code: -32603,
          message: err && err.message ? err.message : 'Internal error'
        }));
      }
    };

    for (let p = 0; p < paths.length; p++) {
      const pathStr = paths[p];
      if (this.settings.cors) {
        this.express.options(pathStr, (req, res) => {
          res.status(204).end();
        });
      }
      this.express.post(pathStr, handler);
    }
  }

  _computeSitemapUrls () {
    const cfg = this.settings.sitemap || {};
    const includeParameterized = cfg.includeParameterized === true;
    const protocol = cfg.protocol || 'http';
    const host = cfg.hostname || this.settings.hostname || 'localhost';
    const port = Number(this.settings.port);
    const defaultPort = (protocol === 'https') ? 443 : 80;
    const authority = (port && port !== defaultPort) ? `${host}:${port}` : host;
    const base = cfg.baseUrl || `${protocol}://${authority}`;
    const seen = new Set();
    const urls = [];

    const shouldIncludePath = (p) => {
      if (!p || typeof p !== 'string') return false;
      if (!includeParameterized && /[:*]/.test(p)) return false;
      return true;
    };

    const pushUrl = (candidate) => {
      if (!candidate) return;
      const s = String(candidate).trim();
      if (!s) return;

      let absolute = s;
      if (!/^https?:\/\//i.test(s)) {
        const normalized = s.startsWith('/') ? s : `/${s}`;
        absolute = `${base}${normalized}`;
      }

      if (seen.has(absolute)) return;
      seen.add(absolute);
      urls.push(absolute);
    };

    if (cfg.includeRoot !== false) pushUrl('/');
    if (cfg.includeStaticIndex === true) pushUrl('/index.html');

    if (cfg.includeCustomRoutes !== false) {
      for (let i = 0; i < this.customRoutes.length; i++) {
        const route = this.customRoutes[i] || {};
        const method = String(route.method || '').toUpperCase();
        const routePath = route.path || route.route;
        if ((method === 'GET' || method === 'HEAD') && shouldIncludePath(routePath)) pushUrl(routePath);
      }
    }

    if (cfg.includeResourceRoutes !== false) {
      for (let i = 0; i < this.routes.length; i++) {
        const route = this.routes[i] || {};
        if (shouldIncludePath(route.path)) pushUrl(route.path);
      }
    }

    if (cfg.includeJsonRpc === true && this.settings.jsonRpc && this.settings.jsonRpc.enabled) {
      const rpcPaths = Array.isArray(this.settings.jsonRpc.paths) ? this.settings.jsonRpc.paths : ['/rpc', '/services/rpc'];
      for (let i = 0; i < rpcPaths.length; i++) {
        if (shouldIncludePath(rpcPaths[i])) pushUrl(rpcPaths[i]);
      }
    }

    const extras = Array.isArray(cfg.urls) ? cfg.urls : [];
    for (let i = 0; i < extras.length; i++) {
      pushUrl(extras[i]);
    }

    return urls;
  }

  _handleSitemapRequest (req, res) {
    const urls = this._computeSitemapUrls();
    const body = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...urls.map((u) => `  <url><loc>${xmlEscape(u)}</loc></url>`),
      '</urlset>'
    ].join('\n');

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.status(200).send(body);
  }

  /**
   * SPA-style fallback: after static misses, serve `index.html` for navigational GETs (html Accept, no file extension).
   * @private
   */
  _maybeServeSpaShell (req, res, next) {
    if (!this.settings.spaFallback) return next();
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const accept = req.headers.accept || '';
    if (!accept.includes('text/html')) return next();

    const pth = req.path || '';
    const ex = this.settings.spaFallbackExclude;
    if (ex && typeof ex.test === 'function' && ex.test(pth)) return next();

    const last = path.basename(pth);
    if (last.includes('.') && last !== this.settings.spaFallbackIndex) {
      const ext = last.slice(last.lastIndexOf('.') + 1);
      if (ext.length <= 8 && /^[a-z0-9]+$/i.test(ext)) return next();
    }

    const indexFile = resolvedPathUnderStaticRoot(
      this.settings.spaFallbackIndex || 'index.html',
      this._staticRoot
    );
    if (!indexFile) return next();

    if (req.method === 'HEAD') {
      res.status(200);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end();
    }

    return res.sendFile(indexFile, (err) => {
      if (err) next();
    });
  }

  /**
   * Notify subscribers of a state change
   * @param {String} path - The path that changed
   * @param {*} value - The new value
   */
  _notifySubscribers (path, value) {
    const normalized = this._normalizeCollectionPath(path);
    const message = Message.fromVector(['JSONPatch', {
      path: normalized,
      value
    }]);

    if (this._rootKey && this._rootKey.private) message.signWithKey(this._rootKey);

    // Iterate through all connections and notify those subscribed to this path
    Object.entries(this.connections).forEach(([handle, socket]) => {
      if (!socket.subscriptions || !socket.subscriptions.size) return;
      const isSubscribed = Array.from(socket.subscriptions).some((subscriptionPath) => {
        return this._subscriptionMatchesPath(subscriptionPath, normalized);
      });
      if (isSubscribed) {
        if (!this._isSubscriptionAllowed(normalized, socket._fabricTransportAuthorized === true)) return;
        try {
          this._sendTo(handle, message.toBuffer());
        } catch (error) {
          console.error('[SERVER]', 'Failed to notify subscriber:', handle, error);
        }
      }
    });
  }

  async _applyChanges (ops) {
    const reference = new Actor(this._state.content);

    try {
      // Apply changes to canonical state in-place.
      monitor.applyPatch(this._state.content, ops, function isValid () {
        return true;
      }, true);

      this._state.parent = reference.id;

      // Notify subscribers of changes
      ops.forEach(op => {
        if (op.op === 'replace' || op.op === 'add') {
          this._notifySubscribers(op.path, op.value);
        }
      });

      await this.commit();
    } catch (E) {
      this.error('Error applying changes:', E);
    }

    return this;
  }

  async _handleRoutableRequest (req, res, next) {
    if (this.settings.verbosity >= 5) this.emit('debug', `[HTTP:SERVER] Handling routable request: ${req.method} ${req.path}`);
    const server = this;

    // Prepare variables
    let result = null;
    let route = null;
    let resource = null;

    for (let i in this.routes) {
      let local = this.routes[i];
      if (req.path.match(local.route)) {
        route = local;
        resource = local.resource;
        break;
      }
    }

    if (this.settings.debug) this.debug('Resource mounted:', resource);

    const method = String(req.method || '').toUpperCase();
    const fabricResource = resource ? this.resources.get(resource) : null;

    // ── Auth gate ──────────────────────────────────────────────────────────
    // Two independent sources can require auth:
    //   1. Per-resource `auth` flag on the FabricResource definition.
    //   2. Global `settings.security.resourceWriteAuthRequired` (applies to all mutating verbs).
    const globalWriteAuth = this.settings.security && this.settings.security.resourceWriteAuthRequired === true;
    const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    const needsAuth = (fabricResource && fabricResource.requiresAuth(method)) || (globalWriteAuth && mutating);
    if (needsAuth && req.authenticated !== true) {
      return res.status(401).json({ status: 'error', message: 'Unauthorized: bearer token required' });
    }

    // Blob paths only quote a price; never let the generic writers store there.
    if (route && route.isBlob && method !== 'GET') {
      res.set('Allow', 'GET');
      return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    }

    // ── Resource delegation ────────────────────────────────────────────────
    // When a FabricResource owns this path, delegate entirely to its verb handler.
    if (fabricResource) {
      switch (method) {
        case 'GET':
          if (typeof fabricResource.GET === 'function') return fabricResource.GET(req, res, server);
          break;
        case 'HEAD':
          if (typeof fabricResource.HEAD === 'function') return fabricResource.HEAD(req, res, server);
          break;
        case 'POST':
          if (typeof fabricResource.POST === 'function') return fabricResource.POST(req, res, server);
          break;
        case 'PUT':
          if (typeof fabricResource.PUT === 'function') return fabricResource.PUT(req, res, server);
          break;
        case 'PATCH':
          if (typeof fabricResource.PATCH === 'function') return fabricResource.PATCH(req, res, server);
          break;
        case 'DELETE':
          if (typeof fabricResource.DELETE === 'function') return fabricResource.DELETE(req, res, server);
          break;
        case 'SEARCH':
          if (typeof fabricResource.SEARCH === 'function') return fabricResource.SEARCH(req, res, server);
          break;
        case 'OPTIONS':
          if (typeof fabricResource.OPTIONS === 'function') return fabricResource.OPTIONS(req, res, server);
          break;
        case 'META':
          if (typeof fabricResource.META === 'function') return fabricResource.META(req, res, server);
          break;
        default:
          break;
      }
    }

    // ── Legacy fallback for paths without a defined Resource ───────────────
    switch (method) {
      default:
        return next();
      case 'HEAD': {
        const existing = await server._GET(req.path);
        return res.status(existing ? 200 : 404).end();
      }
      case 'GET':
        result = await server._GET(req.path);
        break;
      case 'POST':
        if (req.body == null) {
          return res.status(400).json({ status: 'error', message: 'JSON body required' });
        }
        try {
          result = await server._POST(req.path, req.body);
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          return res.status(400).json({ status: 'error', message: msg });
        }
        if (!result) return res.status(500).end();
        return res.redirect(303, result);
      case 'PUT':
        result = await server._PUT(req.path, req.body);
        break;
      case 'PATCH':
        result = await server._PATCH(req.path, req.body);
        break;
      case 'DELETE':
        await server._DELETE(req.path);
        return res.sendStatus(204);
      case 'OPTIONS':
        return res.json({ '@type': 'ServiceDescription', methods: res.getHeader('Allow') || 'GET, HEAD, PUT, POST, PATCH, DELETE, SEARCH, OPTIONS, META' });
      case 'SEARCH':
        result = await server._GET(req.path);
        break;
      case 'META':
        result = await server._GET(req.path);
        if (!result) return res.status(404).end();
        return res.json({ '@type': 'Resource', '@path': req.path });
    }

    // If no result found, return 404
    if (!result) return next();

    // console.debug('Preparing to format:', req.path);

    return res.format({
      json: function () {
        res.header('Content-Type', 'application/json');
        return res.send(result);
      },
      html: function () {
        let output = '';

        if (resource) {
          output = server.app._loadHTML(resource.render(result));
        } else {
          output = server.app.toHTML();
        }

        return res.send(server.app._renderWith(output));
      }
    });
  }

  /**
   * Standardized content negotiation for route handlers.
   * Handles JSON/HTML negotiation with proper precedence.
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   * @param {*} data - Data to send
   * @param {Object} options - Formatting options
   * @param {String} options.title - HTML page title
   * @param {String} options.resourceName - Resource name for display
   * @param {String} options.resourceType - Resource type (for HTML rendering)
   */
  formatResponse (req, res, data, options = {}) {
    const { title = 'Hub', resourceName = 'Resource', resourceType = null } = options;
    const accept = req.headers.accept || '';
    const hasJson = accept.includes('application/json');
    const hasHtml = accept.includes('text/html');

    // Prefer JSON when both are present with equal q-values
    if (hasJson && hasHtml) {
      const jsonMatch = accept.match(/application\/json(?:\s*;\s*q=([\d.]+))?/);
      const htmlMatch = accept.match(/text\/html(?:\s*;\s*q=([\d.]+))?/);
      const jsonQ = jsonMatch && jsonMatch[1] ? parseFloat(jsonMatch[1]) : 1.0;
      const htmlQ = htmlMatch && htmlMatch[1] ? parseFloat(htmlMatch[1]) : 1.0;

      if (htmlQ <= jsonQ) {
        res.header('Content-Type', 'application/json');
        return res.json(data);
      }
    }

    // Format content for HTML
    let content = '';
    if (data === null || data === undefined) {
      content = '<p class="empty">No data available.</p>';
    } else if (Array.isArray(data)) {
      if (data.length === 0) {
        content = '<p class="empty">No items found.</p>';
      } else {
        content = `<ul>${data.map(item => `<li><pre>${JSON.stringify(item, null, 2)}</pre></li>`).join('')}</ul>`;
      }
    } else if (typeof data === 'object') {
      content = `<pre>${JSON.stringify(data, null, 2)}</pre>`;
    } else {
      content = `<p>${String(data)}</p>`;
    }

    return res.format({
      'application/json': function () {
        res.header('Content-Type', 'application/json');
        return res.json(data);
      },
      'text/html': function () {
        res.header('Content-Type', 'text/html');
        const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} - Hub</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 2rem; line-height: 1.6; }
    h1 { color: #333; border-bottom: 2px solid #eee; padding-bottom: 0.5rem; }
    ul { list-style: none; padding: 0; }
    li { padding: 1rem; margin: 0.5rem 0; background: #f5f5f5; border-radius: 4px; }
    pre { margin: 0; white-space: pre-wrap; word-wrap: break-word; }
    .empty { color: #666; font-style: italic; }
    .error { color: #d32f2f; background: #ffebee; padding: 1rem; border-radius: 4px; border-left: 4px solid #d32f2f; }
  </style>
</head>
<body>
  <h1>${resourceName}</h1>
  ${content}
</body>
</html>`;
        return res.send(html);
      },
      default: function () {
        res.header('Content-Type', 'application/json');
        return res.json(data);
      }
    });
  }

  async start () {
    if ((this.settings.verbosity || 0) >= 4) console.debug('[HTTP:SERVER]', 'Starting...');
    this.emit('debug', '[HTTP:SERVER] Starting...');

    this.status = 'starting';

    /* if (!server.settings.resources || !Object.keys(server.settings.resources).length) {
      console.trace('[HTTP:SERVER]', 'No Resources have been defined for this server.  Please provide a "resources" map in the configuration.');
    } */

    /* const fields = {
      hello: {
        type: GraphQLString,
        resolve: () => 'world'
      }
    }; */

    if (this.settings.debug) console.debug('[HTTP:SERVER]', 'resources:', this.settings.resources);

    try {
      await this.localStore.start();
    } catch (error) {
      this.emit('warning', `[HTTP:SERVER] Could not start local store: ${error && error.message ? error.message : error}`);
    }

    for (let name in this.settings.resources) {
      const definition = this.settings.resources[name];
      const resource = await this.define(name, definition);

      // console.log('resource:', name, definition, resource);

      // Attach to GraphQL
      /* fields[resource.names[1].toLowerCase()] = {
        type: GraphQLObjectType,
        resolve: () => {}
      }; */

      if (this.settings.verbosity >= 6) console.log('[AUDIT]', 'Created resource:', resource);
    }

    // console.log('fields:', fields);
    /* this.graphQLSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: fields
      })
    }); */

    {
      const raw = String(this.settings.assets != null ? this.settings.assets : 'assets').trim() || 'assets';
      if (path.isAbsolute(raw)) {
        this._staticRoot = path.resolve(raw);
      } else {
        const cwd = process.cwd();
        this._staticRoot = path.resolve(cwd, raw);
        const under = path.relative(cwd, this._staticRoot);
        if (under.startsWith('..')) {
          throw new Error(`[HTTP:SERVER] settings.assets must not escape process.cwd() (resolved from ${raw})`);
        }
      }
    }

    const listenPort = Number(this.settings.port);
    if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
      throw new Error(`[HTTP:SERVER] Invalid port: ${this.settings.port} (require integer 1-65535)`);
    }
    this.settings.port = listenPort;

    // Middlewares
    this.express.use(this._logMiddleware.bind(this));
    this.express.use(extractor());
    this.express.use(auth.bind(this));

    // Custom Headers
    this.express.use(this._headerMiddleware.bind(this));
    this.express.use(this._redirectMiddleware.bind(this));

    if (this.settings.compression !== false) {
      try {
        const compression = require('compression');
        this.express.use(compression());
      } catch (err) {
        this.emit('debug', '[HTTP:SERVER] compression not available; npm i compression for gzip');
      }
    }

    const st = this.settings.static || {};
    let maxAgeMs = 0;
    if (st.maxAge != null) {
      const m = Number(st.maxAge);
      maxAgeMs = Number.isInteger(m) && m >= 0 ? m : 0;
    } else {
      let cs = Number(st.cacheSeconds);
      if (!Number.isInteger(cs) || cs < 0) cs = 0;
      maxAgeMs = cs * 1000;
    }

    let indexOpt = ['index.html'];
    if (st.index === false) indexOpt = false;
    else if (Array.isArray(st.index)) indexOpt = st.index;

    this.express.use(express.static(this._staticRoot, {
      maxAge: maxAgeMs,
      dotfiles: st.dotfiles || 'ignore',
      etag: st.etag !== false,
      index: indexOpt,
      fallthrough: st.fallthrough !== false,
      immutable: !!st.immutable,
      setHeaders: (res, filePath) => mergeStaticSetHeaders(res, filePath, st.setHeaders)
    }));

    /* Second static root: this package’s `assets/` (Fomantic / semantic, etc.). The app’s `path` is
     * always mounted first — files you ship under that directory win; anything missing falls through
     * here. See e.g. `fabric-clean/examples/http.js` for a minimal `HTTP.Server` consumer. */
    const packageAssets = resolveFabricHttpPackageAssetsDir();
    if (packageAssets) {
      this.express.use(express.static(packageAssets, {
        maxAge: maxAgeMs,
        dotfiles: st.dotfiles || 'ignore',
        etag: st.etag !== false,
        index: false,
        fallthrough: st.fallthrough !== false,
        immutable: !!st.immutable,
        setHeaders: (res, filePath) => mergeStaticSetHeaders(res, filePath, st.setHeaders)
      }));
    }

    this.express.use(this._roleMiddleware.bind(this));

    // this.express.all('/services/graphql', graphql({ schema: this.graphQLSchema }))

    // configure sessions & parsers
    // TODO: migrate to {@link Session} or abolish entirely
    if (this.settings.sessions) {
      this.express.use(this.sessions);
      this.express.use(flasher());
    }

    // Other Middlewares
    this.express.use(parsers.urlencoded({ extended: true, verify: keepSignedBody }));
    // Fabric HTTP APIs expect JSON **objects** (or arrays where applicable), not bare primitives.
    // Keep the global JSON limit small; apply a larger limit only on known large-body paths
    // (JSON-RPC / CreateDocument). Unauthenticated POSTs elsewhere must not parse 12mb.
    this.express.use((req, res, next) => {
      const limit = this._jsonBodyLimitForRequest(req);
      return parsers.json({ limit, verify: keepSignedBody })(req, res, next);
    });
    // Passport peer sessions over HTTP: a signed `X-Fabric-Request` names the session.
    this.express.use((req, res, next) => {
      if (!this._passportPeerHttp || !req.headers[PASSPORT_REQUEST_HEADER]) return next();
      return this._passportPeerHttp.middleware(req, res, next);
    });

    for (let name in this.settings.middlewares) {
      const middleware = this.settings.middlewares[name];
      this.express.use(middleware);
    }

    // OPTIONS `/` — server metadata for API discovery.
    this.express.options('/', this._handleOptionsRequest.bind(this));
    const sitemapCfg = this.settings.sitemap || {};
    if (sitemapCfg.enabled !== false) {
      const sitemapPath = sitemapCfg.path || '/sitemap.xml';
      this.express.get(sitemapPath, this._handleSitemapRequest.bind(this));
    }
    // GET `/` — runs after `express.static` above; if `assets/index.html` exists, static serves `/` and this handler is skipped.
    this.express.get('/', this._handleIndexRequest.bind(this));

    this._addAllRoutes();

    // handle custom routes.
    // TODO: abolish this garbage in favor of resources.
    for (let i = 0; i < this.customRoutes.length; i++) {
      const route = this.customRoutes[i];

      // Skip invalid routes
      if (!route || !route.method || typeof route.method !== 'string') {
        console.warn('[HTTP:SERVER]', 'Skipping invalid route:', route);
        continue;
      }

      // Support both 'path' and 'route' keys for path
      const path = route.path || route.route;
      if (!path || !route.handler) {
        console.warn('[HTTP:SERVER]', 'Skipping route with missing path or handler:', route);
        continue;
      }

      const method = route.method.toLowerCase();
      switch (method) {
        case 'get':
          this.express.get(path, route.handler);
          break;
        case 'put':
          this.express.put(path, route.handler);
          break;
        case 'post':
          this.express.post(path, route.handler);
          break;
        case 'patch':
          this.express.patch(path, route.handler);
          break;
        case 'delete':
          this.express.delete(path, route.handler);
          break;
        case 'search':
          this.express.search(path, route.handler);
          break;
        case 'options':
          this.express.options(path, route.handler);
          break;
        case 'head':
          this.express.head(path, route.handler);
          break;
        case 'meta':
          // META is a Fabric-native introspection verb; serve via GET so standard HTTP clients work.
          this.express.get(path, route.handler);
          break;
        default:
          console.warn('[HTTP:SERVER]', 'Skipping route with unsupported method:', method);
          break;
      }
    }

    // JSON-RPC over HTTP — after body parsers and `settings.middlewares` (e.g. security headers) so they apply to `POST /rpc`.
    this._attachJsonRpcHttpRoutes();
    if (this.settings.jsonRpc && this.settings.jsonRpc.enabled && this.settings.jsonRpc.requireAuth !== true) {
      this.emit('warning', '[HTTP:SERVER] JSON-RPC auth is disabled (jsonRpc.requireAuth=false). Endpoints are publicly callable.');
    }

    // Attach the internal router (optional SPA shell before resource router)
    this.express.get('/{*splat}', this._maybeServeSpaShell.bind(this), this._handleRoutableRequest.bind(this));
    this.express.head('/{*splat}', this._handleRoutableRequest.bind(this));
    this.express.put('/{*splat}', this._handleRoutableRequest.bind(this));
    this.express.post('/{*splat}', this._handleRoutableRequest.bind(this));
    this.express.patch('/{*splat}', this._handleRoutableRequest.bind(this));
    this.express.delete('/{*splat}', this._handleRoutableRequest.bind(this));
    this.express.options('/{*splat}', this._handleRoutableRequest.bind(this));
    this.express.search('/{*splat}', this._handleRoutableRequest.bind(this));

    const servicesTestPrize = (req, res) => res.send({ message: 'I am the prize!' });
    const pay = this.settings.payments || {};
    const testPaymentWall =
      payments.isPaymentsEnabled(pay) &&
      pay.exposePaymentTestRoute !== false &&
      pay.exposePaymentTestRoute !== '0';
    if (testPaymentWall) {
      this.express.get('/services/test', payments.bind(this), servicesTestPrize);
    } else {
      this.express.get('/services/test', servicesTestPrize);
    }

    // create the HTTP server
    // NOTE: stoppable is used here to force immediate termination of
    // all connections.  We may want to defer to default APIs for portability reasons.
    this.http = stoppable(http.createServer(this.express), 0);

    // attach a WebSocket handler
    const wsOpts = { server: this.http };
    const wsCfg = this.settings.websocket || {};
    const wsTokenConfigured = Boolean(wsCfg.clientToken || wsCfg.sharedSecret);
    const wsTokenRequired = wsCfg.requireClientToken === true || wsCfg.requireClientToken === '1' || wsCfg.requireClientToken === 1;
    const wsCheckToken = wsTokenConfigured && wsTokenRequired;
    wsOpts.verifyClient = (info) => {
      if (!this._verifyWebSocketOrigin(info)) return false;
      return wsCheckToken ? this._verifyWebSocketClient(info) : true;
    };
    this.wss = new WebSocket.Server(wsOpts);

    // set up the WebSocket connection handler
    this.wss.on('connection', this._handleWebSocket.bind(this));

    this.agent.on('debug', (msg) => {
      if ((this.settings.verbosity || 0) >= 5) console.debug('debug:', msg);
    });

    this.agent.on('log', (msg) => {
      if ((this.settings.verbosity || 0) >= 4) console.log('log:', msg);
    });

    // Handle messages from internal app
    if (this.app) {
      this.app.on('snapshot', this._handleAppMessage.bind(this));
      this.app.on('message', this._handleAppMessage.bind(this));
      this.app.on('commit', this._handleAppMessage.bind(this));
    }

    // Handle internal call requests
    this.on('call', this._handleCall.bind(this));

    // TODO: convert to bound functions
    this.on('commit', (msg) => {
      if ((this.settings.verbosity || 0) >= 5) {
        console.log('[HTTP:SERVER]', 'Internal commit:', this._summarizeInternalEvent(msg));
      }
    });

    this.on('debug', this.debug.bind(this));
    this.on('log', this.log.bind(this));
    this.on('warning', this.warn.bind(this));
    this.on('message', (msg) => {
      if ((this.settings.verbosity || 0) >= 5) {
        console.log('[HTTP:SERVER]', 'Internal message:', this._summarizeInternalEvent(msg));
      }
    });

    this._registerMethod('GenericMessage', (msg) => {
      // console.log('GENERIC:', msg);
    });

    this._registerMethod('RegisterWebRTCPeer', this._rpcRegisterWebRtcPeer);
    this._registerMethod('UnregisterWebRTCPeer', this._rpcUnregisterWebRtcPeer);
    this._registerMethod('ListWebRTCPeers', this._rpcListWebRtcPeers);

    await this.agent.start();

    if (this.app) {
      try {
        await this.app.start();
      } catch (E) {
        console.error('Could not start this app:', E);
      }
    }

    // Open access log file stream
    try {
      // Use literal relative paths so static analysis (e.g. Semgrep non-literal fs filename) matches runtime intent.
      fs.mkdirSync('logs', { recursive: true });
      const logRel = 'logs/access.log';
      this.settings.accessLog = path.resolve(process.cwd(), logRel);
      this.accessLogStream = fs.createWriteStream('logs/access.log', { flags: 'a' });
      this.emit('debug', `[HTTP:SERVER] Access log opened: ${this.settings.accessLog}`);
    } catch (E) {
      console.error('[HTTP:SERVER] Could not open access log file:', E);
    }

    const self = this;
    function notifyReady () {
      self.status = 'STARTED';
      self.emit('ready', {
        id: self.id
      });
    }

    if (this.settings.listen) {
      await new Promise((resolve, reject) => {
        const srv = this.http;
        const onErr = (err) => {
          srv.removeListener('error', onErr);
          reject(err);
        };
        srv.once('error', onErr);
        srv.listen(this.settings.port, this.interface, () => {
          srv.removeListener('error', onErr);
          notifyReady();
          resolve();
        });
      });
    } else {
      if ((this.settings.verbosity || 0) >= 3) {
        console.warn('[HTTP:SERVER]', 'Listening is disabled.  Only events will be emitted!');
      }
      notifyReady();
    }

    // commit to our results
    // await this.commit();

    if ((this.settings.verbosity || 0) >= 3) {
      this.emit('warning', '[WARNING] Unencrypted transport!  You should consider changing the `host` property in your config, or set up a TLS server to encrypt traffic to and from this node.');
    }
    this.emit('log', `[HTTP:SERVER] Started!  Link: ${this.link}`);

    return this;
  }

  async flush () {
    this.emit('debug', `Flush requested for keys: ${this.keys}`);

    for (let item of this.keys) {
      // console.log('...flushing:', item);
      try {
        await this._DELETE(item);
      } catch (E) {
        console.error(E);
      }
    }
  }

  async stop () {
    if (this.settings.verbosity >= 4) console.log('[HTTP:SERVER]', 'Stopping...');
    const server = this;
    this.status = 'stopping';

    // Stop accepting connections
    try {
      if (server.http) await server.http.stop();
    } catch (E) {
      console.error('Could not stop HTTP listener:', E);
    }

    // Close access log stream
    if (this.accessLogStream) {
      try {
        this.accessLogStream.end();
        this.accessLogStream = null;
        this.emit('debug', `[HTTP:SERVER] Access log closed: ${this.settings.accessLog}`);
      } catch (E) {
        console.error('[HTTP:SERVER] Could not close access log file:', E);
      }
    }

    // Stop peer connections
    await this.agent.stop();

    try {
      if (this.localStore) await this.localStore.stop();
    } catch (E) {
      console.error('Could not stop local store:', E);
    }

    // Stop the server app (if it exists)
    if (server.app) {
      try {
        await server.app.stop();
      } catch (E) {
        console.error('Could not stop server app:', E);
      }
    }

    // Set status to stopped and emit stopped event
    this.status = 'stopped';
    server.emit('stopped');

    if (this.settings.verbosity >= 4) this.emit('log', '[HTTP:SERVER]', 'Stopped!');
    return server;
  }

  async _GET (path) {
    const normalized = this._normalizeCollectionPath(path);
    if (this.settings.verbosity >= 4) console.log('[HTTP:SERVER]', 'Handling GET to', path);
    const match = this._matchResourceRoute(normalized);
    let result = null;

    if (match) {
      const listPath = match.meta && match.meta.list ? match.meta.list : normalized;
      if (normalized === listPath) {
        result = match.meta && match.meta.address ? this._state.content[match.meta.address] : null;
      } else {
        const parts = normalized.split('/');
        const id = parts[parts.length - 1];
        result = this.stores[match.resource] && this.stores[match.resource].getByID
          ? this.stores[match.resource].getByID(id)
          : null;
      }
    }

    if (result == null) {
      result = await this.localStore._GET(normalized);
    }

    if (this.settings.verbosity >= 5) console.log('[HTTP:SERVER]', 'Retrieved:', result);
    if (!result && this.collections.includes(normalized)) result = {};
    return result;
  }

  async _PUT (path, data) {
    const normalized = this._normalizeCollectionPath(path);
    if (this.settings.verbosity >= 4) console.log('[HTTP:SERVER]', 'Handling PUT to', path, data);
    const result = await this.localStore._PUT(normalized, data);
    this._notifySubscribers(normalized, data);
    return result;
  }

  async _POST (path, data) {
    const normalized = this._normalizeCollectionPath(path);
    if (this.settings.verbosity >= 4) console.trace('[HTTP:SERVER]', 'Handling POST to', path, data);
    const match = this._matchResourceRoute(normalized);
    if (match && match.meta && normalized === match.meta.list) {
      const created = await this.stores[match.resource].create(data);
      this._notifySubscribers(`${match.meta.list}/${created.id}`, created);
      await this._syncResourceToLocalStore(match.resource);
      return `${match.meta.list}/${created.id}`;
    }
    return this.localStore._POST(normalized, data);
  }

  async _PATCH (path, data) {
    const normalized = this._normalizeCollectionPath(path);
    if (this.settings.verbosity >= 4) console.log('[HTTP:SERVER]', 'Handling PATCH to', path, data);
    const result = await this.localStore._PATCH(normalized, data);
    this._notifySubscribers(normalized, result);
    return result;
  }

  async _DELETE (path) {
    const normalized = this._normalizeCollectionPath(path);
    if (this.settings.verbosity >= 4) console.log('[HTTP:SERVER]', 'Handling DELETE to', path);
    const result = await this.localStore._DELETE(normalized);
    this._notifySubscribers(normalized, null);
    return result;
  }
}

FabricHTTPServer.CALL_CONTEXT = CALL_CONTEXT;

module.exports = FabricHTTPServer;
