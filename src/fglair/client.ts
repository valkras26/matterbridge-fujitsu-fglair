/**
 * @file src/fglair/client.ts
 * @description FGLair (Ayla Networks) cloud client: sign in, token refresh, devices, properties and datapoints.
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
 * Copyright 2026 Valentin Krastev.
 *
 * Portions ported from homebridge-fujitsu-hvac 1.4.3 (src/api/fglair.ts),
 * Copyright (c) 2022 Daniel Hyckenberg, MIT License. See the NOTICE file.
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

import { isLanIP, type LanIP } from './lanCrypto.js';
import { type AylaDevice, type AylaProperty, type AylaToken, type FGLairRegion, isAylaDevice, isAylaProperty, isAylaToken, isRecord, type PropertyMap } from './models.js';

/** The subset of a fetch Response the client reads. */
export interface HttpResponse {
  /** HTTP status code. */
  status: number;
  /** True for a 2xx status. */
  ok: boolean;
  /** Reads the body as text. */
  text(): Promise<string>;
}

/** The request options the client passes to fetch. */
export interface HttpRequest {
  /** HTTP method. */
  method: 'GET' | 'POST';
  /** Request headers. */
  headers: Record<string, string>;
  /** JSON body, for POST. */
  body?: string;
  /** Abort signal for the request timeout. */
  signal?: AbortSignal;
}

/** A fetch-compatible function, injectable for tests. */
export type HttpFetch = (url: string, request: HttpRequest) => Promise<HttpResponse>;

/** Options of the client. */
export interface FGLairClientOptions {
  /** Fetch implementation. Defaults to the global fetch. */
  fetch?: HttpFetch;
  /** Clock in ms. Defaults to Date.now. */
  now?: () => number;
  /** Timeout of each request in ms. Defaults to 15000. */
  timeoutMs?: number;
}

/** An error of the FGLair cloud, with the HTTP status when there was a response. */
export class FGLairError extends Error {
  /** HTTP status, when the cloud answered. */
  readonly status?: number;

  /**
   * Create an FGLair error
   *
   * @param {string} message The message (never contains credentials).
   * @param {number} [status] The HTTP status.
   */
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'FGLairError';
    this.status = status;
  }
}

/** Refresh the token this long before it expires (ms). */
const tokenMarginMs = 60_000;

/**
 * Parse a JSON body, tolerating an empty one
 *
 * @param {string} text The body.
 * @param {string} what What was requested, for the error message.
 * @returns {unknown} The parsed value, or undefined for an empty body.
 * @throws {FGLairError} When the body is not JSON.
 */
function parseJson(text: string, what: string): unknown {
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new FGLairError(`FGLair returned a body that is not JSON for ${what}`);
  }
}

/**
 * Get the error text of an Ayla error body (`{ "error": "..." }` or `{ "errors": ... }`)
 *
 * @param {unknown} body The parsed body.
 * @returns {string} The error text, or an empty string.
 */
function errorText(body: unknown): string {
  if (!isRecord(body)) return '';
  if (typeof body.error === 'string') return `: ${body.error}`;
  if (body.errors !== undefined) return `: ${JSON.stringify(body.errors)}`;
  return '';
}

/**
 * Client of the FGLair cloud (Ayla Networks field service)
 *
 * Same endpoints as homebridge-fujitsu-hvac 1.4.3:
 *  - POST https://{authHostname}/users/sign_in.json and /users/refresh_token.json
 *  - GET  https://{hostname}/apiv1/devices.json
 *  - GET  https://{hostname}/apiv1/dsns/{dsn}/properties.json
 *  - POST https://{hostname}/apiv1/properties/{key}/datapoints.json
 *  - GET  https://{hostname}/apiv1/dsns/{dsn}.json and /apiv1/dsns/{dsn}/lan.json (LAN mode)
 */
export class FGLairClient {
  private readonly fetchFn: HttpFetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private token?: AylaToken;
  private tokenExpiresAt = 0;

  /**
   * Create a client
   *
   * @param {FGLairRegion} region The cloud region.
   * @param {string} username The FGLair account e-mail.
   * @param {string} password The FGLair account password.
   * @param {FGLairClientOptions} [options] Injectable fetch, clock and timeout.
   */
  constructor(
    readonly region: FGLairRegion,
    private readonly username: string,
    private readonly password: string,
    options: FGLairClientOptions = {},
  ) {
    this.fetchFn = options.fetch ?? (async (url: string, request: HttpRequest): Promise<HttpResponse> => await fetch(url, request));
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  /**
   * Forget the token, so the next request signs in again
   *
   * @returns {void}
   */
  reset(): void {
    this.token = undefined;
    this.tokenExpiresAt = 0;
  }

  /**
   * Sign in with the account credentials and the region's application id and secret
   *
   * @returns {Promise<void>} Resolves when a token is stored.
   * @throws {FGLairError} When the cloud refuses the credentials or answers without a token.
   */
  async signIn(): Promise<void> {
    await this.requestToken('sign_in.json', this.signInBody(), 'sign in');
  }

  /**
   * List the devices of the account
   *
   * @returns {Promise<AylaDevice[]>} The devices with a serial number.
   */
  async getDevices(): Promise<AylaDevice[]> {
    const body = await this.api('GET', 'devices.json', undefined, 'the device list');
    if (!Array.isArray(body)) return [];
    const devices: AylaDevice[] = [];
    for (const entry of body) {
      if (isRecord(entry) && isAylaDevice(entry.device)) devices.push(entry.device);
    }
    return devices;
  }

  /**
   * Read every property of a device
   *
   * Edge cases:
   *  - Properties are indexed by name; when the display name differs it is indexed too (the original indexes by display name).
   *
   * @param {string} dsn The device serial number.
   * @returns {Promise<PropertyMap>} The properties.
   */
  async getProperties(dsn: string): Promise<PropertyMap> {
    const body = await this.api('GET', `dsns/${encodeURIComponent(dsn)}/properties.json`, undefined, `the properties of ${dsn}`);
    const properties: PropertyMap = {};
    if (!Array.isArray(body)) return properties;
    for (const entry of body) {
      if (!isRecord(entry) || !isAylaProperty(entry.property)) continue;
      const property = entry.property;
      properties[property.name] = property;
      if (typeof property.display_name === 'string' && property.display_name !== '' && !Object.hasOwn(properties, property.display_name)) {
        properties[property.display_name] = property;
      }
    }
    return properties;
  }

  /**
   * Read one device, for a fresh LAN IP (as the original `getDevice`)
   *
   * @param {string} dsn The device serial number.
   * @returns {Promise<AylaDevice | undefined>} The device, or undefined when the answer has none.
   */
  async getDevice(dsn: string): Promise<AylaDevice | undefined> {
    const body = await this.api('GET', `dsns/${encodeURIComponent(dsn)}.json`, undefined, `the device ${dsn}`);
    return isRecord(body) && isAylaDevice(body.device) ? body.device : undefined;
  }

  /**
   * Read the LAN mode settings and key of a device (as the original `getLanIP`)
   *
   * @param {string} dsn The device serial number.
   * @returns {Promise<LanIP | undefined>} The settings, or undefined when the answer has none.
   */
  async getLanIP(dsn: string): Promise<LanIP | undefined> {
    const body = await this.api('GET', `dsns/${encodeURIComponent(dsn)}/lan.json`, undefined, `the LAN key of ${dsn}`);
    return isRecord(body) && isLanIP(body.lanip) ? body.lanip : undefined;
  }

  /**
   * Write a property value by creating a datapoint
   *
   * @param {AylaProperty} property The property (its numeric key is used).
   * @param {string | number | boolean} value The value.
   * @returns {Promise<void>} Resolves when the cloud accepted the datapoint.
   */
  async setProperty(property: AylaProperty, value: string | number | boolean): Promise<void> {
    await this.api('POST', `properties/${property.key}/datapoints.json`, { datapoint: { value } }, `writing ${property.name}`);
  }

  /**
   * Call the device service with a valid token, signing in again once on 401
   *
   * @param {'GET' | 'POST'} method The method.
   * @param {string} path The path under /apiv1/.
   * @param {object | undefined} body The JSON body for POST.
   * @param {string} what What is requested, for error messages.
   * @returns {Promise<unknown>} The parsed body.
   * @throws {FGLairError} When the request fails.
   */
  private async api(method: 'GET' | 'POST', path: string, body: object | undefined, what: string): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const accessToken = await this.getAccessToken();
      const response = await this.send(`https://${this.region.hostname}/apiv1/${path}`, method, { Authorization: `auth_token ${accessToken}` }, body, what);
      const text = await response.text();
      if (response.status === 401 && attempt === 0) {
        this.reset();
        continue;
      }
      const parsed = parseJson(text, what);
      if (!response.ok) throw new FGLairError(`FGLair refused ${what} with HTTP ${response.status}${errorText(parsed)}`, response.status);
      return parsed;
    }
  }

  /**
   * Get a valid access token: the stored one, a refreshed one or a new sign in
   *
   * @returns {Promise<string>} The access token.
   */
  private async getAccessToken(): Promise<string> {
    if (this.token && this.now() < this.tokenExpiresAt - tokenMarginMs) return this.token.access_token;
    if (this.token) {
      try {
        const refreshed = await this.requestToken('refresh_token.json', { user: { refresh_token: this.token.refresh_token } }, 'token refresh');
        return refreshed.access_token;
      } catch {
        this.reset();
      }
    }
    const token = await this.requestToken('sign_in.json', this.signInBody(), 'sign in');
    return token.access_token;
  }

  /**
   * Build the sign-in body: the account credentials and the region's application id and secret
   *
   * @returns {object} The body.
   */
  private signInBody(): object {
    return {
      user: {
        email: this.username,
        password: this.password,
        application: { app_id: this.region.appId, app_secret: this.region.appSecret },
      },
    };
  }

  /**
   * Post to the user service and store the returned token
   *
   * @param {string} path `sign_in.json` or `refresh_token.json`.
   * @param {object} body The JSON body.
   * @param {string} what What is requested, for error messages.
   * @returns {Promise<AylaToken>} The stored token.
   * @throws {FGLairError} When the request fails or the answer has no token.
   */
  private async requestToken(path: string, body: object, what: string): Promise<AylaToken> {
    const requestedAt = this.now();
    const response = await this.send(`https://${this.region.authHostname}/users/${path}`, 'POST', {}, body, what);
    const parsed = parseJson(await response.text(), what);
    if (!response.ok) throw new FGLairError(`FGLair refused the ${what} with HTTP ${response.status}${errorText(parsed)}`, response.status);
    if (!isAylaToken(parsed)) throw new FGLairError(`FGLair answered the ${what} without an access token`, response.status);
    const token = parsed;
    const lifetime = typeof token.expires_in === 'number' && token.expires_in > 0 ? token.expires_in : 3600;
    this.token = token;
    this.tokenExpiresAt = requestedAt + lifetime * 1000;
    return token;
  }

  /**
   * Send one HTTPS request with JSON headers and a timeout
   *
   * @param {string} url The URL.
   * @param {'GET' | 'POST'} method The method.
   * @param {Record<string, string>} headers Extra headers.
   * @param {object | undefined} body The JSON body.
   * @param {string} what What is requested, for error messages.
   * @returns {Promise<HttpResponse>} The response.
   * @throws {FGLairError} When the request cannot be sent or times out.
   */
  private async send(url: string, method: 'GET' | 'POST', headers: Record<string, string>, body: object | undefined, what: string): Promise<HttpResponse> {
    const request: HttpRequest = {
      method,
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', ...headers },
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (body !== undefined) request.body = JSON.stringify(body);
    try {
      return await this.fetchFn(url, request);
    } catch (error) {
      throw new FGLairError(`FGLair could not be reached for ${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
