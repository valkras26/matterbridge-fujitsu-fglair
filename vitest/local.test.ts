/**
 * @file vitest/local.test.ts
 * @description Tests of the Ayla LAN mode: key derivation, the local server against a fake unit on 127.0.0.1, and the session restart.
 * @author Valentin Krastev
 */

import crypto from 'node:crypto';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';

import { KeyExchange, type KeyRequest, type KeyResponse, KeySet, zeroPad } from '../src/fglair/lanCrypto.js';
import { LocalServer } from '../src/fglair/localServer.js';
import { getIP, LocalLink } from '../src/localLink.js';
import { lanIP, livingRoom } from './fakeCloud.js';

const keyRequest: KeyRequest = { ver: 1, random_1: 'abcdef0123456789', time_1: 1234567, proto: 1, key_id: 42 };
const keyResponse: KeyResponse = { random_2: '0011223344556677', time_2: 7654321 };
const silentLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

/**
 * Reference key derivation written from the Ayla LAN mode description: HMAC(k, HMAC(k, m) || m)
 *
 * @param {string} key The LAN key.
 * @param {string} message The message.
 * @returns {Buffer} The derived key.
 */
function referenceKey(key: string, message: string): Buffer {
  const inner = crypto.createHmac('sha256', key).update(message).digest();
  return crypto
    .createHmac('sha256', key)
    .update(Buffer.concat([inner, Buffer.from(message)]))
    .digest();
}

/** A fake air conditioner Wi-Fi module: it records the local registrations it receives. */
interface FakeUnit {
  /** Its HTTP port. */
  port: number;
  /** The registrations received. */
  registrations: { method: string; body: string; contentType?: string }[];
  /** The status to answer. */
  status: number;
  /** Close it. */
  close(): Promise<void>;
}

/**
 * Start a fake unit on 127.0.0.1
 *
 * @returns {Promise<FakeUnit>} The unit.
 */
async function startFakeUnit(): Promise<FakeUnit> {
  const unit = { port: 0, registrations: [], status: 202 } as unknown as FakeUnit;
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      if (request.url === '/local_reg.json') unit.registrations.push({ method: request.method ?? '', body, contentType: request.headers['content-type'] });
      response.writeHead(unit.status);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  unit.port = (server.address() as AddressInfo).port;
  unit.close = async (): Promise<void> => await new Promise<void>((resolve) => server.close(() => resolve()));
  return unit;
}

/** The unit side of a LAN session: it encrypts with the server's decrypt keys and decrypts with its encrypt keys. */
class UnitCipher {
  private readonly toServer: crypto.Cipheriv;
  private readonly fromServer: crypto.Decipheriv;
  readonly serverSignKey: Buffer;
  readonly unitSignKey: Buffer;

  /**
   * Derive the unit keys
   *
   * @param {string} lanKey The LAN key.
   * @param {KeyResponse} response The server half.
   */
  constructor(lanKey: string, response: KeyResponse) {
    const unitBase = `${response.random_2}${keyRequest.random_1}${response.time_2}${keyRequest.time_1}`;
    const serverBase = `${keyRequest.random_1}${response.random_2}${keyRequest.time_1}${response.time_2}`;
    this.toServer = crypto.createCipheriv('aes-256-cbc', referenceKey(lanKey, unitBase + '1'), referenceKey(lanKey, unitBase + '2').subarray(0, 16)).setAutoPadding(false);
    this.fromServer = crypto.createDecipheriv('aes-256-cbc', referenceKey(lanKey, serverBase + '1'), referenceKey(lanKey, serverBase + '2').subarray(0, 16)).setAutoPadding(false);
    this.serverSignKey = referenceKey(lanKey, serverBase + '0');
    this.unitSignKey = referenceKey(lanKey, unitBase + '0');
  }

  /**
   * Encrypt a message for the server
   *
   * @param {object} message The message.
   * @returns {string} The request body.
   */
  encrypt(message: object): string {
    const json = JSON.stringify(message);
    return JSON.stringify({ enc: this.toServer.update(zeroPad(json, 16)).toString('base64') });
  }

  /**
   * Decrypt a server message and check its signature
   *
   * @param {{ enc: string; sign: string }} body The response body.
   * @returns {unknown} The message.
   */
  decrypt(body: { enc: string; sign: string }): unknown {
    const json = this.fromServer.update(body.enc, 'base64').toString('utf8').replace(/\0+$/, '');
    expect(body.sign).toBe(crypto.createHmac('sha256', this.serverSignKey).update(json).digest('base64'));
    return JSON.parse(json) as unknown;
  }
}

/**
 * Call the local server as the unit does
 *
 * @param {number} port The server port.
 * @param {string} path The path.
 * @param {string} [body] A body to POST; GET without one.
 * @returns {Promise<{ status: number; text: string }>} The answer.
 */
async function callServer(port: number, path: string, body?: string): Promise<{ status: number; text: string }> {
  const response = await fetch(
    `http://127.0.0.1:${port}${path}`,
    body === undefined ? { method: 'GET' } : { method: 'POST', body, headers: { 'Content-Type': 'application/json' } },
  );
  return { status: response.status, text: await response.text() };
}

describe('LAN key exchange', () => {
  it('should derive the keys as HMAC(k, HMAC(k, m) || m) over the randoms and times', () => {
    const exchange = new KeyExchange(lanIP.lanip_key, keyRequest, keyResponse);
    const serverBase = 'abcdef0123456789001122334455667712345677654321';
    const unitBase = '0011223344556677abcdef012345678976543211234567';
    expect(exchange.encryptSet.signKey).toEqual(referenceKey(lanIP.lanip_key, serverBase + '0'));
    expect(exchange.encryptSet.cryptoKey).toEqual(referenceKey(lanIP.lanip_key, serverBase + '1'));
    expect(exchange.encryptSet.seed).toEqual(referenceKey(lanIP.lanip_key, serverBase + '2').subarray(0, 16));
    expect(exchange.decryptSet.cryptoKey).toEqual(new KeySet(lanIP.lanip_key, unitBase).cryptoKey);
  });

  it('should zero pad to the AES block size', () => {
    expect(zeroPad('abc', 16)).toHaveLength(16);
    expect(zeroPad('0123456789abcdef', 16)).toHaveLength(16);
    expect(
      zeroPad('0123456789abcdefg', 16)
        .subarray(17)
        .every((byte) => byte === 0),
    ).toBe(true);
  });

  it('should verify a unit signature and refuse a body that is not encrypted', () => {
    const exchange = new KeyExchange(lanIP.lanip_key, keyRequest, keyResponse);
    const unit = new UnitCipher(lanIP.lanip_key, keyResponse);
    const signature = crypto.createHmac('sha256', unit.unitSignKey).update('hello').digest('base64');
    expect(exchange.verify(signature, 'hello')).toBe(true);
    expect(exchange.decrypt('{"plain":1}')).toBeUndefined();
    expect(exchange.decrypt('not json')).toBeUndefined();
  });
});

describe('LocalServer', () => {
  let unit: FakeUnit;
  let server: LocalServer;
  const values: [string, number | string | boolean][] = [];
  const onError = vi.fn();

  beforeEach(async () => {
    unit = await startFakeUnit();
    values.length = 0;
    onError.mockClear();
    server = new LocalServer({
      localIP: '127.0.0.1',
      fallbackKey: 'display_temperature',
      onValue: (name, value): void => {
        values.push([name, value]);
      },
      onError,
      log: silentLog,
      devicePort: unit.port,
      retryDelayMs: 50,
      createKeyResponse: (): KeyResponse => keyResponse,
    });
  });

  afterEach(async () => {
    await server.stop();
    await unit.close();
  });

  it('should register, exchange keys, receive datapoints and send queued updates', async () => {
    const url = await server.start('127.0.0.1', lanIP);
    const port = server.port ?? 0;
    expect(url).toBe(`http://127.0.0.1:${port}`);
    expect(unit.registrations).toEqual([
      { method: 'POST', body: `{"local_reg":{"ip":"127.0.0.1","notify":false,"port":${port},"uri":"/local_lan"}}`, contentType: 'application/json' },
    ]);
    expect(server.isActive()).toBe(false);

    const exchange = await callServer(port, '/local_lan/key_exchange.json', JSON.stringify({ key_exchange: keyRequest }));
    expect(exchange.status).toBe(200);
    expect(JSON.parse(exchange.text)).toEqual(keyResponse);
    expect(server.isActive()).toBe(true);
    const cipher = new UnitCipher(lanIP.lanip_key, keyResponse);

    // An encrypted property update from the unit
    expect((await callServer(port, '/local_lan/property/datapoint.json', cipher.encrypt({ seq_no: 1, data: { name: 'operation_mode', value: 6 } }))).status).toBe(200);
    expect((await callServer(port, '/local_lan/property/datapoint.json', cipher.encrypt({ seq_no: 2, data: { name: 'operation_mode', value: 6 } }))).status).toBe(200);
    expect((await callServer(port, '/local_lan/property/datapoint.json?x=1', cipher.encrypt({ seq_no: 3, data: { name: 'display_temperature', value: 7350 } }))).status).toBe(200);
    expect(values).toEqual([
      ['operation_mode', 6],
      ['display_temperature', 7350],
    ]);

    // Nothing queued: the server asks for the fallback property
    const poll = await callServer(port, '/local_lan/commands.json');
    expect(cipher.decrypt(JSON.parse(poll.text) as { enc: string; sign: string })).toEqual({
      seq_no: 0,
      data: { cmds: [{ cmd: { method: 'GET', resource: 'property.json?name=display_temperature', uri: '/local_lan/property/datapoint.json', data: '', cmd_id: 0 } }] },
    });

    // A command queued for the unit: PUT local_reg with notify, then the update on the next poll (CBC chain continues)
    expect(await server.update('adjust_temperature', 235)).toBe(true);
    expect(unit.registrations.at(-1)).toEqual({
      method: 'PUT',
      body: `{"local_reg":{"ip":"127.0.0.1","notify":true,"port":${port},"uri":"/local_lan"}}`,
      contentType: 'application/json',
    });
    const update = await callServer(port, '/local_lan/commands.json');
    expect(cipher.decrypt(JSON.parse(update.text) as { enc: string; sign: string })).toEqual({
      seq_no: 1,
      data: { properties: [{ property: { base_type: 'integer', name: 'adjust_temperature', value: 235 } }] },
    });
  });

  it('should drop the session keys on a datapoint that does not decrypt', async () => {
    await server.start('127.0.0.1', lanIP);
    const port = server.port ?? 0;
    await callServer(port, '/local_lan/key_exchange.json', JSON.stringify({ key_exchange: keyRequest }));
    expect(server.isActive()).toBe(true);
    expect((await callServer(port, '/local_lan/property/datapoint.json', '{"enc":"garbage"}')).status).toBe(200);
    expect(server.isActive()).toBe(false);
    expect((await callServer(port, '/local_lan/commands.json')).status).toBe(500);
  });

  it('should answer 404 to unknown paths and 500 to a key exchange without a LAN key', async () => {
    await server.start('127.0.0.1');
    const port = server.port ?? 0;
    expect((await callServer(port, '/other')).status).toBe(404);
    expect((await callServer(port, '/local_lan/key_exchange.json', JSON.stringify({ key_exchange: keyRequest }))).status).toBe(500);
    expect((await callServer(port, '/local_lan/key_exchange.json', 'not json')).status).toBe(500);
  });

  it('should report an unreachable unit and call the error handler after the retry delay', async () => {
    unit.status = 500;
    await server.start('127.0.0.1', lanIP);
    const port = server.port ?? 0;
    await callServer(port, '/local_lan/key_exchange.json', JSON.stringify({ key_exchange: keyRequest }));
    expect(await server.update('operation_mode', 3)).toBe(false);
    expect(server.isActive()).toBe(false);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect((onError.mock.calls[0][0] as Error).message).toBe('Local update request failed.');
  });

  it('should send the registration headers and body in the first packet, as the adapter needs', async () => {
    // A raw adapter that, like the Fujitsu Wi-Fi module, reads only the first TCP chunk of a request
    const firstChunks: string[] = [];
    const adapter = net.createServer((socket) => {
      socket.once('data', (chunk: Buffer) => {
        const text = chunk.toString();
        firstChunks.push(text);
        const isComplete = text.includes('\r\n\r\n{"local_reg":');
        socket.end(
          isComplete ? 'HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n' : 'HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
        );
      });
    });
    await new Promise<void>((resolve) => adapter.listen(0, '127.0.0.1', resolve));
    const sent: http.RequestOptions[] = [];
    const deviceRequest = (options: http.RequestOptions, callback: (response: http.IncomingMessage) => void): http.ClientRequest => {
      sent.push(options);
      return http.request(options, callback);
    };
    const raw = new LocalServer({
      localIP: '127.0.0.1',
      fallbackKey: 'display_temperature',
      onValue: vi.fn(),
      onError,
      log: silentLog,
      devicePort: (adapter.address() as AddressInfo).port,
      deviceRequest,
    });
    await raw.start('127.0.0.1', lanIP);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ hostname: '127.0.0.1', path: '/local_reg.json', method: 'POST' });
    expect(firstChunks).toHaveLength(1);
    expect(firstChunks[0]).toMatch(/^POST \/local_reg\.json HTTP\/1\.1\r\n/);
    expect(firstChunks[0]).toContain('Content-Type: application/json');
    expect(firstChunks[0]).toMatch(/Content-Length: \d+/);
    expect(firstChunks[0].endsWith(`{"local_reg":{"ip":"127.0.0.1","notify":false,"port":${raw.port},"uri":"/local_lan"}}`)).toBe(true);
    await raw.stop();
    await new Promise<void>((resolve) => adapter.close(() => resolve()));
  });

  it('should listen on a fixed port when configured', async () => {
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const freePort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const fixed = new LocalServer({ localIP: '127.0.0.1', localPort: freePort, fallbackKey: 'x', onValue: vi.fn(), onError: vi.fn(), log: silentLog, devicePort: unit.port });
    await fixed.start('127.0.0.1', lanIP);
    expect(fixed.port).toBe(freePort);
    await fixed.stop();
  });

  it('should register again until the unit exchanges keys, then renew with PUT', async () => {
    // keep_alive 2: a renewal every second
    await server.start('127.0.0.1', { ...lanIP, keep_alive: 2 });
    const port = server.port ?? 0;
    await vi.waitFor(() => expect(unit.registrations.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    expect(unit.registrations.every((registration) => registration.method === 'POST')).toBe(true);

    await callServer(port, '/local_lan/key_exchange.json', JSON.stringify({ key_exchange: keyRequest }));
    expect(silentLog.info).toHaveBeenCalledWith('The unit exchanged keys: local session started (LAN key 42)');
    const keyed = unit.registrations.length;
    await vi.waitFor(() => expect(unit.registrations.length).toBeGreaterThan(keyed), { timeout: 3000 });
    expect(unit.registrations.at(-1)?.method).toBe('PUT');
  });

  it('should register again with POST when the keyed unit stops calling', async () => {
    let clock = 1_000_000;
    const quiet = new LocalServer({ localIP: '127.0.0.1', fallbackKey: 'x', onValue: vi.fn(), onError, log: silentLog, devicePort: unit.port, now: (): number => clock });
    await quiet.start('127.0.0.1', { ...lanIP, keep_alive: 2 });
    const port = quiet.port ?? 0;
    await callServer(port, '/local_lan/key_exchange.json', JSON.stringify({ key_exchange: keyRequest }));
    expect(quiet.isActive()).toBe(true);

    // Silent for longer than two keep-alive periods: the session is no longer active and the next renewal is a POST
    clock += 10_000;
    expect(quiet.isActive()).toBe(false);
    const before = unit.registrations.length;
    await vi.waitFor(() => expect(unit.registrations.length).toBeGreaterThan(before), { timeout: 3000 });
    expect(unit.registrations.at(-1)?.method).toBe('POST');
    await quiet.stop();
  });

  it('should refuse a key exchange with another LAN key and fetch the key again after the retry delay', async () => {
    await server.start('127.0.0.1', lanIP);
    const port = server.port ?? 0;
    const exchange = await callServer(port, '/local_lan/key_exchange.json', JSON.stringify({ key_exchange: { ...keyRequest, key_id: 7 } }));
    expect(exchange.status).toBe(500);
    expect(server.isActive()).toBe(false);
    expect(silentLog.warn).toHaveBeenCalledWith('The unit uses LAN key 7, but the cloud gave key 42');
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect((onError.mock.calls[0][0] as Error).message).toBe('the unit uses LAN key 7, not 42');
  });
});

describe('LocalLink', () => {
  let unit: FakeUnit;

  beforeEach(async () => {
    unit = await startFakeUnit();
  });

  afterEach(async () => {
    await unit.close();
  });

  it('should pick the host address in the subnet of the unit, as the original', () => {
    const interfaces = {
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      eth0: [{ address: '10.0.0.5', family: 'IPv4', internal: false }],
      wlan0: [
        { address: 'fe80::1', family: 'IPv6', internal: false },
        { address: '192.168.88.10', family: 'IPv4', internal: false },
      ],
    } as unknown as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>;
    expect(getIP('192.168.88.42', interfaces)).toBe('192.168.88.10');
    expect(getIP('10.0.0.9', interfaces)).toBe('10.0.0.5');
    expect(getIP('1.2.3.4', {})).toBeUndefined();
  });

  it('should fetch the LAN key, start, and on a restart reuse the cached key when the cloud is down', async () => {
    const cloud = { getLanIP: vi.fn(async () => await Promise.resolve(lanIP)), getDevice: vi.fn(async () => await Promise.resolve(livingRoom)), reset: vi.fn() };
    const link = new LocalLink({ device: livingRoom, localIP: '127.0.0.1', cloud, log: silentLog, onValue: vi.fn(), server: { devicePort: unit.port } });
    expect(await link.start()).toBe(true);
    expect(link.port).toBeGreaterThan(0);
    expect(cloud.getLanIP).toHaveBeenCalledWith(livingRoom.dsn);
    expect(link.isActive()).toBe(false);
    expect(await link.update('operation_mode', 3)).toBe(false);

    cloud.getDevice.mockRejectedValueOnce(new Error('cloud down'));
    expect(await link.restart()).toBe(true);
    expect(cloud.reset).toHaveBeenCalled();
    expect(silentLog.warn).toHaveBeenCalledWith(expect.stringContaining('reusing the cached LAN key'));
    expect(unit.registrations.filter((entry) => entry.method === 'POST')).toHaveLength(2);
    await link.stop();
    expect(await link.start()).toBe(false);
  });

  it('should not start without a LAN key and retry later', async () => {
    const cloud = { getLanIP: vi.fn(async () => await Promise.reject(new Error('cloud down'))), getDevice: vi.fn(), reset: vi.fn() };
    const link = new LocalLink({ device: livingRoom, localIP: '127.0.0.1', cloud, log: silentLog, onValue: vi.fn(), retryDelayMs: 20 });
    expect(await link.start()).toBe(false);
    await vi.waitFor(() => expect(cloud.getLanIP.mock.calls.length).toBeGreaterThanOrEqual(2));
    await link.stop();
  });
});
