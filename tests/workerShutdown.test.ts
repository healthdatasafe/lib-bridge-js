import assert from 'node:assert/strict';
import cluster, { type Worker } from 'node:cluster';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installWorkerShutdown, stopPlugin } from '../src/lib/workerShutdown.ts';
import { stopWorkers } from '../src/lib/stopWorkers.ts';

const silent = { info: () => {}, warn: () => {} };

/** B-2026-12-01-38: on SIGTERM / SIGINT a worker runs its plugin's stop() (bounded) before it exits */
describe('[WSD] worker shutdown', () => {
  it('[WSD1] stopPlugin: stopped, timeout, failed, and no stop()', async () => {
    assert.deepEqual(await stopPlugin({ stop: async () => {} }, 500), { result: 'stopped' });
    assert.deepEqual(await stopPlugin({ stop: () => new Promise(() => {}) }, 30), { result: 'timeout' });
    const failed = await stopPlugin({ stop: async () => { throw new Error('boom'); } }, 500);
    assert.equal(failed.result, 'failed');
    assert.equal((failed.error as Error).message, 'boom');
    assert.deepEqual(await stopPlugin(undefined, 500), { result: 'stopped' });
    assert.deepEqual(await stopPlugin({}, 500), { result: 'stopped' });
  });

  it('[WSD2] the first signal stops the plugin once, then exits 0; a repeated signal is ignored', async () => {
    const target = new EventEmitter();
    let stops = 0;
    const exits: number[] = [];
    const exited = new Promise<void>(resolve => {
      installWorkerShutdown({
        plugin: { stop: async () => { stops++; await new Promise(resolve => setTimeout(resolve, 20)); } },
        timeoutMs: 500,
        logger: silent,
        exit: (code) => { exits.push(code); resolve(); },
        target: target as any
      });
    });
    target.emit('SIGTERM', 'SIGTERM');
    target.emit('SIGINT', 'SIGINT');
    target.emit('SIGTERM', 'SIGTERM');
    await exited;
    assert.equal(stops, 1);
    assert.deepEqual(exits, [0]);
  });

  it('[WSD3] a stop() that hangs or fails is logged, and the worker still exits 0', async () => {
    for (const stop of [() => new Promise<void>(() => {}), async () => { throw new Error('nope'); }]) {
      const target = new EventEmitter();
      const warns: string[] = [];
      const code = await new Promise<number>(resolve => {
        installWorkerShutdown({ plugin: { stop }, timeoutMs: 30, logger: { info: () => {}, warn: (m) => warns.push(m) }, exit: resolve, target: target as any });
        target.emit('SIGTERM', 'SIGTERM');
      });
      assert.equal(code, 0);
      assert.equal(warns.length, 1);
    }
  });

  it('[WSD4] the telemetry flush runs after the plugin stop and before the exit; a hung flush is bounded and logged (B-2026-12-12-1)', async () => {
    const order: string[] = [];
    const target = new EventEmitter();
    await new Promise<void>(resolve => {
      installWorkerShutdown({
        plugin: { stop: async () => { await new Promise(resolve => setTimeout(resolve, 10)); order.push('plugin'); } },
        timeoutMs: 500,
        logger: silent,
        flush: async () => { order.push('flush'); },
        exit: (code) => { order.push(`exit ${code}`); resolve(); },
        target: target as any
      });
      target.emit('SIGTERM', 'SIGTERM');
    });
    assert.deepEqual(order, ['plugin', 'flush', 'exit 0']);

    const hung = new EventEmitter();
    const warns: string[] = [];
    const code = await new Promise<number>(resolve => {
      installWorkerShutdown({ timeoutMs: 500, flush: () => new Promise<void>(() => {}), flushTimeoutMs: 30, logger: { info: () => {}, warn: (m) => warns.push(m) }, exit: resolve, target: hung as any });
      hung.emit('SIGTERM', 'SIGTERM');
    });
    assert.equal(code, 0);
    assert.equal(warns.length, 1);
    assert.match(warns[0] ?? '', /telemetry flush did not end within 30 ms/);
  });

  describe('[WSDC] with a real cluster worker', function () {
    this.timeout(10000);
    const here = path.dirname(fileURLToPath(import.meta.url));

    function fork (env: Record<string, string>): Promise<{ worker: Worker; msgs: any[] }> {
      cluster.setupPrimary({ exec: path.join(here, 'helpers/workerShutdownWorker.ts'), silent: true });
      const worker = cluster.fork(env);
      const msgs: any[] = [];
      return new Promise(resolve => {
        worker.on('message', (m: any) => {
          msgs.push(m);
          if (m?.cmd === 'ready') resolve({ worker, msgs });
        });
      });
    }

    it('[WSDC1] the master\'s SIGTERM runs the plugin\'s stop() to its end before the worker exits', async () => {
      const { worker, msgs } = await fork({ STOP_MS: '300', TIMEOUT_MS: '2000' });
      const res = await stopWorkers([worker], 'SIGTERM', 3000);
      assert.deepEqual(res, { killed: 0 });
      assert.deepEqual(msgs.map(m => m.cmd), ['ready', 'stop-start', 'stop-end']);
    });

    it('[WSDC2] a stop() longer than the bound: the worker exits on its own at the bound, before the master kills it', async () => {
      const { worker, msgs } = await fork({ STOP_MS: '5000', TIMEOUT_MS: '200' });
      const res = await stopWorkers([worker], 'SIGTERM', 3000);
      assert.deepEqual(res, { killed: 0 });
      assert.deepEqual(msgs.map(m => m.cmd), ['ready', 'stop-start', 'warn']);
    });
  });
});
