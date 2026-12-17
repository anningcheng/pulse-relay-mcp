export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS relay_oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_secret_hash TEXT,
  client_name TEXT,
  redirect_uris TEXT NOT NULL,
  grant_types TEXT NOT NULL,
  response_types TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS relay_oauth_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  grant_type TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  redirect_uri TEXT,
  code_challenge TEXT,
  code_challenge_method TEXT,
  resource TEXT,
  family_id TEXT,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (client_id) REFERENCES relay_oauth_clients(client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_relay_oauth_grants_token_hash ON relay_oauth_grants(token_hash);
CREATE INDEX IF NOT EXISTS idx_relay_oauth_grants_family_id ON relay_oauth_grants(family_id);
CREATE INDEX IF NOT EXISTS idx_relay_oauth_grants_expires_at ON relay_oauth_grants(expires_at);

CREATE TABLE IF NOT EXISTS relay_event_subs (
  subscription_id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL,
  encrypted_target TEXT NOT NULL,
  encrypted_secret TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_relay_event_subs_event_name ON relay_event_subs(event_name);

CREATE TABLE IF NOT EXISTS relay_worker_bindings (
  id INTEGER PRIMARY KEY,
  worker_hash TEXT UNIQUE NOT NULL,
  session_hash TEXT NOT NULL,
  agent_name TEXT UNIQUE NOT NULL,
  model_id TEXT NOT NULL,
  reasoning_effort TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_relay_worker_bindings_session_hash ON relay_worker_bindings(session_hash);
`;

export function initDatabaseSchema(db) {
  db.exec(SCHEMA_SQL);
  const subCols = db.prepare('PRAGMA table_info(relay_event_subs)').all();
  if (!subCols.some((col) => col.name === 'expires_at')) {
    db.exec('ALTER TABLE relay_event_subs ADD COLUMN expires_at INTEGER;');
  }
}
