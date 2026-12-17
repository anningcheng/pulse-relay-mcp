import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { createApp } from './app.js';

const config = loadConfig(process.env);
const dbPath = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.resolve(process.cwd(), 'data', 'pulse-relay.sqlite');

mkdirSync(path.dirname(dbPath), { recursive: true });
const db = openDatabase(dbPath);
const telemetryPersistPath = path.join(path.dirname(dbPath), 'recent-tasks.json');
const app = createApp(db, config, { telemetryPersistPath });

const server = app.listen(config.PORT, config.HOST, () => {
  console.log(
    `[pulse-relay] listening on http://${config.HOST}:${config.PORT} (public: ${config.PUBLIC_URL})`
  );
});
const wsRuntime = app.attachWebSockets?.(server);

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[pulse-relay] received ${signal}, shutting down gracefully...`);

  const forceTimer = setTimeout(() => {
    console.error('[pulse-relay] graceful shutdown timed out, forcing exit');
    try {
      db.close?.();
    } catch {}
    process.exit(1);
  }, 10_000);
  forceTimer.unref?.();

  try {
    wsRuntime?.close?.();
  } catch (err) {
    console.error('[pulse-relay] error closing websockets:', err?.message || err);
  }

  try {
    app.scheduler?.close?.();
  } catch (err) {
    console.error('[pulse-relay] error closing scheduler:', err?.message || err);
  }

  try {
    app.telemetry?.flush?.();
  } catch (err) {
    console.error('[pulse-relay] error flushing telemetry:', err?.message || err);
  }

  server.close(() => {
    try {
      db.close?.();
    } catch (err) {
      console.error('[pulse-relay] error closing database:', err?.message || err);
    }
    clearTimeout(forceTimer);
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
