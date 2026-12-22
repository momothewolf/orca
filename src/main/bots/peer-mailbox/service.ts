import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  BOT_PEER_MAILBOX_CAPABILITY,
  peerProfile,
  peerEnvelope,
  type PeerCommand,
  type PeerProfile
} from '../../../shared/bots/peer-mailbox'
import type { SecretStore } from '../../../shared/secure-storage/secret-store'
import type { OrchestrationDb } from '../../runtime/orchestration/db/orchestration-db'
import { PeerStore, readProfile } from '../../runtime/orchestration/db/bot-peers/store'
import * as http from './client'
import { openDevice, protectedStore, sealDevice } from './credentials'

type Send = Extract<PeerCommand, { action: 'ask' | 'reply' }>
export class PeerMailbox {
  private controller = new AbortController()
  private session?: http.Session
  private joining = false
  private locked = false
  private busy = false
  private writes = Promise.resolve()
  private offline = false

  constructor(
    private readonly db: OrchestrationDb,
    private readonly secrets?: SecretStore,
    private readonly background = true
  ) {
    db.onClose(() => this.close())
  }
  close() {
    this.controller.abort()
    this.session = undefined
  }
  private start(profile: PeerProfile, store: PeerStore, token: string) {
    const signal = this.controller.signal
    signal.throwIfAborted()
    const client = new http.MailboxClient(profile.origin, signal, token)
    const session = { profile, store, signal, client }
    this.session = session
    this.locked = false
    this.offline = false
    if (this.background) {
      void this.loop(session)
    }
  }
  async restore() {
    const saved = readProfile(this.db.db)
    if (!saved) {
      return
    }
    const signal = this.controller.signal
    this.locked = true
    try {
      const token = await openDevice(protectedStore(this.secrets), saved.profile, saved.sealed)
      signal.throwIfAborted()
      this.start(saved.profile, new PeerStore(this.db.db, saved.scope), token)
    } catch {
      if (!signal.aborted) {
        this.locked = true
      }
    }
  }
  async join(url: string, invite: string) {
    if (this.session || this.locked || this.joining) {
      throw new Error('Leave the current mailbox before joining')
    }
    const origin = http.mailboxOrigin(url)
    const store = protectedStore(this.secrets)
    const signal = this.controller.signal
    this.joining = true
    try {
      const { token, ...identity } = await new http.MailboxClient(origin, signal).enroll(invite)
      const profile = peerProfile.parse({ ...identity, origin })
      const sealed = await sealDevice(store, profile, token)
      signal.throwIfAborted()
      this.start(profile, PeerStore.join(this.db.db, profile, sealed), token)
      return this.status()
    } finally {
      this.joining = false
    }
  }
  leave() {
    const saved = readProfile(this.db.db)
    this.close()
    this.controller = new AbortController()
    this.writes = Promise.resolve()
    this.locked = false
    if (!saved) {
      return { joined: false }
    }
    new PeerStore(this.db.db, saved.scope).leave()
    return {
      joined: false,
      remoteRevocationConfirmed: false,
      deviceId: saved.profile.deviceId,
      warning: 'Ask the mailbox operator to revoke this device.'
    }
  }
  status() {
    const s = this.session
    return {
      capability: BOT_PEER_MAILBOX_CAPABILITY,
      joined: !!s || this.locked,
      locked: this.locked,
      ...(s
        ? {
            ...s.profile,
            offline: this.offline,
            publications: s.store.publications().map((p) => ({ ...p, replyMode: 'manual' }))
          }
        : {})
    }
  }
  get peers() {
    return this.session?.peers
  }
  private current() {
    if (!this.session) {
      throw new Error(this.locked ? 'Mailbox locked' : 'Mailbox not joined')
    }
    return this.session
  }
  directory() {
    return http.refreshDirectory(this.current())
  }
  async publish(change: http.PublicationChange) {
    if (this.busy) {
      throw new Error('Publication update in progress')
    }
    const s = this.current()
    this.busy = true
    try {
      await http.updatePublications(s, change)
      s.signal.throwIfAborted()
      return this.status()
    } finally {
      this.busy = false
    }
  }
  inbox(all = false) {
    return this.current().store.inbox(all)
  }
  async chain(root: string, stop = false) {
    const s = this.current()
    if (stop) {
      s.store.stop(root, Date.now())
    }
    const result = stop ? await s.client.stop(root) : await s.client.chain(root)
    s.signal.throwIfAborted()
    if (result.rootChainId !== root) {
      throw new Error('Invalid chain')
    }
    if (result.stopped) {
      s.store.stop(root, result.stoppedAt ?? Date.now())
    }
    return result
  }
  private stage(s: http.Session, c: Send) {
    const prior = s.store.outgoing(c.messageId)
    const parentId = c.action === 'ask' ? c.parent : c.message
    const parent = parentId ? s.store.parent(parentId) : undefined
    const source =
      c.action === 'ask'
        ? s.store.publications().find((p) => p.localBotKey === c.fromBot)?.publicationId
        : parent?.targetPublicationId
    if (!source || (parent && source !== parent.targetPublicationId)) {
      throw new Error('Invalid source publication')
    }
    const message = peerEnvelope.parse({
      v: 1,
      messageId: c.messageId,
      kind: c.action === 'ask' ? 'question' : c.decline ? 'decline' : 'answer',
      sourcePublicationId: source,
      targetPublicationId: c.action === 'ask' ? c.to : parent?.sourcePublicationId,
      rootChainId: parent?.rootChainId ?? prior?.message.rootChainId ?? randomUUID(),
      conversationId: parent?.conversationId ?? prior?.message.conversationId ?? randomUUID(),
      parentMessageId: parentId,
      replyTo: c.action === 'reply' ? c.message : undefined,
      subject: c.action === 'ask' ? (c.subject ?? '') : parent?.subject,
      body: c.body
    })
    if (prior) {
      if (JSON.stringify(prior.message) !== JSON.stringify(message)) {
        throw new Error('message_conflict')
      }
    } else {
      s.store.enqueue(message)
    }
    return message
  }
  async send(c: Send) {
    const s = this.current()
    const m = this.stage(s, c)
    const receipt = await this.schedule(s, m.messageId)
    const result = { ...receipt, rootChainId: m.rootChainId }
    if (c.action === 'reply' && c.forwardTo) {
      s.signal.throwIfAborted()
      const bot = s.store.publications().find((p) => p.publicationId === m.sourcePublicationId)
      if (!bot) {
        throw new Error('Publication withdrawn')
      }
      const child = this.stage(s, {
        action: 'ask',
        fromBot: bot.localBotKey,
        to: c.forwardTo,
        parent: c.message,
        messageId: createHash('sha256').update(`forward:${c.messageId}`).digest('hex'),
        subject: m.subject,
        body: c.body
      })
      try {
        return { ...result, forward: await this.schedule(s, child.messageId) }
      } catch {
        return {
          ...result,
          forwardMessageId: child.messageId,
          warning: 'Reply accepted. Forward delivery unconfirmed. Check the chain.'
        }
      }
    }
    return result
  }
  private schedule(s: http.Session, id: string) {
    const result = this.writes.then(() => http.deliver(s, id))
    this.writes = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
  async sync(wait = 0) {
    const s = this.current()
    if (s.profile.permissions.includes('receive')) {
      let page = await s.client.inbox(s.store.cursor(), wait)
      for (;;) {
        s.signal.throwIfAborted()
        s.store.acceptStops(page.stoppedChains)
        if (page.stoppedChains.length < 100) {
          break
        }
        page = await s.client.inbox(s.store.cursor(), 0)
      }
      if (!s.peers || page.directoryRevision !== s.revision) {
        await http.refreshDirectory(s)
      }
      for (const m of page.messages) {
        s.signal.throwIfAborted()
        if (m.spaceId !== s.profile.spaceId) {
          throw new Error('Mailbox space changed')
        }
        s.store.accept(m)
        const ack = await s.client.ack(m.serverSeq)
        s.signal.throwIfAborted()
        s.store.acknowledge(m, ack.status)
      }
    }
    s.signal.throwIfAborted()
    for (const id of s.store.pending()) {
      await this.schedule(s, id)
      await delay(50, undefined, { signal: s.signal })
    }
  }
  private async loop(s: http.Session) {
    let failures = 0
    while (!s.signal.aborted) {
      try {
        await this.sync(failures === 0 && s.revision !== undefined ? 30 : 0)
        s.signal.throwIfAborted()
        this.offline = false
        failures = 0
        if (!s.profile.permissions.includes('receive')) {
          await http.refreshDirectory(s)
          await delay(30000, undefined, { signal: s.signal, ref: false })
        }
      } catch {
        if (s.signal.aborted) {
          return
        }
        this.offline = true
        await http.backoff(failures++, s.signal).catch(() => undefined)
      }
    }
  }
}

const mailboxes = new WeakMap<object, { mailbox: PeerMailbox; ready: Promise<void> }>()
export async function mailboxFor(runtime: object, db: OrchestrationDb) {
  let entry = mailboxes.get(runtime)
  if (!entry) {
    const mailbox = new PeerMailbox(db)
    entry = { mailbox, ready: mailbox.restore() }
    mailboxes.set(runtime, entry)
    db.onClose(() => mailboxes.delete(runtime))
  }
  await entry.ready
  return entry.mailbox
}
export function cachedPeers(runtime: object) {
  return mailboxes.get(runtime)?.mailbox.peers
}
