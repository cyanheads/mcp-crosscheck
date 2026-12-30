/**
 * @file src/adapters/capture-environment.test.ts
 * The base environment of a captured client: what is in it, what the fence
 * leaves reachable for each target, and where header values go.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { AdapterTarget } from '../types.js';
import { captureEnvironment, targetHeaders } from './capture-environment.js';

const ORIGIN = 'http://127.0.0.1:49152';
const STDIO: AdapterTarget = { args: ['launch.js'], command: 'node', kind: 'stdio' };
const http = (url: string, headers?: Record<string, string>): AdapterTarget => ({
  ...(headers === undefined ? {} : { headers }),
  kind: 'http',
  url,
});
const environment = (target: AdapterTarget, caller: NodeJS.ProcessEnv = {}) =>
  captureEnvironment({
    caller,
    home: '/w/home',
    origin: ORIGIN,
    path: '/bin',
    target,
    tmpDir: '/w/t',
  });

describe('captureEnvironment', () => {
  test('is exactly the isolated directories, PATH, and the fence for a stdio target', () => {
    expect(environment(STDIO)).toEqual({
      ALL_PROXY: ORIGIN,
      all_proxy: ORIGIN,
      HOME: '/w/home',
      HTTP_PROXY: ORIGIN,
      http_proxy: ORIGIN,
      HTTPS_PROXY: ORIGIN,
      https_proxy: ORIGIN,
      NO_PROXY: '127.0.0.1,localhost,::1',
      no_proxy: '127.0.0.1,localhost,::1',
      PATH: '/bin',
      TEMP: '/w/t',
      TMP: '/w/t',
      TMPDIR: '/w/t',
      USERPROFILE: '/w/home',
    });
  });

  for (const [url, direct] of [
    ['https://mcp.example.com/mcp', '127.0.0.1,localhost,::1,mcp.example.com'],
    ['https://MCP.Example.com:8443/mcp', '127.0.0.1,localhost,::1,mcp.example.com'],
    ['http://192.168.1.20:9000/mcp', '127.0.0.1,localhost,::1,192.168.1.20'],
    // undici finds an IPv6 literal only in brackets, Go and Rust clients only without them.
    ['http://[2001:db8::7]:9000/mcp', '127.0.0.1,localhost,::1,2001:db8::7,[2001:db8::7]'],
    ['http://127.0.0.1:9000/mcp', '127.0.0.1,localhost,::1'],
    ['http://localhost:9000/mcp', '127.0.0.1,localhost,::1'],
    ['http://[::1]:9000/mcp', '127.0.0.1,localhost,::1,[::1]'],
  ] as const) {
    test(`leaves only loopback and the target's own host direct: ${url}`, () => {
      const { NO_PROXY, no_proxy } = environment(http(url));
      expect([NO_PROXY, no_proxy]).toEqual([direct, direct]);
    });
  }

  test("takes the caller's certificate settings for an HTTPS target, and nothing else of the caller's", () => {
    const trust = {
      NODE_EXTRA_CA_CERTS: '/ca/root.pem',
      NODE_USE_SYSTEM_CA: '1',
      SSL_CERT_DIR: '/ca/certs',
      SSL_CERT_FILE: '/ca/bundle.pem',
    };
    const caller = { ...trust, HTTPS_PROXY: 'http://proxy.invalid', NODE_OPTIONS: '--inspect' };
    const https = http('https://mcp.example.com/mcp');
    expect(environment(https, caller)).toEqual({ ...environment(https), ...trust });
    // The client starts in the scratch directory, where a relative path would name nothing.
    expect(environment(https, { SSL_CERT_FILE: './ca.pem' }).SSL_CERT_FILE).toBe(
      join(process.cwd(), 'ca.pem'),
    );
    for (const target of [STDIO, http('http://mcp.example.com/mcp')]) {
      expect(environment(target, caller)).toEqual(environment(target));
    }
  });

  test('carries each header value in the variable targetHeaders names for it', () => {
    const target = http('https://mcp.example.com/mcp', {
      Authorization: 'Bearer secret',
      'X-Tenant': 'fixture',
    });
    expect(targetHeaders(target)).toEqual([
      { name: 'Authorization', variable: 'MCP_CROSSCHECK_TARGET_HEADER_0' },
      { name: 'X-Tenant', variable: 'MCP_CROSSCHECK_TARGET_HEADER_1' },
    ]);
    expect(environment(target)).toMatchObject({
      MCP_CROSSCHECK_TARGET_HEADER_0: 'Bearer secret',
      MCP_CROSSCHECK_TARGET_HEADER_1: 'fixture',
    });
  });

  test('a target without headers has none to expand', () => {
    for (const target of [STDIO, http('http://h/mcp'), http('http://h/mcp', {})]) {
      expect(targetHeaders(target)).toEqual([]);
      const names = Object.keys(environment(target));
      expect(names.filter((name) => name.startsWith('MCP_CROSSCHECK'))).toEqual([]);
    }
  });
});
