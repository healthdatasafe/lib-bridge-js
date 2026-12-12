import boiler from 'dev-boiler';
import path from 'path';
import fs from 'fs';
import { createRequire } from 'module';
import express from 'express';
import type { Application } from 'express';

import { init as pryvServiceInit } from './lib/pryvService.ts';
import { init as bridgeAccountInit } from './lib/bridgeAccount.ts';
import { init as onboardInit } from './methods/onboard.ts';
import * as checkAuth from './middlewares/checkAuth.ts';
import { corsMiddleware } from './middlewares/cors.ts';
import * as plugins from './lib/plugins.ts';
import accountRouter from './routes/accountRoute.ts';
import userRouter from './routes/userRoute.ts';
import { expressErrorHandler } from './errors/index.ts';
import loggerMiddleware from './middlewares/logger.ts';
import { observabilityTiming, initBridgeObservability, type ObsHolder } from './lib/observability.ts';
import type PluginBridge from './lib/PluginBridge.ts';

const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf-8'));

const { getLogger, getConfig } = boiler;
let _logger: ReturnType<typeof getLogger> | null = null;
function logger () { return _logger || (_logger = getLogger('server')); }

const require = createRequire(import.meta.url);

// list (in order) async methods to be called.
const initAsyncComponents = [
  pryvServiceInit,
  bridgeAccountInit,
  checkAuth.init
];

let app: Application | null = null;
let observability: { stop: () => Promise<void> } | null = null;

/**
 * Flush and stop the telemetry emitter (0.33.7, B-2026-12-12-1): its open window is exported, then the timer cleared.
 * A worker calls it on SIGTERM / SIGINT after its plugin's `stop()`; without it every restart lost the window's calls.
 * Idempotent; nothing to do when observability is off.
 */
async function stopObservability (): Promise<void> {
  const handle = observability;
  observability = null;
  if (handle != null) await handle.stop();
}

/**
 * The legacy partner-onboarding routes (`/user/*`, `/account/errors`) serve a partner backend
 * that onboards users through the bridge and receives a webhook. Only a bridge configured with
 * `partnerAuthToken` has one (chartneo); without it every partner-only route refuses all callers
 * anyway, and the anonymous `GET /user/onboard/finalize/:id` was the B-2026-09-24-1 SSRF site,
 * so nothing is mounted (B-2026-10-14-6). Returns whether the routes were mounted.
 */
function mountPartnerRoutes (target: Application, enabled: boolean): boolean {
  if (!enabled) {
    logger().info('No partnerAuthToken: partner onboarding routes (/user, /account) not mounted');
    return false;
  }
  target.use('/account', accountRouter);
  target.use('/user', userRouter);
  return true;
}

/**
 * Create a configured Express app with the given plugin.
 * App is a singleton — subsequent calls return the same instance.
 */
async function createBridgeApp (plugin?: PluginBridge): Promise<Application> {
  if (app != null) return app;
  // initalize singletons & configs
  for (const init of initAsyncComponents) {
    await init();
  }

  const newApp = express();

  const config = await getConfig();
  newApp.use(corsMiddleware(config.get('server:corsOrigins'), logger()));
  newApp.use(express.json());

  // Aggregate telemetry (plan 88): time every request; the emitter is built
  // after routes are registered and read live through the holder.
  const obsHolder: ObsHolder = { obs: null };
  newApp.use(observabilityTiming(obsHolder));

  // keep first
  newApp.use(loggerMiddleware);
  newApp.use(checkAuth.checkIfPartner);

  // `commit` / `image` come from the CI-built image's env (plan 102 template); absent under a
  // `git push` build, so dev-deploy's status.mjs can compare commits, not only versions.
  const buildInfo: Record<string, string> = {};
  for (const [key, env] of [['commit', 'SOURCE_COMMIT'], ['image', 'IMAGE_VERSION']] as const) {
    const v = process.env[env];
    if (v != null && v !== '' && v !== 'unknown') buildInfo[key] = v;
  }
  newApp.get('/status', (_req, res) => {
    res.json({ status: 'ok', name: pkg.name, version: pkg.version, ...buildInfo, uptime: Math.floor(process.uptime()) });
  });

  const partnerOnboarding = mountPartnerRoutes(newApp, checkAuth.isPartnerConfigured());

  // init plugin, then onboard (needs plugin permissions)
  await plugins.initWithExpressApp(newApp, plugin);
  if (partnerOnboarding) await onboardInit();

  // ------------ must be last ------- //
  newApp.use(expressErrorHandler);

  // Routes (incl. plugin routes) are all registered now — build the emitter
  // from their patterns. No-op when no collector endpoint is configured.
  // 0.33.7 (B-2026-12-12-1): keep the handle so a worker's stop flushes the open window (`stopObservability`)
  observability = await initBridgeObservability(newApp, pkg, obsHolder, {
    methods: plugin?.observabilityMethods,
    errorCodes: plugin?.observabilityErrors
  });

  app = newApp;
  return app;
}

/* c8 ignore start - Cannot be tested with supertest */
/**
 * Launch a server instance with the given plugin.
 */
async function launch (plugin?: PluginBridge): Promise<Application> {
  const currentApp = await createBridgeApp(plugin);
  const config = await getConfig();
  const configServer = config.get<{ port?: number; host?: string }>('server');
  const port = configServer.port || 7432;
  if (process.env.BACKLOOP) {
    const https = await import('https');
    const { httpsOptionsPromise } = require('backloop.dev');
    const httpsOptions = await httpsOptionsPromise();
    https.createServer(httpsOptions, currentApp).listen(port);
    config.set('baseURL', 'https://mira.backloop.dev:' + port);
  } else {
    const host = configServer.host || '127.0.0.1';
    await new Promise<void>((resolve) => { currentApp.listen(port, host, resolve); });
    logger().info(`Listening ${host} on port ${port} in mode ${currentApp.get('env')}`);
  }
  return currentApp;
}
/* c8 ignore stop */

// Legacy alias
const getApp = createBridgeApp;

export { launch, createBridgeApp, getApp, mountPartnerRoutes, stopObservability };
