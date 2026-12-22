import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export const BOT_PEER_MAILBOX_CAPABILITY = 'botPeerMailbox.v1'
export const peerId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export function parsePeerBotAddress(address: string): string | null {
  return /^bot-peer:([A-Za-z0-9_-]{1,128})$/.exec(address)?.[1] ?? null
}

const encoder = new TextEncoder()
function text(bytes: number, empty = false) {
  return z
    .string()
    .refine(
      (s) =>
        (empty || !!s.trim()) &&
        !s.includes('\0') &&
        s.isWellFormed() &&
        encoder.encode(s).length <= bytes,
      'Invalid mailbox text or UTF-8 byte limit exceeded'
    )
}

const count = z.int().nonnegative()
const sequence = z.int().positive()
const maxHops = z.int().min(1).max(8)
const kind = z.enum(['question', 'answer', 'decline'])
const status = z.enum(['queued', 'acked', 'answered', 'declined', 'expired', 'chain_stopped'])
const envelope = z.strictObject({
  v: z.literal(1),
  messageId: peerId,
  rootChainId: peerId,
  conversationId: peerId,
  kind,
  parentMessageId: peerId.optional(),
  replyTo: peerId.optional(),
  sourcePublicationId: peerId,
  targetPublicationId: peerId,
  subject: text(512, true),
  body: text(16384)
})
function validReply(m: z.infer<typeof envelope>) {
  return m.kind === 'question' ? m.replyTo === undefined : !!m.replyTo && !!m.parentMessageId
}
export const peerEnvelope = envelope.refine(validReply)
export const peerReceipt = z
  .strictObject({
    messageId: peerId,
    spaceId: peerId,
    sourceDeviceId: peerId,
    serverSeq: sequence,
    hop: count,
    maxHops,
    expiresAt: sequence
  })
  .refine((r) => r.hop <= r.maxHops)
export const peerMessage = z
  .strictObject({ ...envelope.shape, ...peerReceipt.shape })
  .refine(validReply)
  .refine((m) => m.hop <= m.maxHops && (m.hop === 0) === !m.parentMessageId)
export const peerInbox = z.strictObject({
  directoryRevision: count,
  stoppedChains: z
    .array(z.strictObject({ rootChainId: peerId, stopSeq: sequence, stoppedAt: count }))
    .max(100),
  messages: z.array(peerMessage).max(50)
})
export const peerAck = z.strictObject({ status })
export const peerStop = z.strictObject({
  rootChainId: peerId,
  stopped: z.literal(true),
  stoppedAt: count
})
export const peerChain = z.strictObject({
  rootChainId: peerId,
  stopped: z.boolean(),
  stoppedAt: count.nullable(),
  stoppedByDeviceId: peerId.optional(),
  maxHops,
  messageCount: count,
  messages: z.array(
    z.strictObject({
      messageId: peerId,
      serverSeq: sequence,
      kind,
      status,
      hop: count,
      sourcePublicationId: peerId,
      targetPublicationId: peerId
    })
  )
})
const space = { instanceId: peerId, spaceId: peerId }
export const peerProfile = z.strictObject({
  ...space,
  origin: z.string(),
  deviceId: peerId,
  permissions: z.array(z.enum(['publish', 'receive', 'send'])).min(1)
})
export const peerEnrollment = peerProfile.omit({ origin: true }).extend({ token: peerId })
const allowFrom = z.union([
  z.literal('space'),
  z.array(z.string().regex(/^(?:device:)?[A-Za-z0-9_-]{1,128}$/)).max(128)
])
const details = { displayName: text(128), description: text(1024, true) }
const published = { ...details, publicationId: peerId, deviceId: peerId, generation: sequence }
export const peerPublicationInput = z.strictObject({ ...details, localBotKey: peerId, allowFrom })
export const peerPublication = peerPublicationInput.extend(published)
export const peerReplacement = z.strictObject({
  generation: sequence,
  revision: count,
  publications: z.array(peerPublication).max(64)
})
const remote = z.strictObject({
  ...published,
  online: z.boolean(),
  allowedSources: z.array(peerId)
})
export const peerDirectory = z.strictObject({
  ...space,
  revision: count,
  generation: count,
  publications: z.array(z.union([remote, peerPublication.extend({ online: z.boolean() })]))
})
export type PeerBotRef = z.infer<typeof remote> & { spaceId: string; instanceId: string }
export type PeerEnvelope = z.infer<typeof peerEnvelope>
export type PeerMessage = z.infer<typeof peerMessage>
export type PeerProfile = z.infer<typeof peerProfile>
export type PeerPublication = z.infer<typeof peerPublication>
export type PeerReceipt = z.infer<typeof peerReceipt>

export type PeerStatus = Partial<PeerProfile> & {
  joined: boolean
  locked: boolean
  offline?: boolean
  lastSyncAt?: number
  publications?: (PeerPublication & { replyMode: 'manual' })[]
  peers?: PeerBotRef[]
}
export type PeerHistoryItem = PeerEnvelope &
  Partial<PeerReceipt> & {
    direction: 'in' | 'out'
    status: string
    stopped: boolean
  }
export type PeerGroup = NonNullable<Extract<PeerCommand, { action: 'ask' }>['group']>
export type PeerChain = z.infer<typeof peerChain>

const bot = { bot: peerId }
const mutation = { messageId: peerId }
export const BotPeerCommand = lazyZodSchema(() =>
  z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('join'), url: z.string(), invite: peerId }),
    z.strictObject({ action: z.literal('status') }),
    z.strictObject({ action: z.literal('history') }),
    z.strictObject({ action: z.literal('leave') }),
    z.strictObject({ action: z.literal('directory') }),
    z.strictObject({
      action: z.literal('publish'),
      ...bot,
      name: details.displayName,
      description: details.description.optional(),
      allowFrom: allowFrom.optional(),
      replyMode: z.enum(['manual', 'isolated-auto']).optional()
    }),
    z.strictObject({ action: z.literal('unpublish'), ...bot }),
    z.strictObject({ action: z.literal('allow'), ...bot, allowFrom }),
    z.strictObject({
      action: z.literal('ask'),
      ...mutation,
      fromBot: peerId,
      group: z
        .strictObject({
          groupId: z.string().min(1),
          threadId: z.string().min(1).optional(),
          revision: sequence
        })
        .optional(),
      to: peerId,
      parent: peerId.optional(),
      subject: envelope.shape.subject.optional(),
      body: envelope.shape.body
    }),
    z.strictObject({ action: z.literal('inbox'), status: z.enum(['pending', 'all']).optional() }),
    z.strictObject({
      action: z.literal('reply'),
      ...mutation,
      message: peerId,
      body: envelope.shape.body,
      decline: z.boolean().optional(),
      forwardTo: peerId.optional()
    }),
    z.strictObject({ action: z.literal('chain'), rootChainId: peerId }),
    z.strictObject({ action: z.literal('stop-chain'), rootChainId: peerId })
  ])
)
export type PeerCommand = z.infer<typeof BotPeerCommand>
