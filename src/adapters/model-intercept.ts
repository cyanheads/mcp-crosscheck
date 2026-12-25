/**
 * @file src/adapters/model-intercept.ts
 * The loopback stand-in for a model provider that every capture-only client
 * runs against. It listens on 127.0.0.1, reads every request body, and
 * captures the first JSON body carrying a non-empty `tools` array: the
 * client's converted view of the MCP server, sent before any model reply
 * matters. One race settles the run — that capture, the client exiting first,
 * or the budget running out — and the client and the listener are torn down
 * before the outcome is returned, however it ended.
 *
 * It is also the proxy a captured client is pointed at
 * (src/adapters/capture-environment.ts), so what the client sends to any other
 * host arrives here, and is refused: a `CONNECT` tunnel is dropped, which Node's
 * server does when nothing listens for one, and a proxied plain request gets a
 * 403 without its body being read.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ChildExit, ManagedProcess } from '../util/exec.js';
import { bodyTools } from './captured-tools.js';

/** The part of a request a client's reply depends on. */
export interface InterceptRequest {
  method: string;
  /** Path and query, such as `/v1/messages?beta=true`. */
  url: string;
}

/** What the intercept answers a request with. A `body` is sent as `application/json`. */
export interface InterceptReply {
  body?: string;
  status: number;
}

/** How the race ended. The client's output tails are as they were when the race settled. */
export type InterceptOutcome =
  | { body: unknown; kind: 'captured'; stderrTail: string }
  | { exit: ChildExit; kind: 'exited'; stderrTail: string; stdoutTail: string }
  | { kind: 'timeout' };

export interface InterceptOptions {
  /**
   * Start the client against the intercept at `origin`, such as
   * `http://127.0.0.1:49152`. It runs inside the boundary that closes the
   * listener, so a throw here still closes it and then propagates.
   */
  launch: (origin: string) => ManagedProcess | Promise<ManagedProcess>;
  /** The answer to each request made to the intercept itself, sent once its body has been read. */
  reply: (request: InterceptRequest) => InterceptReply;
  /** How long the client has to send a tools-bearing request, from launch. */
  timeoutMs: number;
}

/**
 * The path and query a request asks this listener for, or null when it asks
 * for another host. A client sends its proxy the whole URL as the request
 * target, and that names the host whatever the `Host` header says.
 */
function ownPath(requestTarget: string, origin: string): string | null {
  if (!URL.canParse(requestTarget)) return requestTarget;
  const url = new URL(requestTarget);
  return url.origin === origin ? `${url.pathname}${url.search}` : null;
}

/**
 * Run one client against the intercept and report how its first
 * tools-bearing request, its exit, or the budget settled the race. The client
 * is killed exactly once and the listener closed, with its open connections,
 * before this returns or throws.
 */
export async function interceptModelRequest(options: InterceptOptions): Promise<InterceptOutcome> {
  let origin = '';
  let resolveCaptured: (body: unknown) => void = () => {};
  const captured = new Promise<unknown>((resolve) => {
    resolveCaptured = resolve;
  });
  const server = http.createServer((request, response) => {
    const url = ownPath(request.url ?? '', origin);
    if (url === null) {
      request.resume();
      response.writeHead(403).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      try {
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (bodyTools(body).length > 0) resolveCaptured(body);
      } catch {
        /* a body that is not JSON cannot carry a rendered tool surface */
      }
      const reply = options.reply({ method: request.method ?? '', url });
      if (reply.body === undefined) {
        response.writeHead(reply.status).end();
        return;
      }
      response.writeHead(reply.status, { 'content-type': 'application/json' });
      response.end(reply.body);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  let proc: ManagedProcess | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    proc = await options.launch(origin);
    const client = proc;
    const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), options.timeoutMs);
    });
    return await Promise.race([
      captured.then(
        (body) => ({ body, kind: 'captured', stderrTail: client.stderrTail() }) as const,
      ),
      client.exited.then(
        (exit) =>
          ({
            exit,
            kind: 'exited',
            stderrTail: client.stderrTail(),
            stdoutTail: client.stdoutTail(),
          }) as const,
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
    proc?.kill();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}
