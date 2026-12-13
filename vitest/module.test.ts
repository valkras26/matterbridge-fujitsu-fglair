/**
 * @file vitest/module.test.ts
 * @description Tests of the platform: discovery, cloud state pushed into Matter, Matter changes written to the cloud or the LAN.
 * @author Valentin Krastev
 */

/**
 * WARNING!!!
 * The tests in this unit are supposed to run sequentially because they depend on the Matterbridge/Matter state.
 */

import type { MatterbridgeEndpoint, PlatformMatterbridge } from 'matterbridge';
import { LogLevel } from 'matterbridge/logger';
import type { ActionContext } from 'matterbridge/matter';
import { FanControl, OnOff, Thermostat } from 'matterbridge/matter/clusters';
import {
  addMatterbridge,
  createServerNode,
  createTestEnvironment,
  destroyTestEnvironment,
  flushServerNode,
  getMatterbridge,
  log,
  loggerLogSpy,
  setDebug,
  setupTest,
} from 'matterbridge/test-utils/vitest';

import type { AylaDevice, AylaProperty, PropertyMap } from '../src/fglair/models.js';
import type { FujitsuAc } from '../src/fujitsuAc.js';
import initializePlugin, { type CloudClient, FGLairPlatform, type FGLairPlatformConfig, type LocalSession } from '../src/module.js';
import { livingRoom, propertiesBody, toPropertyMap } from './fakeCloud.js';

const NAME = 'FGLairPlugin';
const MATTER_PORT = 6000;
const online = { fabric: 1 } as unknown as ActionContext;

const baseConfig: FGLairPlatformConfig = {
  name: 'matterbridge-fujitsu-fglair',
  type: 'DynamicPlatform',
  version: '0.1.0',
  username: 'user@example.com',
  password: 'placeholder',
  region: 'eu',
  offMode: 'off',
  deviceType: 'thermostat',
  powerfulModeSwitch: true,
  economyModeSwitch: true,
  energySavingFanSwitch: false,
  localMode: false,
  localIP: '',
  localPort: 0,
  pollInterval: 30,
  whiteList: [],
  blackList: [],
  debug: false,
  unregisterOnShutdown: false,
};

/** A fake cloud: the device list and one property list per device, and the recorded writes. */
interface FakeCloud extends CloudClient {
  /** The property bodies by dsn. */
  bodies: Map<string, { property: AylaProperty }[]>;
  /** The writes: property name and value. */
  writes: [string, string | number | boolean][];
}

/**
 * Create a fake cloud client
 *
 * @param {AylaDevice[]} devices The devices.
 * @returns {FakeCloud} The client.
 */
function createCloud(devices: AylaDevice[]): FakeCloud {
  const bodies = new Map(devices.map((device) => [device.dsn, propertiesBody()]));
  const writes: [string, string | number | boolean][] = [];
  return {
    bodies,
    writes,
    signIn: vi.fn(async () => await Promise.resolve()),
    getDevices: vi.fn(async () => await Promise.resolve(devices)),
    getProperties: vi.fn(async (dsn: string): Promise<PropertyMap> => await Promise.resolve(toPropertyMap(bodies.get(dsn) ?? []))),
    setProperty: vi.fn(async (property: AylaProperty, value: string | number | boolean) => {
      writes.push([property.name, value]);
      await Promise.resolve();
    }),
    getDevice: vi.fn(),
    getLanIP: vi.fn(),
    reset: vi.fn(),
  };
}

/**
 * Write an attribute the way a controller does: the value lands, then the change is announced with a fabric
 *
 * @param {MatterbridgeEndpoint} endpoint The endpoint.
 * @param {string} cluster The cluster name.
 * @param {string} attribute The attribute name.
 * @param {unknown} value The value to write.
 * @returns {Promise<void>} Resolves when the change is announced.
 */
async function writeAsController(endpoint: MatterbridgeEndpoint, cluster: string, attribute: string, value: unknown): Promise<void> {
  const previous: unknown = endpoint.getAttribute(cluster, attribute);
  await endpoint.setAttribute(cluster, attribute, value as never);
  const events = endpoint.eventsOf(cluster.charAt(0).toLowerCase() + cluster.slice(1)) as Record<string, { emit: (...parameters: unknown[]) => void } | undefined>;
  events[`${attribute}$Changed`]?.emit(value, previous, online);
}

/**
 * Set the value of a property in a fake property body
 *
 * @param {{ property: AylaProperty }[]} body The body.
 * @param {string} name The property name.
 * @param {number} value The value.
 * @returns {void}
 */
function setValue(body: { property: AylaProperty }[], name: string, value: number): void {
  const entry = body.find((item) => item.property.name === name);
  if (entry) entry.property.value = value;
}

await setupTest(NAME, false);

describe('Matterbridge Fujitsu FGLair platform', () => {
  let matterbridge: PlatformMatterbridge;
  let platform: FGLairPlatform;
  let cloud: FakeCloud;
  let ac: FujitsuAc;

  beforeAll(async () => {
    await createTestEnvironment();
    await createServerNode(MATTER_PORT);
    matterbridge = getMatterbridge('bridge');
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await setDebug(false);
  });

  afterAll(async () => {
    await flushServerNode();
    await destroyTestEnvironment();
    vi.restoreAllMocks();
  });

  it('should throw an error if matterbridge is not the required version', () => {
    expect(() => new FGLairPlatform({ ...matterbridge, matterbridgeVersion: '2.0.0' }, log, baseConfig)).toThrow(
      'This plugin requires Matterbridge version >= "3.11.7". Please update Matterbridge from 2.0.0 to the latest version in the frontend.',
    );
  });

  it('should create the platform with the default factory', () => {
    const instance = initializePlugin(matterbridge, log, baseConfig);
    expect(instance).toBeInstanceOf(FGLairPlatform);
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.INFO, 'Initializing platform matterbridge-fujitsu-fglair...');
  });

  it('should refuse to start without credentials', async () => {
    const instance = new FGLairPlatform(matterbridge, log, { ...baseConfig, password: '' }, { createClient: (): CloudClient => createCloud([]) });
    addMatterbridge(instance);
    await instance.onStart('Vitest');
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.ERROR, 'Set the FGLair username and password in the plugin configuration');
  });

  it('should retry the discovery when the cloud fails', async () => {
    const failing = createCloud([]);
    vi.mocked(failing.signIn).mockRejectedValueOnce(new Error('HTTP 401'));
    const instance = new FGLairPlatform(matterbridge, log, baseConfig, { createClient: (): CloudClient => failing, retryDelayMs: 20 });
    addMatterbridge(instance);
    await instance.onStart('Vitest');
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.ERROR, 'FGLair discovery failed: HTTP 401. Retrying in 5 minutes.');
    await vi.waitFor(() => expect(failing.signIn).toHaveBeenCalledTimes(2));
    await instance.onShutdown('Vitest');
  });

  it('should register one thermostat and the powerful and economy switches with the cloud state', async () => {
    cloud = createCloud([livingRoom]);
    platform = new FGLairPlatform(matterbridge, log, baseConfig, {
      createClient: (region, username, password): CloudClient => {
        expect(region.hostname).toBe('ads-field-eu.aylanetworks.com');
        expect([username, password]).toEqual(['user@example.com', 'placeholder']);
        return cloud;
      },
    });
    addMatterbridge(platform);
    await platform.onStart('Vitest');
    await platform.onStart();
    expect(cloud.getDevices).toHaveBeenCalledTimes(2);
    expect(platform.getDevices()).toHaveLength(3);
    expect(platform.airConditioners).toHaveLength(1);
    ac = platform.airConditioners[0];
    expect(ac.name).toBe('Living Room');
    expect(ac.switches.map((entry) => entry.kind)).toEqual(['powerful', 'economy']);
    // On/Off Plug-in Unit: a switch the controllers can toggle (an On/Off Light Switch is a remote, which Apple Home hides)
    expect(ac.switches.map((entry) => entry.endpoint.deviceType)).toEqual([0x010a, 0x010a]);

    const thermostat = ac.endpoint;
    expect(thermostat.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Cool);
    expect(thermostat.getAttribute(Thermostat, 'localTemperature')).toBe(2350);
    expect(thermostat.getAttribute(Thermostat, 'occupiedCoolingSetpoint')).toBe(2200);
    expect(thermostat.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2200);
    expect(thermostat.getAttribute(Thermostat, 'thermostatRunningState')).toMatchObject({ cool: true, heat: false, fan: true });
    expect(thermostat.hasClusterServer(FanControl)).toBe(false);
    expect(ac.switches[0].endpoint.getAttribute(OnOff, 'onOff')).toBe(false);
  });

  it('should write a mode and a setpoint change of a controller to the cloud', async () => {
    await writeAsController(ac.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Heat);
    await writeAsController(ac.endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2350);
    await ac.commit();
    expect(cloud.writes).toEqual([
      ['operation_mode', 6],
      ['adjust_temperature', 235],
    ]);
    expect(ac.endpoint.getAttribute(Thermostat, 'occupiedCoolingSetpoint')).toBe(2350);
    expect(ac.endpoint.getAttribute(Thermostat, 'thermostatRunningMode')).toBe(Thermostat.ThermostatRunningMode.Heat);
  });

  it('should ignore the changes the plugin makes itself', async () => {
    cloud.writes.length = 0;
    await ac.endpoint.updateAttribute(Thermostat, 'systemMode', Thermostat.SystemMode.Cool);
    // Longer than the commit delay: no commit is scheduled for a change without a fabric
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(cloud.writes).toEqual([]);
    await ac.pushState();
    expect(ac.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Heat);
  });

  it('should keep a fresh write over a stale poll and take the other polled values', async () => {
    const body = cloud.bodies.get(livingRoom.dsn) ?? [];
    setValue(body, 'display_temperature', 7100);
    await platform.poll();
    expect(ac.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Heat);
    expect(ac.endpoint.getAttribute(Thermostat, 'occupiedHeatingSetpoint')).toBe(2350);
    expect(ac.endpoint.getAttribute(Thermostat, 'localTemperature')).toBe(2100);

    setValue(body, 'operation_mode', 6);
    setValue(body, 'adjust_temperature', 235);
    await platform.poll();
    setValue(body, 'operation_mode', 4);
    await platform.poll();
    expect(ac.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Dry);
  });

  it('should log a failed poll and a failed write', async () => {
    vi.mocked(cloud.getProperties).mockRejectedValueOnce(new Error('HTTP 503'));
    await platform.poll();
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.WARN, 'Could not read "Living Room" from FGLair: HTTP 503');
    vi.mocked(cloud.setProperty).mockRejectedValueOnce(new Error('HTTP 500'));
    await writeAsController(ac.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Cool);
    await ac.commit();
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.ERROR, '"Living Room": HTTP 500');
  });

  it('should send Off as the configured off mode', async () => {
    cloud.writes.length = 0;
    await writeAsController(ac.endpoint, 'Thermostat', 'systemMode', Thermostat.SystemMode.Off);
    await ac.commit();
    expect(cloud.writes).toEqual([['operation_mode', 0]]);
    expect(ac.endpoint.getAttribute(Thermostat, 'thermostatRunningState')).toMatchObject({ heat: false, cool: false, fan: false });
  });

  it('should write the powerful switch to the cloud', async () => {
    cloud.writes.length = 0;
    const powerful = ac.switches[0].endpoint;
    await writeAsController(powerful, 'OnOff', 'onOff', true);
    await vi.waitFor(() => expect(cloud.writes).toEqual([['powerful_mode', 1]]));
    expect(powerful.getAttribute(OnOff, 'onOff')).toBe(true);
  });

  it('should configure and shut down', async () => {
    await platform.onConfigure();
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.INFO, 'Configuring platform matterbridge-fujitsu-fglair...');
    await platform.onChangeLoggerLevel(LogLevel.DEBUG);
    await platform.onShutdown('Vitest');
    expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.INFO, 'Shutting down platform matterbridge-fujitsu-fglair with reason: Vitest...');
  });

  describe('as a Room Air Conditioner with local mode', () => {
    const kitchen: AylaDevice = { ...livingRoom, dsn: 'AC000W000000002', lan_ip: '192.168.88.42' };
    let isLocalActive = false;
    let isLocalAccepted = true;
    const session: LocalSession & { update: ReturnType<typeof vi.fn> } = {
      start: vi.fn(async () => await Promise.resolve(true)),
      stop: vi.fn(async () => await Promise.resolve()),
      isActive: () => isLocalActive,
      update: vi.fn(async () => await Promise.resolve(isLocalAccepted)),
    };
    let unit: FujitsuAc;

    it('should register an air conditioner with OnOff and FanControl and start the LAN session', async () => {
      cloud = createCloud([kitchen]);
      cloud.bodies.set(kitchen.dsn, propertiesBody({ device_name: 'Kitchen' }));
      platform = new FGLairPlatform(
        matterbridge,
        log,
        { ...baseConfig, deviceType: 'airConditioner', localMode: true, powerfulModeSwitch: false, economyModeSwitch: false },
        {
          createClient: (): CloudClient => cloud,
          createLocalLink: (options): LocalSession => {
            expect(options.device.lan_ip).toBe('192.168.88.42');
            expect(options.localIP).toBeUndefined();
            expect(options.localPort).toBe(0);
            return session;
          },
        },
      );
      addMatterbridge(platform);
      await platform.onStart('Vitest');
      unit = platform.airConditioners[0];
      expect(session.start).toHaveBeenCalled();
      expect(unit.endpoint.getAttribute(OnOff, 'onOff')).toBe(true);
      expect(unit.endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Auto);
      expect(unit.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Cool);
    });

    it('should write through the cloud while the LAN session is not active', async () => {
      await writeAsController(unit.endpoint, 'FanControl', 'fanMode', FanControl.FanMode.High);
      await unit.commit();
      expect(cloud.writes).toEqual([['fan_speed', 3]]);
      expect(session.update).not.toHaveBeenCalled();
    });

    it('should write over the LAN and skip the cloud poll while the session is active', async () => {
      isLocalActive = true;
      cloud.writes.length = 0;
      await writeAsController(unit.endpoint, 'OnOff', 'onOff', false);
      await unit.commit();
      expect(session.update).toHaveBeenCalledWith('operation_mode', 0);
      expect(cloud.writes).toEqual([]);
      expect(unit.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Off);
      await platform.poll();
      expect(cloud.getProperties).not.toHaveBeenCalled();
    });

    it('should push the values the unit posts over the LAN into Matter', async () => {
      await unit.applyLocalValue('operation_mode', 6);
      await unit.applyLocalValue('display_temperature', 6900);
      await unit.applyLocalValue('fan_speed', 1);
      expect(unit.endpoint.getAttribute(Thermostat, 'systemMode')).toBe(Thermostat.SystemMode.Heat);
      expect(unit.endpoint.getAttribute(OnOff, 'onOff')).toBe(true);
      expect(unit.endpoint.getAttribute(Thermostat, 'localTemperature')).toBe(1900);
      expect(unit.endpoint.getAttribute(FanControl, 'percentSetting')).toBe(33);
      expect(unit.endpoint.getAttribute(FanControl, 'fanMode')).toBe(FanControl.FanMode.Low);
    });

    it('should fall back to the cloud when the unit does not take the LAN update', async () => {
      isLocalAccepted = false;
      cloud.writes.length = 0;
      await writeAsController(unit.endpoint, 'Thermostat', 'occupiedHeatingSetpoint', 2400);
      await unit.commit();
      expect(session.update).toHaveBeenCalledWith('adjust_temperature', 240);
      expect(cloud.writes).toEqual([['adjust_temperature', 240]]);
      expect(loggerLogSpy).toHaveBeenCalledWith(LogLevel.WARN, '"Kitchen": the unit did not take the LAN update, using the cloud');
    });

    it('should poll the cloud again once the LAN session is lost, and stop the session on shutdown', async () => {
      isLocalActive = false;
      await platform.poll();
      expect(cloud.getProperties).toHaveBeenCalledWith(kitchen.dsn);
      await platform.onShutdown('Vitest');
      expect(session.stop).toHaveBeenCalled();
    });
  });
});
