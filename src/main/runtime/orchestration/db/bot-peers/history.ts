import {
  peerEnvelope,
  peerMessage,
  peerReceipt,
  type PeerHistoryItem
} from '../../../../../shared/bots/peer-mailbox'
import type { OrchestrationDb } from '../orchestration-db'

export function peerHistory(db: OrchestrationDb['db'], scope: string): PeerHistoryItem[] {
  const received = db
    .prepare(`SELECT i.record,r.status,c.root AS stopped FROM bot_peer_inbox i
    LEFT JOIN bot_peer_requests r ON r.scope=i.scope AND r.root=i.root AND r.message_id=i.message_id AND r.side='in'
    LEFT JOIN bot_peer_chains c ON c.scope=i.scope AND c.root=i.root
    WHERE i.scope=? AND (r.status='pending' OR i.server_seq IN
      (SELECT server_seq FROM bot_peer_inbox WHERE scope=? ORDER BY server_seq DESC LIMIT 100))`)
    .all(scope, scope)
    .map((row) => {
      const m = peerMessage.parse(JSON.parse(String(row.record)))
      const status =
        row.status === 'pending' && m.expiresAt <= Date.now()
          ? 'expired'
          : String(row.status ?? 'received')
      return { ...m, status, direction: 'in' as const, stopped: !!row.stopped }
    })
  return [...received, ...sent(db, scope)].sort(
    (a, b) => (b.serverSeq ?? Infinity) - (a.serverSeq ?? Infinity)
  )
}
function sent(db: OrchestrationDb['db'], scope: string) {
  return db
    .prepare(`SELECT o.envelope, o.receipt, o.error, r.status, c.root AS stopped
      FROM bot_peer_outbox o LEFT JOIN bot_peer_requests r
      ON r.scope=o.scope AND r.message_id=o.message_id AND r.root=o.root AND r.side='out'
      LEFT JOIN bot_peer_chains c ON c.scope=o.scope AND c.root=o.root
      WHERE o.scope=? ORDER BY o.created_at DESC LIMIT 100`)
    .all(scope)
    .map((row) => {
      const receipt = row.receipt ? peerReceipt.parse(JSON.parse(String(row.receipt))) : null
      const status =
        row.status === 'pending' && receipt && receipt.expiresAt <= Date.now()
          ? 'expired'
          : row.status
      return {
        ...peerEnvelope.parse(JSON.parse(String(row.envelope))),
        ...receipt,
        direction: 'out' as const,
        stopped: !!row.stopped,
        status: String(row.error ?? (receipt ? (status ?? 'sent') : 'queued'))
      }
    })
}

export function notifyPeerAnswer(
  runtime: { notifyBotGroupsChanged: (ids: string[]) => void },
  db: OrchestrationDb
) {
  return (id: string) => {
    const row = db.db
      .prepare(`SELECT q.group_id FROM bot_group_peer_questions q
        JOIN bot_peer_profile p USING(scope)
        WHERE q.message_id=?`)
      .get(id)
    if (row) {
      runtime.notifyBotGroupsChanged([String(row.group_id)])
    }
  }
}
