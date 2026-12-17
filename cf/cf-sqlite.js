import { initDatabaseSchema } from '../src/schema.js';

/**
 * Lightweight adapter that wraps Cloudflare Durable Object SQLite (`ctx.storage.sql`)
 * behind the synchronous `node:sqlite` DatabaseSync API (`exec`, `prepare().run()/get()/all()`).
 */
export function createCfSqliteDatabase(sqlStorage) {
  const db = {
    exec(sql) {
      const statements = String(sql)
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const stmt of statements) {
        sqlStorage.exec(stmt);
      }
    },

    prepare(sql) {
      return {
        run(...params) {
          const cursor = sqlStorage.exec(sql, ...params);
          return {
            changes: Number(cursor.rowsWritten ?? 0),
          };
        },
        get(...params) {
          const rows = sqlStorage.exec(sql, ...params).toArray();
          return rows.length > 0 ? rows[0] : undefined;
        },
        all(...params) {
          return sqlStorage.exec(sql, ...params).toArray();
        },
      };
    },

    close() {},
  };

  initDatabaseSchema(db);
  return db;
}
