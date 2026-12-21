import { buildApp } from './app';
import { env } from './config/env';

async function start(): Promise<void> {
  const app = await buildApp();
  try { await app.listen({ port: env.PORT, host: '0.0.0.0' }); }
  catch (error) { app.log.error(error); process.exitCode = 1; }
}

void start();
