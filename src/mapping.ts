/**
 * @file src/mapping.ts
 * @description Pure mapping between the Fujitsu FGLair properties and the Matter Thermostat, OnOff and FanControl attributes.
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
 * Copyright 2026 Valentin Krastev.
 *
 * The temperature encodings, mode and fan speed values and the off-mode behavior are ported from
 * homebridge-fujitsu-hvac 1.4.3 (src/platformAccessory.ts), Copyright (c) 2022 Daniel Hyckenberg, MIT License.
 * See the NOTICE file.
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

import { FanControl, Thermostat } from 'matterbridge/matter/clusters';

import { type Capabilities, FujitsuFanSpeed, FujitsuMode, getNumber, PropertyKey, type PropertyMap } from './fglair/models.js';

/** What a Matter "Off" sends to the unit, as the original `offMode` option: really off, or fan only, or dry. */
export type OffMode = 'off' | 'fan' | 'dry';

/** Lowest setpoint exposed to Matter (°C). Fujitsu units accept 16-30 °C in heat and 18-30 °C in cool. */
export const setpointMin = 16;
/** Highest setpoint exposed to Matter (°C). */
export const setpointMax = 30;

/** The unit state decoded from its properties. Undefined fields were missing or invalid. */
export interface AcState {
  /** The Fujitsu `operation_mode`. */
  mode?: number;
  /** Target temperature in °C (from `adjust_temperature` / 10). */
  targetTemperature?: number;
  /** Room temperature in °C (from (`display_temperature` - 5000) / 100). */
  currentTemperature?: number;
  /** The Fujitsu `fan_speed`. */
  fanSpeed?: number;
}

/**
 * Decode the unit state from its properties
 *
 * Edge cases:
 *  - A target outside 0-50 °C or a room temperature outside -40-80 °C is treated as missing (units report 65535 for "none").
 *  - Modes and fan speeds outside the known values are treated as missing.
 *
 * @param {PropertyMap} properties The device properties.
 * @returns {AcState} The state.
 */
export function readAcState(properties: PropertyMap): AcState {
  const state: AcState = {};
  const mode = getNumber(properties, PropertyKey.OperationMode);
  if (mode !== undefined && Number.isInteger(mode) && mode >= FujitsuMode.Off && mode <= FujitsuMode.Heat) state.mode = mode;
  const adjust = getNumber(properties, PropertyKey.AdjustTemperature);
  if (adjust !== undefined && adjust / 10 >= 0 && adjust / 10 <= 50) state.targetTemperature = adjust / 10;
  const display = getNumber(properties, PropertyKey.DisplayTemperature);
  if (display !== undefined) {
    const celsius = (display - 5000) / 100;
    if (celsius >= -40 && celsius <= 80) state.currentTemperature = celsius;
  }
  const fan = getNumber(properties, PropertyKey.FanSpeed);
  if (fan !== undefined && Number.isInteger(fan) && fan >= FujitsuFanSpeed.Quiet && fan <= FujitsuFanSpeed.Auto) state.fanSpeed = fan;
  return state;
}

/**
 * Tell whether a Fujitsu mode counts as "off" for Matter
 *
 * With `offMode` fan (or dry), the unit is switched to fan only (or dry) for Matter Off, so that mode reads back as Off.
 *
 * @param {number | undefined} mode The Fujitsu `operation_mode`.
 * @param {OffMode} offMode The configured off mode.
 * @returns {boolean} True when Matter should show Off.
 */
export function isOffMode(mode: number | undefined, offMode: OffMode): boolean {
  if (mode === undefined || mode === FujitsuMode.Off) return true;
  return (offMode === 'fan' && mode === FujitsuMode.FanOnly) || (offMode === 'dry' && mode === FujitsuMode.Dry);
}

/**
 * Get the Fujitsu mode written for Matter Off
 *
 * @param {OffMode} offMode The configured off mode.
 * @returns {number} 0 (off), 5 (fan only) or 4 (dry), as the original `toFujitsuMode`.
 */
export function offModeValue(offMode: OffMode): number {
  if (offMode === 'fan') return FujitsuMode.FanOnly;
  if (offMode === 'dry') return FujitsuMode.Dry;
  return FujitsuMode.Off;
}

/**
 * Map a Fujitsu mode to the Matter SystemMode
 *
 * @param {number | undefined} mode The Fujitsu `operation_mode`.
 * @param {OffMode} offMode The configured off mode.
 * @returns {Thermostat.SystemMode} Off, Auto, Cool, Heat, Dry or FanOnly (`On` = 1 shows as Auto).
 */
export function toSystemMode(mode: number | undefined, offMode: OffMode): Thermostat.SystemMode {
  if (isOffMode(mode, offMode)) return Thermostat.SystemMode.Off;
  switch (mode) {
    case FujitsuMode.Cool:
      return Thermostat.SystemMode.Cool;
    case FujitsuMode.Heat:
      return Thermostat.SystemMode.Heat;
    case FujitsuMode.Dry:
      return Thermostat.SystemMode.Dry;
    case FujitsuMode.FanOnly:
      return Thermostat.SystemMode.FanOnly;
    default:
      return Thermostat.SystemMode.Auto;
  }
}

/**
 * Map a Matter SystemMode to the Fujitsu mode to write
 *
 * @param {Thermostat.SystemMode} systemMode The Matter SystemMode.
 * @param {OffMode} offMode The configured off mode.
 * @returns {number | undefined} The Fujitsu mode, or undefined for a SystemMode the unit has no equivalent of (Sleep).
 */
export function fromSystemMode(systemMode: Thermostat.SystemMode, offMode: OffMode): number | undefined {
  switch (systemMode) {
    case Thermostat.SystemMode.Off:
      return offModeValue(offMode);
    case Thermostat.SystemMode.Auto:
      return FujitsuMode.Auto;
    case Thermostat.SystemMode.Cool:
    case Thermostat.SystemMode.Precooling:
      return FujitsuMode.Cool;
    case Thermostat.SystemMode.Heat:
    case Thermostat.SystemMode.EmergencyHeat:
      return FujitsuMode.Heat;
    case Thermostat.SystemMode.Dry:
      return FujitsuMode.Dry;
    case Thermostat.SystemMode.FanOnly:
      return FujitsuMode.FanOnly;
    default:
      return undefined;
  }
}

/**
 * Tell whether the unit supports a Fujitsu mode
 *
 * @param {number} mode The Fujitsu mode.
 * @param {Capabilities} capabilities The decoded capabilities.
 * @returns {boolean} True when supported (off and on are always supported).
 */
export function isModeSupported(mode: number, capabilities: Capabilities): boolean {
  switch (mode) {
    case FujitsuMode.Auto:
      return capabilities.modes.auto;
    case FujitsuMode.Cool:
      return capabilities.modes.cool;
    case FujitsuMode.Dry:
      return capabilities.modes.dry;
    case FujitsuMode.FanOnly:
      return capabilities.modes.fan;
    case FujitsuMode.Heat:
      return capabilities.modes.heat;
    default:
      return true;
  }
}

/** The FanControl values for a Fujitsu fan speed. */
export interface FanControlValues {
  /** Matter FanMode. */
  fanMode: FanControl.FanMode;
  /** Matter PercentSetting (null for Auto). */
  percentSetting: number | null;
  /** Matter PercentCurrent. */
  percentCurrent: number;
}

/**
 * Map a Fujitsu fan speed to FanControl values
 *
 * Quiet and Low share the Matter Low range (1-33 %): quiet is 10 %, low is 33 %, medium 66 %, high 100 %.
 *
 * Edge case: Matter shows Auto with a null PercentSetting, and Apple Home then locks the fan slider. With `autoAsMedium`
 * Auto is shown as medium (66 %) instead, so the slider stays usable.
 *
 * @param {number} [fanSpeed] The Fujitsu `fan_speed`.
 * @param {boolean} [autoAsMedium] Show auto as medium (option fanAutoAsMedium).
 * @returns {FanControlValues | undefined} The values, or undefined when the speed is unknown.
 */
export function toFanControl(fanSpeed?: number, autoAsMedium = false): FanControlValues | undefined {
  switch (fanSpeed) {
    case FujitsuFanSpeed.Auto:
      if (autoAsMedium) return { fanMode: FanControl.FanMode.Medium, percentSetting: 66, percentCurrent: 66 };
      return { fanMode: FanControl.FanMode.Auto, percentSetting: null, percentCurrent: 50 };
    case FujitsuFanSpeed.Quiet:
      return { fanMode: FanControl.FanMode.Low, percentSetting: 10, percentCurrent: 10 };
    case FujitsuFanSpeed.Low:
      return { fanMode: FanControl.FanMode.Low, percentSetting: 33, percentCurrent: 33 };
    case FujitsuFanSpeed.Medium:
      return { fanMode: FanControl.FanMode.Medium, percentSetting: 66, percentCurrent: 66 };
    case FujitsuFanSpeed.High:
      return { fanMode: FanControl.FanMode.High, percentSetting: 100, percentCurrent: 100 };
    default:
      return undefined;
  }
}

/**
 * Map FanControl values to the Fujitsu fan speed to write
 *
 * Edge cases:
 *  - FanMode Off gives undefined: the fan of the unit cannot be stopped on its own.
 *  - A PercentSetting of 1-20 % gives quiet when the unit supports it, otherwise low.
 *
 * @param {FanControl.FanMode} fanMode The Matter FanMode.
 * @param {number | null | undefined} percentSetting The Matter PercentSetting.
 * @param {boolean} hasQuiet Whether the unit supports the quiet speed.
 * @returns {number | undefined} The Fujitsu fan speed, or undefined when there is nothing to write.
 */
export function fromFanControl(fanMode: FanControl.FanMode, percentSetting: number | null | undefined, hasQuiet: boolean): number | undefined {
  if (fanMode === FanControl.FanMode.Off) return undefined;
  if (fanMode === FanControl.FanMode.Auto) return FujitsuFanSpeed.Auto;
  if (typeof percentSetting === 'number' && Number.isFinite(percentSetting) && percentSetting > 0) {
    if (percentSetting <= 20 && hasQuiet) return FujitsuFanSpeed.Quiet;
    if (percentSetting <= 33) return FujitsuFanSpeed.Low;
    if (percentSetting <= 66) return FujitsuFanSpeed.Medium;
    return FujitsuFanSpeed.High;
  }
  if (fanMode === FanControl.FanMode.Low) return FujitsuFanSpeed.Low;
  if (fanMode === FanControl.FanMode.Medium) return FujitsuFanSpeed.Medium;
  return FujitsuFanSpeed.High;
}

/**
 * Convert °C to the Matter temperature unit
 *
 * @param {number} celsius The temperature in °C.
 * @returns {number} The temperature in °C * 100, as an integer.
 */
export function toMatterTemperature(celsius: number): number {
  return Math.round(celsius * 100);
}

/**
 * Convert a Fujitsu target temperature to a Matter setpoint within the exposed limits
 *
 * @param {number} celsius The target in °C.
 * @returns {number} The setpoint in °C * 100, clamped to 16-30 °C.
 */
export function toMatterSetpoint(celsius: number): number {
  return Math.min(Math.max(toMatterTemperature(celsius), setpointMin * 100), setpointMax * 100);
}

/**
 * Convert a Matter setpoint to the Fujitsu `adjust_temperature` value
 *
 * Edge cases:
 *  - Rounded to 0.5 °C, the step of the units, and clamped to 16-30 °C.
 *
 * @param {number} setpoint The setpoint in °C * 100.
 * @returns {number} The value in 0.1 °C (for example 215 for 21.5 °C).
 */
export function toFujitsuSetpoint(setpoint: number): number {
  const halfDegrees = Math.round(setpoint / 50);
  return Math.min(Math.max(halfDegrees * 5, setpointMin * 10), setpointMax * 10);
}

/**
 * Choose the single Fujitsu setpoint from the two Matter setpoints
 *
 * Fujitsu units have one target temperature. Matter shows it as both the heating and the cooling setpoint.
 *
 * Edge cases:
 *  - Heat: the heating setpoint. Cool and Dry: the cooling setpoint.
 *  - Other modes: the setpoint that differs from the current target; when both differ (a range was set), their midpoint.
 *
 * @param {Thermostat.SystemMode} systemMode The Matter SystemMode.
 * @param {number} heating The occupied heating setpoint (°C * 100).
 * @param {number} cooling The occupied cooling setpoint (°C * 100).
 * @param {number | undefined} current The current target (°C * 100), undefined when unknown.
 * @returns {number | undefined} The setpoint to apply (°C * 100), or undefined when nothing changed.
 */
export function resolveSetpoint(systemMode: Thermostat.SystemMode, heating: number, cooling: number, current: number | undefined): number | undefined {
  if (systemMode === Thermostat.SystemMode.Heat || systemMode === Thermostat.SystemMode.EmergencyHeat) return heating;
  if (systemMode === Thermostat.SystemMode.Cool || systemMode === Thermostat.SystemMode.Precooling || systemMode === Thermostat.SystemMode.Dry) return cooling;
  const isHeatingChanged = heating !== current;
  const isCoolingChanged = cooling !== current;
  if (isHeatingChanged && isCoolingChanged) return Math.round((heating + cooling) / 2);
  if (isHeatingChanged) return heating;
  if (isCoolingChanged) return cooling;
  return undefined;
}

/** The Matter running state derived from the unit state. */
export interface RunningState {
  /** ThermostatRunningMode: Off, Cool or Heat. */
  runningMode: Thermostat.ThermostatRunningMode;
  /** Heating now. */
  heat: boolean;
  /** Cooling now. */
  cool: boolean;
  /** Fan running. */
  fan: boolean;
}

/**
 * Derive the running state, like the original `getCurrentState`
 *
 * Edge cases:
 *  - Without both temperatures, heat (cool) mode counts as heating (cooling).
 *  - Heating needs the room 0.5 °C below the target, cooling 0.5 °C above.
 *  - Dry counts as cooling; fan only as fan.
 *
 * @param {Thermostat.SystemMode} systemMode The SystemMode shown.
 * @param {number | undefined} current The room temperature in °C.
 * @param {number | undefined} target The target temperature in °C.
 * @returns {RunningState} The running state.
 */
export function computeRunningState(systemMode: Thermostat.SystemMode, current: number | undefined, target: number | undefined): RunningState {
  const off: RunningState = { runningMode: Thermostat.ThermostatRunningMode.Off, heat: false, cool: false, fan: false };
  const isKnown = current !== undefined && target !== undefined;
  const needsHeat = !isKnown || target - current > 0.5;
  const needsCool = !isKnown || current - target > 0.5;
  switch (systemMode) {
    case Thermostat.SystemMode.Heat:
      return { runningMode: Thermostat.ThermostatRunningMode.Heat, heat: needsHeat, cool: false, fan: true };
    case Thermostat.SystemMode.Cool:
      return { runningMode: Thermostat.ThermostatRunningMode.Cool, heat: false, cool: needsCool, fan: true };
    case Thermostat.SystemMode.Dry:
      return { runningMode: Thermostat.ThermostatRunningMode.Cool, heat: false, cool: true, fan: true };
    case Thermostat.SystemMode.FanOnly:
      return { ...off, fan: true };
    case Thermostat.SystemMode.Auto: {
      const heat = isKnown && needsHeat;
      const cool = isKnown && needsCool;
      const runningMode = heat ? Thermostat.ThermostatRunningMode.Heat : cool ? Thermostat.ThermostatRunningMode.Cool : Thermostat.ThermostatRunningMode.Off;
      return { runningMode, heat, cool, fan: true };
    }
    default:
      return off;
  }
}

/** The controllable Matter attributes, read from the endpoint. */
export interface MatterControls {
  /** Thermostat SystemMode. */
  systemMode: Thermostat.SystemMode;
  /** Thermostat OccupiedHeatingSetpoint (°C * 100). */
  occupiedHeatingSetpoint: number;
  /** Thermostat OccupiedCoolingSetpoint (°C * 100). */
  occupiedCoolingSetpoint: number;
  /** OnOff of the Room Air Conditioner; undefined for a plain thermostat. */
  onOff?: boolean;
  /** FanControl FanMode; undefined without a fan. */
  fanMode?: FanControl.FanMode;
  /** FanControl PercentSetting. */
  percentSetting?: number | null;
}

/** What the plan needs besides the two states. */
export interface PlanContext {
  /** The configured off mode. */
  offMode: OffMode;
  /** The last mode the unit was on in, used when an air conditioner is turned on with OnOff. */
  lastOnMode: number;
  /** The decoded capabilities. */
  capabilities: Capabilities;
}

/** One property write. */
export interface CloudWrite {
  /** The property name. */
  name: string;
  /** The value. */
  value: number;
}

/** The writes for a Matter change, and the requests refused. */
export interface CloudPlan {
  /** The writes, in order: mode, temperature, fan speed. */
  writes: CloudWrite[];
  /** Why parts of the request were refused. */
  rejected: string[];
}

/**
 * Resolve the Fujitsu mode wanted by the Matter attributes
 *
 * A Room Air Conditioner has both OnOff and SystemMode. When they disagree, the one that differs from the unit wins:
 * the unit being on, whichever says off turns it off; the unit being off, whichever says on turns it on
 * (in the SystemMode, or in the last mode the unit was on in when only OnOff says on).
 *
 * @param {MatterControls} controls The Matter attributes.
 * @param {boolean} isCloudOn Whether the unit is on (in Matter terms).
 * @param {PlanContext} context The off mode and last on mode.
 * @returns {number | undefined} The Fujitsu mode, or undefined when the SystemMode has no equivalent.
 */
export function resolveMode(controls: MatterControls, isCloudOn: boolean, context: PlanContext): number | undefined {
  const isSystemOn = controls.systemMode !== Thermostat.SystemMode.Off;
  if (controls.onOff === undefined || controls.onOff === isSystemOn) return fromSystemMode(controls.systemMode, context.offMode);
  if (isCloudOn) return offModeValue(context.offMode);
  return isSystemOn ? fromSystemMode(controls.systemMode, context.offMode) : context.lastOnMode;
}

/**
 * Plan the property writes that bring the unit to what the Matter attributes ask
 *
 * Edge cases:
 *  - Nothing is written for a value the unit already has; Off is not rewritten while the unit is already off.
 *  - A mode the capabilities do not list is refused (and nothing else is written with it).
 *
 * @param {MatterControls} controls The Matter attributes after a controller change.
 * @param {AcState} cloud The unit state.
 * @param {PlanContext} context The off mode, last on mode and capabilities.
 * @returns {CloudPlan} The writes and the refusals.
 */
export function planCloudWrites(controls: MatterControls, cloud: AcState, context: PlanContext): CloudPlan {
  const plan: CloudPlan = { writes: [], rejected: [] };
  const isCloudOn = !isOffMode(cloud.mode, context.offMode);
  const mode = resolveMode(controls, isCloudOn, context);
  if (mode === undefined) {
    plan.rejected.push(`system mode ${controls.systemMode} has no Fujitsu equivalent`);
    return plan;
  }
  if (!isModeSupported(mode, context.capabilities)) {
    plan.rejected.push(`mode ${mode} is not supported by the unit`);
    return plan;
  }
  const isWantedOff = isOffMode(mode, context.offMode);
  if (mode !== cloud.mode && !(isWantedOff && !isCloudOn)) plan.writes.push({ name: PropertyKey.OperationMode, value: mode });

  const current = cloud.targetTemperature === undefined ? undefined : toMatterSetpoint(cloud.targetTemperature);
  const setpoint = resolveSetpoint(controls.systemMode, controls.occupiedHeatingSetpoint, controls.occupiedCoolingSetpoint, current);
  if (setpoint !== undefined) {
    const value = toFujitsuSetpoint(setpoint);
    if (cloud.targetTemperature === undefined || value !== Math.round(cloud.targetTemperature * 10)) plan.writes.push({ name: PropertyKey.AdjustTemperature, value });
  }

  if (controls.fanMode !== undefined) {
    const speed = fromFanControl(controls.fanMode, controls.percentSetting, context.capabilities.fanSpeed.quiet);
    if (speed !== undefined && speed !== cloud.fanSpeed) plan.writes.push({ name: PropertyKey.FanSpeed, value: speed });
  }
  return plan;
}
