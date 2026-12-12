/**
 * @file src/fglair/lanCrypto.ts
 * @description Ayla LAN mode messages and key exchange (HMAC-SHA256 key derivation, AES-256-CBC with chained IV, zero padding).
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
 * Copyright 2026 Valentin Krastev.
 *
 * Ported from homebridge-fujitsu-hvac 1.4.3 (src/api/serverModels.ts),
 * Copyright (c) 2022 Daniel Hyckenberg, MIT License. See the NOTICE file.
 * The wire format is kept exactly as the original produces it.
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

import crypto from 'node:crypto';

import { isRecord } from './models.js';

/** The LAN settings of a device, from `GET /apiv1/dsns/{dsn}/lan.json` (inside `{ lanip: ... }`). */
export interface LanIP {
  /** Key id. */
  lanip_key_id: number;
  /** The shared LAN key (a string, used as the HMAC key as is). */
  lanip_key: string;
  /** Keep-alive interval in seconds (the server re-registers every keep_alive - 1 seconds; 30 when 0). */
  keep_alive: number;
  /** Auto sync flag. */
  auto_sync: number;
  /** `enable` when LAN mode is enabled. */
  status: string;
}

/**
 * Tell whether a value is a LAN settings answer with a key
 *
 * @param {unknown} value The value.
 * @returns {boolean} True when it has a non-empty `lanip_key`.
 */
export function isLanIP(value: unknown): value is LanIP {
  return isRecord(value) && typeof value.lanip_key === 'string' && value.lanip_key !== '';
}

/** The key exchange request the device posts to `/local_lan/key_exchange.json` (inside `{ key_exchange: ... }`). */
export interface KeyRequest {
  /** Protocol version. */
  ver: number | string;
  /** Device random string. */
  random_1: string;
  /** Device time. */
  time_1: number | string;
  /** Protocol. */
  proto: number;
  /** LAN key id. */
  key_id: number;
}

/** The key exchange answer of the server. */
export interface KeyResponse {
  /** Server random string (16 hex characters). */
  random_2: string;
  /** Server time (hrtime modulo 2^40). */
  time_2: number;
}

/**
 * Create the server half of a key exchange, as the original `KeyRespone` constructor
 *
 * @returns {KeyResponse} 16 random hex characters and the high-resolution time modulo 2^40.
 */
export function createKeyResponse(): KeyResponse {
  return {
    random_2: crypto.randomBytes(8).toString('hex').slice(0, 16),
    time_2: Number(process.hrtime.bigint() % BigInt(2 ** 40)),
  };
}

/**
 * Tell whether a value is a key exchange request
 *
 * @param {unknown} value The value.
 * @returns {boolean} True when it has the device random and time.
 */
export function isKeyRequest(value: unknown): value is KeyRequest {
  return isRecord(value) && typeof value.random_1 === 'string' && (typeof value.time_1 === 'number' || typeof value.time_1 === 'string');
}

/** A datapoint the device posts to `/local_lan/property/datapoint.json` (decrypted). */
export interface Datapoint {
  /** Device sequence number. */
  seq_no: number;
  /** The property and value. */
  data: { name: string; value: number | string | boolean };
}

/**
 * Tell whether a value is a datapoint
 *
 * @param {unknown} value The value.
 * @returns {boolean} True when it has a property name and value.
 */
export function isDatapoint(value: unknown): value is Datapoint {
  if (!isRecord(value) || !isRecord(value.data)) return false;
  const { name, value: pointValue } = value.data;
  return typeof name === 'string' && (typeof pointValue === 'number' || typeof pointValue === 'string' || typeof pointValue === 'boolean');
}

/** A request for the value of one property, sent from `/local_lan/commands.json` when no update is queued. */
export interface Command {
  /** The commands. */
  cmds: { cmd: { method: string; resource: string; uri: string; data: string; cmd_id: number } }[];
}

/** A property update, sent from `/local_lan/commands.json`. */
export interface PropertyUpdate {
  /** The properties. */
  properties: { property: { base_type: 'integer' | 'string' | 'boolean'; name: string; value: number | string | boolean } }[];
}

/**
 * Build the "send me this property" command, as the original `Command`
 *
 * @param {string} key The property name.
 * @returns {Command} The command.
 */
export function createCommand(key: string): Command {
  return {
    cmds: [
      {
        cmd: {
          method: 'GET',
          resource: `property.json?name=${key}`,
          uri: '/local_lan/property/datapoint.json',
          data: '',
          cmd_id: 0,
        },
      },
    ],
  };
}

/**
 * Build a property update, as the original `PropertyUpdate` (always `base_type: 'integer'`)
 *
 * @param {string} key The property name.
 * @param {number | string | boolean} value The value.
 * @returns {PropertyUpdate} The update.
 */
export function createPropertyUpdate(key: string, value: number | string | boolean): PropertyUpdate {
  return { properties: [{ property: { base_type: 'integer', name: key, value } }] };
}

/**
 * HMAC-SHA256
 *
 * @param {string | Buffer} key The key.
 * @param {string | Buffer} message The message.
 * @returns {Buffer} The digest.
 */
function hmac(key: string | Buffer, message: string | Buffer): Buffer {
  return crypto.createHmac('sha256', key).update(message).digest();
}

/**
 * Derive one key: HMAC(key, HMAC(key, message) || message)
 *
 * @param {string} key The LAN key.
 * @param {string} message The base string plus a suffix.
 * @returns {Buffer} 32 bytes.
 */
function buildKey(key: string, message: string): Buffer {
  return hmac(key, Buffer.concat([hmac(key, message), Buffer.from(message)]));
}

/** The keys for one direction: signing key (suffix 0), AES key (suffix 1) and IV (suffix 2, first 16 bytes). */
export class KeySet {
  /** HMAC key of the signature. */
  readonly signKey: Buffer;
  /** AES-256 key. */
  readonly cryptoKey: Buffer;
  /** AES-CBC IV. */
  readonly seed: Buffer;

  /**
   * Derive the keys
   *
   * @param {string} key The LAN key.
   * @param {string} base The concatenated randoms and times.
   */
  constructor(key: string, base: string) {
    this.signKey = buildKey(key, base + '0');
    this.cryptoKey = buildKey(key, base + '1');
    this.seed = buildKey(key, base + '2').subarray(0, 16);
  }
}

/**
 * Pad a string with NUL characters to a multiple of the block size, as the original `zeroPad`
 *
 * @param {string} message The message.
 * @param {number} bufferSize The block size.
 * @returns {Buffer} The padded message.
 */
export function zeroPad(message: string, bufferSize: number): Buffer {
  let padLength = message.length;
  if (message.length % bufferSize > 0) padLength += bufferSize - (message.length % bufferSize);
  return Buffer.from(message.padEnd(padLength, '\0'));
}

/**
 * One LAN session: the keys of both directions and the two AES-CBC streams
 *
 * The cipher and decipher are created once and only `update()`d, so each message continues the CBC chain of the
 * previous one (the IV of a message is the last ciphertext block of the one before), as in the original.
 */
export class KeyExchange {
  /** Keys of server-to-device messages. */
  readonly encryptSet: KeySet;
  /** Keys of device-to-server messages. */
  readonly decryptSet: KeySet;
  private readonly encrypter: crypto.Cipheriv;
  private readonly decrypter: crypto.Decipheriv;

  /**
   * Derive the session keys
   *
   * @param {string} lanIPKey The LAN key.
   * @param {KeyRequest} request The device half.
   * @param {KeyResponse} response The server half.
   */
  constructor(lanIPKey: string, request: KeyRequest, response: KeyResponse) {
    const encryptBase = `${request.random_1}${response.random_2}${request.time_1}${response.time_2}`;
    this.encryptSet = new KeySet(lanIPKey, encryptBase);
    const decryptBase = `${response.random_2}${request.random_1}${response.time_2}${request.time_1}`;
    this.decryptSet = new KeySet(lanIPKey, decryptBase);
    this.encrypter = crypto.createCipheriv('aes-256-cbc', this.encryptSet.cryptoKey, this.encryptSet.seed).setAutoPadding(false);
    this.decrypter = crypto.createDecipheriv('aes-256-cbc', this.decryptSet.cryptoKey, this.decryptSet.seed).setAutoPadding(false);
  }

  /**
   * Check a device signature
   *
   * @param {string} signature The base64 signature.
   * @param {string} message The decrypted message.
   * @returns {boolean} True when it matches.
   */
  verify(signature: string, message: string): boolean {
    return signature === hmac(this.decryptSet.signKey, message).toString('base64');
  }

  /**
   * Encrypt and sign a message for the device
   *
   * @param {object} message The message.
   * @returns {{ enc: string; sign: string }} Base64 ciphertext and base64 HMAC of the plain JSON.
   */
  encrypt(message: object): { enc: string; sign: string } {
    const json = JSON.stringify(message);
    const data = this.encrypter.update(zeroPad(json, 16));
    return { enc: data.toString('base64'), sign: hmac(this.encryptSet.signKey, json).toString('base64') };
  }

  /**
   * Decrypt a device message (`{ "enc": "<base64>" }`)
   *
   * @param {string} message The request body.
   * @returns {unknown} The parsed message, or undefined when it cannot be decrypted or parsed.
   */
  decrypt(message: string): unknown {
    try {
      const body: unknown = JSON.parse(message);
      if (!isRecord(body) || typeof body.enc !== 'string' || body.enc === '') return undefined;
      const decrypted = this.decrypter.update(body.enc, 'base64').toString('utf8').replace(/^\0+/, '').replace(/\0+$/, '');
      return JSON.parse(decrypted) as unknown;
    } catch {
      return undefined;
    }
  }
}
