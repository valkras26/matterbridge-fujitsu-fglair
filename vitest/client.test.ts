/**
 * @file vitest/client.test.ts
 * @description Tests of the FGLair cloud client with the HTTP layer mocked.
 * @author Valentin Krastev
 */

import { FGLairClient, FGLairError } from '../src/fglair/client.js';
import { findProperty, getNumber, getRegion, getString, parseCapabilities, regions } from '../src/fglair/models.js';
import { allCapabilities, createFakeFetch, lanIP, livingRoom, propertiesBody, signInToken } from './fakeCloud.js';

const eu = getRegion('eu');

describe('FGLair regions', () => {
  it('should keep the app ids, secrets and hosts of the original', () => {
    expect(eu).toEqual({
      appId: 'FGLair-eu-id',
      appSecret: 'FGLair-eu-gpFbVBRoiJ8E3QWJ-QRULLL3j3U',
      authHostname: 'user-field-eu.aylanetworks.com',
      hostname: 'ads-field-eu.aylanetworks.com',
    });
    expect(getRegion('cn')).toBe(regions.cn);
    expect(getRegion('us')).toBe(regions.us);
  });

  it('should fall back to the US cloud when the region is unknown', () => {
    expect(getRegion()).toBe(regions.us);
    expect(getRegion('jp')).toBe(regions.us);
  });
});

describe('FGLairClient', () => {
  it('should sign in with the credentials and the region app id and secret', async () => {
    const { fetch, requests } = createFakeFetch(() => ({ status: 200, body: signInToken }));
    const client = new FGLairClient(eu, 'user@example.com', 'secret', { fetch });
    await client.signIn();
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://user-field-eu.aylanetworks.com/users/sign_in.json');
    expect(requests[0].request.method).toBe('POST');
    expect(requests[0].request.headers['Content-Type']).toBe('application/json');
    expect(requests[0].json).toEqual({
      user: { email: 'user@example.com', password: 'secret', application: { app_id: 'FGLair-eu-id', app_secret: 'FGLair-eu-gpFbVBRoiJ8E3QWJ-QRULLL3j3U' } },
    });
  });

  it('should throw without leaking the password when the sign in is refused', async () => {
    const { fetch } = createFakeFetch(() => ({ status: 401, body: { error: 'Invalid email or password' } }));
    const client = new FGLairClient(eu, 'user@example.com', 'secret', { fetch });
    const error = await client.signIn().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FGLairError);
    expect((error as FGLairError).status).toBe(401);
    expect((error as FGLairError).message).toContain('Invalid email or password');
    expect((error as FGLairError).message).not.toContain('secret');
  });

  it('should reject an answer without an access token', async () => {
    const { fetch } = createFakeFetch(() => ({ status: 200, body: { foo: 1 } }));
    await expect(new FGLairClient(eu, 'u', 'p', { fetch }).signIn()).rejects.toThrow('without an access token');
  });

  it('should list devices with the auth_token header and skip entries without a dsn', async () => {
    const { fetch, requests } = createFakeFetch((url) => {
      if (url.endsWith('/users/sign_in.json')) return { status: 200, body: signInToken };
      return { status: 200, body: [{ device: livingRoom }, { device: { product_name: 'no dsn' } }, { other: true }] };
    });
    const client = new FGLairClient(eu, 'u', 'p', { fetch });
    const devices = await client.getDevices();
    expect(devices).toEqual([livingRoom]);
    expect(requests[1].url).toBe('https://ads-field-eu.aylanetworks.com/apiv1/devices.json');
    expect(requests[1].request.method).toBe('GET');
    expect(requests[1].request.headers.Authorization).toBe('auth_token access-1');
  });

  it('should index the properties by name and read typed values', async () => {
    const { fetch, requests } = createFakeFetch((url) =>
      url.endsWith('sign_in.json') ? { status: 200, body: signInToken } : { status: 200, body: propertiesBody({ device_name: '  Kids ' }) },
    );
    const client = new FGLairClient(eu, 'u', 'p', { fetch });
    const properties = await client.getProperties(livingRoom.dsn);
    expect(requests[1].url).toBe(`https://ads-field-eu.aylanetworks.com/apiv1/dsns/${livingRoom.dsn}/properties.json`);
    expect(getNumber(properties, 'adjust_temperature')).toBe(220);
    expect(getNumber(properties, 'device_capabilities')).toBe(allCapabilities);
    expect(getString(properties, 'device_name')).toBe('Kids');
    expect(getNumber(properties, 'missing')).toBeUndefined();
    expect(findProperty(properties, 'operation_mode')?.key).toBeTypeOf('number');
  });

  it('should find a property by its display name, as the original indexes them', () => {
    const properties = { x: { name: 'x', display_name: 'Display', key: 1, value: '21' } };
    expect(findProperty(properties, 'Display')?.name).toBe('x');
    expect(getNumber(properties, 'Display')).toBe(21);
  });

  it('should write a datapoint to the property key', async () => {
    const { fetch, requests } = createFakeFetch((url) => (url.endsWith('sign_in.json') ? { status: 200, body: signInToken } : { status: 201, body: { datapoint: { value: 6 } } }));
    const client = new FGLairClient(eu, 'u', 'p', { fetch });
    await client.setProperty({ name: 'operation_mode', key: 1234, value: 3 }, 6);
    expect(requests[1].url).toBe('https://ads-field-eu.aylanetworks.com/apiv1/properties/1234/datapoints.json');
    expect(requests[1].request.method).toBe('POST');
    expect(requests[1].json).toEqual({ datapoint: { value: 6 } });
  });

  it('should read the device and its LAN key for local mode', async () => {
    const { fetch, requests } = createFakeFetch((url) => {
      if (url.endsWith('sign_in.json')) return { status: 200, body: signInToken };
      if (url.endsWith('/lan.json')) return { status: 200, body: { lanip: lanIP } };
      return { status: 200, body: { device: livingRoom } };
    });
    const client = new FGLairClient(eu, 'u', 'p', { fetch });
    expect(await client.getDevice(livingRoom.dsn)).toEqual(livingRoom);
    expect(await client.getLanIP(livingRoom.dsn)).toEqual(lanIP);
    expect(requests.map((entry) => entry.url)).toEqual([
      'https://user-field-eu.aylanetworks.com/users/sign_in.json',
      `https://ads-field-eu.aylanetworks.com/apiv1/dsns/${livingRoom.dsn}.json`,
      `https://ads-field-eu.aylanetworks.com/apiv1/dsns/${livingRoom.dsn}/lan.json`,
    ]);
  });

  it('should refresh the token before it expires and sign in again when the refresh fails', async () => {
    let now = 1_000_000;
    let refreshStatus = 200;
    const { fetch, requests } = createFakeFetch((url) => {
      if (url.endsWith('sign_in.json')) return { status: 200, body: { ...signInToken, expires_in: 3600 } };
      if (url.endsWith('refresh_token.json')) return { status: refreshStatus, body: { ...signInToken, access_token: 'access-2', expires_in: 3600 } };
      return { status: 200, body: [] };
    });
    const client = new FGLairClient(eu, 'u', 'p', { fetch, now: (): number => now });
    await client.getDevices();
    await client.getDevices();
    expect(requests.filter((entry) => entry.url.endsWith('sign_in.json'))).toHaveLength(1);

    now += 3600 * 1000;
    await client.getDevices();
    const refresh = requests.find((entry) => entry.url.endsWith('refresh_token.json'));
    expect(refresh?.json).toEqual({ user: { refresh_token: 'refresh-1' } });
    expect(requests.at(-1)?.request.headers.Authorization).toBe('auth_token access-2');

    now += 3600 * 1000;
    refreshStatus = 401;
    await client.getDevices();
    expect(requests.filter((entry) => entry.url.endsWith('sign_in.json'))).toHaveLength(2);
  });

  it('should sign in again once when the API answers 401', async () => {
    let devicesCalls = 0;
    const { fetch, requests } = createFakeFetch((url) => {
      if (url.endsWith('sign_in.json')) return { status: 200, body: signInToken };
      devicesCalls++;
      return devicesCalls === 1 ? { status: 401, body: { error: 'expired' } } : { status: 200, body: [{ device: livingRoom }] };
    });
    const client = new FGLairClient(eu, 'u', 'p', { fetch });
    expect(await client.getDevices()).toHaveLength(1);
    expect(requests.filter((entry) => entry.url.endsWith('sign_in.json'))).toHaveLength(2);
  });

  it('should report HTTP errors, bad JSON and network failures', async () => {
    const statusClient = new FGLairClient(eu, 'u', 'p', {
      fetch: createFakeFetch((url) => (url.endsWith('sign_in.json') ? { status: 200, body: signInToken } : { status: 500, body: { errors: ['boom'] } })).fetch,
    });
    await expect(statusClient.getDevices()).rejects.toThrow('HTTP 500: ["boom"]');

    const jsonClient = new FGLairClient(eu, 'u', 'p', {
      fetch: createFakeFetch((url) => (url.endsWith('sign_in.json') ? { status: 200, body: signInToken } : { status: 200, body: '<html>' })).fetch,
    });
    await expect(jsonClient.getDevices()).rejects.toThrow('not JSON');

    const networkClient = new FGLairClient(eu, 'u', 'p', { fetch: async (): Promise<never> => await Promise.reject(new Error('ENOTFOUND')) });
    await expect(networkClient.signIn()).rejects.toThrow('could not be reached for sign in: ENOTFOUND');
  });
});

describe('Capabilities', () => {
  it('should decode the capability bits like the original', () => {
    const capabilities = parseCapabilities(66_057); // bits 0 (cool), 3 (heat), 9 (quiet) and 16 (powerful);
    expect(capabilities.modes).toEqual({ cool: true, dry: false, fan: false, heat: true, auto: false });
    expect(capabilities.fanSpeed.quiet).toBe(true);
    expect(capabilities.fanSpeed.high).toBe(false);
    expect(capabilities.powerfulMode).toBe(true);
    expect(capabilities.economyMode).toBe(false);
    expect(capabilities.isKnown).toBe(true);
  });

  it('should treat a missing value as everything supported', () => {
    const capabilities = parseCapabilities();
    expect(capabilities.isKnown).toBe(false);
    expect(capabilities.modes.dry).toBe(true);
    expect(parseCapabilities(0).modes.heat).toBe(true);
  });
});
