import { randomUUID } from 'node:crypto'
import { BotFailureError } from '../../shared/bots/bot-failure-copy'
import type { BotGroupMessage } from '../../shared/bots/bot-group'
import { peerMessage, type PeerCommand, type PeerGroup } from '../../shared/bots/peer-mailbox'
import { runKeyedSerializedOperation } from '../../shared/concurrency/keyed-serialized-operations'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import type { BotGroupRuntime } from './bot-group-runtime'
import type { PeerMailbox } from './peer-mailbox/service'
import { botGroupMessageSummary } from './bot-group-attachments'

export async function askGroupPeer(
  groups: BotGroupRuntime,
  mailbox: PeerMailbox,
  ask: Extract<PeerCommand, { action: 'ask' }> & { group: PeerGroup }
) {
  const { groupId, threadId, revision } = ask.group
  const pending = await runKeyedSerializedOperation(groups.queues, groupId, async () => {
    let staged!: ReturnType<PeerMailbox['prepareGroupAsk']>
    groups.store.transaction(() => {
      const group = groups.store.room(groupId, threadId)
      if (group.revision !== revision) {
        throw new BotFailureError('groupChangedBeforeSend')
      }
      const post = groups.store.append(
        {
          id: randomUUID(),
          groupId,
          threadId,
          author: { kind: 'owner' },
          text: ask.body,
          turns: [],
          createdAt: Date.now()
        },
        undefined,
        botGroupMessageSummary
      )
      staged = mailbox.prepareGroupAsk(ask)
      groups.db.db
        .prepare(
          'INSERT INTO bot_group_peer_questions(post_id,group_id,scope,message_id,target) VALUES(?,?,?,?,?)'
        )
        .run(post.id, groupId, staged.scope, ask.messageId, ask.to)
    })
    return staged
  })
  groups.changed(groupId)
  try {
    return await pending.deliver()
  } finally {
    groups.changed(groupId)
  }
}

// Decorate the owner's page only. A peer answer is never a group turn or model context.
export function presentGroupPeerQuestions(db: OrchestrationDb, messages: BotGroupMessage[]) {
  const rows = db.db
    .prepare(`SELECT q.post_id, q.target, json_extract(p.profile,'$.deviceId') AS owner, o.error, r.status, i.record
    FROM bot_group_peer_questions q JOIN bot_peer_profile p USING(scope)
    JOIN bot_peer_outbox o ON o.scope=q.scope AND o.message_id=q.message_id
    JOIN bot_peer_requests r ON r.scope=q.scope AND r.root=o.root AND r.message_id=q.message_id AND r.side='out'
    LEFT JOIN bot_peer_inbox i ON i.scope=q.scope AND i.root=o.root AND i.message_id=r.reply_id
    WHERE q.post_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(messages.map((m) => m.id)))
  const questions = new Map(rows.map((row) => [row.post_id, row]))
  return messages.map((message) => {
    const row = questions.get(message.id)
    if (!row) {
      return message
    }
    const reply = row.record ? peerMessage.parse(JSON.parse(String(row.record))) : null
    return {
      ...message,
      peerQuestion: {
        owner: String(row.owner),
        target: String(row.target),
        status: String(row.error ?? row.status),
        body: reply?.sourcePublicationId === row.target ? reply?.body : undefined
      }
    }
  })
}
