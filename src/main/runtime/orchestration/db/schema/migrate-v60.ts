import type { OrchestrationDb } from '../orchestration-db'

export const GROUP_PEER_QUESTIONS_SQL = `
 CREATE TABLE IF NOT EXISTS bot_group_peer_questions (
   post_id TEXT PRIMARY KEY,
   group_id TEXT NOT NULL,
   scope TEXT NOT NULL,
   message_id TEXT NOT NULL,
   target TEXT NOT NULL,
   UNIQUE(scope, message_id)
 )`

export function migrateV60(this: OrchestrationDb, current: number) {
  if (current < 60) {
    this.db.exec(GROUP_PEER_QUESTIONS_SQL)
  }
}
