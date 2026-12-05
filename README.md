# `@fabric/http` — HTTP support for Fabric applications
![Project Status](https://img.shields.io/badge/status-experimental-rainbow.svg?style=flat-square)
[![Coverage Status](https://img.shields.io/codecov/c/github/FabricLabs/fabric-http.svg?style=flat-square)](https://codecov.io/gh/FabricLabs/fabric-http)
[![GitHub contributors](https://img.shields.io/github/contributors/FabricLabs/fabric-http.svg?style=flat-square)](https://github.com/FabricLabs/fabric-http/graphs/contributors)

**Status:** `0.1.0-RC1` — run **`npm run ci`** before release tags (tests + script build).

**Mark:** serif lowercase **f** (Arvo) in white on royal purple `#4C1D95` — favicon and desktop icons from `npm run make:icons` (`assets/favicon.svg`, `assets/icons/`).

Robust library for implementing Fabric-enabled Web Applications.

## What is Fabric?
[Fabric][fabric] is an attempt at replicating the World Wide Web ("the WWW") as a peer-to-peer network, using payment relationships to exchange documents and scale the network.  `@fabric/http` provides a framework for hosting Fabric-enabled applications over HTTP, allowing them to be used as "edge servers" for legacy web users.

## Quick Start
Building applications with `@fabric/http` is easy.

```sh
mkdir some-project && cd some-project
npm init # Initialize the project
npm i --save @fabric/http # Install the @fabric/http dependency
```

From a clone of **this** repository:

```sh
npm ci
npm run ci   # tests + build:scripts — use before tags / CI
```

### `http` CLI (http-server–style)
Installed globally (`npm i -g @fabric/http`), the `http` command serves a directory with Express static middleware (correct `Content-Type`, caching, `ETag`, dotfile hiding) plus Fabric services (WebSocket `/`, JSON-RPC when enabled, peering/WebRTC signaling via the **Hub** rather than legacy PeerJS, etc.). Treat it like [`http-server`](https://www.npmjs.com/package/http-server) for the filesystem, with extra endpoints. `fabric-http` is the same command, for `npx` and for machines where `http` already names something else (HTTPie installs an `http` too).

```sh
http ./dist -p 8080 -a 0.0.0.0
# cache static assets for one hour (seconds, like http-server -c)
http ./assets -c 3600
# client-side routing: serve index.html when no matching file exists
http ./build --spa
# without a global install
npx --package=@fabric/http fabric-http ./dist
```

Programmatic options on `new HTTPServer({ ... })` include `assets` (or `path` alias for the static root), `static: { cacheSeconds, ... }`, `spaFallback`, `jsonRpc: { enabled, paths }`, `cors`, and `compression`. HTTP JSON-RPC (`POST /rpc`) uses the same `_handleCall` surface as WebSocket `JSONCall` when `jsonRpc.enabled` is true. For a small hub-shaped dev server (default **8099** so it does not take **8080** from a full hub, CORS, `POST /services/rpc`, `hub-mesh-bridge.html` for browser extensions), use **`npm run sample:hub`** (see [docs/WEBRTC_FABRIC_HTTP.md](docs/WEBRTC_FABRIC_HTTP.md)). Set `PORT=8080` only when no other hub uses that port on the same machine.

### Programmatic API (server-first)
If you previously imported **`resolveFabricHttpPackageAssetsDir`** or **`acceptFirstHtmlNavigation`** from **`@fabric/http/types/server`**, switch to **`types/web`** (`resolveAppAssetsDir`, SPA/navigation helpers) or **`require('@fabric/http').protocol`** — see **CHANGELOG.md** (Unreleased).

The primary consumer path is to create a server instance and configure behavior through settings and registered methods.

```js
const { Server } = require('@fabric/http');
const server = new Server({ port: 8080, jsonRpc: { enabled: true, paths: ['/services/rpc'] } });
await server.start();
```

Advanced protocol helpers are optional:
- grouped under `require('@fabric/http').protocol`
- or imported directly from `@fabric/http/functions/*` when you want a specific helper module

### Semantic UI theme (Fomantic)
`HTTPServer` serves this package's prebuilt Fomantic UI assets (`/semantic.min.css`, `/semantic.min.js`, `/themes/fabric/…`) behind your own `assets/`, so an app needs no Semantic files for the defaults. Apps that ship their own copy (static or desktop builds) run `fabric-http-semantic` from their root; it writes `assets/semantic*`, `assets/scripts/semantic*.js`, and `assets/themes/fabric/`. Bundlers can import `@fabric/http/assets/semantic.min.css` directly.

To customize, add only the Fomantic site files you change under `semantic/site/` and install `fomantic-ui` (an optional peer dependency); `fabric-http-semantic` then compiles the fabric theme with them on top:

```less
/* semantic/site/globals/site.variables */
@primaryColor: #663399;
```

The same is available in code from `@fabric/http/functions/semanticBuild` (`run`, `build`, `sync`).

### Deterministic avatars (`types/avatar`)
`@fabric/http` includes a deterministic, Gravatar-like `Avatar` class with a Fabric-themed palette and an academic visual-hash approach inspired by "drunken bishop" / marching-bishop algorithms:

```js
const Avatar = require('@fabric/http/types/avatar');
const avatar = new Avatar('alice@example.edu', { size: 96 });
const svg = avatar.toSVG();
const dataURI = avatar.toDataURI();
const imgHTML = avatar.render(); // <img class="fabric-avatar" ...>
const ascii = avatar.toASCII(); // terminal-friendly visual hash
```

The same input always yields the same SVG; different identities produce different board walks.

For browser custom-elements, `@fabric/http` also exposes `FabricAvatar` on `types/web`:

```js
const { FabricAvatar } = require('@fabric/http');
customElements.define('fabric-avatar', FabricAvatar);
```

### Standards & compliance tests
[`tests/standards.http.js`](tests/standards.http.js) covers RFC 6902 JSON Patch (`fast-json-patch`), JSON Schema checks for JSON-RPC 2.0 bodies ([`tests/schemas/jsonrpc.js`](tests/schemas/jsonrpc.js), [AJV](https://ajv.js.org/) as a devDependency), HTML5-shaped responses with [`jsdom`](https://github.com/jsdom/jsdom) ([`tests/helpers/htmlCompliance.js`](tests/helpers/htmlCompliance.js)), `Accept` / `formatResponse` negotiation, static files, `POST /rpc`, and `OPTIONS /`. Run: `npx mocha tests/standards.http.js --exit`.

### Developing against a local `@fabric/core`
When `@fabric/core` is cloned alongside this repo, install it so Message types (e.g. `P2P_MESSAGE_RECEIPT`) and HTTP behavior stay aligned:

```sh
npm install ../fabric --no-save
```

Create an application by creating a new file (here we've used `scripts/node.js`), containing the following:
### `scripts/node.js`:
```js
'use strict';

// Dependencies
const SPA = require('@fabric/http/types/spa');

// Main Process
async function main () {
  const spa = new SPA({
    name: 'Example Application',
    synopsis: 'Simple demonstration of a single-page application.',
    resources: {
      'Todo': {
        description: 'A to-do list item.'
      }
    }
  });

  // Start the Process
  await spa.start();

  // Return reference
  return { id: spa.id };
}

main().catch((exception) => {
  console.log('[FABRIC-HTTP:EXAMPLE] Main Process Exception:', exception);
}).then((output) => {
  console.log('[FABRIC-HTTP:EXAMPLE] Main Process Output:', output);
});
```

Run `node scripts/node.js` to start the app, or `webpack scripts/app.js -o assets/app.min.js` to
build a browser version.

## Security disclosure
Report vulnerabilities privately to **`security@fabric.pub`** (canonical monitored contact) and/or via GitHub Security Advisories. Do not open a public issue with exploit details. See [SECURITY.md](SECURITY.md) and [AUDIT.md](AUDIT.md).

## Resources

| Doc | Purpose |
|-----|---------|
| [SECURITY.md](SECURITY.md) | Threat model, outstanding auth boundaries, disclosure |
| [AUDIT.md](AUDIT.md) | Dependency posture + living security checklist |
| [docs/PRODUCTION.md](docs/PRODUCTION.md) | Deploy, TLS, WebSocket, versioning |
| [docs/MARKETING_OVERVIEW.md](docs/MARKETING_OVERVIEW.md) | Positioning & ecosystem copy |
| [docs/RELEASE_CHECKLIST.md](docs/RELEASE_CHECKLIST.md) | Tag & publish steps |
| [docs/MESSAGE_SPEC.md](docs/MESSAGE_SPEC.md) | `Message` types & `JSONCall` on the WebSocket server |
| [docs/WEBRTC_FABRIC_HTTP.md](docs/WEBRTC_FABRIC_HTTP.md) | WebRTC vs this server; signaling in apps |
| [docs/RELEASE_GATE.md](docs/RELEASE_GATE.md) | Downstream extension auth test gate |
| [middlewares/auth](middlewares/auth.js) | `buildBearerToken` / `verifyBearerToken` (Fabric `Token` + shared secret) |
| [functions/fabricWebRtcInterop](functions/fabricWebRtcInterop.js) | Advanced helper: Hub/extension mesh constants + Hub-address→WS signaling helpers |
| [functions/fabricMessageTransport](functions/fabricMessageTransport.js) | Advanced helper: WebSocket message-type aliases/canonicalization (`JSONCall`, `Ping`, `Pong`, `HEARTBEAT`) |
| [functions/fabricJsonRpcTransport](functions/fabricJsonRpcTransport.js) | Advanced helper: JSON-RPC/WS envelope builders (params normalization, success/error shapes, call hash pairing) |
| [constants.js](constants.js) | Ports, header names, sample-hub string literals |
| [CHANGELOG.md](CHANGELOG.md) | Release notes |

**WebSockets (general pass / PR #54 goals):**

| Improvement | In this package |
|-------------|-----------------|
| **HTTP 402** | [x] `settings.payments` + [middlewares/payments.js](middlewares/payments.js) (problem JSON, opt-in); tests: `tests/payments.http.test.js`. Deeper “finalize” = app-specific payment / settlement hooks. |
| **Fabric + WebRTC** | [x] Registry + JSON-RPC methods + [docs/WEBRTC_FABRIC_HTTP.md](docs/WEBRTC_FABRIC_HTTP.md). [ ] Full browser E2E (offer/answer, `Message` on data channel) belongs to the apps that do the signaling. |
| **`Message` spec** | [x] [docs/MESSAGE_SPEC.md](docs/MESSAGE_SPEC.md) (WebSocket contract; wire format in `@fabric/core`). |
| **Release gate** | [x] Bearer + `POST /services/rpc` test shape for downstream apps — [docs/RELEASE_GATE.md](docs/RELEASE_GATE.md). |

**Peering / WebRTC:** Browser signaling is **native WebRTC** (Hub **`Bridge`** + JSON-RPC), not Fabric TCP **`P2P_SESSION_OFFER`/`OPEN`**. Phase alignment with the CLI mental model lives in **`@fabric/core`**: [`docs/SESSION_AND_WEBRTC.md`](https://github.com/FabricLabs/fabric/blob/develop/docs/SESSION_AND_WEBRTC.md) (use the path in your pinned core checkout).


[fabric]: https://fabric.pub
