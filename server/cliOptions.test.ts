import type { NetworkInterfaceInfo } from 'node:os';

import { describe, expect, it } from 'vitest';

import { parseOptions, reachableUrls, USAGE } from './cliOptions';

describe('parseOptions', () => {
  it('defaults to 0.0.0.0:4317 and opening the browser', () => {
    expect(parseOptions([], {})).toEqual({
      host: '0.0.0.0',
      port: 4317,
      open: true,
      help: false,
      version: false,
    });
  });

  it('reads HOST, PORT and REVIEW_BOSS_NO_OPEN from the environment', () => {
    expect(parseOptions([], { HOST: '127.0.0.1', PORT: '5000', REVIEW_BOSS_NO_OPEN: '1' })).toEqual(
      { host: '127.0.0.1', port: 5000, open: false, help: false, version: false },
    );
  });

  it('lets flags win over the environment', () => {
    const env = { HOST: '10.0.0.1', PORT: '5000' };
    expect(parseOptions(['--host', '127.0.0.1', '--port', '6000', '--no-open'], env)).toEqual({
      host: '127.0.0.1',
      port: 6000,
      open: false,
      help: false,
      version: false,
    });
    expect(parseOptions(['--host=::1', '--port=6001'], env)).toMatchObject({
      host: '::1',
      port: 6001,
    });
  });

  it('recognises --help and -h', () => {
    expect(parseOptions(['--help'], {}).help).toBe(true);
    expect(parseOptions(['-h'], {}).help).toBe(true);
  });

  it('recognises --version, listed in the usage text', () => {
    expect(parseOptions(['--version'], {}).version).toBe(true);
    expect(USAGE).toMatch(/^ {2}--version +Print the version$/m);
  });

  it('rejects unknown flags, missing values and bad ports', () => {
    expect(() => parseOptions(['--bogus'], {})).toThrow('Unknown option: --bogus');
    expect(() => parseOptions(['--host'], {})).toThrow('--host needs a value');
    expect(() => parseOptions(['--port', 'abc'], {})).toThrow('Invalid port: abc');
    expect(() => parseOptions([], { PORT: '70000' })).toThrow('Invalid port: 70000');
  });
});

const iface = (address: string, family: 'IPv4' | 'IPv6', internal = false): NetworkInterfaceInfo =>
  family === 'IPv4'
    ? { address, family, internal, netmask: '', mac: '', cidr: null }
    : { address, family, internal, netmask: '', mac: '', cidr: null, scopeid: 0 };

const interfaces = {
  lo: [iface('127.0.0.1', 'IPv4', true), iface('::1', 'IPv6', true)],
  eno1: [iface('192.168.1.20', 'IPv4'), iface('fe80::1', 'IPv6')],
  tailscale0: [iface('100.64.0.7', 'IPv4')],
};

describe('reachableUrls', () => {
  it('lists localhost then every non-loopback IPv4 when bound to all interfaces', () => {
    expect(reachableUrls('0.0.0.0', 4317, interfaces)).toEqual([
      'http://127.0.0.1:4317/',
      'http://192.168.1.20:4317/',
      'http://100.64.0.7:4317/',
    ]);
  });

  it('lists just the bound address otherwise', () => {
    expect(reachableUrls('127.0.0.1', 5000, interfaces)).toEqual(['http://127.0.0.1:5000/']);
    expect(reachableUrls('100.64.0.7', 5000, interfaces)).toEqual(['http://100.64.0.7:5000/']);
    expect(reachableUrls('::1', 5000, interfaces)).toEqual(['http://[::1]:5000/']);
  });
});
