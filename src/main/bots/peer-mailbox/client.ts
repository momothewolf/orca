import type { PeerStore } from '../../runtime/orchestration/db/bot-peers/store'
import { setTimeout as delay } from 'node:timers/promises'
import type { ZodType } from 'zod'
import {
  peerAck,
  peerChain,
  peerDirectory,
  peerEnrollment,
  peerEnvelope,
  peerId,
  peerInbox,
  peerReceipt,
  peerReplacement,
  peerStop,
  peerPublicationInput,
  type PeerProfile,
  type PeerBotRef,
  type PeerCommand,
  type PeerReceipt,
  type PeerEnvelope,
  type PeerPublication
} from '../../../shared/bots/peer-mailbox'

export function mailboxOrigin(raw: string) {
  if (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(raw)) {
    throw new Error('Expected a mailbox origin without credentials, path or query')
  }
  const url = URL.parse(raw)
  if (
    !url ||
    (url.protocol !== 'https:' && !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?$/i.test(raw))
  ) {
    throw new Error('HTTPS required outside loopback')
  }
  return url.origin
}

export class MailboxError extends Error {
  constructor(
    readonly status: number,
    code: string
  ) {
    super(code)
  }
  get retryable() {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500
  }
}
export function backoff(attempt: number, signal: AbortSignal) {
  return delay(
    Math.min(30000, 250 * 2 ** Math.min(7, attempt)) * (0.75 + Math.random() / 2),
    undefined,
    { signal, ref: false }
  )
}

export class MailboxClient {
  private readonly origin: string
  constructor(
    url: string,
    private readonly signal: AbortSignal,
    private readonly token?: string
  ) {
    this.origin = mailboxOrigin(url)
  }
  private async request<T>(
    path: string,
    schema: ZodType<T>,
    body?: unknown,
    method = body ? 'POST' : 'GET'
  ): Promise<T> {
    this.signal.throwIfAborted()
    try {
      const response = await fetch(`${this.origin}/v1/${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.any([
          this.signal,
          AbortSignal.timeout(path.startsWith('inbox?') ? 40000 : 10000)
        ]),
        headers: {
          'Content-Type': 'application/json',
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {})
        },
        body: body ? JSON.stringify(body) : undefined
      })
      const raw: unknown = await response.json()
      this.signal.throwIfAborted()
      if (response.status !== 200) {
        const code = raw && typeof raw === 'object' && 'error' in raw ? raw.error : null
        throw new MailboxError(
          response.status,
          typeof code === 'string' &&
            /^(route_denied|chain_stopped|hop_limit|visit_limit|already_replied|invalid_parent|expired|stale_generation|message_conflict|self_loop|queue_full|queue_bytes_full|not_found)$/.test(
              code
            )
            ? code
            : `Mailbox HTTP ${response.status}`
        )
      }
      const result = schema.safeParse(raw)
      if (!result.success) {
        throw new MailboxError(502, 'Invalid mailbox response')
      }
      return result.data
    } catch (error) {
      this.signal.throwIfAborted()
      if (error instanceof MailboxError) {
        throw error
      }
      throw new MailboxError(0, 'Mailbox unavailable')
    }
  }
  enroll(invite: string) {
    return this.request('enroll', peerEnrollment, {
      invite: peerId.parse(invite),
      deviceName: 'Orca'
    })
  }
  directory() {
    return this.request('directory', peerDirectory)
  }
  replace(
    generation: number,
    publications: Omit<PeerPublication, 'generation' | 'deviceId' | 'publicationId'>[]
  ) {
    return this.request('publications', peerReplacement, { generation, publications }, 'PUT')
  }
  send(message: PeerEnvelope) {
    return this.request('messages', peerReceipt, peerEnvelope.parse(message))
  }
  inbox(afterStopSeq: number, wait: number) {
    return this.request(`inbox?wait=${wait}&afterStopSeq=${afterStopSeq}`, peerInbox)
  }
  ack(serverSeq: number) {
    return this.request('ack', peerAck, { serverSeq })
  }
  chain(root: string) {
    return this.request(`chains/${peerId.parse(root)}`, peerChain)
  }
  stop(root: string) {
    return this.request(`chains/${peerId.parse(root)}/stop`, peerStop, {})
  }
}

export type PublicationChange = Extract<PeerCommand, { action: 'publish' | 'allow' | 'unpublish' }>
export type Session = {
  profile: PeerProfile
  store: PeerStore
  client: MailboxClient
  signal: AbortSignal
  peers?: PeerBotRef[]
  revision?: number
}

function input(p: PeerPublication) {
  const { localBotKey, displayName, description, allowFrom } = p
  return { localBotKey, displayName, description, allowFrom }
}

export async function refreshDirectory(s: Session) {
  const d = await s.client.directory()
  s.signal.throwIfAborted()
  if (d.spaceId !== s.profile.spaceId || d.instanceId !== s.profile.instanceId) {
    throw new Error('Mailbox identity changed')
  }
  if (s.revision === undefined || d.revision >= s.revision) {
    const own: PeerPublication[] = []
    const peers: PeerBotRef[] = []
    for (const p of d.publications) {
      if ('localBotKey' in p) {
        if (p.deviceId !== s.profile.deviceId || p.generation !== d.generation) {
          throw new Error('Invalid publication owner')
        }
        own.push({
          ...input(p),
          generation: p.generation,
          publicationId: p.publicationId,
          deviceId: p.deviceId
        })
      } else {
        peers.push({ ...p, spaceId: d.spaceId, instanceId: d.instanceId })
      }
    }
    s.store.replace(d.generation, own)
    s.peers = peers
    s.revision = d.revision
  }
  return d
}
export async function updatePublications(s: Session, change: PublicationChange) {
  if (change.action === 'publish' && change.replyMode === 'isolated-auto') {
    throw new Error('No isolated text runner is available. Publish with manual replies.')
  }
  const d = await refreshDirectory(s)
  const before = s.store.publications().map(input)
  const old = before.find((p) => p.localBotKey === change.bot)
  if (!old && change.action !== 'publish') {
    throw new Error('Bot is not published')
  }
  const next = before.filter((p) => p.localBotKey !== change.bot)
  if (change.action === 'publish') {
    next.push(
      peerPublicationInput.parse({
        localBotKey: change.bot,
        displayName: change.name,
        description: change.description ?? '',
        allowFrom: change.allowFrom ?? []
      })
    )
  }
  if (change.action === 'allow' && old) {
    next.push({ ...old, allowFrom: change.allowFrom })
  }
  if (next.length > 64) {
    throw new Error('At most 64 publications')
  }
  if (
    JSON.stringify(before) ===
    JSON.stringify(next.sort((a, b) => (a.localBotKey < b.localBotKey ? -1 : 1)))
  ) {
    return
  }
  const result = await s.client.replace(d.generation + 1, next)
  s.signal.throwIfAborted()
  if (
    result.generation !== d.generation + 1 ||
    result.publications.some(
      (p) => p.deviceId !== s.profile.deviceId || p.generation !== result.generation
    )
  ) {
    throw new Error('Invalid publication generation')
  }
  s.store.replace(result.generation, result.publications)
  s.peers = undefined
  s.revision = result.revision
}

export async function deliver(s: Session, id: string): Promise<PeerReceipt> {
  for (let attempt = 0; ; attempt++) {
    s.signal.throwIfAborted()
    const row = s.store.outgoing(id)
    if (!row) {
      throw new Error('Missing outbox message')
    }
    if (row.receipt) {
      return row.receipt
    }
    if (row.error) {
      throw new Error(String(row.error))
    }
    const m = row.message
    if (s.store.stopped(m.rootChainId)) {
      throw new Error('chain_stopped')
    }
    try {
      if (m.parentMessageId) {
        const chain = await s.client.chain(m.rootChainId)
        s.signal.throwIfAborted()
        if (chain.stopped || s.store.stopped(m.rootChainId)) {
          throw new MailboxError(409, 'chain_stopped')
        }
      }
      const receipt = await s.client.send(m)
      s.signal.throwIfAborted()
      if (
        receipt.spaceId !== s.profile.spaceId ||
        receipt.sourceDeviceId !== s.profile.deviceId ||
        receipt.messageId !== id
      ) {
        throw new MailboxError(502, 'Invalid receipt')
      }
      s.store.finish(m, receipt)
      return receipt
    } catch (error) {
      s.signal.throwIfAborted()
      if (!(error instanceof MailboxError)) {
        throw error
      }
      if (!error.retryable) {
        if (error.message === 'chain_stopped') {
          s.store.stop(m.rootChainId, Date.now())
        }
        s.store.finish(m, error.message)
        throw error
      }
      if (attempt >= 1) {
        throw new Error(
          `Delivery pending. Background sync will retry. For a manual CLI retry, reuse --message-id ${id}`
        )
      }
      await backoff(attempt, s.signal)
    }
  }
}
