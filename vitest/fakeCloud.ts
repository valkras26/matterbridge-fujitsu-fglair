/**
 * @file vitest/fakeCloud.ts
 * @description FGLair cloud fixtures (shaped after what homebridge-fujitsu-hvac 1.4.3 reads) and a recording fake fetch.
 * @author Valentin Krastev
 */

import type { HttpFetch, HttpRequest } from '../src/fglair/client.js';
import type { LanIP } from '../src/fglair/lanCrypto.js';
import type { AylaDevice, AylaProperty, PropertyMap } from '../src/fglair/models.js';

/** Capabilities: all 5 modes, all 5 fan speeds, both swings, economy and powerful. */
export const allCapabilities = 0b1_0001_1111_1111_1111;

/** The device the fake account lists. */
export const livingRoom: AylaDevice = {
  dsn: 'AC000W000000001',
  product_name: 'AC000W000000001',
  model: 'AY001MHT1',
  oem_model: 'ASYG12KMTE',
  sw_version: '1.2.3',
  mac: '001122334455',
  lan_ip: '127.0.0.1',
  connection_status: 'Online',
};

/**
 * Build the property list the cloud returns for the fake unit
 *
 * @param {Record<string, number | string>} [overrides] Values to change.
 * @returns {{ property: AylaProperty }[]} The `properties.json` body.
 */
export function propertiesBody(overrides: Record<string, number | string> = {}): { property: AylaProperty }[] {
  const values: Record<string, number | string> = {
    device_name: 'Living Room',
    operation_mode: 3,
    adjust_temperature: 220,
    display_temperature: 7350,
    fan_speed: 4,
    economy_mode: 0,
    powerful_mode: 0,
    device_capabilities: allCapabilities,
    op_status: 0,
    af_vertical_swing: 0,
    ...overrides,
  };
  return Object.entries(values).map(([name, value], index) => ({
    property: { name, display_name: name, key: 1000 + index, base_type: typeof value === 'string' ? 'string' : 'integer', read_only: false, direction: 'input', value },
  }));
}

/**
 * Index a property list the way the client does
 *
 * @param {{ property: AylaProperty }[]} body The `properties.json` body.
 * @returns {PropertyMap} The properties.
 */
export function toPropertyMap(body: { property: AylaProperty }[]): PropertyMap {
  const map: PropertyMap = {};
  for (const { property } of body) map[property.name] = { ...property };
  return map;
}

/** A LAN key answer. */
export const lanIP: LanIP = { lanip_key_id: 42, lanip_key: 'TestLanKey0123456789abcdefABCDEF', keep_alive: 30, auto_sync: 1, status: 'enable' };

/** One recorded request. */
export interface RecordedRequest {
  /** The URL. */
  url: string;
  /** The request. */
  request: HttpRequest;
  /** The parsed JSON body, if any. */
  json?: unknown;
}

/** A canned answer. */
export interface CannedResponse {
  /** HTTP status. */
  status: number;
  /** JSON body (or a raw string). */
  body?: unknown;
}

/**
 * Create a fake fetch that answers with a route function and records every request
 *
 * @param {(url: string, request: HttpRequest) => CannedResponse} route The router.
 * @returns {{ fetch: HttpFetch; requests: RecordedRequest[] }} The fake fetch and the record.
 */
export function createFakeFetch(route: (url: string, request: HttpRequest) => CannedResponse): { fetch: HttpFetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fakeFetch: HttpFetch = async (url, request) => {
    requests.push({ url, request, json: request.body === undefined ? undefined : (JSON.parse(request.body) as unknown) });
    const answer = route(url, request);
    const text = typeof answer.body === 'string' ? answer.body : answer.body === undefined ? '' : JSON.stringify(answer.body);
    return await Promise.resolve({ status: answer.status, ok: answer.status >= 200 && answer.status < 300, text: async () => await Promise.resolve(text) });
  };
  return { fetch: fakeFetch, requests };
}

/** A sign-in answer. */
export const signInToken = { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 86400, role: 'EndUser', role_tags: [] };
