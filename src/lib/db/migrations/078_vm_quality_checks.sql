-- Sliding per-slot history; the lease serializes manual and automatic checks across controllers.
CREATE TABLE IF NOT EXISTS vm_quality_checks (
  slot_key TEXT PRIMARY KEY,
  account_key TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  last_cycle BIGINT NOT NULL DEFAULT -1,
  run_id TEXT,
  lease_until BIGINT NOT NULL DEFAULT 0,
  history TEXT NOT NULL DEFAULT '[]'
);
