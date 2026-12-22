import { useEffect, useState, useCallback, useRef } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'
import { PeerQuestion, PeerReply } from './PeerMessageForms'
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription
} from '@/components/ui/sheet'
import type {
  PeerStatus,
  PeerBotRef,
  PeerGroup,
  PeerHistoryItem,
  PeerChain
} from '../../../../../shared/bots/peer-mailbox'
import { shortId } from './PeerFields'
import { peerRpc, usePeerAction } from './use-peer-mailbox'

function PeerThread({
  items,
  status,
  refresh
}: {
  items: PeerHistoryItem[]
  status: PeerStatus
  refresh: () => void
}) {
  const t = useTranslate()
  const { rootChainId } = items[0]
  const [chain, setChain] = useState<PeerChain>()
  const [confirmed, setConfirmed] = useState(false)
  const { busy, error, run } = usePeerAction()
  const stopped = confirmed || chain?.stopped || items.some((m) => m.stopped)
  const read = () =>
    void run(async () => {
      setChain(await peerRpc<PeerChain>({ action: 'chain', rootChainId }))
      refresh()
    })
  const stop = () =>
    void run(async () => {
      try {
        await peerRpc({ action: 'stop-chain', rootChainId })
        setConfirmed(true)
        refresh()
      } catch {
        throw new Error(
          t('bots.peer.stopPending', 'Remote stop is unconfirmed. Check the chain and retry.')
        )
      }
    })
  return (
    <article className="grid min-w-0 gap-3 border-t pt-4 wrap-anywhere">
      <p className="select-text font-mono text-xs">{rootChainId}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="destructive"
          disabled={busy || confirmed || chain?.stopped}
          onClick={stop}
        >
          {t('bots.peer.stop', 'Stop entire chain')}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={read}>
          {t('bots.peer.chain', 'Check chain')}
        </Button>
        {stopped && (
          <strong>
            {confirmed || chain?.stopped
              ? t('bots.peer.stopped', 'Stopped')
              : t('bots.peer.localStop', 'Stopped locally')}
          </strong>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {chain && (
        <ul className="text-xs text-muted-foreground">
          {chain.messages.map((m) => (
            <li key={m.serverSeq}>
              {shortId(m.sourcePublicationId)} → {shortId(m.targetPublicationId)} · {m.kind} ·{' '}
              {m.status} · {m.hop}/{chain.maxHops}
            </li>
          ))}
        </ul>
      )}
      {items.map((item) => {
        const current = chain?.messages.find((m) => m.messageId === item.messageId)
        const pending = item.direction === 'in' && item.status === 'pending' && !stopped
        return (
          <div key={item.direction + item.messageId} className="grid min-w-0 gap-2">
            <span className="text-xs text-muted-foreground">
              {item.direction === 'in'
                ? t('bots.peer.received', 'Received')
                : t('bots.peer.sent', 'Outgoing')}{' '}
              · {shortId(item.sourcePublicationId)} → {shortId(item.targetPublicationId)} ·{' '}
              {item.kind} · {pending ? 'pending' : (current?.status ?? item.status)} ·{' '}
              {t('bots.peer.hop', 'Hop')} {item.hop ?? '—'}/{item.maxHops ?? '—'}
            </span>
            {item.subject && <strong>{item.subject}</strong>}
            <p className="select-text whitespace-pre-wrap">{item.body}</p>
            {pending && status.permissions?.includes('send') && (
              <PeerReply item={item} status={status} refresh={refresh} />
            )}
          </div>
        )
      })}
    </article>
  )
}

export function PeerMailboxPanel({
  status,
  target,
  group,
  close
}: {
  status: PeerStatus
  target?: PeerBotRef
  group?: PeerGroup
  close: () => void
}) {
  const t = useTranslate()
  const [asking, setAsking] = useState(!!target)
  const [pending, setPending] = useState(!target)
  const [history, setHistory] = useState<PeerHistoryItem[]>([])
  const [error, setError] = useState(false)
  const generation = useRef(0)
  const refresh = useCallback(() => {
    const id = ++generation.current
    void peerRpc<PeerHistoryItem[]>({ action: 'history' })
      .then((rows) => {
        if (id === generation.current) {
          setHistory(rows)
          setError(false)
        }
      })
      .catch(() => {
        if (id === generation.current) {
          setError(true)
        }
      })
  }, [])
  useEffect(() => {
    refresh()
  }, [refresh])
  const threads = new Map<string, PeerHistoryItem[]>()
  for (const item of history) {
    if (pending && !(item.direction === 'in' && item.status === 'pending')) {
      continue
    }
    const list = threads.get(item.rootChainId) ?? []
    list.push(item)
    threads.set(item.rootChainId, list)
  }
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) {
          close()
        }
      }}
    >
      <SheetContent className="w-full text-sm">
        <SheetHeader>
          <SheetTitle>{t('bots.peer.title', 'Peer Q&A')}</SheetTitle>
          <SheetDescription>
            {t(
              'bots.peer.manual',
              'Manual replies (manual). Automatic replies are unavailable because ACP cannot fully isolate tools and user directories.'
            )}
          </SheetDescription>
        </SheetHeader>
        <div className="scrollbar-sleek grid min-h-0 gap-5 overflow-y-auto p-4">
          {target && asking && (
            <PeerQuestion
              status={status}
              target={target}
              group={group}
              onSent={() => {
                setAsking(false)
                setPending(false)
                refresh()
              }}
            />
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant={pending ? 'secondary' : 'ghost'}
              onClick={() => setPending(true)}
            >
              {t('bots.peer.pending', 'Pending')}
            </Button>
            <Button
              size="sm"
              variant={!pending ? 'secondary' : 'ghost'}
              onClick={() => setPending(false)}
            >
              {t('bots.peer.history', 'Recent history')}
            </Button>
            <Button size="sm" variant="outline" onClick={refresh}>
              {t('bots.peer.refresh', 'Refresh')}
            </Button>
          </div>
          {error ? (
            <p role="alert" className="text-destructive">
              {t('bots.peer.failed', 'Could not read mailbox.')}
            </p>
          ) : (
            !threads.size && (
              <p className="text-muted-foreground">{t('bots.peer.empty', 'No messages here.')}</p>
            )
          )}
          {[...threads].map(([root, items]) => (
            <PeerThread key={root} items={items} status={status} refresh={refresh} />
          ))}
        </div>
      </SheetContent>
    </Sheet>
  )
}
