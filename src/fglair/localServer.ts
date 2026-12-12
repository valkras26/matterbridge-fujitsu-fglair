/**
 * @file src/fglair/localServer.ts
 * @description Ayla LAN mode server: the air conditioner registers with it, exchanges keys, polls commands and posts datapoints.
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
 * Copyright 2026 Valentin Krastev.
 *
 * Ported from homebridge-fujitsu-hvac 1.4.3 (src/api/localServer.ts),
 * Copyright (c) 2022 Daniel Hyckenberg, MIT License. See the NOTICE file.
 * The HTTP paths, bodies, headers and timing are kept as the original sends them. Additions: a configurable listen port,
 * closing the server on stop, and the session health used for the fallback to the cloud.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import http from 'node:http';

import {
  type Command,
  createCommand,
  createKeyResponse,
  createPropertyUpdate,
  isDatapoint,
  isKeyRequest,
  KeyExchange,
  type KeyResponse,
  type LanIP,
  type PropertyUpdate,
} from './lanCrypto.js';
import { isRecord } from './models.js';

/** The logger calls the server makes. */
export interface LocalLogger {
  /** Info. */
  info(message: string): void;
  /** Warning. */
  warn(message: string): void;
  /** Error. */
  error(message: string): void;
  /** Debug. */
  debug(message: string): void;
}

/** Sends one HTTP request to the device (node:http `request` shape). */
export type DeviceRequest = (options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => http.ClientRequest;

/**
 * Send a request to the device with node:http
 *
 * @param {http.RequestOptions} options The request options.
 * @param {(response: http.IncomingMessage) => void} callback Called with the response.
 * @returns {http.ClientRequest} The request, to be ended with the body.
 */
function nodeRequest(options: http.RequestOptions, callback: (response: http.IncomingMessage) => void): http.ClientRequest {
  return http.request(options, callback);
}

/** Options of the local server. */
export interface LocalServerOptions {
  /** The IP the server listens on and registers with the device. */
  localIP: string;
  /** The port to listen on; 0 (default, as the original) picks a free one. */
  localPort?: number;
  /** The property requested from the device when no update is queued. */
  fallbackKey: string;
  /** Called for every new property value the device posts. */
  onValue: (name: string, value: number | string | boolean) => void;
  /** Called 5 minutes after the device stopped answering, to restart the session. */
  onError: (error: Error) => void;
  /** The logger. */
  log: LocalLogger;
  /** HTTP port of the device. Default 80 (only tests change it). */
  devicePort?: number;
  /**
   * The function that sends requests to the device. Default `http.request` from node:http (only tests change it).
   *
   * Requests to the device must use node:http with an explicit Content-Length and `end(body)`, so the headers and the
   * body leave in one write: the adapter reads only the first packet, and global fetch (undici) writes them separately.
   */
  deviceRequest?: DeviceRequest;
  /** Delay before onError after a network error, in ms. Default 300000 (5 minutes), as the original. */
  retryDelayMs?: number;
  /** Server half of the key exchange. Default random, as the original (only tests fix it). */
  createKeyResponse?: () => KeyResponse;
  /** Clock in ms. Default Date.now. */
  now?: () => number;
}

/**
 * Read a request body
 *
 * @param {http.IncomingMessage} request The request.
 * @returns {Promise<string>} The body.
 */
async function getBody(request: http.IncomingMessage): Promise<string> {
  return await new Promise((resolve) => {
    let body = '';
    request.on('data', (data: Buffer | string) => {
      body += String(data);
    });
    request.on('end', () => {
      resolve(body);
    });
  });
}

/**
 * Send a response, with the original headers when there is a body
 *
 * @param {http.ServerResponse} response The response.
 * @param {number} statusCode The status.
 * @param {object} [body] The JSON body.
 * @returns {void}
 */
function sendResponse(response: http.ServerResponse, statusCode: number, body?: object): void {
  if (!body) {
    response.writeHead(statusCode);
    response.end();
    return;
  }
  const bodyString = JSON.stringify(body);
  response.writeHead(statusCode, {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bodyString.length,
  });
  response.end(bodyString);
}

/**
 * The Ayla LAN mode server of one air conditioner
 *
 * Flow (device = the air conditioner's Wi-Fi module):
 *  1. The server POSTs `{ local_reg: { ip, notify, port, uri: '/local_lan' } }` to `http://<device>/local_reg.json`.
 *  2. The device POSTs `/local_lan/key_exchange.json`; both sides derive the AES/HMAC keys from the cloud `lanip_key`.
 *  3. The server re-registers every keep_alive - 1 seconds (PUT once keyed), with notify true when an update is queued;
 *     a POST again while the device has not exchanged keys or stopped calling, so it exchanges keys again.
 *  4. The device GETs `/local_lan/commands.json`: the next queued update, or a request for the fallback property.
 *  5. The device POSTs `/local_lan/property/datapoint.json` with encrypted property values.
 */
export class LocalServer {
  /** The HTTP server. */
  readonly server: http.Server;
  /** The port listened on, once started. */
  port?: number;
  private hostname = '';
  private lanip?: LanIP;
  private keyExchange?: KeyExchange;
  private requestNumber = 0;
  private timer?: NodeJS.Timeout;
  private throttleTimer?: NodeJS.Timeout;
  private running = false;
  private lastContact = 0;
  private readonly valueCache: Record<string, number | string | boolean> = {};
  private readonly commandQueue: { key: string; value: number | string | boolean }[] = [];
  private readonly now: () => number;

  /**
   * Create the server (not listening yet)
   *
   * @param {LocalServerOptions} options The options.
   */
  constructor(private readonly options: LocalServerOptions) {
    this.now = options.now ?? Date.now;
    this.server = http.createServer((request, response) => {
      void this.httpHandler(request, response);
    });
  }

  /**
   * Listen, then register with the device
   *
   * @param {string} deviceIP The LAN IP of the device.
   * @param {LanIP} [lanIP] The LAN settings and key from the cloud.
   * @returns {Promise<string>} The URL listened on.
   * @throws {Error} When the server cannot listen.
   */
  async start(deviceIP: string, lanIP?: LanIP): Promise<string> {
    this.running = true;
    this.hostname = deviceIP;
    this.lanip = lanIP;
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.options.localPort ?? 0, this.options.localIP, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const address = this.server.address();
    if (address === null || typeof address === 'string') throw new Error('The local server has no port');
    this.port = address.port;
    await this.push(false);
    this.startKeepAlive();
    return `http://${this.options.localIP}:${this.port}`;
  }

  /**
   * Stop the timers and close the server
   *
   * @returns {Promise<void>} Resolves when closed.
   */
  async stop(): Promise<void> {
    this.running = false;
    this.keyExchange = undefined;
    clearInterval(this.timer);
    clearTimeout(this.throttleTimer);
    this.throttleTimer = undefined;
    if (!this.server.listening) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
  }

  /**
   * Tell whether the session works: keyed, no network error pending, and heard from within two keep-alive periods
   *
   * @returns {boolean} True when updates can go over the LAN.
   */
  isActive(): boolean {
    if (!this.running || this.keyExchange === undefined || this.throttleTimer !== undefined) return false;
    return this.isHeardFrom();
  }

  /**
   * Tell whether the device itself called within two keep-alive periods (a registration it accepted does not count)
   *
   * @returns {boolean} True when the device was heard from recently.
   */
  private isHeardFrom(): boolean {
    return this.now() - this.lastContact < 2 * this.keepAliveSeconds() * 1000 + 5000;
  }

  /**
   * (Re)start the keep-alive timer
   *
   * Not in the original, which starts it only after a key exchange: a device that never calls back after the first
   * registration (seen after quick restarts) then leaves the session dead for good.
   *
   * @returns {void}
   */
  private startKeepAlive(): void {
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.keepAlive();
    }, this.keepAliveSeconds() * 1000);
  }

  /**
   * Renew the registration: a PUT while the session is keyed and the device polls, else a new POST so it exchanges keys again
   *
   * @returns {void}
   */
  private keepAlive(): void {
    if (this.keyExchange !== undefined && this.isHeardFrom()) {
      void this.push(false);
      return;
    }
    this.options.log.debug(this.keyExchange === undefined ? 'The unit has not exchanged keys: registering again' : 'The unit stopped calling: registering again');
    this.keyExchange = undefined;
    void this.push(false);
  }

  /**
   * Queue a property update for the device and notify it
   *
   * @param {string} key The property name.
   * @param {number | string | boolean} value The value.
   * @returns {Promise<boolean>} True when the device accepted the notification.
   */
  async update(key: string, value: number | string | boolean): Promise<boolean> {
    this.valueCache[key] = value;
    this.commandQueue.push({ key, value });
    return await this.push(true);
  }

  /**
   * Get the keep-alive, as the original: the cloud value (30 when 0) minus one second
   *
   * @returns {number} Seconds.
   */
  private keepAliveSeconds(): number {
    const keepAlive = this.lanip?.keep_alive;
    return (typeof keepAlive === 'number' && keepAlive > 0 ? keepAlive : 30) - 1;
  }

  /**
   * Route a device request
   *
   * @param {http.IncomingMessage} request The request.
   * @param {http.ServerResponse} response The response.
   * @returns {Promise<void>} Resolves when answered.
   */
  private async httpHandler(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (request.url === undefined) {
      sendResponse(response, 404);
      return;
    }
    const body = (await getBody(request)).trim() || '{}';
    // Remove any get parameters
    const path = request.url.split('?')[0];
    try {
      switch (path) {
        case '/local_lan/key_exchange.json':
          this.handleKeyExchange(response, body);
          return;
        case '/local_lan/commands.json':
          this.handleCommands(response);
          return;
        case '/local_lan/property/datapoint.json':
          this.handleDataPoint(response, body);
          return;
        default:
          this.options.log.warn(`Unhandled URL: ${request.url}`);
          sendResponse(response, 404);
      }
    } catch (error: unknown) {
      if (!(error instanceof Error)) return;
      this.options.log.error(`${path}: ${error.message}`);
      this.options.log.debug(body);
      if (!response.headersSent) sendResponse(response, 500);
    }
  }

  /**
   * Answer the key exchange and start the keep-alive re-registration
   *
   * @param {http.ServerResponse} response The response.
   * @param {string} body The request body.
   * @returns {void}
   */
  private handleKeyExchange(response: http.ServerResponse, body: string): void {
    const keyRequest: unknown = JSON.parse(body);
    if (!this.lanip || !isRecord(keyRequest) || !isKeyRequest(keyRequest.key_exchange)) {
      this.options.log.warn(this.lanip ? 'The unit sent a key exchange that is not understood' : 'The unit asked for a key exchange, but there is no LAN key');
      sendResponse(response, 500);
      return;
    }
    const keyId = keyRequest.key_exchange.key_id;
    if (keyId !== this.lanip.lanip_key_id) {
      // Not in the original: the cloud gave another key, so the session cannot work until the key is fetched again.
      this.options.log.warn(`The unit uses LAN key ${keyId}, but the cloud gave key ${this.lanip.lanip_key_id}`);
      sendResponse(response, 500);
      this.networkErrorHandler(new Error(`the unit uses LAN key ${keyId}, not ${this.lanip.lanip_key_id}`));
      return;
    }
    const keyResponse = (this.options.createKeyResponse ?? createKeyResponse)();
    this.keyExchange = new KeyExchange(this.lanip.lanip_key, keyRequest.key_exchange, keyResponse);
    this.lastContact = this.now();
    sendResponse(response, 200, keyResponse);
    this.options.log.info(`The unit exchanged keys: local session started (LAN key ${keyId})`);
    clearTimeout(this.throttleTimer);
    this.throttleTimer = undefined;
    this.startKeepAlive();
  }

  /**
   * Send the next queued update, or ask for the fallback property
   *
   * @param {http.ServerResponse} response The response.
   * @returns {void}
   */
  private handleCommands(response: http.ServerResponse): void {
    if (!this.lanip || !this.keyExchange) {
      sendResponse(response, 500);
      return;
    }
    this.lastContact = this.now();
    const command = this.commandQueue.shift();
    // Nothing enqueued: ask for the default key. Otherwise tell the device the new value of the property.
    const data: Command | PropertyUpdate = command ? createPropertyUpdate(command.key, command.value) : createCommand(this.options.fallbackKey);
    const requestData = { seq_no: this.requestNumber++, data };
    sendResponse(response, 200, this.keyExchange.encrypt(requestData));
  }

  /**
   * Take a datapoint posted by the device
   *
   * Edge cases:
   *  - A body that does not decrypt drops the session keys (the device then exchanges keys again), as the original.
   *  - A value equal to the last one seen is not reported again.
   *
   * @param {http.ServerResponse} response The response.
   * @param {string} body The request body.
   * @returns {void}
   */
  private handleDataPoint(response: http.ServerResponse, body: string): void {
    const point = this.keyExchange?.decrypt(body);
    if (!isDatapoint(point)) {
      this.options.log.debug('A datapoint from the unit does not decrypt: waiting for a new key exchange');
      this.keyExchange = undefined;
      sendResponse(response, 200);
      return;
    }
    this.lastContact = this.now();
    this.options.log.debug(`#${point.seq_no}: ${point.data.name}: ${String(point.data.value)}`);
    sendResponse(response, 200);
    if (this.valueCache[point.data.name] === point.data.value) return;
    this.valueCache[point.data.name] = point.data.value;
    this.options.onValue(point.data.name, point.data.value);
  }

  /**
   * Register with the device, handling a failure like the original (restart after 5 minutes)
   *
   * @param {boolean} notify Whether an update is waiting.
   * @returns {Promise<boolean>} True when the device accepted.
   */
  private async push(notify: boolean): Promise<boolean> {
    try {
      await this.send(notify);
      clearTimeout(this.throttleTimer);
      this.throttleTimer = undefined;
      return true;
    } catch (error) {
      this.networkErrorHandler(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  /**
   * Schedule the restart after a network error, once
   *
   * @param {Error} error The error.
   * @returns {void}
   */
  private networkErrorHandler(error: Error): void {
    if (!this.running || this.throttleTimer) return;
    this.options.log.debug('Network request failed. Reconnecting in 5 minutes.');
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = undefined;
      this.options.onError(error);
    }, this.options.retryDelayMs ?? 300_000);
  }

  /**
   * POST (before the key exchange) or PUT (after) the registration to the device
   *
   * @param {boolean} notify Whether an update is waiting.
   * @returns {Promise<void>} Resolves on a 2xx answer.
   * @throws {Error} When the device does not answer 2xx.
   */
  private async send(notify: boolean): Promise<void> {
    if (!this.port) return;
    const body = JSON.stringify({
      local_reg: {
        ip: this.options.localIP,
        notify,
        port: this.port,
        uri: '/local_lan',
      },
    });
    await new Promise<void>((resolve, reject) => {
      const request = (this.options.deviceRequest ?? nodeRequest)(
        {
          hostname: this.hostname,
          port: this.options.devicePort ?? 80,
          path: '/local_reg.json',
          method: this.keyExchange ? 'PUT' : 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': body.length,
          },
        },
        (response) => {
          response.resume();
          const statusCode = response.statusCode ?? 0;
          if (Math.floor(statusCode / 100) === 2) resolve();
          else reject(new Error(this.keyExchange ? 'Local update request failed.' : 'Failed to register local connection.'));
        },
      );
      request.on('error', reject);
      // Not in the original: give up on a device that accepts the connection but never answers.
      request.setTimeout(10_000, () => {
        request.destroy(new Error('The device did not answer the local registration in time.'));
      });
      request.end(body);
    });
  }
}
