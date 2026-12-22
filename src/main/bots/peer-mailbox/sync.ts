import { setTimeout as delay } from 'node:timers/promises'
import { backoff, refreshDirectory, type Session } from './client'

export async function syncMailbox(
  s: Session,
  wait: number,
  schedule: (id: string) => Promise<unknown>,
  onAnswer?: (id: string) => void
) {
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
      await refreshDirectory(s)
    }
    for (const m of page.messages) {
      s.signal.throwIfAborted()
      if (m.spaceId !== s.profile.spaceId) {
        throw new Error('Mailbox space changed')
      }
      s.store.accept(m)
      if (m.replyTo) {
        onAnswer?.(m.replyTo)
      }
      const ack = await s.client.ack(m.serverSeq)
      s.signal.throwIfAborted()
      s.store.acknowledge(m, ack.status)
    }
  }
  s.signal.throwIfAborted()
  for (const id of s.store.pending()) {
    await schedule(id)
    await delay(50, undefined, { signal: s.signal })
  }
}

export function pollDelay(elapsed: number) {
  return Math.max(0, 500 - elapsed)
}

export async function loop(
  s: Session,
  sync: (wait: number) => Promise<void>,
  report: (offline: boolean) => void
) {
  let failures = 0
  const receiving = s.profile.permissions.includes('receive')
  while (!s.signal.aborted) {
    try {
      const started = performance.now()
      await sync(failures === 0 && s.revision !== undefined ? 30 : 0)
      s.signal.throwIfAborted()
      if (!receiving) {
        await refreshDirectory(s)
      }
      report(false)
      failures = 0
      const remaining = receiving ? pollDelay(performance.now() - started) : 30000
      if (remaining > 0) {
        await delay(remaining, undefined, { signal: s.signal, ref: false })
      }
    } catch {
      if (s.signal.aborted) {
        return
      }
      report(true)
      await backoff(failures++, s.signal).catch(() => undefined)
    }
  }
}
