/**
 * @file src/fglair/models.ts
 * @description FGLair (Ayla Networks) cloud data shapes, regions and Fujitsu property encodings.
 * @author Valentin Krastev
 * @created 2026-12-12
 * @version 0.1.0
 * @license Apache-2.0
 *
 * Copyright 2026 Valentin Krastev.
 *
 * Portions ported from homebridge-fujitsu-hvac 1.4.3 (src/api/models.ts),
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

/** The FGLair regions the original plugin supports. Anything else falls back to the US cloud, like the original. */
export type RegionName = 'eu' | 'us' | 'cn';

/** The application credentials and hosts of one FGLair (Ayla Networks) cloud region. */
export interface FGLairRegion {
  /** Ayla application id of the FGLair app. */
  readonly appId: string;
  /** Ayla application secret of the FGLair app. */
  readonly appSecret: string;
  /** Host of the Ayla user service (sign in, refresh token). */
  readonly authHostname: string;
  /** Host of the Ayla device service (devices, properties, datapoints). */
  readonly hostname: string;
}

/** The region table, copied verbatim from homebridge-fujitsu-hvac 1.4.3 `Region.getRegion`. */
export const regions: Readonly<Record<RegionName, FGLairRegion>> = {
  eu: {
    appId: 'FGLair-eu-id',
    appSecret: 'FGLair-eu-gpFbVBRoiJ8E3QWJ-QRULLL3j3U',
    authHostname: 'user-field-eu.aylanetworks.com',
    hostname: 'ads-field-eu.aylanetworks.com',
  },
  cn: {
    appId: 'FGLairField-cn-id',
    appSecret: 'FGLairField-cn-zezg7Y60YpAvy3HPwxvWLnd4Oh4',
    authHostname: 'user-field.ayla.com.cn',
    hostname: 'ads-field.ayla.com.cn',
  },
  us: {
    appId: 'CJIOSP-id',
    appSecret: 'CJIOSP-Vb8MQL_lFiYQ7DKjN0eCFXznKZE',
    authHostname: 'user-field.aylanetworks.com',
    hostname: 'ads-field.aylanetworks.com',
  },
};

/**
 * Get the cloud region for a configured region name
 *
 * Edge cases:
 *  - Unknown or missing names give the US region, as in the original plugin.
 *
 * @param {string} [name] The configured region name (`eu`, `us`, `cn`).
 * @returns {FGLairRegion} The region.
 */
export function getRegion(name?: string): FGLairRegion {
  if (name === 'eu' || name === 'cn') return regions[name];
  return regions.us;
}

/** The token the Ayla user service returns for sign in and refresh. */
export interface AylaToken {
  /** The bearer token, sent as `Authorization: auth_token <token>`. */
  access_token: string;
  /** The token used to get a new access token. */
  refresh_token: string;
  /** Lifetime of the access token in seconds. */
  expires_in: number;
  /** Ayla role of the user. */
  role?: string;
  /** Ayla role tags of the user. */
  role_tags?: unknown[];
}

/** A device as listed by `GET /apiv1/devices.json` (inside `{ device: ... }`). Only the fields the plugin reads. */
export interface AylaDevice {
  /** Device serial number, the key of every other device call. */
  dsn: string;
  /** Product name set in the FGLair app. */
  product_name?: string;
  /** Ayla model. */
  model?: string;
  /** OEM model (for example `AP-WB...` for wall-box adapters without a room sensor). */
  oem_model?: string;
  /** Firmware version of the Wi-Fi module. */
  sw_version?: string;
  /** MAC address of the Wi-Fi module. */
  mac?: string;
  /** LAN address of the Wi-Fi module. */
  lan_ip?: string;
  /** `Online` or `Offline`. */
  connection_status?: string;
}

/** A device property as listed by `GET /apiv1/dsns/{dsn}/properties.json` (inside `{ property: ... }`). */
export interface AylaProperty {
  /** Property name, for example `adjust_temperature`. */
  name: string;
  /** Display name. The original plugin indexes the properties by this field. */
  display_name?: string;
  /** Numeric property key, used to write a datapoint. */
  key: number;
  /** Ayla base type: `integer`, `string`, `boolean`, ... */
  base_type?: string;
  /** Whether the cloud refuses writes. */
  read_only?: boolean;
  /** `input` (to device) or `output` (from device). */
  direction?: string;
  /** The last value. */
  value: string | number | boolean | null;
  /** When the value was last updated. */
  data_updated_at?: string;
}

/** Device properties indexed by property name (and by display name when it differs). */
export type PropertyMap = Record<string, AylaProperty>;

/** The Fujitsu property names the plugin reads or writes. */
export const PropertyKey = {
  /** Target temperature, in 0.1 °C (`220` = 22.0 °C). Ported. */
  AdjustTemperature: 'adjust_temperature',
  /** Room temperature, encoded as `°C * 100 + 5000`. Ported. */
  DisplayTemperature: 'display_temperature',
  /** Fan speed, see {@link FujitsuFanSpeed}. Ported. */
  FanSpeed: 'fan_speed',
  /** Operation mode, see {@link FujitsuMode}. Ported. */
  OperationMode: 'operation_mode',
  /** Horizontal swing, 0/1. Ported, not mapped to Matter. */
  HorizontalSwing: 'af_horizontal_swing',
  /** Vertical swing, 0/1. Ported, not mapped to Matter. */
  VerticalSwing: 'af_vertical_swing',
  /** Operation status bit field. Ported, debug only. */
  OpStatus: 'op_status',
  /** Capability bit field, see {@link parseCapabilities}. Ported. */
  DeviceCapabilities: 'device_capabilities',
  /** Name of the unit as set in the FGLair app. Ported. */
  DeviceName: 'device_name',
  /** Economy mode, 0/1. Not used by the original (its switch is local only): name taken from other FGLair clients. */
  EconomyMode: 'economy_mode',
  /** Powerful mode, 0/1. Not used by the original (its switch is local only): name taken from other FGLair clients. */
  PowerfulMode: 'powerful_mode',
} as const;

/** The Fujitsu `operation_mode` values (from the original plugin; `On` = 1 is defensive, the original never reads it). */
export const FujitsuMode = {
  Off: 0,
  On: 1,
  Auto: 2,
  Cool: 3,
  Dry: 4,
  FanOnly: 5,
  Heat: 6,
} as const;

/** The Fujitsu `fan_speed` values (from the original plugin). */
export const FujitsuFanSpeed = {
  Quiet: 0,
  Low: 1,
  Medium: 2,
  High: 3,
  Auto: 4,
} as const;

/** The device capabilities decoded from `device_capabilities`. */
export interface Capabilities {
  /** Supported operation modes. */
  modes: { cool: boolean; dry: boolean; fan: boolean; heat: boolean; auto: boolean };
  /** Supported fan speeds. */
  fanSpeed: { auto: boolean; high: boolean; medium: boolean; low: boolean; quiet: boolean };
  /** Supported swing directions. */
  swing: { vertical: boolean; horizontal: boolean };
  /** Economy mode supported. */
  economyMode: boolean;
  /** Minimum heat (10 °C) mode supported. */
  minimumHeat: boolean;
  /** Energy saving fan supported. */
  energySavingFan: boolean;
  /** Powerful mode supported. */
  powerfulMode: boolean;
  /** Outdoor unit low noise supported. */
  outdoorLowNoise: boolean;
  /** Coil dry supported. */
  coilDry: boolean;
  /** False when the device reported no capability value (then everything is treated as supported). */
  isKnown: boolean;
}

/**
 * Decode the `device_capabilities` bit field
 *
 * Bit layout ported from homebridge-fujitsu-hvac 1.4.3 `Capabilities`.
 *
 * Edge cases:
 *  - A missing, zero or non-finite value gives every capability as supported and `isKnown` false.
 *
 * @param {number} [value] The raw `device_capabilities` value.
 * @returns {Capabilities} The decoded capabilities.
 */
export function parseCapabilities(value?: number): Capabilities {
  const isKnown = value !== undefined && Number.isFinite(value) && value > 0;
  const bits = isKnown ? value : 0;
  const has = (bit: number): boolean => !isKnown || Math.floor(bits / 2 ** bit) % 2 === 1;
  return {
    modes: { cool: has(0), dry: has(1), fan: has(2), heat: has(3), auto: has(4) },
    fanSpeed: { auto: has(5), high: has(6), medium: has(7), low: has(8), quiet: has(9) },
    swing: { vertical: has(10), horizontal: has(11) },
    economyMode: has(12),
    minimumHeat: has(13),
    energySavingFan: has(14),
    powerfulMode: has(16),
    outdoorLowNoise: has(17),
    coilDry: has(18),
    isKnown,
  };
}

/**
 * Tell whether a value is a non-null object
 *
 * @param {unknown} value The value.
 * @returns {boolean} True for an object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Tell whether a value is a device with a serial number
 *
 * @param {unknown} value The value.
 * @returns {boolean} True for a device.
 */
export function isAylaDevice(value: unknown): value is AylaDevice {
  return isRecord(value) && typeof value.dsn === 'string' && value.dsn !== '';
}

/**
 * Tell whether a value is a property with a name and a numeric key
 *
 * @param {unknown} value The value.
 * @returns {boolean} True for a property.
 */
export function isAylaProperty(value: unknown): value is AylaProperty {
  return isRecord(value) && typeof value.name === 'string' && typeof value.key === 'number';
}

/**
 * Tell whether a value is a token answer
 *
 * @param {unknown} value The value.
 * @returns {boolean} True when it has an access token.
 */
export function isAylaToken(value: unknown): value is AylaToken {
  return isRecord(value) && typeof value.access_token === 'string' && value.access_token !== '';
}

/**
 * Find a property by name, falling back to the display name the original plugin indexes by
 *
 * @param {PropertyMap} properties The device properties.
 * @param {string} name The property name.
 * @returns {AylaProperty | undefined} The property, or undefined when the device has none by that name.
 */
export function findProperty(properties: PropertyMap, name: string): AylaProperty | undefined {
  if (Object.hasOwn(properties, name)) return properties[name];
  return Object.values(properties).find((property) => property.display_name === name);
}

/**
 * Read a property value as a finite number
 *
 * Edge cases:
 *  - Booleans give 1/0; numeric strings are parsed; anything else gives undefined.
 *
 * @param {PropertyMap} properties The device properties.
 * @param {string} name The property name.
 * @returns {number | undefined} The value, or undefined when missing or not numeric.
 */
export function getNumber(properties: PropertyMap, name: string): number | undefined {
  const value = findProperty(properties, name)?.value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * Read a property value as a string
 *
 * @param {PropertyMap} properties The device properties.
 * @param {string} name The property name.
 * @returns {string | undefined} The trimmed value, or undefined when missing or empty.
 */
export function getString(properties: PropertyMap, name: string): string | undefined {
  const value = findProperty(properties, name)?.value;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}
