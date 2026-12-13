/**
 * @file src/module.ts
 * @description Matterbridge platform for Fujitsu General air conditioners on the FGLair cloud, with Ayla LAN mode.
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
 * Copyright 2026 Valentin Krastev.
 * Based on the Matterbridge plugin template, Copyright 2025, 2026, 2027 Luca Liguori.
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

import { type BasePlatformConfig, MatterbridgeDynamicPlatform, type PlatformMatterbridge } from 'matterbridge';
import type { AnsiLogger, LogLevel } from 'matterbridge/logger';

import { FGLairClient } from './fglair/client.js';
import { type FGLairRegion, getRegion } from './fglair/models.js';
import { type AcDeviceType, FujitsuAc } from './fujitsuAc.js';
import { LocalLink, type LocalLinkOptions } from './localLink.js';
import type { OffMode } from './mapping.js';

/** The plugin configuration. */
export type FGLairPlatformConfig = BasePlatformConfig & {
  /** FGLair account e-mail. */
  username: string;
  /** FGLair account password. */
  password: string;
  /** Cloud region: `eu`, `us` or `cn`. */
  region: string;
  /** What Matter Off sends to the unit: `off`, `fan` or `dry`. */
  offMode: OffMode;
  /** Matter device type: `thermostat` or `airConditioner`. */
  deviceType: AcDeviceType;
  /** Add a Powerful mode switch. */
  powerfulModeSwitch: boolean;
  /** Add an Economy mode switch. */
  economyModeSwitch: boolean;
  /** Add an Energy saving fan switch. */
  energySavingFanSwitch: boolean;
  /** Show the auto fan speed as medium (default false), for Apple Home, which locks the fan slider in Auto. */
  fanAutoAsMedium?: boolean;
  /** Control the unit over the LAN (Ayla LAN mode) when possible. Default true. */
  localMode?: boolean;
  /** IP of this host the unit connects to; derived when empty. */
  localIP: string;
  /** Port of the local server; 0 picks a free one. */
  localPort: number;
  /** Cloud poll interval in seconds (only while local mode is not active). */
  pollInterval: number;
  /** Only these names or serial numbers are exposed (all when empty). */
  whiteList: string[];
  /** These names or serial numbers are not exposed. */
  blackList: string[];
};

/** The cloud calls the platform makes. */
export type CloudClient = Pick<FGLairClient, 'signIn' | 'getDevices' | 'getProperties' | 'setProperty' | 'getDevice' | 'getLanIP' | 'reset'>;

/** The LAN session calls the platform makes. */
export type LocalSession = Pick<LocalLink, 'start' | 'stop' | 'isActive' | 'update'>;

/** Injectable factories, for tests. */
export interface PlatformFactories {
  /** Create the cloud client. */
  createClient?: (region: FGLairRegion, username: string, password: string) => CloudClient;
  /** Create a LAN session. */
  createLocalLink?: (options: LocalLinkOptions) => LocalSession;
  /** Retry delay after a failed discovery, in ms. Default 300000. */
  retryDelayMs?: number;
}

/**
 * This is the standard interface for Matterbridge plugins.
 *
 * @param {PlatformMatterbridge} matterbridge - An instance of MatterBridge.
 * @param {AnsiLogger} log - An instance of AnsiLogger.
 * @param {FGLairPlatformConfig} config - The platform configuration.
 * @returns {FGLairPlatform} - The platform.
 */
export default function initializePlugin(matterbridge: PlatformMatterbridge, log: AnsiLogger, config: FGLairPlatformConfig): FGLairPlatform {
  return new FGLairPlatform(matterbridge, log, config);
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
 * The FGLair platform: one Matter thermostat (or Room Air Conditioner) per unit of the account
 */
export class FGLairPlatform extends MatterbridgeDynamicPlatform {
  /** The air conditioners. */
  readonly airConditioners: FujitsuAc[] = [];
  /** The LAN sessions by serial number. */
  readonly localSessions = new Map<string, LocalSession>();
  private readonly client: CloudClient;
  private pollTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private isPolling = false;

  /**
   * Create the platform
   *
   * @param {PlatformMatterbridge} matterbridge The Matterbridge instance.
   * @param {AnsiLogger} log The logger.
   * @param {FGLairPlatformConfig} config The configuration.
   * @param {PlatformFactories} [factories] Injectable factories, for tests.
   * @throws {Error} When Matterbridge is older than 3.11.7.
   */
  constructor(
    matterbridge: PlatformMatterbridge,
    log: AnsiLogger,
    override config: FGLairPlatformConfig,
    private readonly factories: PlatformFactories = {},
  ) {
    super(matterbridge, log, config);

    if (typeof this.verifyMatterbridgeVersion !== 'function' || !this.verifyMatterbridgeVersion('3.11.7')) {
      throw new Error(
        `This plugin requires Matterbridge version >= "3.11.7". Please update Matterbridge from ${this.matterbridge.matterbridgeVersion} to the latest version in the frontend.`,
      );
    }

    this.log.info(`Initializing platform ${this.config.name}...`);
    const region = getRegion(config.region);
    const createClient =
      factories.createClient ?? ((cloudRegion: FGLairRegion, username: string, password: string): CloudClient => new FGLairClient(cloudRegion, username, password));
    this.client = createClient(region, config.username ?? '', config.password ?? '');
    this.log.info(`Platform ${this.config.name} initialized successfully`);
  }

  override async onStart(reason?: string): Promise<void> {
    this.log.info(`Starting platform ${this.config.name} with reason: ${reason ?? 'no reason provided'}...`);
    await this.ready;
    await this.clearSelect();
    if (!this.config.username || !this.config.password) {
      this.log.error('Set the FGLair username and password in the plugin configuration');
      return;
    }
    await this.discoverDevices();
    this.log.info(`Platform ${this.config.name} started successfully`);
  }

  override async onConfigure(): Promise<void> {
    await super.onConfigure();
    this.log.info(`Configuring platform ${this.config.name}...`);
    for (const airConditioner of this.airConditioners) await airConditioner.pushState();
    this.log.info(`Platform ${this.config.name} configured successfully`);
  }

  // oxlint-disable-next-line typescript/require-await
  override async onChangeLoggerLevel(logLevel: LogLevel): Promise<void> {
    this.log.info(`onChangeLoggerLevel called with: ${logLevel}`);
  }

  override async onShutdown(reason?: string): Promise<void> {
    await super.onShutdown(reason);
    this.log.info(`Shutting down platform ${this.config.name} with reason: ${reason ?? 'no reason provided'}...`);
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    for (const airConditioner of this.airConditioners) airConditioner.stop();
    for (const session of this.localSessions.values()) await session.stop();
    this.localSessions.clear();
    if (this.config.unregisterOnShutdown) await this.unregisterAllDevices();
    this.log.info(`Platform ${this.config.name} shut down successfully`);
  }

  /**
   * Poll the cloud for every unit whose LAN session is not active
   *
   * @returns {Promise<void>} Resolves when every unit is polled (errors are logged).
   */
  async poll(): Promise<void> {
    if (this.isPolling) return;
    this.isPolling = true;
    try {
      for (const airConditioner of this.airConditioners) {
        if (airConditioner.isLocalActive()) continue;
        try {
          await airConditioner.applyProperties(await this.client.getProperties(airConditioner.dsn));
        } catch (error) {
          this.log.warn(`Could not read "${airConditioner.name}" from FGLair: ${messageOf(error)}`);
        }
      }
    } finally {
      this.isPolling = false;
    }
  }

  /**
   * Sign in, list the units and register their endpoints; retried after 5 minutes on failure, as the original
   *
   * @returns {Promise<void>} Resolves when done.
   */
  private async discoverDevices(): Promise<void> {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    try {
      await this.client.signIn();
      const devices = await this.client.getDevices();
      this.log.info(`FGLair lists ${devices.length} unit(s)`);
      for (const device of devices) {
        if (this.airConditioners.some((known) => known.dsn === device.dsn)) continue;
        const properties = await this.client.getProperties(device.dsn);
        this.log.debug(`Properties of ${device.dsn}: ${Object.keys(properties).join(', ')}`);
        const airConditioner = new FujitsuAc(this.client, this.log, device, properties, {
          deviceType: this.config.deviceType === 'airConditioner' ? 'airConditioner' : 'thermostat',
          offMode: this.config.offMode === 'fan' || this.config.offMode === 'dry' ? this.config.offMode : 'off',
          switches: {
            powerful: this.config.powerfulModeSwitch,
            economy: this.config.economyModeSwitch,
            energySavingFan: this.config.energySavingFanSwitch,
          },
          fanAutoAsMedium: this.config.fanAutoAsMedium === true,
          vendorId: this.matterbridge.aggregatorVendorId,
        });
        this.setSelectDevice(device.dsn, airConditioner.name);
        if (!this.validateDevice([airConditioner.name, device.dsn])) continue;
        for (const endpoint of airConditioner.endpoints) await this.registerDevice(endpoint);
        airConditioner.subscribe();
        await airConditioner.pushState();
        this.airConditioners.push(airConditioner);
        if (this.config.localMode !== false) this.startLocal(airConditioner, device);
      }
      this.startPolling();
    } catch (error) {
      this.log.error(`FGLair discovery failed: ${messageOf(error)}. Retrying in 5 minutes.`);
      this.client.reset();
      this.retryTimer = setTimeout(() => {
        void this.discoverDevices();
      }, this.factories.retryDelayMs ?? 300_000);
    }
  }

  /**
   * Start the LAN session of a unit (it runs and restarts on its own)
   *
   * @param {FujitsuAc} airConditioner The unit.
   * @param {LocalLinkOptions['device']} device The device from the list.
   * @returns {void}
   */
  private startLocal(airConditioner: FujitsuAc, device: LocalLinkOptions['device']): void {
    const options: LocalLinkOptions = {
      device,
      localIP: this.config.localIP || undefined,
      localPort: Number.isInteger(this.config.localPort) && this.config.localPort > 0 && this.config.localPort < 65536 ? this.config.localPort : 0,
      cloud: this.client,
      log: this.log,
      onValue: (name, value) => {
        void airConditioner.applyLocalValue(name, value);
      },
    };
    const session = (this.factories.createLocalLink ?? ((linkOptions: LocalLinkOptions): LocalSession => new LocalLink(linkOptions)))(options);
    this.localSessions.set(device.dsn, session);
    airConditioner.attachLocal(session);
    void session.start();
  }

  /**
   * Start the cloud poll
   *
   * @returns {void}
   */
  private startPolling(): void {
    if (this.pollTimer !== undefined) return;
    const seconds = Number.isFinite(this.config.pollInterval) ? Math.min(Math.max(this.config.pollInterval, 10), 3600) : 30;
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, seconds * 1000);
  }
}
