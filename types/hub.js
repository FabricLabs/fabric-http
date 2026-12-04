'use strict';

const Service = require('@fabric/core/types/service');
const FabricHTTPServer = require('./server');
const ApplicationService = require('../services/application');

/**
 * Edge node composed of the one HTTP server.
 *
 * The HTTP listener, WebSocket, and JSON-RPC methods are {@link FabricHTTPServer}.
 * The application contract (sessions, peers, entities) is
 * ApplicationService, mounted with `define()` before listen; any
 * `resources` in the configuration are defined on the same server after it.
 * This class does not build an Express app of its own.
 */
class Hub extends Service {
  /**
   * @param {Object} [configuration] Passed to {@link FabricHTTPServer}, minus `resources`.
   * @param {Object} [configuration.resources] More resources, `{ name: definition }`, defined on the server at `start()` after the application contract.
   */
  constructor (configuration = {}) {
    super(configuration);

    const httpSettings = Object.assign({}, configuration);
    // Defined at start(), after the application contract, so a name the
    // contract already mounts is refused there rather than half-defined here.
    delete httpSettings.resources;
    this.extraResources = Object.assign({}, configuration.resources || {});
    this._mountedExtraResources = new Set();

    this.http = new FabricHTTPServer(httpSettings);
    this.application = new ApplicationService();

    return this;
  }

  /**
   * Add another resource to the same server, on the application contract.
   * @param {String} name
   * @param {Object} [definition]
   * @returns {Promise<FabricHTTPServer>}
   */
  define (name, definition) {
    return this.http.define(name, definition);
  }

  /**
   * Bind the application contract, define the configured `resources`, and listen.
   * @returns {Promise<Hub>}
   */
  async start () {
    if (!this.application.bound) await this.application.bind(this.http);
    for (const [name, definition] of Object.entries(this.extraResources)) {
      if (this._mountedExtraResources.has(name)) continue;
      await this.http.define(name, definition);
      this._mountedExtraResources.add(name);
    }
    await this.http.start();
    return this;
  }

  /**
   * Stop the HTTP server.
   * @returns {Promise<Hub>}
   */
  async stop () {
    if (this.http && typeof this.http.stop === 'function') await this.http.stop();
    return this;
  }
}

module.exports = Hub;
