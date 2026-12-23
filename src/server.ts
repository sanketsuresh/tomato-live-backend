import { buildApp } from './app';
import { env } from './config/env';
import { startDispatchWorker, stopDispatchWorker } from './modules/dispatch/dispatch.worker';

async function start(): Promise<void> {
  const app = await buildApp();
  try { await app.listen({ port: env.PORT, host: '0.0.0.0' }); }
  catch (error) { app.log.error(error); process.exitCode = 1; }
  if (!app.server.listening) return;
  startDispatchWorker();

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await stopDispatchWorker();
    await app.close();
  };
  process.once('SIGINT', () => { void shutdown().catch((error) => { app.log.error(error); process.exitCode = 1; }); });
  process.once('SIGTERM', () => { void shutdown().catch((error) => { app.log.error(error); process.exitCode = 1; }); });
}

void start();
