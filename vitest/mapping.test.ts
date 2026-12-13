/**
 * @file vitest/mapping.test.ts
 * @description Tests of the mapping between the Fujitsu properties and the Matter attributes.
 * @author Valentin Krastev
 */

import { FanControl, Thermostat } from 'matterbridge/matter/clusters';

import { parseCapabilities } from '../src/fglair/models.js';
import {
  computeRunningState,
  fromFanControl,
  fromSystemMode,
  type MatterControls,
  planCloudWrites,
  readAcState,
  resolveSetpoint,
  toFanControl,
  toFujitsuSetpoint,
  toMatterSetpoint,
  toSystemMode,
} from '../src/mapping.js';
import { allCapabilities, propertiesBody, toPropertyMap } from './fakeCloud.js';

const all = parseCapabilities(allCapabilities);
const context = { offMode: 'off' as const, lastOnMode: 6, capabilities: all };

/**
 * Build Matter controls
 *
 * @param {Partial<MatterControls>} overrides The values to change.
 * @returns {MatterControls} The controls (cool at 22 °C by default).
 */
function controls(overrides: Partial<MatterControls> = {}): MatterControls {
  return { systemMode: Thermostat.SystemMode.Cool, occupiedHeatingSetpoint: 2200, occupiedCoolingSetpoint: 2200, ...overrides };
}

describe('state to Matter', () => {
  it('should decode the temperatures like the original', () => {
    const state = readAcState(toPropertyMap(propertiesBody()));
    expect(state).toEqual({ mode: 3, targetTemperature: 22, currentTemperature: 23.5, fanSpeed: 4 });
  });

  it('should drop invalid values', () => {
    const state = readAcState(toPropertyMap(propertiesBody({ adjust_temperature: 65535, display_temperature: 65535, operation_mode: 9, fan_speed: 7 })));
    expect(state).toEqual({});
  });

  it('should map the Fujitsu modes to SystemMode with offMode off', () => {
    expect(toSystemMode(0, 'off')).toBe(Thermostat.SystemMode.Off);
    expect(toSystemMode(2, 'off')).toBe(Thermostat.SystemMode.Auto);
    expect(toSystemMode(3, 'off')).toBe(Thermostat.SystemMode.Cool);
    expect(toSystemMode(4, 'off')).toBe(Thermostat.SystemMode.Dry);
    expect(toSystemMode(5, 'off')).toBe(Thermostat.SystemMode.FanOnly);
    expect(toSystemMode(6, 'off')).toBe(Thermostat.SystemMode.Heat);
    expect(toSystemMode(1, 'off')).toBe(Thermostat.SystemMode.Auto);
    expect(toSystemMode(undefined, 'off')).toBe(Thermostat.SystemMode.Off);
  });

  it('should show fan only (dry) as Off when it is the configured off mode', () => {
    expect(toSystemMode(5, 'fan')).toBe(Thermostat.SystemMode.Off);
    expect(toSystemMode(4, 'fan')).toBe(Thermostat.SystemMode.Dry);
    expect(toSystemMode(4, 'dry')).toBe(Thermostat.SystemMode.Off);
  });

  it('should map the fan speeds to FanControl', () => {
    expect(toFanControl(4)).toEqual({ fanMode: FanControl.FanMode.Auto, percentSetting: null, percentCurrent: 50 });
    expect(toFanControl(4, true)).toEqual({ fanMode: FanControl.FanMode.Medium, percentSetting: 66, percentCurrent: 66 });
    expect(toFanControl(3, true)?.percentSetting).toBe(100);
    expect(toFanControl(0)?.percentSetting).toBe(10);
    expect(toFanControl(1)).toMatchObject({ fanMode: FanControl.FanMode.Low, percentSetting: 33 });
    expect(toFanControl(2)).toMatchObject({ fanMode: FanControl.FanMode.Medium, percentSetting: 66 });
    expect(toFanControl(3)).toMatchObject({ fanMode: FanControl.FanMode.High, percentSetting: 100 });
    expect(toFanControl()).toBeUndefined();
  });

  it('should clamp the setpoint to the exposed limits', () => {
    expect(toMatterSetpoint(22.5)).toBe(2250);
    expect(toMatterSetpoint(10)).toBe(1600);
    expect(toMatterSetpoint(32)).toBe(3000);
  });

  it('should derive the running state like the original', () => {
    expect(computeRunningState(Thermostat.SystemMode.Heat, 20, 22)).toEqual({ runningMode: Thermostat.ThermostatRunningMode.Heat, heat: true, cool: false, fan: true });
    expect(computeRunningState(Thermostat.SystemMode.Heat, 22, 22).heat).toBe(false);
    expect(computeRunningState(Thermostat.SystemMode.Cool, 25, 22).cool).toBe(true);
    expect(computeRunningState(Thermostat.SystemMode.Auto, 25, 22).runningMode).toBe(Thermostat.ThermostatRunningMode.Cool);
    expect(computeRunningState(Thermostat.SystemMode.Auto, 22, 22).runningMode).toBe(Thermostat.ThermostatRunningMode.Off);
    expect(computeRunningState(Thermostat.SystemMode.Dry, 22, 22).cool).toBe(true);
    expect(computeRunningState(Thermostat.SystemMode.FanOnly, 22, 22)).toEqual({ runningMode: Thermostat.ThermostatRunningMode.Off, heat: false, cool: false, fan: true });
    expect(computeRunningState(Thermostat.SystemMode.Off, 22, 22).fan).toBe(false);
  });
});

describe('Matter to commands', () => {
  it('should map SystemMode to the Fujitsu modes, with Off as the configured off mode', () => {
    expect(fromSystemMode(Thermostat.SystemMode.Off, 'off')).toBe(0);
    expect(fromSystemMode(Thermostat.SystemMode.Off, 'fan')).toBe(5);
    expect(fromSystemMode(Thermostat.SystemMode.Off, 'dry')).toBe(4);
    expect(fromSystemMode(Thermostat.SystemMode.Heat, 'off')).toBe(6);
    expect(fromSystemMode(Thermostat.SystemMode.Cool, 'off')).toBe(3);
    expect(fromSystemMode(Thermostat.SystemMode.Auto, 'off')).toBe(2);
    expect(fromSystemMode(Thermostat.SystemMode.Dry, 'off')).toBe(4);
    expect(fromSystemMode(Thermostat.SystemMode.FanOnly, 'off')).toBe(5);
    expect(fromSystemMode(Thermostat.SystemMode.Sleep, 'off')).toBeUndefined();
  });

  it('should round setpoints to 0.5 °C in 0.1 °C units', () => {
    expect(toFujitsuSetpoint(2150)).toBe(215);
    expect(toFujitsuSetpoint(2120)).toBe(210);
    expect(toFujitsuSetpoint(2130)).toBe(215);
    expect(toFujitsuSetpoint(1000)).toBe(160);
    expect(toFujitsuSetpoint(4000)).toBe(300);
  });

  it('should pick the setpoint of the mode, or the changed one, or the midpoint of a range', () => {
    expect(resolveSetpoint(Thermostat.SystemMode.Heat, 2300, 2200, 2200)).toBe(2300);
    expect(resolveSetpoint(Thermostat.SystemMode.Cool, 2300, 2100, 2200)).toBe(2100);
    expect(resolveSetpoint(Thermostat.SystemMode.Auto, 2200, 2400, 2200)).toBe(2400);
    expect(resolveSetpoint(Thermostat.SystemMode.Auto, 2000, 2200, 2200)).toBe(2000);
    expect(resolveSetpoint(Thermostat.SystemMode.Auto, 2000, 2400, 2200)).toBe(2200);
    expect(resolveSetpoint(Thermostat.SystemMode.Auto, 2200, 2200, 2200)).toBeUndefined();
  });

  it('should map FanControl to the Fujitsu fan speeds', () => {
    expect(fromFanControl(FanControl.FanMode.Auto, null, true)).toBe(4);
    expect(fromFanControl(FanControl.FanMode.Off, 0, true)).toBeUndefined();
    expect(fromFanControl(FanControl.FanMode.Low, 10, true)).toBe(0);
    expect(fromFanControl(FanControl.FanMode.Low, 10, false)).toBe(1);
    expect(fromFanControl(FanControl.FanMode.Low, 33, true)).toBe(1);
    expect(fromFanControl(FanControl.FanMode.Medium, 50, true)).toBe(2);
    expect(fromFanControl(FanControl.FanMode.High, 90, true)).toBe(3);
    expect(fromFanControl(FanControl.FanMode.Medium, null, true)).toBe(2);
    expect(fromFanControl(FanControl.FanMode.High, null, true)).toBe(3);
  });

  it('should plan a mode and a temperature write for a thermostat', () => {
    const cloud = { mode: 3, targetTemperature: 22, currentTemperature: 23, fanSpeed: 4 };
    const plan = planCloudWrites(controls({ systemMode: Thermostat.SystemMode.Heat, occupiedHeatingSetpoint: 2350 }), cloud, context);
    expect(plan).toEqual({
      writes: [
        { name: 'operation_mode', value: 6 },
        { name: 'adjust_temperature', value: 235 },
      ],
      rejected: [],
    });
  });

  it('should write nothing when Matter matches the unit', () => {
    expect(planCloudWrites(controls(), { mode: 3, targetTemperature: 22 }, context).writes).toEqual([]);
  });

  it('should send the configured off mode, but not again while the unit is off', () => {
    const fanOff = { ...context, offMode: 'fan' as const };
    expect(planCloudWrites(controls({ systemMode: Thermostat.SystemMode.Off }), { mode: 3, targetTemperature: 22 }, fanOff).writes).toEqual([{ name: 'operation_mode', value: 5 }]);
    expect(planCloudWrites(controls({ systemMode: Thermostat.SystemMode.Off }), { mode: 0, targetTemperature: 22 }, fanOff).writes).toEqual([]);
  });

  it('should resolve OnOff against SystemMode for an air conditioner', () => {
    const cloudOn = { mode: 3, targetTemperature: 22 };
    const cloudOff = { mode: 0, targetTemperature: 22 };
    // OnOff turned off while cooling
    expect(planCloudWrites(controls({ onOff: false }), cloudOn, context).writes).toEqual([{ name: 'operation_mode', value: 0 }]);
    // SystemMode set to Off while OnOff still on
    expect(planCloudWrites(controls({ systemMode: Thermostat.SystemMode.Off, onOff: true }), cloudOn, context).writes).toEqual([{ name: 'operation_mode', value: 0 }]);
    // OnOff turned on while SystemMode is Off: back to the last on mode (heat)
    expect(planCloudWrites(controls({ systemMode: Thermostat.SystemMode.Off, onOff: true }), cloudOff, context).writes).toEqual([{ name: 'operation_mode', value: 6 }]);
    // SystemMode set to Cool while OnOff is off: on in cool
    expect(planCloudWrites(controls({ onOff: false }), cloudOff, context).writes).toEqual([{ name: 'operation_mode', value: 3 }]);
  });

  it('should plan a fan speed write', () => {
    const plan = planCloudWrites(controls({ onOff: true, fanMode: FanControl.FanMode.High, percentSetting: 100 }), { mode: 3, targetTemperature: 22, fanSpeed: 4 }, context);
    expect(plan.writes).toEqual([{ name: 'fan_speed', value: 3 }]);
  });

  it('should refuse a mode the unit does not support and a SystemMode without equivalent', () => {
    const coolOnly = { ...context, capabilities: parseCapabilities(1) };
    const refused = planCloudWrites(controls({ systemMode: Thermostat.SystemMode.Heat, occupiedHeatingSetpoint: 2500 }), { mode: 3, targetTemperature: 22 }, coolOnly);
    expect(refused.writes).toEqual([]);
    expect(refused.rejected[0]).toContain('not supported');
    expect(planCloudWrites(controls({ systemMode: Thermostat.SystemMode.Sleep }), { mode: 3 }, context).rejected[0]).toContain('no Fujitsu equivalent');
  });
});
