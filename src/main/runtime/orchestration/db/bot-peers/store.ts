import { randomUUID } from 'node:crypto'
import {
  peerEnvelope,
  peerMessage,
  peerProfile,
  peerPublication,
  peerReceipt,
  type PeerProfile,
  type PeerPublication,
  type PeerEnvelope,
  type PeerMessage,
  type PeerReceipt
} from '../../../../../shared/bots/peer-mailbox'
import type { OrchestrationDb } from '../orchestration-db'

type Db = OrchestrationDb['db']
export function readProfile(db: Db) {
  const row = db
    .prepare('SELECT scope,profile,sealed FROM bot_peer_profile WHERE singleton=1')
    .get()
  return (
    row && {
      scope: String(row.scope),
      profile: peerProfile.parse(JSON.parse(String(row.profile))),
      sealed: String(row.sealed)
    }
  )
}

export class PeerStore {
  constructor(
    private readonly db: Db,
    readonly scope: string
  ) {}
  static join(db: Db, profile: PeerProfile, sealed: string) {
    const scope = randomUUID()
    db.prepare('INSERT INTO bot_peer_profile(singleton,scope,profile,sealed) VALUES(1,?,?,?)').run(
      scope,
      JSON.stringify(profile),
      sealed
    )
    return new PeerStore(db, scope)
  }
  leave() {
    this.db.prepare('DELETE FROM bot_peer_profile WHERE scope=?').run(this.scope)
  }
  private atomic<T>(run: () => T) {
    this.db.exec('SAVEPOINT bot_peer_write')
    try {
      const result = run()
      this.db.exec('RELEASE bot_peer_write')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK TO bot_peer_write; RELEASE bot_peer_write')
      throw error
    }
  }
  publications() {
    return this.db
      .prepare(`SELECT record FROM bot_peer_publications JOIN bot_peer_profile USING(scope,generation)
      WHERE scope=? ORDER BY bot`)
      .all(this.scope)
      .map((row) => peerPublication.parse(JSON.parse(String(row.record))))
  }
  replace(generation: number, pubs: PeerPublication[]) {
    this.atomic(() => {
      const updated = this.db
        .prepare('UPDATE bot_peer_profile SET generation=? WHERE scope=? AND generation<?')
        .run(generation, this.scope, generation)
      if (!updated.changes) {
        return
      }
      for (const p of pubs) {
        this.db
          .prepare('INSERT INTO bot_peer_publications VALUES(?,?,?,?)')
          .run(this.scope, generation, p.localBotKey, JSON.stringify(p))
      }
      this.db
        .prepare(
          `UPDATE bot_peer_requests SET status='withdrawn' WHERE scope=? AND status IN ('pending','sending')`
        )
        .run(this.scope)
      this.db
        .prepare(
          `UPDATE bot_peer_outbox SET error='withdrawn' WHERE scope=? AND receipt IS NULL AND error IS NULL`
        )
        .run(this.scope)
    })
  }
  stopped(root: string) {
    return !!this.db
      .prepare('SELECT 1 FROM bot_peer_chains WHERE scope=? AND root=?')
      .get(this.scope, root)
  }
  stop(root: string, at: number) {
    this.atomic(() => {
      this.db
        .prepare('INSERT OR IGNORE INTO bot_peer_chains VALUES(?,?,?)')
        .run(this.scope, root, at)
      this.db
        .prepare(
          `UPDATE bot_peer_requests SET status='chain_stopped' WHERE scope=? AND root=? AND status IN ('pending','sending')`
        )
        .run(this.scope, root)
      this.db
        .prepare(
          `UPDATE bot_peer_outbox SET error='chain_stopped' WHERE scope=? AND root=? AND receipt IS NULL AND error IS NULL`
        )
        .run(this.scope, root)
    })
  }
  cursor() {
    return Number(
      this.db.prepare('SELECT after_stop_seq FROM bot_peer_cursors WHERE scope=?').get(this.scope)
        ?.after_stop_seq ?? 0
    )
  }
  acceptStops(stops: { rootChainId: string; stoppedAt: number; stopSeq: number }[]) {
    if (!stops.length) {
      return
    }
    this.atomic(() => {
      for (const s of stops) {
        this.stop(s.rootChainId, s.stoppedAt)
      }
      this.db
        .prepare(`INSERT INTO bot_peer_cursors VALUES(?,?) ON CONFLICT(scope) DO UPDATE
      SET after_stop_seq=max(after_stop_seq,excluded.after_stop_seq)`)
        .run(this.scope, Math.max(...stops.map((s) => s.stopSeq)))
    })
  }
  accept(m: PeerMessage) {
    this.atomic(() => {
      const inserted = this.db
        .prepare('INSERT OR IGNORE INTO bot_peer_inbox VALUES(?,?,?,?,?)')
        .run(this.scope, m.serverSeq, m.messageId, m.rootChainId, JSON.stringify(m))
      if (!inserted.changes) {
        return
      }
      if (m.kind === 'question') {
        this.db
          .prepare(
            `INSERT INTO bot_peer_requests(scope,root,message_id,side,status) VALUES(?,?,?,'in',?)`
          )
          .run(
            this.scope,
            m.rootChainId,
            m.messageId,
            this.stopped(m.rootChainId) ? 'chain_stopped' : 'pending'
          )
      } else {
        this.db
          .prepare(
            `UPDATE bot_peer_requests SET status=?,reply_id=? WHERE scope=? AND root=? AND message_id=? AND side='out' AND status='pending'`
          )
          .run(
            m.kind === 'answer' ? 'answered' : 'declined',
            m.messageId,
            this.scope,
            m.rootChainId,
            m.replyTo!
          )
      }
    })
  }
  acknowledge(m: PeerMessage, status: string) {
    if (status === 'chain_stopped') {
      this.stop(m.rootChainId, Date.now())
    } else if (['expired', 'answered', 'declined'].includes(status)) {
      this.db
        .prepare(
          `UPDATE bot_peer_requests SET status=? WHERE scope=? AND root=? AND message_id=? AND side='in' AND status='pending'`
        )
        .run(status, this.scope, m.rootChainId, m.messageId)
    }
  }
  inbox(all: boolean) {
    return this.db
      .prepare(`SELECT record, status FROM bot_peer_inbox i LEFT JOIN bot_peer_requests r
      ON i.scope=r.scope AND i.root=r.root AND i.message_id=r.message_id AND r.side='in'
      WHERE i.scope=? AND (? OR r.status='pending') ORDER BY server_seq DESC`)
      .all(this.scope, Number(all))
      .flatMap((row) => {
        const message = peerMessage.parse(JSON.parse(String(row.record)))
        const status =
          row.status === 'pending' && message.expiresAt <= Date.now()
            ? 'expired'
            : (row.status ?? 'received')
        return all || status === 'pending' ? [{ ...message, status }] : []
      })
  }
  parent(id: string) {
    const rows = this.db
      .prepare('SELECT record FROM bot_peer_inbox WHERE scope=? AND message_id=? LIMIT 2')
      .all(this.scope, id)
    if (rows.length !== 1) {
      throw new Error('Missing or ambiguous inbox message')
    }
    const m = peerMessage.parse(JSON.parse(String(rows[0].record)))
    if (m.expiresAt <= Date.now()) {
      throw new Error('expired')
    }
    return m
  }
  outgoing(id: string) {
    const row = this.db
      .prepare('SELECT envelope,receipt,error FROM bot_peer_outbox WHERE scope=? AND message_id=?')
      .get(this.scope, id)
    return (
      row && {
        message: peerEnvelope.parse(JSON.parse(String(row.envelope))),
        receipt: row.receipt ? peerReceipt.parse(JSON.parse(String(row.receipt))) : null,
        error: row.error
      }
    )
  }
  pending() {
    return this.db
      .prepare(
        `SELECT message_id FROM bot_peer_outbox WHERE scope=? AND receipt IS NULL AND error IS NULL ORDER BY created_at LIMIT 20`
      )
      .all(this.scope)
      .map((r) => String(r.message_id))
  }
  enqueue(m: PeerEnvelope) {
    this.atomic(() => {
      if (this.stopped(m.rootChainId)) {
        throw new Error('chain_stopped')
      }
      if (m.replyTo) {
        const reserved = this.db
          .prepare(
            `UPDATE bot_peer_requests SET status='sending',reply_id=? WHERE scope=? AND root=? AND message_id=? AND side='in' AND status='pending'`
          )
          .run(m.messageId, this.scope, m.rootChainId, m.replyTo)
        if (!reserved.changes) {
          throw new Error('Question is not pending')
        }
      } else {
        this.db
          .prepare(
            `INSERT INTO bot_peer_requests(scope,root,message_id,side,status) VALUES(?,?,?,'out','pending')`
          )
          .run(this.scope, m.rootChainId, m.messageId)
      }
      this.db
        .prepare(
          `INSERT INTO bot_peer_outbox(scope,message_id,root,envelope,created_at) VALUES(?,?,?,?,?)`
        )
        .run(this.scope, m.messageId, m.rootChainId, JSON.stringify(m), Date.now())
    })
  }
  finish(m: PeerEnvelope, result: PeerReceipt | string) {
    this.atomic(() => {
      const error = typeof result === 'string' ? result : null
      this.db
        .prepare(
          'UPDATE bot_peer_outbox SET receipt=?,error=? WHERE scope=? AND message_id=? AND receipt IS NULL'
        )
        .run(error ? null : JSON.stringify(result), error, this.scope, m.messageId)
      if (m.replyTo) {
        this.db
          .prepare(
            `UPDATE bot_peer_requests SET status=?,reply_id=? WHERE scope=? AND root=? AND message_id=? AND side='in' AND status='sending' AND reply_id=?`
          )
          .run(
            error ? 'pending' : m.kind === 'answer' ? 'answered' : 'declined',
            error ? null : m.messageId,
            this.scope,
            m.rootChainId,
            m.replyTo,
            m.messageId
          )
      } else if (error) {
        this.db
          .prepare(
            `UPDATE bot_peer_requests SET status='failed' WHERE scope=? AND root=? AND message_id=? AND side='out' AND status='pending'`
          )
          .run(this.scope, m.rootChainId, m.messageId)
      }
    })
  }
}
