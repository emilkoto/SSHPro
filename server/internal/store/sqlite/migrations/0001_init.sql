-- Timestamps are Unix milliseconds (UTC). Ids are canonical lowercase UUIDs.

CREATE TABLE users (
  id                       TEXT PRIMARY KEY,
  email                    TEXT NOT NULL UNIQUE,
  is_server_admin          INTEGER NOT NULL DEFAULT 0,
  auth_hash                BLOB NOT NULL,   -- HMAC-SHA256(pepper, auth_key)
  recovery_auth_hash       BLOB NOT NULL,   -- HMAC-SHA256(pepper, recovery_auth_key)
  kdf_memory_kib           INTEGER NOT NULL,
  kdf_iterations           INTEGER NOT NULL,
  kdf_parallelism          INTEGER NOT NULL,
  kdf_salt                 BLOB NOT NULL,
  public_key               BLOB NOT NULL,
  enc_private_key          BLOB NOT NULL,
  enc_private_key_recovery BLOB NOT NULL,
  created_at               INTEGER NOT NULL
);

-- One row per signed-in device. Revoking a device deletes its row.
CREATE TABLE devices (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name               TEXT NOT NULL,
  access_hash        BLOB NOT NULL UNIQUE,  -- SHA-256(access token)
  access_expires_at  INTEGER NOT NULL,
  refresh_expires_at INTEGER NOT NULL,
  created_at         INTEGER NOT NULL,
  last_seen_at       INTEGER NOT NULL
);
CREATE INDEX devices_user ON devices(user_id);

-- Current and already-rotated refresh tokens of a device (reuse detection).
CREATE TABLE refresh_tokens (
  token_hash BLOB PRIMARY KEY,              -- SHA-256(refresh token)
  device_id  TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  rotated    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX refresh_tokens_device ON refresh_tokens(device_id);

CREATE TABLE invites (
  id         TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  token_hash BLOB NOT NULL UNIQUE,          -- SHA-256(invite token)
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE teams (
  id          TEXT PRIMARY KEY,
  personal    INTEGER NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  seq         INTEGER NOT NULL DEFAULT 0,   -- head of the change log
  purged_seq  INTEGER NOT NULL DEFAULT 0,   -- highest seq of a purged tombstone
  created_at  INTEGER NOT NULL
);

CREATE TABLE memberships (
  team_id     TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('admin', 'member', 'readonly')),
  wrapped_key BLOB NOT NULL,
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX memberships_user ON memberships(user_id);

CREATE TABLE items (
  team_id     TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  id          TEXT NOT NULL,
  rev         INTEGER NOT NULL,
  seq         INTEGER NOT NULL,
  key_version INTEGER NOT NULL,
  deleted     INTEGER NOT NULL,
  blob        BLOB,                         -- opaque; empty/NULL when deleted
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT NOT NULL,
  PRIMARY KEY (team_id, id)
);
CREATE UNIQUE INDEX items_team_seq ON items(team_id, seq);

-- Idempotency records of applied pushes.
CREATE TABLE applied_changes (
  team_id     TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  change_id   TEXT NOT NULL,
  item_id     TEXT NOT NULL,
  blob_hash   BLOB NOT NULL,
  rev         INTEGER NOT NULL,
  seq         INTEGER NOT NULL,
  key_version INTEGER NOT NULL,
  deleted     INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT NOT NULL,
  PRIMARY KEY (team_id, change_id)
);

-- No foreign keys: events outlive the team they describe.
CREATE TABLE audit_events (
  id             TEXT PRIMARY KEY,
  team_id        TEXT NOT NULL,
  at             INTEGER NOT NULL,
  actor_id       TEXT NOT NULL,
  action         TEXT NOT NULL,
  target_user_id TEXT,
  detail         TEXT
);
CREATE INDEX audit_team_at ON audit_events(team_id, at);
