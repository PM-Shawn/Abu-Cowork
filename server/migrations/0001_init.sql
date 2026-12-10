-- Schema version 1 of the Abu server database (task brief §6.6).
-- Times are integer milliseconds, JSON fields are TEXT, `*_ref` columns hold `secrets.id`.

CREATE TABLE server_identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  endpoint_secret_ref TEXT NOT NULL REFERENCES secrets(id),
  endpoint_id TEXT NOT NULL,
  address_key_ref TEXT NOT NULL REFERENCES secrets(id),
  address_label TEXT NOT NULL,
  name TEXT NOT NULL,
  primary_relay TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('desktop', 'mobile', 'web')),
  model TEXT,
  platform TEXT,
  app_version TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  paired_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  removed_at INTEGER
);

CREATE TABLE pairing_codes (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('code', 'mobileInvite')),
  channel TEXT NOT NULL,
  password_ref TEXT REFERENCES secrets(id),
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  outcome TEXT CHECK (outcome IN ('paired', 'wrongPassword', 'expired', 'replaced')),
  created_by_device_id TEXT
);
CREATE INDEX pairing_codes_channel ON pairing_codes (channel);

CREATE TABLE gate_operations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL CHECK(action IN ('add','remove')),
  public_key TEXT NOT NULL,
  device_id TEXT NOT NULL,
  relay_url TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE TABLE request_results (
  device_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(device_id, request_id)
);
CREATE INDEX request_results_time ON request_results(created_at);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by_device_id TEXT
);

CREATE TABLE secrets (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  location TEXT NOT NULL CHECK (location IN ('cloud', 'device')),
  device_id TEXT,
  origin_device_id TEXT,
  origin_path TEXT,
  workspace_kind TEXT CHECK (workspace_kind IN ('upload', 'cloudFolder', 'empty')),
  workspace_id TEXT,
  permission_mode TEXT,
  model TEXT,
  status TEXT NOT NULL,
  write_back_pending INTEGER NOT NULL DEFAULT 0,
  result_revision INTEGER NOT NULL DEFAULT 0 CHECK (result_revision >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE conversation_mirrors (
  conversation_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  received_lines INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, device_id)
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('user', 'goal', 'schedule', 'trigger', 'handoff', 'resume')),
  state TEXT NOT NULL CHECK (state IN ('queued','uploading','running','waiting','retrying','finished','failed','stopped','stoppedForHandoff')),
  waiting_for TEXT CHECK (waiting_for IN ('approval','question','localStep','login','verification','payment','outcome')),
  state_revision INTEGER,
  env_state TEXT NOT NULL DEFAULT 'none' CHECK (env_state IN ('none', 'running', 'paused', 'reclaimed')),
  stop_at_step_boundary INTEGER NOT NULL DEFAULT 0,
  catchup INTEGER NOT NULL DEFAULT 0,
  created_by_device_id TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  error TEXT
);
CREATE INDEX runs_conversation ON runs (conversation_id);

CREATE TABLE run_queue (
  run_id TEXT NOT NULL UNIQUE,
  enqueued_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  enqueued_at INTEGER NOT NULL
);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  tool_use_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail TEXT,
  revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'allowed', 'denied', 'cancelled')),
  decided_by TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL,
  reminded_at INTEGER,
  rereminded_at INTEGER
);

CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  tool_use_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  revision INTEGER NOT NULL,
  state TEXT NOT NULL,
  answer TEXT,
  answered_by TEXT,
  answered_at INTEGER,
  created_at INTEGER NOT NULL,
  reminded_at INTEGER,
  rereminded_at INTEGER
);

CREATE TABLE external_ops (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  tool_use_id TEXT NOT NULL UNIQUE,
  tool_name TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  user_text TEXT,
  state TEXT NOT NULL CHECK (state IN ('started', 'completed', 'uncertain', 'resolved')),
  result TEXT,
  resolution TEXT CHECK (resolution IN ('completed', 'retry', 'stop')),
  revision INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  completed_at INTEGER
);

-- Background commands of a task environment (`env.job.*`): the record `EnvBackgroundJobs`
-- keeps, output tail included, so a command a restart cut off reads as interrupted.
CREATE TABLE background_jobs (
  job_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  record TEXT NOT NULL
);

CREATE TABLE goal_state (
  conversation_id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL,
  armed INTEGER NOT NULL,
  disarm_reason TEXT,
  armed_at INTEGER,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  rounds_used INTEGER NOT NULL DEFAULT 0,
  retries_used INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  retry_policy TEXT,
  retry_notified_at INTEGER
);

CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  client_request_id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('task', 'handoff', 'cloudFolder')),
  target_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('open', 'committing', 'committed', 'aborted')),
  total_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  committed_at INTEGER,
  last_active_at INTEGER NOT NULL
);

CREATE TABLE upload_chunks (
  upload_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (upload_id, sha256)
);

CREATE TABLE file_manifests (
  workspace_id TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'symlink')),
  size INTEGER NOT NULL,
  sha256 TEXT,
  mtime INTEGER NOT NULL,
  executable INTEGER NOT NULL DEFAULT 0,
  link_target TEXT,
  PRIMARY KEY (workspace_id, path)
);

CREATE TABLE cloud_folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- Every finished cloudFolders.files.put, kept for the life of its folder: a repeated request is
-- answered from here and changes nothing.
CREATE TABLE cloud_folder_puts (
  device_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  folder_id TEXT NOT NULL REFERENCES cloud_folders(id),
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  transfer_id TEXT NOT NULL,
  PRIMARY KEY (device_id, request_id)
);

CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  definition TEXT NOT NULL,
  timezone TEXT NOT NULL,
  location TEXT NOT NULL,
  next_run_at INTEGER,
  paused INTEGER NOT NULL DEFAULT 0,
  created_by_device_id TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE schedule_runs (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL,
  run_id TEXT,
  scheduled_for INTEGER NOT NULL,
  catchup INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  ended_at INTEGER,
  outcome TEXT
);

CREATE TABLE triggers (
  id TEXT PRIMARY KEY,
  definition TEXT NOT NULL,
  location TEXT NOT NULL,
  webhook_token_hash TEXT,
  created_by_device_id TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE trigger_runs (
  id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL,
  run_id TEXT,
  event_digest TEXT,
  started_at INTEGER,
  outcome TEXT
);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  conversation_id TEXT,
  run_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('done', 'action', 'failed', 'scheduleDone', 'retrying', 'goalStopped')),
  target TEXT NOT NULL CHECK (target = 'desktopEvent'),
  state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'failed')),
  error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);

CREATE TABLE push_registrations (
  device_id TEXT PRIMARY KEY,
  relay_registration_id TEXT NOT NULL,
  send_base_url TEXT NOT NULL,
  platform TEXT NOT NULL,
  notify_key_ref TEXT NOT NULL REFERENCES secrets(id),
  locale TEXT NOT NULL,
  retract_mode TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE library_entries (
  path TEXT PRIMARY KEY,
  sha256 TEXT,
  size INTEGER NOT NULL,
  hlc TEXT NOT NULL,
  change_cursor INTEGER NOT NULL UNIQUE,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_by_device_id TEXT
);

CREATE TABLE browser_logins (
  site TEXT PRIMARY KEY,
  state_ref TEXT NOT NULL REFERENCES secrets(id),
  invalid_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE connectors (
  id TEXT PRIMARY KEY,
  definition TEXT NOT NULL,
  transport TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ready', 'localOnly')),
  reason TEXT,
  tools TEXT,
  secret_ref TEXT REFERENCES secrets(id),
  owner_device_id TEXT,
  hlc TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE device_connectors (
  owner_device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  connector_id TEXT NOT NULL,
  name TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('localOnly', 'userExcluded')),
  tools TEXT NOT NULL,
  PRIMARY KEY (owner_device_id, connector_id)
);

CREATE TABLE shares (
  share_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE storage_usage (
  scope TEXT NOT NULL CHECK (scope IN ('conversation', 'cloudFolder', 'backup')),
  scope_id TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, scope_id)
);

CREATE TABLE updates (
  id TEXT PRIMARY KEY,
  from_version TEXT NOT NULL,
  to_version TEXT NOT NULL,
  state TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT
);

CREATE TABLE backups (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('auto', 'manual', 'undo')),
  path TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  file_sha256 TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  conversation_id TEXT,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX events_created_at ON events (created_at);
