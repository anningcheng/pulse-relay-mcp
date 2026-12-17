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
        // Cloudflare DO SQLite forbids SQL BEGIN/COMMIT/ROLLBACK statements;
        // DO execution is single-threaded and synchronous statements are already serialized.
        if (/^(BEGIN|COMMIT|ROLLBACK)\b/i.test(stmt)) {
          continue;
        }
        sqlStorage.exec(stmt);
      }
    },

    prepare(sql) {
      return {
        run(...params) {
          const cursor = sqlStorage.exec(sql, ...params);
          // CF DO cursor.rowsWritten counts table + index B-tree writes (can be >1 for a 1-row UPDATE).
          // Query SQLite's native changes() for exact sqlite3_changes() parity with node:sqlite.
          let changes = Number(cursor.rowsWritten ?? 0);
          try {
            const rows = sqlStorage.exec('SELECT changes() AS c').toArray();
            if (rows.length > 0 && typeof rows[0]?.c === 'number') {
              changes = rows[0].c;
            }
          } catch {
            // Fallback to rowsWritten if changes() is unavailable
          }
          return { changes };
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
