/**
 * @file src/localLink.ts
 * @description The LAN mode session of one air conditioner: start, restart after errors, and the health used for the fallback to the cloud.
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
 * Copyright 2026 Valentin Krastev.
 *
 * The start and restart logic is ported from homebridge-fujitsu-hvac 1.4.3 (src/platformAccessory.ts
 * `startLocalServer`, `errorHandler` and `getIP`), Copyright (c) 2022 Daniel Hyckenberg, MIT License. See the NOTICE file.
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

import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

import type { FGLairClient } from './fglair/client.js';
import type { LanIP } from './fglair/lanCrypto.js';
import { LocalServer, type LocalLogger, type LocalServerOptions } from './fglair/localServer.js';
import { type AylaDevice, PropertyKey } from './fglair/models.js';

/** The cloud calls the LAN session needs. */
export type LanCloud = Pick<FGLairClient, 'getDevice' | 'getLanIP' | 'reset'>;

/** Options of a LAN session. */
export interface LocalLinkOptions {
  /** The device. Its `lan_ip` is the address the server registers with. */
  device: AylaDevice;
  /** Override of the IP the device connects back to (the original `localIP`). Derived from the interfaces when empty. */
  localIP?: string;
  /** Port to listen on; 0 or missing picks a free port, as the original. */
  localPort?: number;
  /** The cloud, for the LAN key and a fresh device IP. */
  cloud: LanCloud;
  /** The logger. */
  log: LocalLogger;
  /** Called for every property value the device posts. */
  onValue: (name: string, value: number | string | boolean) => void;
  /** Retry delay when the session cannot be started, in ms. Default 300000 (5 minutes, as the original's network retry). */
  retryDelayMs?: number;
  /** Extra server options (only tests set them). */
  server?: Pick<LocalServerOptions, 'devicePort' | 'deviceRequest' | 'retryDelayMs' | 'createKeyResponse' | 'now'>;
  /** Network interfaces (only tests set them). */
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
}

/**
 * Pick the host IP the device should connect to, as the original `getIP`
 *
 * The external IPv4 addresses are sorted so that one in the device's /24 comes first.
 *
 * @param {string} deviceIP The LAN IP of the device.
 * @param {NodeJS.Dict<NetworkInterfaceInfo[]>} interfaces The network interfaces.
 * @returns {string | undefined} The address, or undefined when the host has no external IPv4 address.
 */
export function getIP(deviceIP: string, interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string | undefined {
  const allLocal: string[] = [];
  for (const infos of Object.values(interfaces)) {
    for (const info of infos ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      allLocal.push(info.address);
    }
  }
  const subnet = deviceIP.replace(/^((?:\d+\.){3})(\d+)/, '$1');
  allLocal.sort((a, b) => {
    if (a.startsWith(subnet)) return -1;
    if (b.startsWith(subnet)) return 1;
    return 0;
  });
  return allLocal[0];
}

/**
 * Get an error message
 *
 * @param {unknown} error The error.
 * @returns {string} Its message.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The LAN mode session of one air conditioner
 */
export class LocalLink {
  private server?: LocalServer;
  private lanIP?: LanIP;
  private deviceIP: string;
  private retryTimer?: NodeJS.Timeout;
  private isStopped = false;
  private readonly fallbackKey: string;

  /**
   * Create the session (not started)
   *
   * @param {LocalLinkOptions} options The options.
   */
  constructor(private readonly options: LocalLinkOptions) {
    this.deviceIP = options.device.lan_ip ?? '';
    // Wall-box adapters (AP-WB...) have no room sensor: poll the target temperature instead, as the original.
    const hasCurrentTemperature = !(options.device.oem_model ?? '').startsWith('AP-WB');
    this.fallbackKey = hasCurrentTemperature ? PropertyKey.DisplayTemperature : PropertyKey.AdjustTemperature;
  }

  /**
   * Get the port listened on
   *
   * @returns {number | undefined} The port, once listening.
   */
  get port(): number | undefined {
    return this.server?.port;
  }

  /**
   * Start the session: fetch the LAN key, listen and register with the device
   *
   * Edge cases:
   *  - On a restart the cloud token is reset and the device IP and LAN key are fetched again, as the original;
   *    when the cloud cannot be reached, the cached IP and key are used.
   *  - When the session cannot start, it is retried after `retryDelayMs`.
   *
   * @param {boolean} [isRestart] True when restarting after an error.
   * @returns {Promise<boolean>} True when the server listens (the device may still be unreachable).
   */
  async start(isRestart = false): Promise<boolean> {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (this.isStopped) return false;
    try {
      await this.refreshFromCloud(isRestart);
      if (this.deviceIP === '' || this.lanIP === undefined) throw new Error('the cloud gave no LAN IP or LAN key for the unit (is LAN mode supported?)');
      const configuredIP = this.options.localIP ?? '';
      const localIP = configuredIP === '' ? getIP(this.deviceIP, (this.options.interfaces ?? networkInterfaces)()) : configuredIP;
      if (localIP === undefined) throw new Error('could not find the IP address of this host');
      const server = new LocalServer({
        ...this.options.server,
        localIP,
        localPort: this.options.localPort,
        fallbackKey: this.fallbackKey,
        log: this.options.log,
        onValue: this.options.onValue,
        onError: (error: Error): void => {
          this.options.log.info(`Lost the local connection to the unit (${error.message}): restarting it`);
          void this.restart();
        },
      });
      this.server = server;
      const address = await server.start(this.deviceIP, this.lanIP);
      this.options.log.info(`Local server listening on ${address}, unit at ${this.deviceIP}`);
      return true;
    } catch (error) {
      await this.server?.stop();
      this.server = undefined;
      this.options.log.warn(`Local mode is not available (${messageOf(error)}): using the cloud, retrying in ${Math.round((this.options.retryDelayMs ?? 300_000) / 1000)} s`);
      if (!this.isStopped) {
        this.retryTimer = setTimeout(() => {
          void this.start(true);
        }, this.options.retryDelayMs ?? 300_000);
      }
      return false;
    }
  }

  /**
   * Stop the current server and start a new one
   *
   * @returns {Promise<boolean>} The result of the start.
   */
  async restart(): Promise<boolean> {
    await this.server?.stop();
    this.server = undefined;
    return await this.start(true);
  }

  /**
   * Stop for good
   *
   * @returns {Promise<void>} Resolves when the server is closed.
   */
  async stop(): Promise<void> {
    this.isStopped = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    await this.server?.stop();
    this.server = undefined;
  }

  /**
   * Tell whether updates can go over the LAN
   *
   * @returns {boolean} True when the session is keyed and healthy.
   */
  isActive(): boolean {
    return this.server?.isActive() === true;
  }

  /**
   * Send a property update over the LAN
   *
   * @param {string} name The property name.
   * @param {number} value The value.
   * @returns {Promise<boolean>} True when the device accepted the notification; false when the caller should use the cloud.
   */
  async update(name: string, value: number): Promise<boolean> {
    if (this.server === undefined || !this.isActive()) return false;
    return await this.server.update(name, value);
  }

  /**
   * Fetch the LAN key (and on a restart, the device IP) from the cloud
   *
   * @param {boolean} isRestart True on a restart.
   * @returns {Promise<void>} Resolves when done.
   * @throws {Error} When the cloud fails and nothing is cached.
   */
  private async refreshFromCloud(isRestart: boolean): Promise<void> {
    try {
      if (isRestart) {
        // Update from the cloud in case the device has a new IP.
        this.options.cloud.reset();
        const device = await this.options.cloud.getDevice(this.options.device.dsn);
        if (device?.lan_ip) this.deviceIP = device.lan_ip;
      }
      this.lanIP = (await this.options.cloud.getLanIP(this.options.device.dsn)) ?? this.lanIP;
    } catch (error) {
      if (this.lanIP === undefined) throw error;
      this.options.log.warn(`The cloud is not reachable (${messageOf(error)}): reusing the cached LAN key and unit IP ${this.deviceIP}`);
    }
  }
}
