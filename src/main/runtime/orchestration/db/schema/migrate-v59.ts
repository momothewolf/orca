import type { OrchestrationDb } from '../orchestration-db'

export function migrateV59(this: OrchestrationDb, current: number) {
  if (current >= 59) {
    return
  }
  this.db.exec(`
    CREATE TABLE IF NOT EXISTS bot_peer_profile (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), scope TEXT NOT NULL,
      profile TEXT NOT NULL, sealed TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS bot_peer_publications (
      scope TEXT, generation INTEGER, bot TEXT, record TEXT NOT NULL,
      PRIMARY KEY(scope,generation,bot)
    );
    CREATE TABLE IF NOT EXISTS bot_peer_outbox (
      scope TEXT, message_id TEXT, root TEXT NOT NULL, envelope TEXT NOT NULL, receipt TEXT,
      error TEXT, created_at INTEGER NOT NULL, PRIMARY KEY(scope,message_id)
    );
    CREATE INDEX IF NOT EXISTS bot_peer_unsent ON bot_peer_outbox(scope,created_at)
      WHERE receipt IS NULL AND error IS NULL;
    CREATE TABLE IF NOT EXISTS bot_peer_inbox (
      scope TEXT, server_seq INTEGER, message_id TEXT NOT NULL, root TEXT NOT NULL, record TEXT NOT NULL,
      PRIMARY KEY(scope,server_seq)
    );
    CREATE INDEX IF NOT EXISTS bot_peer_message ON bot_peer_inbox(scope,message_id);
    CREATE TABLE IF NOT EXISTS bot_peer_requests (
      scope TEXT, root TEXT, message_id TEXT, side TEXT, status TEXT NOT NULL, reply_id TEXT,
      PRIMARY KEY(scope,root,message_id,side)
    );
    CREATE TABLE IF NOT EXISTS bot_peer_chains (
      scope TEXT, root TEXT, stopped_at INTEGER NOT NULL, PRIMARY KEY(scope,root)
    );
    CREATE TABLE IF NOT EXISTS bot_peer_cursors (
      scope TEXT PRIMARY KEY, after_stop_seq INTEGER NOT NULL
    );
  `)
}
