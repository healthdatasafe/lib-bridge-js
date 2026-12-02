import { installWorkerShutdown } from '../../src/lib/workerShutdown.ts';

/**
 * Cluster worker for tests/workerShutdown.test.ts: a plugin whose stop() takes `STOP_MS` and reports to the primary.
 */
const stopMs = Number(process.env.STOP_MS ?? '0');
installWorkerShutdown({
  plugin: {
    stop: async () => {
      process.send!({ cmd: 'stop-start' });
      await new Promise(resolve => setTimeout(resolve, stopMs));
      process.send!({ cmd: 'stop-end' });
    }
  },
  timeoutMs: Number(process.env.TIMEOUT_MS ?? '2000'),
  logger: { info: () => {}, warn: (m) => process.send!({ cmd: 'warn', m }) }
});
process.send!({ cmd: 'ready' });
setInterval(() => {}, 1000);
