import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runProcessSync, spawnProcess } from '@orca/process-host'
import { expect, it, vi } from 'vitest'
import { parseBotAddress } from '../../../shared/bot-roster'
import { peerEnvelope, peerStop, parsePeerBotAddress } from '../../../shared/bots/peer-mailbox'
import type { SecretStore } from '../../../shared/secure-storage/secret-store'
import { openOrcadSecret, sealOrcadSecret } from '../../orcad/credentials/orcad-secret-sealing'
import { OrchestrationDb } from '../../runtime/orchestration/db/orchestration-db'
import { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { RpcDispatcher } from '../../runtime/rpc/dispatcher'
import { BOT_PEER_METHOD } from '../../runtime/rpc/methods/bot-peers'
import { MailboxClient, mailboxOrigin } from './client'
import { BotGroupRuntime } from '../bot-group-runtime'
import { askGroupPeer, presentGroupPeerQuestions } from '../bot-group-peer-questions'
import {
  botMentionTokens,
  mentionedBots,
  peerMentionKey
} from '../../../shared/bots/bot-mention-context'
import { PeerMailbox } from './service'
import { pollDelay } from './sync'

it('paces immediate long-poll responses without delaying an actual wait', () => {
  expect([0, 100, 501, 30000].map(pollDelay)).toEqual([500, 400, 0, 0])
})

const app = 'cloud/apps/bot-mailbox'
it('parses PR1 wire requests without accepting routing metadata or another address scheme', () => {
  const fixture = JSON.parse(readFileSync(join(app, 'fixtures/protocol-v1.json'), 'utf8'))
  for (const name of ['question', 'chained_question', 'answer', 'decline']) {
    const { request, hop } = fixture[name]
    expect(peerEnvelope.parse(request)).toEqual(request)
    expect(peerEnvelope.safeParse({ ...request, hop }).success).toBe(false)
    expect(peerEnvelope.safeParse({ ...request, tool: 'run' }).success).toBe(false)
    expect(peerEnvelope.safeParse({ ...request, body: '界'.repeat(5462) }).success).toBe(false)
  }
  expect(peerStop.parse(fixture.chain_stop.response)).toEqual(fixture.chain_stop.response)
  const pasted = '[Bot: Same](bot-peer:pubB)'
  expect(peerMentionKey('pubB')).toBe('bot-peer:pubB')
  expect(mentionedBots(pasted, [{ id: 'pubB', paused: false }])).toEqual([])
  expect(botMentionTokens(`${pasted} [Bot: Same](bot:b@env) [Bot: Same](bot:a)`)).toEqual([
    { name: 'Same', id: 'b', server: 'env' },
    { name: 'Same', id: 'a' }
  ])
  expect(parsePeerBotAddress('bot-peer:pubB')).toBe('pubB')
  expect(parseBotAddress('bot-peer:pubB')).toBeNull()
  expect(parsePeerBotAddress('bot:a@env')).toBeNull()
  expect(parsePeerBotAddress('bot-peer:a@env')).toBeNull()
  expect(mailboxOrigin('https://EXAMPLE.com:443/')).toBe('https://example.com')
  expect(mailboxOrigin('http://[::1]:8080')).toBe('http://[::1]:8080')
  for (const url of [
    'http://example.com',
    'http://localhost',
    'https://a@example.com',
    'https://example.com?secret=1',
    'https://example.com/p'
  ]) {
    expect(() => mailboxOrigin(url)).toThrow()
  }
})

function secrets(): SecretStore {
  const key = randomBytes(32)
  return {
    describeSealing: () => ({ kind: 'host-key', warning: 'test host' }),
    describeProtectionGap: () => null,
    isEncryptionAvailable: () => true,
    encryptString: (value) => sealOrcadSecret(key, value),
    decryptString: (value) => openOrcadSecret(key, value)
  }
}

async function server() {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  if (!address || typeof address === 'string') {
    throw new Error('No loopback port')
  }
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const env = {
    ...process.env,
    BOT_MAILBOX_DATA_DIR: mkdtempSync(join(tmpdir(), 'orca-mailbox-')),
    BOT_MAILBOX_LISTEN: `127.0.0.1:${address.port}`,
    BOT_MAILBOX_MAX_HOPS: '3',
    BOT_MAILBOX_MAX_VISITS_PER_BOT: '2'
  }
  const proc = spawnProcess({
    program: process.env.ORCA_TEST_NODE_EXECUTABLE ?? process.execPath,
    args: ['--import', 'tsx', join(app, 'src/index.ts')],
    env,
    stdio: 'pipe'
  })
  let logs = ''
  proc.stdout.on('data', (chunk) => {
    logs += String(chunk)
  })
  proc.stderr.on('data', (chunk) => {
    logs += String(chunk)
  })
  const ready = await Promise.race([
    once(proc.stdout, 'data').then(() => true),
    once(proc, 'exit').then(() => false)
  ])
  if (!ready) {
    throw new Error(logs)
  }
  return {
    url: `http://${env.BOT_MAILBOX_LISTEN}`,
    invite() {
      const result = runProcessSync({
        program: process.env.ORCA_TEST_NODE_EXECUTABLE ?? process.execPath,
        args: [
          '--import',
          'tsx',
          join(app, 'src/admin.ts'),
          'invite',
          'send',
          'receive',
          'publish'
        ],
        env,
        timeoutMs: 5000,
        maxOutputBytes: 4096
      })
      if (result.code !== 0) {
        throw new Error('Invitation failed')
      }
      return String(JSON.parse(result.stdout).invite)
    },
    logs: () => logs,
    async close() {
      const closed = once(proc, 'exit')
      proc.kill('SIGTERM')
      await closed
    }
  }
}
const pub = { action: 'publish', name: 'Same', allowFrom: 'space' } as const

it('exchanges offline mail over HTTP, recovers lost receipts and ACKs, and enforces explicit hops and stops', async () => {
  const host = await server()
  const path = mkdtempSync(join(tmpdir(), 'orca-peer-db-'))
  const aDb = new OrchestrationDb(join(path, 'a.db'))
  const bDb = new OrchestrationDb(join(path, 'b.db'))
  const key = secrets()
  const a = new PeerMailbox(aDb, key, false)
  let b = new PeerMailbox(bDb, key, false)
  const inviteA = host.invite()
  const inviteB = host.invite()
  const real = globalThis.fetch
  let token = ''
  let loseAck = true
  let loseReceipt = true
  let durable = false
  const logs: string[] = []
  const log = vi.spyOn(console, 'warn').mockImplementation((...args) => {
    logs.push(JSON.stringify(args))
  })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/ack') && loseAck) {
      loseAck = false
      durable = !!bDb.db
        .prepare(
          `SELECT 1 FROM bot_peer_inbox i JOIN bot_peer_requests r USING(scope,message_id,root) WHERE r.status='pending'`
        )
        .get()
      throw new Error('offline')
    }
    const response = await real(url, init)
    if (url.endsWith('/enroll') && !token) {
      token = String((await response.clone().json()).token)
    }
    if (url.endsWith('/messages') && loseReceipt) {
      loseReceipt = false
      await response.text()
      throw new Error('receipt lost')
    }
    return response
  })
  try {
    const joined = await a.join(host.url, inviteA)
    await b.join(host.url, inviteB)
    await expect(a.publish({ ...pub, bot: 'a', replyMode: 'isolated-auto' })).rejects.toThrow()
    await a.publish({ ...pub, bot: 'a' })
    await b.publish({ action: 'publish', name: 'Same', bot: 'b' })
    expect((await a.directory()).publications).toHaveLength(1)
    await b.publish({ action: 'allow', bot: 'b', allowFrom: [`device:${joined.deviceId}`] })
    const directory = await a.directory()
    expect(directory.publications.map((p) => p.displayName)).toEqual(['Same', 'Same'])
    const A = directory.publications.find((p) => p.deviceId === joined.deviceId)!.publicationId
    const B = directory.publications.find((p) => p.deviceId !== joined.deviceId)!.publicationId
    expect(A).not.toBe(B)
    const ask = {
      action: 'ask',
      fromBot: 'a',
      to: B,
      messageId: 'q1',
      body: '@Same plain text'
    } as const
    const first = await a.send(ask)
    expect(await a.send(ask)).toEqual(first)
    await expect(a.send({ ...ask, body: 'changed' })).rejects.toThrow('message_conflict')
    expect(first.hop).toBe(0)
    await expect(b.sync()).rejects.toThrow('unavailable')
    expect(durable).toBe(true)
    b.close()
    b = new PeerMailbox(bDb, key, false)
    await b.restore()
    await b.sync()
    expect(b.inbox()).toMatchObject([{ messageId: 'q1', status: 'pending' }])
    expect(await a.chain(first.rootChainId)).toMatchObject({
      messageCount: 1,
      messages: [{ status: 'acked' }]
    })
    const answer = { action: 'reply', message: 'q1', messageId: 'a1', body: 'OK' } as const
    const replies = await Promise.allSettled([
      b.send(answer),
      b.send({ ...answer, messageId: 'other' })
    ])
    expect(replies.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    await a.sync()
    expect(a.inbox(true)).toMatchObject([{ replyTo: 'q1', kind: 'answer', body: 'OK' }])
    const runtime = new OrcaRuntimeService(null)
    runtime.setOrchestrationDb(aDb)
    const groups = new BotGroupRuntime(runtime)
    groups.store.put({
      id: 'room',
      name: 'Team',
      hostId: 'local',
      folder: 'folder',
      folderWorkspaceId: 'ws',
      revision: 1,
      createdAt: 1,
      replyMode: { kind: 'all' },
      members: [{ botId: 'a', sessionId: 'session' }]
    })
    const room = { groupId: 'room', revision: 1 }
    const question = { ...ask, messageId: 'targeted', body: '@everyone @Same', group: room }
    await askGroupPeer(groups, a, question)
    await expect(askGroupPeer(groups, a, question)).rejects.toThrow()
    await b.sync()
    expect(b.inbox()).toMatchObject([{ messageId: 'targeted', body: '@everyone @Same' }])
    await b.send({
      ...answer,
      message: 'targeted',
      messageId: 'targeted-answer',
      body: '@Same @everyone'
    })
    await a.sync()
    const posts = groups.store.roomMessages('room', undefined, 40)
    expect(posts).toHaveLength(1)
    expect(posts).toMatchObject([{ text: '@everyone @Same', turns: [] }])
    expect(presentGroupPeerQuestions(aDb, posts)).toMatchObject([
      { peerQuestion: { target: B, status: 'answered', body: '@Same @everyone' }, turns: [] }
    ])
    expect(groups.store.pending()).toEqual([])
    expect(a.history()).toContainEqual(
      expect.objectContaining({ messageId: 'targeted', direction: 'out', status: 'answered' })
    )
    const bKey = String(bDb.db.prepare('SELECT sealed FROM bot_peer_profile').get()?.sealed)
    const bToken = JSON.parse(key.decryptString(Buffer.from(bKey, 'base64')))[1]
    expect(
      await new MailboxClient(host.url, new AbortController().signal, bToken).ack(first.serverSeq)
    ).toEqual({ status: 'answered' })
    expect(b.inbox()).toEqual([])
    const root = await a.send({ ...ask, messageId: 'q2' })
    await b.sync()
    const next = {
      action: 'ask',
      fromBot: 'b',
      to: A,
      messageId: 'q3',
      parent: 'q2',
      body: 'explicit'
    } as const
    expect((await b.send(next)).hop).toBe(1)
    await a.sync()
    expect((await a.send({ ...ask, messageId: 'q4', parent: 'q3' })).hop).toBe(2)
    await b.sync()
    await expect(a.send({ ...ask, messageId: 'visit', parent: 'q3' })).rejects.toThrow(
      'visit_limit'
    )
    expect((await b.send({ ...next, messageId: 'q5', parent: 'q4' })).hop).toBe(3)
    await a.sync()
    await expect(a.send({ ...ask, messageId: 'hop', parent: 'q5' })).rejects.toThrow('hop_limit')
    await a.chain(root.rootChainId, true)
    await b.sync()
    expect(b.inbox()).toEqual([])
    expect(
      Number(bDb.db.prepare('SELECT after_stop_seq FROM bot_peer_cursors').get()?.after_stop_seq)
    ).toBeGreaterThan(0)
    await expect(b.send({ ...next, messageId: 'stopped' })).rejects.toThrow('chain_stopped')
    expect(await b.chain(root.rootChainId)).toMatchObject({ stopped: true, messageCount: 4 })
    await a.sync()
    const branch = await a.send({ ...ask, messageId: 'branch' })
    await b.sync()
    const forward = { ...answer, message: 'branch', messageId: 'branchReply', forwardTo: A }
    const sent = await b.send(forward)
    expect(sent).toMatchObject({ hop: 1, forward: { hop: 1 } })
    expect(await b.send(forward)).toEqual(sent)
    await a.sync()
    expect(a.inbox()).toMatchObject([{ kind: 'question', parentMessageId: 'branch', body: 'OK' }])
    await a.send({
      action: 'reply',
      message: a.inbox()[0].messageId,
      messageId: 'declined',
      decline: true,
      body: 'No'
    })
    await b.sync()
    expect(b.inbox(true)[0]).toMatchObject({ kind: 'decline', rootChainId: branch.rootChainId })
    await b.publish({ action: 'unpublish', bot: 'b' })
    expect((await a.directory()).publications).toHaveLength(1)
    expect(token).toHaveLength(43)
    const evidence = [
      JSON.stringify(joined),
      JSON.stringify(a.status()),
      host.logs(),
      ...logs,
      ...readdirSync(path).map((file) => readFileSync(join(path, file)).toString('latin1'))
    ]
    expect(
      evidence.some((data) =>
        [token, bToken, inviteA, inviteB].some((secret) => data.includes(secret))
      )
    ).toBe(false)
  } finally {
    vi.unstubAllGlobals()
    log.mockRestore()
    aDb.close()
    bDb.close()
    await host.close()
  }
}, 30000)

it('refuses non-owner RPCs, and never contacts an unconfigured mailbox or enrolls with weak storage', async () => {
  const runtime = new OrcaRuntimeService(null)
  const db = new OrchestrationDb(':memory:')
  runtime.setOrchestrationDb(db)
  const rpc = new RpcDispatcher({ runtime, methods: [BOT_PEER_METHOD] })
  let network = false
  vi.stubGlobal('fetch', () => {
    network = true
    throw new Error('Unexpected network access')
  })
  try {
    const joinCommand = { action: 'join', url: 'https://example.com', invite: 'test' }
    const mailbox = new PeerMailbox(db, {
      ...secrets(),
      describeSealing: () => ({ kind: 'none', reason: 'disabled' })
    })
    await mailbox.restore()
    expect(mailbox.status().joined).toBe(false)
    await expect(mailbox.join(joinCommand.url, joinCommand.invite)).rejects.toThrow('protected')
    for (const params of [
      joinCommand,
      { ...pub, bot: 'a' },
      { action: 'allow', bot: 'a', allowFrom: 'space' },
      { action: 'leave' }
    ]) {
      for (const callerScope of [
        { kind: 'bot-share', botId: 'a', accountId: 'x' },
        { kind: 'runtime-paired', grants: [] },
        { kind: 'mobile' }
      ] as const) {
        const response = await rpc.dispatch(
          { id: 'peer', method: 'bots.peer', authToken: 'test', params },
          { callerScope, pairedDeviceId: 'remote' }
        )
        expect(response.ok).toBe(false)
      }
    }
    expect(
      await rpc.dispatch(
        { id: 'status', method: 'bots.peer', authToken: 'test', params: { action: 'status' } },
        { caller: { kind: 'local-cli' } }
      )
    ).toMatchObject({ ok: true, result: { joined: false } })
    expect(network).toBe(false)
  } finally {
    vi.unstubAllGlobals()
    db.close()
  }
})

it('cancels a live long poll and keeps an uncertain send confined to its original enrollment', async () => {
  const oldHost = await server()
  const nextHost = await server()
  const db = new OrchestrationDb(':memory:')
  const mailbox = new PeerMailbox(db, secrets(), false)
  const real = globalThis.fetch
  let crossed = false
  const started = Promise.withResolvers<AbortSignal>()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/messages')) {
      if (url.startsWith(nextHost.url)) {
        crossed = true
      }
      throw new Error('disconnected')
    }
    const response = real(url, init)
    if (url.includes('/inbox?wait=30')) {
      started.resolve(init.signal!)
    }
    return response
  })
  try {
    await mailbox.join(oldHost.url, oldHost.invite())
    await mailbox.publish({ ...pub, bot: 'a' })
    await expect(
      mailbox.send({
        action: 'ask',
        fromBot: 'a',
        to: 'oldTarget',
        messageId: 'unknown',
        body: 'private'
      })
    ).rejects.toThrow('Delivery pending')
    const poll = mailbox.sync(30)
    const signal = await started.promise
    expect(signal.aborted).toBe(false)
    expect(mailbox.leave()).toMatchObject({ remoteRevocationConfirmed: false })
    expect(signal.aborted).toBe(true)
    await expect(poll).rejects.toThrow()
    expect(mailbox.peers).toBeUndefined()
    await mailbox.join(nextHost.url, nextHost.invite())
    await mailbox.sync()
    expect(crossed).toBe(false)
    expect(mailbox.status().publications).toEqual([])
    expect(mailbox.inbox(true)).toEqual([])
  } finally {
    vi.unstubAllGlobals()
    db.close()
    await oldHost.close()
    await nextHost.close()
  }
}, 20000)

it('upgrades a v58 profile without changing old mail or dispatch data', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'orca-v59-')), 'old.db')
  const old = new OrchestrationDb(path)
  const task = old.createTask({ runId: 'run_legacy_local', spec: 'prior work' })
  const prior = old.db
    .prepare(
      "SELECT name,sql FROM sqlite_master WHERE name IN ('peer_mail_conversations','peer_questions_out','federation_relay_items','bot_group_remote_asks') ORDER BY name"
    )
    .all()
  for (const row of old.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'bot_peer_*'")
    .all()) {
    old.db.exec(`ALTER TABLE ${row.name} RENAME TO saved_${row.name}`)
  }
  old.db.exec('ALTER TABLE bot_group_peer_questions RENAME TO saved_group_questions')
  old.db.pragma('user_version=58')
  old.close()
  const upgraded = new OrchestrationDb(path)
  try {
    expect(upgraded.db.prepare('SELECT * FROM bot_group_peer_questions').all()).toEqual([])
    expect(upgraded.db.pragma('user_version', { simple: true })).toBe(60)
    expect(
      upgraded.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'bot_peer_*'")
        .all()
    ).toHaveLength(7)
    expect(upgraded.db.prepare('SELECT spec FROM tasks WHERE id=?').get(task.id)?.spec).toBe(
      'prior work'
    )
    expect(
      upgraded.db
        .prepare(
          "SELECT name,sql FROM sqlite_master WHERE name IN ('peer_mail_conversations','peer_questions_out','federation_relay_items','bot_group_remote_asks') ORDER BY name"
        )
        .all()
    ).toEqual(prior)
  } finally {
    upgraded.close()
  }
})

it('adds group question links on v59 databases while preserving unsent peer mail', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'orca-v60-')), 'v59.db')
  const prior = new OrchestrationDb(file)
  prior.db.exec(`ALTER TABLE bot_group_peer_questions RENAME TO saved_group_questions;
    INSERT INTO bot_peer_outbox(scope,message_id,root,envelope,created_at) VALUES('before','q','r','{}',1)`)
  prior.db.pragma('user_version=59')
  prior.close()
  const db = new OrchestrationDb(file)
  try {
    expect(db.db.pragma('user_version', { simple: true })).toBe(60)
    expect(db.db.prepare('SELECT * FROM bot_group_peer_questions').all()).toEqual([])
    expect(
      db.db.prepare('SELECT message_id FROM bot_peer_outbox WHERE scope=?').get('before')
    ).toEqual({ message_id: 'q' })
  } finally {
    db.close()
  }
})
