/**
 * @file src/fujitsuAc.ts
 * @description One Fujitsu air conditioner: its Matter endpoints, the cloud state pushed into them and the Matter changes written back.
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
 * Copyright 2026 Valentin Krastev.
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

import { MatterbridgeEndpoint, onOffPlugInUnit, thermostat } from 'matterbridge';
import { AirConditioner } from 'matterbridge/devices';
import type { AnsiLogger } from 'matterbridge/logger';
import type { ActionContext } from 'matterbridge/matter';
import { FanControl, OnOff, Thermostat } from 'matterbridge/matter/clusters';

import type { FGLairClient } from './fglair/client.js';
import { type AylaDevice, type Capabilities, findProperty, FujitsuMode, getNumber, getString, parseCapabilities, PropertyKey, type PropertyMap } from './fglair/models.js';
import {
  computeRunningState,
  isOffMode,
  type MatterControls,
  type OffMode,
  planCloudWrites,
  readAcState,
  setpointMax,
  setpointMin,
  toFanControl,
  toMatterSetpoint,
  toMatterTemperature,
  toSystemMode,
} from './mapping.js';

/** The Matter device type used for the air conditioner. */
export type AcDeviceType = 'thermostat' | 'airConditioner';

/** The optional extra switches. */
export type SwitchKind = 'powerful' | 'economy' | 'energySavingFan';

/** The options of an air conditioner. */
export interface FujitsuAcOptions {
  /** Matter device type. */
  deviceType: AcDeviceType;
  /** What a Matter Off sends to the unit. */
  offMode: OffMode;
  /** Which extra switches to add (when the unit has the property). */
  switches: Readonly<Record<SwitchKind, boolean>>;
  /** Show the auto fan speed as medium, for Apple Home, which locks the fan slider in Auto. */
  fanAutoAsMedium?: boolean;
  /** Vendor id for the bridged basic information. */
  vendorId: number;
  /** Wait for more Matter changes before writing, in ms. Default 300. */
  commitDelayMs?: number;
  /** Keep a written value over stale polls for this long, in ms. Default 30000. */
  writeHoldMs?: number;
  /** Clock in ms. Default Date.now. */
  now?: () => number;
}

/** The cloud calls an air conditioner makes. */
export type PropertyWriter = Pick<FGLairClient, 'setProperty'>;

/** The LAN mode calls an air conditioner makes. */
export interface LocalTransport {
  /** True when updates can go over the LAN. */
  isActive(): boolean;
  /** Send an update over the LAN; false when the cloud should be used. */
  update(name: string, value: number): Promise<boolean>;
}

/** One extra switch. */
export interface AcSwitch {
  /** Which switch. */
  kind: SwitchKind;
  /** The property it writes. */
  property: string;
  /** Its endpoint. */
  endpoint: MatterbridgeEndpoint;
}

/** The switch kinds, in endpoint order. */
const switchKinds: readonly SwitchKind[] = ['powerful', 'economy', 'energySavingFan'];

/** The switch labels and the candidate property names (the first the unit has is used). */
const switchDefinitions: Readonly<Record<SwitchKind, { label: string; properties: readonly string[] }>> = {
  powerful: { label: 'Powerful', properties: [PropertyKey.PowerfulMode] },
  economy: { label: 'Economy', properties: [PropertyKey.EconomyMode] },
  energySavingFan: { label: 'Energy Saving Fan', properties: ['energy_save_fan', 'energy_saving_fan'] },
};

/**
 * Tell whether an attribute change came from a Matter controller
 *
 * @param {ActionContext} context The context of the change.
 * @returns {boolean} False for a change this plugin made itself.
 */
function isControllerWrite(context: ActionContext | undefined): boolean {
  return context?.fabric !== undefined;
}

/**
 * Read a numeric attribute value
 *
 * @param {unknown} value The value from getAttribute.
 * @param {number} fallback Used when the value is not a finite number.
 * @returns {number} The number.
 */
function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Tell whether a value is a Matter SystemMode
 *
 * @param {unknown} value The value from getAttribute.
 * @returns {boolean} True for a known SystemMode.
 */
function isSystemMode(value: unknown): value is Thermostat.SystemMode {
  const systemModes: readonly unknown[] = Object.values(Thermostat.SystemMode);
  return typeof value === 'number' && systemModes.includes(value);
}

/**
 * Tell whether a value is a Matter FanMode
 *
 * @param {unknown} value The value from getAttribute.
 * @returns {boolean} True for a known FanMode.
 */
function isFanMode(value: unknown): value is FanControl.FanMode {
  const fanModes: readonly unknown[] = Object.values(FanControl.FanMode);
  return typeof value === 'number' && fanModes.includes(value);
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
 * A Fujitsu air conditioner exposed as one Matter thermostat (or Room Air Conditioner), plus optional switches
 */
export class FujitsuAc {
  /** Device serial number. */
  readonly dsn: string;
  /** Name shown in the Matter apps. */
  readonly name: string;
  /** The thermostat or air conditioner endpoint. */
  readonly endpoint: MatterbridgeEndpoint;
  /** The extra switches. */
  readonly switches: AcSwitch[] = [];
  /** The decoded capabilities. */
  readonly capabilities: Capabilities;

  private properties: PropertyMap;
  private local?: LocalTransport;
  private lastOnMode: number = FujitsuMode.Auto;
  private readonly holds = new Map<string, { value: number; until: number }>();
  private commitTimer?: NodeJS.Timeout;
  private queue: Promise<void> = Promise.resolve();
  private readonly commitDelayMs: number;
  private readonly writeHoldMs: number;
  private readonly now: () => number;

  /**
   * Create the air conditioner and its endpoints (not registered yet)
   *
   * @param {PropertyWriter} client The cloud client.
   * @param {AnsiLogger} log The platform logger.
   * @param {AylaDevice} device The device from the device list.
   * @param {PropertyMap} properties The device properties.
   * @param {FujitsuAcOptions} options The options.
   */
  constructor(
    private readonly client: PropertyWriter,
    private readonly log: AnsiLogger,
    device: AylaDevice,
    properties: PropertyMap,
    private readonly options: FujitsuAcOptions,
  ) {
    this.dsn = device.dsn;
    this.properties = properties;
    this.name = (getString(properties, PropertyKey.DeviceName) ?? device.product_name ?? `Fujitsu ${device.dsn}`).slice(0, 32);
    this.capabilities = parseCapabilities(getNumber(properties, PropertyKey.DeviceCapabilities));
    this.commitDelayMs = options.commitDelayMs ?? 300;
    this.writeHoldMs = options.writeHoldMs ?? 30_000;
    this.now = options.now ?? Date.now;
    this.rememberOnMode();
    this.endpoint = this.createMainEndpoint(device);
    this.createSwitches(device);
  }

  /**
   * Get every endpoint to register
   *
   * @returns {MatterbridgeEndpoint[]} The main endpoint, then the switches.
   */
  get endpoints(): MatterbridgeEndpoint[] {
    return [this.endpoint, ...this.switches.map((entry) => entry.endpoint)];
  }

  /**
   * Use a LAN session for writes while it is active
   *
   * @param {LocalTransport} local The LAN session.
   * @returns {void}
   */
  attachLocal(local: LocalTransport): void {
    this.local = local;
  }

  /**
   * Tell whether the LAN session is active (then the cloud is not polled)
   *
   * @returns {boolean} True when local mode works.
   */
  isLocalActive(): boolean {
    return this.local?.isActive() === true;
  }

  /**
   * Take a property value posted by the unit over the LAN and push it into Matter
   *
   * Edge cases:
   *  - Non-numeric values are kept but not mapped, as the original ignores them.
   *  - A LAN value is authoritative: it ends the hold of an earlier write.
   *
   * @param {string} name The property name.
   * @param {number | string | boolean} value The value.
   * @returns {Promise<void>} Resolves when Matter is updated.
   */
  async applyLocalValue(name: string, value: number | string | boolean): Promise<void> {
    await this.enqueue(async () => {
      const property = findProperty(this.properties, name);
      if (property) property.value = value;
      else this.properties[name] = { name, key: -1, value };
      this.holds.delete(name);
      this.rememberOnMode();
      await this.pushState();
    });
  }

  /**
   * Get the current properties (with the held writes applied)
   *
   * @returns {PropertyMap} The properties.
   */
  get currentProperties(): PropertyMap {
    return this.properties;
  }

  /**
   * Build the thermostat or Room Air Conditioner endpoint
   *
   * @param {AylaDevice} device The device.
   * @returns {MatterbridgeEndpoint} The endpoint.
   */
  private createMainEndpoint(device: AylaDevice): MatterbridgeEndpoint {
    const state = readAcState(this.properties);
    const setpoint = state.targetTemperature === undefined ? 22 : toMatterSetpoint(state.targetTemperature) / 100;
    const local = Math.round(state.currentTemperature ?? setpoint);
    const id = `fglair-${this.dsn}`;
    const productName = (device.oem_model ?? device.model ?? 'Fujitsu air conditioner').slice(0, 32);
    const endpoint =
      this.options.deviceType === 'airConditioner'
        ? new AirConditioner(this.name, this.dsn, {
            id,
            localTemperature: local,
            occupiedHeatingSetpoint: setpoint,
            occupiedCoolingSetpoint: setpoint,
            minSetpointDeadBand: 0,
            minHeatSetpointLimit: setpointMin,
            maxHeatSetpointLimit: setpointMax,
            minCoolSetpointLimit: setpointMin,
            maxCoolSetpointLimit: setpointMax,
          })
        : new MatterbridgeEndpoint(thermostat, { id })
            .createDefaultIdentifyClusterServer()
            .createDefaultThermostatClusterServer(local, setpoint, setpoint, 0, setpointMin, setpointMax, setpointMin, setpointMax)
            .createDefaultThermostatUserInterfaceConfigurationClusterServer();
    endpoint.createDefaultBridgedDeviceBasicInformationClusterServer(this.name, this.dsn, this.options.vendorId, 'Fujitsu General', productName, 1, device.sw_version ?? '1.0.0');
    endpoint.addRequiredClusters();
    return endpoint;
  }

  /**
   * Build the extra switches the options ask for and the unit has a property for
   *
   * @param {AylaDevice} device The device.
   * @returns {void}
   */
  private createSwitches(device: AylaDevice): void {
    for (const kind of switchKinds) {
      if (!this.options.switches[kind]) continue;
      const definition = switchDefinitions[kind];
      const property = definition.properties.find((name) => findProperty(this.properties, name) !== undefined);
      if (property === undefined) {
        this.log.warn(`"${this.name}" has no ${definition.properties.join(' / ')} property: the ${definition.label} switch is not added`);
        continue;
      }
      const name = `${this.name} ${definition.label}`.slice(0, 32);
      const endpoint = new MatterbridgeEndpoint(onOffPlugInUnit, { id: `fglair-${this.dsn}-${kind}` })
        .createDefaultIdentifyClusterServer()
        .createDefaultBridgedDeviceBasicInformationClusterServer(
          name,
          `${this.dsn}-${kind}`,
          this.options.vendorId,
          'Fujitsu General',
          `${definition.label} mode`,
          1,
          device.sw_version ?? '1.0.0',
        )
        .createDefaultOnOffClusterServer(getNumber(this.properties, property) === 1)
        .addRequiredClusters();
      this.switches.push({ kind, property, endpoint });
    }
  }

  /**
   * Listen to the Matter changes of the controllers (call after the endpoints are registered)
   *
   * @returns {void}
   */
  subscribe(): void {
    const onChange = (_value: unknown, _previous: unknown, context: ActionContext): void => {
      if (isControllerWrite(context)) this.scheduleCommit();
    };
    this.endpoint.subscribeAttribute(Thermostat, 'systemMode', onChange, this.log);
    this.endpoint.subscribeAttribute(Thermostat, 'occupiedHeatingSetpoint', onChange, this.log);
    this.endpoint.subscribeAttribute(Thermostat, 'occupiedCoolingSetpoint', onChange, this.log);
    if (this.options.deviceType === 'airConditioner') {
      this.endpoint.subscribeAttribute(OnOff, 'onOff', onChange, this.log);
      this.endpoint.subscribeAttribute(FanControl, 'fanMode', onChange, this.log);
      this.endpoint.subscribeAttribute(FanControl, 'percentSetting', onChange, this.log);
    }
    for (const entry of this.switches) {
      entry.endpoint.subscribeAttribute(
        OnOff,
        'onOff',
        (isOn: boolean, _previous: boolean, context: ActionContext) => {
          if (isControllerWrite(context)) void this.enqueue(async () => await this.writeSwitch(entry, isOn));
        },
        this.log,
      );
    }
  }

  /**
   * Take a fresh set of properties from a poll and push them into Matter
   *
   * Edge cases:
   *  - A value written less than `writeHoldMs` ago wins over a poll that does not show it yet.
   *
   * @param {PropertyMap} properties The polled properties.
   * @returns {Promise<void>} Resolves when Matter is updated.
   */
  async applyProperties(properties: PropertyMap): Promise<void> {
    await this.enqueue(async () => {
      const now = this.now();
      for (const [name, hold] of this.holds) {
        const property = findProperty(properties, name);
        if (now >= hold.until || property === undefined || Number(property.value) === hold.value) this.holds.delete(name);
        else property.value = hold.value;
      }
      this.properties = properties;
      this.rememberOnMode();
      await this.pushState();
    });
  }

  /**
   * Push the unit state into the Matter attributes
   *
   * @returns {Promise<void>} Resolves when the attributes are updated.
   */
  async pushState(): Promise<void> {
    const state = readAcState(this.properties);
    const systemMode = toSystemMode(state.mode, this.options.offMode);
    const endpoint = this.endpoint;
    const room = state.currentTemperature ?? state.targetTemperature;
    if (room !== undefined) await endpoint.updateAttribute(Thermostat, 'localTemperature', toMatterTemperature(room), this.log);
    if (state.targetTemperature !== undefined) {
      const setpoint = toMatterSetpoint(state.targetTemperature);
      await endpoint.updateAttribute(Thermostat, 'occupiedHeatingSetpoint', setpoint, this.log);
      await endpoint.updateAttribute(Thermostat, 'occupiedCoolingSetpoint', setpoint, this.log);
    }
    await endpoint.updateAttribute(Thermostat, 'systemMode', systemMode, this.log);
    const running = computeRunningState(systemMode, state.currentTemperature, state.targetTemperature);
    await endpoint.updateAttribute(Thermostat, 'thermostatRunningMode', running.runningMode, this.log);
    await endpoint.updateAttribute(
      Thermostat,
      'thermostatRunningState',
      { heat: running.heat, cool: running.cool, fan: running.fan, heatStage2: false, coolStage2: false, fanStage2: false, fanStage3: false },
      this.log,
    );
    if (this.options.deviceType === 'airConditioner') {
      await endpoint.updateAttribute(OnOff, 'onOff', systemMode !== Thermostat.SystemMode.Off, this.log);
      await this.pushFan(state.fanSpeed);
    }
    for (const entry of this.switches) {
      await entry.endpoint.updateAttribute(OnOff, 'onOff', getNumber(this.properties, entry.property) === 1, this.log);
    }
  }

  /**
   * Push the fan speed into the FanControl attributes
   *
   * @param {number | undefined} fanSpeed The Fujitsu fan speed.
   * @returns {Promise<void>} Resolves when the attributes are updated.
   */
  private async pushFan(fanSpeed: number | undefined): Promise<void> {
    const fan = toFanControl(fanSpeed, this.options.fanAutoAsMedium === true);
    if (fan === undefined) return;
    // A PercentSetting sets the FanMode of its range, and FanMode Auto sets PercentSetting to null.
    if (fan.percentSetting === null) await this.endpoint.updateAttribute(FanControl, 'fanMode', fan.fanMode, this.log);
    else {
      await this.endpoint.updateAttribute(FanControl, 'percentSetting', fan.percentSetting, this.log);
      await this.endpoint.updateAttribute(FanControl, 'fanMode', fan.fanMode, this.log);
    }
    await this.endpoint.updateAttribute(FanControl, 'percentCurrent', fan.percentCurrent, this.log);
  }

  /**
   * Write the Matter changes to the cloud now (normally called after the commit delay)
   *
   * @returns {Promise<void>} Resolves when written and Matter is updated.
   */
  async commit(): Promise<void> {
    clearTimeout(this.commitTimer);
    this.commitTimer = undefined;
    await this.enqueue(async () => await this.writeChanges());
  }

  /**
   * Stop the pending commit
   *
   * @returns {void}
   */
  stop(): void {
    clearTimeout(this.commitTimer);
    this.commitTimer = undefined;
  }

  /**
   * Wait for more changes of the same gesture (a range sets both setpoints), then commit
   *
   * @returns {void}
   */
  private scheduleCommit(): void {
    clearTimeout(this.commitTimer);
    this.commitTimer = setTimeout(() => {
      void this.commit();
    }, this.commitDelayMs);
  }

  /**
   * Run cloud and Matter work one at a time
   *
   * @param {() => Promise<void>} work The work.
   * @returns {Promise<void>} Resolves when the work is done (errors are logged).
   */
  private async enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.queue.then(work).catch((error: unknown) => {
      this.log.error(`"${this.name}": ${messageOf(error)}`);
    });
    this.queue = run;
    await run;
  }

  /**
   * Read the controllable Matter attributes
   *
   * @returns {MatterControls} The attributes.
   */
  private readControls(): MatterControls {
    const endpoint = this.endpoint;
    const systemMode: unknown = endpoint.getAttribute(Thermostat, 'systemMode');
    const controls: MatterControls = {
      systemMode: isSystemMode(systemMode) ? systemMode : Thermostat.SystemMode.Off,
      occupiedHeatingSetpoint: asNumber(endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint'), 2200),
      occupiedCoolingSetpoint: asNumber(endpoint.getAttribute(Thermostat, 'occupiedCoolingSetpoint'), 2200),
    };
    if (this.options.deviceType === 'airConditioner') {
      controls.onOff = endpoint.getAttribute(OnOff, 'onOff') === true;
      const fanMode: unknown = endpoint.getAttribute(FanControl, 'fanMode');
      controls.fanMode = isFanMode(fanMode) ? fanMode : FanControl.FanMode.Auto;
      const percent: unknown = endpoint.getAttribute(FanControl, 'percentSetting');
      controls.percentSetting = typeof percent === 'number' ? percent : null;
    }
    return controls;
  }

  /**
   * Plan and write the property changes, then push the resulting state back into Matter
   *
   * @returns {Promise<void>} Resolves when done.
   */
  private async writeChanges(): Promise<void> {
    const plan = planCloudWrites(this.readControls(), readAcState(this.properties), {
      offMode: this.options.offMode,
      lastOnMode: this.lastOnMode,
      capabilities: this.capabilities,
    });
    for (const reason of plan.rejected) this.log.warn(`"${this.name}": ${reason}, the request is ignored`);
    for (const write of plan.writes) await this.writeProperty(write.name, write.value);
    this.rememberOnMode();
    await this.pushState();
  }

  /**
   * Write one property and keep the written value over stale polls
   *
   * @param {string} name The property name.
   * @param {number} value The value.
   * @returns {Promise<void>} Resolves when the cloud accepted it.
   * @throws {Error} When the property is missing or the cloud refuses the write.
   */
  private async writeProperty(name: string, value: number): Promise<void> {
    const property = findProperty(this.properties, name);
    if (this.local?.isActive() === true) {
      this.log.info(`"${this.name}": setting ${name} to ${value} over the LAN`);
      if (await this.local.update(name, value)) {
        if (property) property.value = value;
        else this.properties[name] = { name, key: -1, value };
        this.holds.set(name, { value, until: this.now() + this.writeHoldMs });
        return;
      }
      this.log.warn(`"${this.name}": the unit did not take the LAN update, using the cloud`);
    }
    if (property === undefined || property.key < 0) throw new Error(`the unit has no ${name} property to write`);
    this.log.info(`"${this.name}": setting ${name} to ${value} through the cloud`);
    await this.client.setProperty(property, value);
    property.value = value;
    this.holds.set(name, { value, until: this.now() + this.writeHoldMs });
  }

  /**
   * Write an extra switch
   *
   * @param {AcSwitch} entry The switch.
   * @param {boolean} isOn The new state.
   * @returns {Promise<void>} Resolves when written.
   */
  private async writeSwitch(entry: AcSwitch, isOn: boolean): Promise<void> {
    try {
      await this.writeProperty(entry.property, isOn ? 1 : 0);
    } finally {
      await entry.endpoint.updateAttribute(OnOff, 'onOff', getNumber(this.properties, entry.property) === 1, this.log);
    }
  }

  /**
   * Remember the mode the unit is on in, to turn it back on in it
   *
   * @returns {void}
   */
  private rememberOnMode(): void {
    const mode = readAcState(this.properties).mode;
    if (mode !== undefined && mode !== FujitsuMode.On && !isOffMode(mode, this.options.offMode)) this.lastOnMode = mode;
  }
}
