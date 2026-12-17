-- GameWars 独立服务端初始 STRICT Schema（幂等请求、认证会话、分片秒玩游戏、云存档与创作者社交）

CREATE TABLE mutation_requests (
  principal TEXT NOT NULL,
  request_key TEXT NOT NULL CHECK (length(request_key) BETWEEN 8 AND 128),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  operation_id TEXT NOT NULL UNIQUE,
  status INTEGER NOT NULL CHECK (status IN (200, 201, 404, 409)),
  response TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(response)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (principal, request_key)
) STRICT;

CREATE TABLE auth_transactions (
  state_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  verifier TEXT NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1)),
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX auth_transactions_expiry ON auth_transactions(expires_at);

CREATE TABLE auth_sessions (
  session_hash TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  access_token TEXT NOT NULL,
  csrf_hash TEXT NOT NULL,
  browser_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX auth_sessions_expiry ON auth_sessions(expires_at);

CREATE TABLE games (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL CHECK (length(owner) BETWEEN 1 AND 200),
  slug TEXT NOT NULL UNIQUE CHECK (length(slug) BETWEEN 2 AND 64),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  summary TEXT NOT NULL CHECK (length(summary) <= 240),
  orientation TEXT NOT NULL CHECK (orientation IN ('portrait', 'landscape', 'adaptive')),
  controls_json TEXT NOT NULL CHECK (length(controls_json) BETWEEN 2 AND 128 AND json_valid(controls_json)),
  state TEXT NOT NULL CHECK (state IN ('active', 'closed')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX games_owner ON games(owner, id);

CREATE TABLE game_blobs (
  sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 33554432),
  content_type TEXT NOT NULL CHECK (length(content_type) BETWEEN 3 AND 128),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms BETWEEN 10000 AND 15000),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE game_versions (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 64),
  game_revision INTEGER NOT NULL CHECK (game_revision >= 1),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  summary TEXT NOT NULL CHECK (length(summary) <= 240),
  orientation TEXT NOT NULL CHECK (orientation IN ('portrait', 'landscape', 'adaptive')),
  controls_json TEXT NOT NULL CHECK (json_valid(controls_json)),
  entry_path TEXT NOT NULL CHECK (length(entry_path) BETWEEN 1 AND 180),
  total_bytes INTEGER NOT NULL CHECK (total_bytes BETWEEN 1 AND 1073741824),
  file_count INTEGER NOT NULL CHECK (file_count BETWEEN 1 AND 512),
  boot_files_json TEXT NOT NULL CHECK (json_valid(boot_files_json)),
  overview_clip_json TEXT CHECK (overview_clip_json IS NULL OR json_valid(overview_clip_json)),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
  state TEXT NOT NULL CHECK (state IN ('uploading', 'pending_review', 'approved', 'rejected', 'withdrawn')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
  reviewer TEXT,
  review_decision TEXT CHECK (review_decision IS NULL OR review_decision IN ('approved', 'rejected')),
  review_reason TEXT,
  verified_slices_json TEXT CHECK (verified_slices_json IS NULL OR json_valid(verified_slices_json)),
  reviewed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(game_id, label)
) STRICT;

CREATE INDEX game_versions_game ON game_versions(game_id, id);
CREATE INDEX game_versions_review_queue ON game_versions(state, id);

CREATE TABLE game_version_files (
  version_id TEXT NOT NULL REFERENCES game_versions(id),
  path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 180),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 33554432),
  content_type TEXT NOT NULL CHECK (length(content_type) BETWEEN 3 AND 128),
  PRIMARY KEY (version_id, path)
) STRICT;

CREATE INDEX game_version_files_sha ON game_version_files(version_id, sha256);

CREATE TABLE game_version_slices (
  version_id TEXT NOT NULL REFERENCES game_versions(id),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 2),
  slice_id TEXT NOT NULL CHECK (length(slice_id) BETWEEN 1 AND 64),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  loadout_tags_json TEXT NOT NULL CHECK (json_valid(loadout_tags_json)),
  clip_path TEXT NOT NULL CHECK (length(clip_path) BETWEEN 1 AND 180),
  duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 10000 AND 15000),
  preload_files_json TEXT NOT NULL CHECK (json_valid(preload_files_json)),
  preload_bytes INTEGER NOT NULL CHECK (preload_bytes BETWEEN 1 AND 26214400),
  preset_path TEXT NOT NULL CHECK (length(preset_path) BETWEEN 1 AND 180),
  PRIMARY KEY (version_id, slice_id),
  UNIQUE(version_id, ordinal)
) STRICT;

CREATE TABLE game_publications (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL UNIQUE REFERENCES games(id),
  version_id TEXT NOT NULL REFERENCES game_versions(id),
  version_revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('published', 'unlisted')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
  published_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX game_publications_feed ON game_publications(state, id);

CREATE TABLE game_preview_tickets (
  ticket_sha256 TEXT PRIMARY KEY CHECK (length(ticket_sha256) = 64),
  version_id TEXT NOT NULL REFERENCES game_versions(id),
  principal TEXT NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX game_preview_tickets_expiry ON game_preview_tickets(expires_at);

CREATE TABLE game_saves (
  principal TEXT NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  game_id TEXT NOT NULL REFERENCES games(id),
  slot TEXT NOT NULL CHECK (length(slot) BETWEEN 1 AND 64),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 2097152),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  object_key TEXT NOT NULL CHECK (length(object_key) BETWEEN 1 AND 240),
  client_platform TEXT NOT NULL CHECK (client_platform IN ('web', 'ios', 'android', 'ipados', 'android-tablet', 'pc')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (principal, game_id, slot)
) STRICT;

CREATE TABLE game_events (
  operation_id TEXT PRIMARY KEY REFERENCES mutation_requests(operation_id),
  game_id TEXT NOT NULL REFERENCES games(id),
  version_id TEXT,
  actor TEXT NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
  action TEXT NOT NULL CHECK (action IN (
    'game_created',
    'version_created',
    'version_submitted',
    'version_reviewed',
    'version_withdrawn',
    'game_published',
    'game_unlisted'
  )),
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE game_creators (
  id TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  owner TEXT NOT NULL UNIQUE CHECK (length(owner) BETWEEN 1 AND 200),
  display_name TEXT NOT NULL DEFAULT 'GameWars 创作者' CHECK (length(display_name) BETWEEN 1 AND 48),
  bio TEXT NOT NULL DEFAULT '' CHECK (length(bio) <= 200)
) STRICT;

CREATE TABLE game_reactions (
  principal TEXT NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  kind TEXT NOT NULL CHECK (kind IN ('like', 'bookmark')),
  game_id TEXT NOT NULL REFERENCES games(id),
  PRIMARY KEY (principal, kind, game_id)
) STRICT;

CREATE INDEX game_reactions_counts ON game_reactions(game_id, kind);

CREATE TABLE game_creator_follows (
  principal TEXT NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  creator_id TEXT NOT NULL REFERENCES game_creators(id),
  PRIMARY KEY (principal, creator_id)
) STRICT;
