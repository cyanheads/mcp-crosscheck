/**
 * @file src/ground-truth.test.ts
 * How long a ground-truth session waits: as long as the run's timeout, never
 * the SDK's own 60 s per request. The surface it captures is covered end to end
 * in tests/e2e/hermetic.test.ts.
 */
import { afterEach, describe, expect, jest, test } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { captureGroundTruth } from './ground-truth.js';

const PAST_SDK_DEFAULT_MS = 61_000;

/** A server that holds its answer to `held` until told to give it, and answers everything else at once. */
async function holding(held: string) {
  const arrived = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const results: Record<string, unknown> = {
    initialize: {
      capabilities: { tools: {} },
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'slow', version: '1.0.0' },
    },
    'tools/list': { tools: [{ inputSchema: { type: 'object' }, name: 'echo' }] },
  };
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', async () => {
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const { id, method } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (id === undefined) {
        response.writeHead(202).end();
        return;
      }
      if (method === held) {
        arrived.resolve();
        await answer.promise;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id, jsonrpc: '2.0', result: results[method] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    answer: answer.resolve,
    arrived: arrived.promise,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
    target: {
      kind: 'http',
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    } as const,
  };
}

afterEach(() => {
  jest.useRealTimers();
});

describe('captureGroundTruth', () => {
  for (const held of ['initialize', 'tools/list']) {
    test(`waits past the SDK's 60 s for ${held} when the timeout allows it`, async () => {
      const server = await holding(held);
      jest.useFakeTimers();
      try {
        const captured = captureGroundTruth(server.target, PAST_SDK_DEFAULT_MS + 30_000);
        // Settled into a value, so a rejection while the clock moves is seen here and not as unhandled.
        const outcome = captured.then(
          (groundTruth) => groundTruth.tools.map((tool) => tool.name),
          (error: unknown) => String(error),
        );
        await server.arrived;
        jest.advanceTimersByTime(PAST_SDK_DEFAULT_MS);
        server.answer();
        expect(await outcome).toEqual(['echo']);
      } finally {
        server.close();
      }
    });

    test(`gives up on ${held} at its own timeout, and says so`, async () => {
      const server = await holding(held);
      jest.useFakeTimers();
      try {
        const outcome = captureGroundTruth(server.target, 90_000).catch((error: unknown) =>
          String(error),
        );
        await server.arrived;
        jest.advanceTimersByTime(90_000);
        expect(await outcome).toBe('Error: ground-truth client timed out after 90000ms');
      } finally {
        server.close();
      }
    });
  }
});
