import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flociFetchJson, resolveGcpConfig } from '../src/gcp/config';

const mockSubscription = new EventEmitter() as EventEmitter & {
  close: ReturnType<typeof vi.fn>;
};
mockSubscription.close = vi.fn(async () => undefined);

const mockTopic = {
  publishMessage: vi.fn(async () => 'msg-1'),
};

vi.mock('@google-cloud/pubsub', () => ({
  PubSub: class {
    topic() {
      return mockTopic;
    }
    subscription() {
      return mockSubscription;
    }
    async close() {
      return undefined;
    }
  },
}));

import { createPubSubClient } from '../src/gcp/pubsub';

describe('flociFetchJson timeout', () => {
  it('aborts stalled requests after timeoutMs', async () => {
    const pendingResponses: ServerResponse[] = [];
    const server = createServer((_req, res) => {
      pendingResponses.push(res);
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }

    try {
      await expect(
        flociFetchJson(`http://127.0.0.1:${address.port}/hang`, 'floci', {
          timeoutMs: 50,
        }),
      ).rejects.toMatchObject({
        name: expect.stringMatching(/^(TimeoutError|AbortError)$/),
      });
    } finally {
      for (const res of pendingResponses) {
        res.destroy();
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});

describe('Pub/Sub subscribeBookingEvents error handling', () => {
  afterEach(() => {
    mockSubscription.removeAllListeners();
    mockSubscription.close.mockClear();
    vi.restoreAllMocks();
  });

  it('attaches error listener, forwards stream errors to onError, and removes listeners on close', async () => {
    const client = createPubSubClient(resolveGcpConfig({}));
    const onError = vi.fn();

    const sub = client.subscribeBookingEvents(
      'test-sub',
      async () => undefined,
      onError,
    );

    expect(mockSubscription.listenerCount('message')).toBe(1);
    expect(mockSubscription.listenerCount('error')).toBe(1);

    const streamErr = new Error('transient gRPC failure');
    mockSubscription.emit('error', streamErr);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(streamErr);

    await sub.close();
    expect(mockSubscription.listenerCount('message')).toBe(0);
    expect(mockSubscription.listenerCount('error')).toBe(0);
    expect(mockSubscription.close).toHaveBeenCalledTimes(1);
  });

  it('uses safe default error logging when onError is omitted', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const client = createPubSubClient(resolveGcpConfig({}));

    const sub = client.subscribeBookingEvents('test-sub', async () => undefined);
    expect(() => mockSubscription.emit('error', new Error('boom'))).not.toThrow();
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0]?.[0])).toContain('boom');

    await sub.close();
  });

  it('forwards handler rejections to onError before calling nack()', async () => {
    const client = createPubSubClient(resolveGcpConfig({}));
    const calls: string[] = [];
    const onError = vi.fn(() => {
      calls.push('onError');
    });
    const handlerErr = new Error('bad payload');

    const sub = client.subscribeBookingEvents(
      'test-sub',
      async () => {
        throw handlerErr;
      },
      onError,
    );

    const message = {
      data: Buffer.from('{}', 'utf8'),
      attributes: {},
      ack: vi.fn(),
      nack: vi.fn(() => {
        calls.push('nack');
      }),
    };

    mockSubscription.emit('message', message);
    await new Promise((resolveTick) => setImmediate(resolveTick));

    expect(onError).toHaveBeenCalledWith(handlerErr);
    expect(message.nack).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['onError', 'nack']);

    await sub.close();
  });
});

describe('telemetry subpath export and lazy fastify loading', () => {
  const sharedDir = resolve(__dirname, '..');

  it('exposes ./telemetry subpath export and resolves under tsconfig.base.json moduleResolution', () => {
    const pkg = JSON.parse(readFileSync(resolve(sharedDir, 'package.json'), 'utf8')) as {
      exports: Record<string, { types: string; default: string }>;
      typesVersions: Record<string, Record<string, string[]>>;
    };
    expect(pkg.exports['./telemetry']).toEqual({
      types: './dist/telemetry.d.ts',
      default: './dist/telemetry.js',
    });
    expect(pkg.typesVersions['*']?.telemetry).toEqual(['./dist/telemetry.d.ts']);

    const tsconfigPath = resolve(sharedDir, '..', 'tsconfig.base.json');
    const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    expect(configFile.error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(
      configFile.config,
      ts.sys,
      resolve(sharedDir, '..'),
    );
    expect(parsed.errors).toEqual([]);

    const expectedDeclPath = resolve(sharedDir, 'dist', 'telemetry.d.ts');
    const linkedDeclPath = resolve(
      sharedDir,
      '..',
      'node_modules',
      '@ota',
      'shared',
      'dist',
      'telemetry.d.ts',
    );
    const sourceTelemetryPath = resolve(sharedDir, 'src', 'telemetry.ts');
    const normalize = (p: string) =>
      process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
    const virtualDeclPaths = new Set([
      normalize(expectedDeclPath),
      normalize(linkedDeclPath),
    ]);
    const resolutionHost: ts.ModuleResolutionHost = {
      fileExists: (filePath) =>
        ts.sys.fileExists(filePath) ||
        (virtualDeclPaths.has(normalize(filePath)) &&
          ts.sys.fileExists(sourceTelemetryPath)),
      readFile: (filePath) => ts.sys.readFile(filePath),
      directoryExists: (dirPath) => ts.sys.directoryExists(dirPath),
      getCurrentDirectory: () => ts.sys.getCurrentDirectory(),
      getDirectories: (dirPath) => ts.sys.getDirectories(dirPath),
      realpath: ts.sys.realpath ? (p) => ts.sys.realpath!(p) : undefined,
    };

    const containingFile = resolve(sharedDir, '..', 'mock-suppliers', 'src', 'index.ts');
    const resolution = ts.resolveModuleName(
      '@ota/shared/telemetry',
      containingFile,
      parsed.options,
      resolutionHost,
    );
    expect(resolution.resolvedModule?.resolvedFileName).toBeDefined();
    expect(virtualDeclPaths.has(normalize(resolution.resolvedModule!.resolvedFileName))).toBe(
      true,
    );
  });

  it('does not eagerly load fastify when importing @ota/shared index', () => {
    const script = [
      "const shared = require('./src/index.ts');",
      "const fastifyPath = require.resolve('fastify');",
      'const before = Object.prototype.hasOwnProperty.call(require.cache, fastifyPath);',
      "const app = shared.createServiceApp({ serviceName: 'lazy-check', readinessCheck: async () => true });",
      'const after = Object.prototype.hasOwnProperty.call(require.cache, fastifyPath);',
      'app.close().then(() => { console.log(JSON.stringify({ before, after })); });',
    ].join(' ');

    const output = execFileSync(process.execPath, ['-r', 'tsx', '-e', script], {
      cwd: sharedDir,
      encoding: 'utf8',
    }).trim();

    expect(JSON.parse(output)).toEqual({ before: false, after: true });
  });
});
