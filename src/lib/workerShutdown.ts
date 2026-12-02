/**
 * Clean stop of a cluster worker (B-2026-12-01-38). The master forwards SIGTERM / SIGINT to its workers and waits for
 * them (stopWorkers.ts); without a handler a worker exits at once and its plugin never runs `stop()`, so whatever the
 * plugin holds outside the process (the Reader engine's account lease) is only freed when it expires. On the first
 * signal the worker runs the plugin's `stop()`, at most `timeoutMs`, then exits. Later signals are ignored: the master
 * kills a worker still running at its own bound.
 */

/** The part of a plugin this uses */
export interface StoppablePlugin {
  stop? (): Promise<void>;
}

/** The part of `process` this uses */
export interface SignalTarget {
  on (event: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
}

export type PluginStopResult = 'stopped' | 'timeout' | 'failed';

/** Runs the plugin's `stop()`, bounded by `timeoutMs` (no plugin, or no `stop()`: 'stopped' at once) */
export function stopPlugin (plugin: StoppablePlugin | undefined, timeoutMs: number): Promise<{ result: PluginStopResult; error?: unknown }> {
  if (plugin?.stop == null) return Promise.resolve({ result: 'stopped' });
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({ result: 'timeout' }), Math.max(0, timeoutMs));
    Promise.resolve().then(() => plugin.stop!()).then(
      () => { clearTimeout(timer); resolve({ result: 'stopped' }); },
      (error: unknown) => { clearTimeout(timer); resolve({ result: 'failed', error }); }
    );
  });
}

/** Installs the SIGTERM / SIGINT handler of a worker */
export function installWorkerShutdown (opts: {
  plugin?: StoppablePlugin;
  timeoutMs: number;
  logger: { info (m: string): void; warn (m: string): void };
  exit?: (code: number) => void;
  target?: SignalTarget;
}): void {
  const { plugin, timeoutMs, logger } = opts;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const target = opts.target ?? process;
  let stopping = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    logger.info(`Worker ${process.pid} received ${signal}; stopping the plugin, at most ${timeoutMs} ms`);
    stopPlugin(plugin, timeoutMs).then(({ result, error }) => {
      if (result === 'timeout') logger.warn(`Worker ${process.pid}: the plugin's stop() did not end within ${timeoutMs} ms`);
      if (result === 'failed') logger.warn(`Worker ${process.pid}: the plugin's stop() failed: ${(error as Error)?.message ?? String(error)}`);
      exit(0);
    }, () => exit(0));
  };
  target.on('SIGTERM', onSignal);
  target.on('SIGINT', onSignal);
}
