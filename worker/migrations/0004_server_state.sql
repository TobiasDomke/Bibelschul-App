-- Facts about this database as a whole. 'epoch' is a random identifier (32 hex
-- characters) that changes whenever a backup is restored, so devices notice
-- that the history of their account was replaced. The home server creates it at
-- startup; without it (former Cloudflare service) devices compare revisions only.
CREATE TABLE IF NOT EXISTS server_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
