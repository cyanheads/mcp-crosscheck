/**
 * @file src/adapters/model-intercept.test.ts
 * The loopback model intercept every capture-only adapter shares: what it
 * captures, how it replies, what it refuses as its client's proxy, how the
 * capture / exit / timeout race settles, and that the client and the listener
 * are gone before the outcome returns.
 */
import { describe, expect, test } from 'bun:test';
import net from 'node:net';
import { managed } from '../../tests/helpers/fake-exec.js';
import type { ManagedProcess } from '../util/exec.js';
import { type InterceptRequest, interceptModelRequest } from './model-intercept.js';

const TOOLS_BODY = { tools: [{ name: 'mcp__target__echo' }] };

interface Seen {
  kills: number;
  origin: string;
  replies: { body: string; contentType: string | null; status: number }[];
  requests: InterceptRequest[];
}

/** A client that sends `requests` to the intercept in order, awaiting each reply. */
function client(
  requests: [string, RequestInit][],
  process: Partial<Parameters<typeof managed>[0]> = {},
): { launch: (origin: string) => Promise<ManagedProcess>; seen: Seen } {
  const seen: Seen = { kills: 0, origin: '', replies: [], requests: [] };
  return {
    launch: (origin) => {
      seen.origin = origin;
      void (async () => {
        try {
          for (const [path, init] of requests) {
            const response = await fetch(`${origin}${path}`, init);
            seen.replies.push({
              body: await response.text(),
              contentType: response.headers.get('content-type'),
              status: response.status,
            });
          }
        } catch {
          /* teardown cuts the request that settled the race */
        }
      })();
      return Promise.resolve(managed({ ...process, onKill: () => (seen.kills += 1) }));
    },
    seen,
  };
}

const post = (body: unknown): RequestInit => ({ body: JSON.stringify(body), method: 'POST' });

/** Write `request` to the listener as raw bytes and return everything it answers before it closes the connection. */
function exchange(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let answer = '';
    socket.setEncoding('utf8').on('data', (chunk: string) => (answer += chunk));
    socket.on('close', () => resolve(answer));
    socket.on('error', reject);
    socket.write(request);
  });
}

/** A POST of `body` with `target` as its request target, as a client sends one through a proxy. */
function rawPost(target: string, host: string, body: unknown): string {
  const text = JSON.stringify(body);
  return `POST ${target} HTTP/1.1\r\nHost: ${host}\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`;
}

describe('interceptModelRequest: what a client sends it as its proxy', () => {
  /** Run the intercept while `talk` speaks raw HTTP to it, then settle it with an ordinary request. */
  async function behindProxy(talk: (port: number) => Promise<string>) {
    const requests: InterceptRequest[] = [];
    let answer = '';
    const outcome = await interceptModelRequest({
      launch: (origin) => {
        void (async () => {
          answer = await talk(Number(new URL(origin).port));
          await fetch(`${origin}/v1/own`, post(TOOLS_BODY)).catch(() => {});
        })();
        return managed({});
      },
      reply: (request) => {
        requests.push(request);
        return { body: '{"own":true}', status: 200 };
      },
      timeoutMs: 60_000,
    });
    return { answer, outcome, requests };
  }

  test('a CONNECT tunnel is dropped without an answer', async () => {
    const { answer, outcome, requests } = await behindProxy((port) =>
      exchange(port, 'CONNECT api.example.com:443 HTTP/1.1\r\nHost: api.example.com:443\r\n\r\n'),
    );
    expect(answer).toBe('');
    expect(requests).toEqual([{ method: 'POST', url: '/v1/own' }]);
    expect(outcome).toEqual({ body: TOOLS_BODY, kind: 'captured', stderrTail: '' });
  });

  test('an absolute-form request for another host is refused, and its tools are never the capture', async () => {
    const { answer, outcome, requests } = await behindProxy((port) =>
      exchange(
        port,
        rawPost('http://models.example/v1/x', 'models.example', { tools: [{ name: 'theirs' }] }),
      ),
    );
    expect(answer).toStartWith('HTTP/1.1 403 ');
    expect(answer).not.toContain('own');
    expect(requests).toEqual([{ method: 'POST', url: '/v1/own' }]);
    expect(outcome).toEqual({ body: TOOLS_BODY, kind: 'captured', stderrTail: '' });
  });

  test('the Host header does not get another host past the refusal', async () => {
    const { answer, outcome } = await behindProxy((port) =>
      exchange(
        port,
        rawPost('http://models.example/v1/x', `127.0.0.1:${port}`, { tools: [{ name: 'theirs' }] }),
      ),
    );
    expect(answer).toStartWith('HTTP/1.1 403 ');
    expect(outcome).toEqual({ body: TOOLS_BODY, kind: 'captured', stderrTail: '' });
  });

  test('another port on loopback is another host', async () => {
    const { answer } = await behindProxy((port) =>
      exchange(port, rawPost(`http://127.0.0.1:${port - 1}/v1/x`, '127.0.0.1', { model: 'm' })),
    );
    expect(answer).toStartWith('HTTP/1.1 403 ');
  });

  test('an absolute-form request for the intercept itself is an ordinary request, by its path', async () => {
    const { answer, requests } = await behindProxy((port) =>
      exchange(
        port,
        rawPost(`http://127.0.0.1:${port}/v1/x?beta=true`, `127.0.0.1:${port}`, { model: 'm' }),
      ),
    );
    expect(answer).toStartWith('HTTP/1.1 200 ');
    expect(requests).toEqual([
      { method: 'POST', url: '/v1/x?beta=true' },
      { method: 'POST', url: '/v1/own' },
    ]);
  });
});

describe('interceptModelRequest', () => {
  test('captures the first JSON body carrying a non-empty tools array; other requests are only answered', async () => {
    const { launch, seen } = client([
      ['/v1/a', { body: 'not json', method: 'POST' }],
      ['/v1/b', post({ tools: [] })],
      ['/v1/c', post({ model: 'no tools' })],
      ['/v1/d', post(TOOLS_BODY)],
      ['/v1/e', post({ tools: [{ name: 'second' }] })],
    ]);
    const outcome = await interceptModelRequest({
      launch,
      reply: (request) => {
        seen.requests.push(request);
        return { body: '{}', status: 200 };
      },
      timeoutMs: 60_000,
    });
    expect(outcome).toEqual({ body: TOOLS_BODY, kind: 'captured', stderrTail: '' });
    expect(seen.requests.slice(0, 4)).toEqual([
      { method: 'POST', url: '/v1/a' },
      { method: 'POST', url: '/v1/b' },
      { method: 'POST', url: '/v1/c' },
      { method: 'POST', url: '/v1/d' },
    ]);
    expect(seen.replies.slice(0, 3)).toEqual(
      Array.from({ length: 3 }, () => ({
        body: '{}',
        contentType: 'application/json',
        status: 200,
      })),
    );
  });

  test('a reply with no body is sent bare; one with a body is sent as JSON, with its status', async () => {
    const { launch, seen } = client([
      ['/api/hello', { method: 'HEAD' }],
      ['/v1/messages', post({ model: 'no tools' })],
      ['/v1/messages', post(TOOLS_BODY)],
    ]);
    await interceptModelRequest({
      launch,
      reply: ({ method }) =>
        method === 'HEAD' ? { status: 200 } : { body: '{"e":1}', status: 401 },
      timeoutMs: 60_000,
    });
    expect(seen.replies.slice(0, 2)).toEqual([
      { body: '', contentType: null, status: 200 },
      { body: '{"e":1}', contentType: 'application/json', status: 401 },
    ]);
  });

  test('a client that exits first settles the race with its exit and both its output tails', async () => {
    const { launch, seen } = client([], {
      spawnErrorCode: 'ENOENT',
      stderr: 'Error: spawn npx ENOENT',
      stdout: 'npx',
    });
    const outcome = await interceptModelRequest({
      launch,
      reply: () => ({ status: 200 }),
      timeoutMs: 60_000,
    });
    expect(outcome).toEqual({
      exit: { code: null, signal: null, spawnErrorCode: 'ENOENT' },
      kind: 'exited',
      stderrTail: 'Error: spawn npx ENOENT',
      stdoutTail: 'npx',
    });
    expect(seen.kills).toBe(1);
  });

  test('a client that never sends a tools-bearing request runs out the budget', async () => {
    const { launch, seen } = client([['/v1/x', post({ model: 'no tools' })]]);
    const outcome = await interceptModelRequest({
      launch,
      reply: () => ({ status: 200 }),
      timeoutMs: 1,
    });
    expect(outcome).toEqual({ kind: 'timeout' });
    expect(seen.kills).toBe(1);
  });

  for (const [name, process, timeoutMs, requests] of [
    ['a capture', {}, 60_000, [['/v1/x', post(TOOLS_BODY)]]],
    ['an exit', { exited: true }, 60_000, []],
    ['a timeout', {}, 1, []],
  ] as const) {
    test(`after ${name}, the client is killed once and the listener refuses connections`, async () => {
      const { launch, seen } = client([...requests] as [string, RequestInit][], process);
      await interceptModelRequest({ launch, reply: () => ({ status: 200 }), timeoutMs });
      expect(seen.kills).toBe(1);
      await expect(fetch(seen.origin)).rejects.toThrow();
    });
  }

  test('a launch that throws closes the listener and propagates', async () => {
    let origin = '';
    const run = interceptModelRequest({
      launch: (assigned) => {
        origin = assigned;
        return Promise.reject(new Error('config write failed'));
      },
      reply: () => ({ status: 200 }),
      timeoutMs: 60_000,
    });
    await expect(run).rejects.toThrow('config write failed');
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await expect(fetch(origin)).rejects.toThrow();
  });
});
