import { useMemo, useState } from 'react'
import { Mail } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { peerMentionKey } from '../../../../../shared/bots/bot-mention-context'
import type { PeerBotRef, PeerGroup } from '../../../../../shared/bots/peer-mailbox'
import type { NativeChatComposerRoom } from '../../native-chat/composer/native-chat-composer-types'
import { PeerMailboxPanel } from './PeerMailboxPanel'
import { usePeerMailbox } from './use-peer-mailbox'
import { deviceAlias } from './peer-device-alias'
import { shortId } from './PeerFields'

export function usePeerEntries(enabled: boolean, group?: PeerGroup) {
  const status = usePeerMailbox(enabled)
  const t = useTranslate()
  const [choice, setChoice] = useState<{
    device?: string
    target?: PeerBotRef
    group?: PeerGroup
  }>()
  const active =
    status?.joined &&
    !status.locked &&
    status.permissions?.some((p) => p === 'send' || p === 'receive')
  const peers = active && status?.permissions?.includes('send') ? status.peers : undefined
  const device = status?.deviceId
  const { groupId, threadId, revision } = group ?? {}
  const mentions = useMemo<NativeChatComposerRoom['mentions']>(
    () =>
      peers?.map((p) => ({
        name: p.displayName,
        key: peerMentionKey(p.publicationId),
        detail: p.description,
        icon: <Mail className="size-5 shrink-0" />,
        note: `${t('bots.peer.external', 'External')} · ${shortId(p.deviceId)} / ${shortId(p.publicationId)}`,
        pickExternal: () =>
          setChoice({
            device,
            target: p,
            group: groupId && revision ? { groupId, threadId, revision } : undefined
          })
      })) ?? [],
    [device, peers, t, groupId, threadId, revision]
  )
  const panel =
    active &&
    choice &&
    choice.device === device &&
    status &&
    choice.group?.groupId === groupId &&
    choice.group?.threadId === threadId ? (
      <PeerMailboxPanel
        status={status}
        target={choice.target}
        group={choice.group}
        close={() => setChoice(undefined)}
      />
    ) : null
  return {
    mentions,
    panel,
    active,
    device,
    peers,
    open: (target?: PeerBotRef) => setChoice({ device, target })
  }
}

export function PeerSidebar() {
  const t = useTranslate()
  const { active, peers, open, panel } = usePeerEntries(true)
  if (!active) {
    return null
  }
  return (
    <section className="grid shrink-0 gap-1 py-1">
      <Button
        size="sm"
        variant="ghost-inset"
        className="justify-start hover:bg-sidebar-accent"
        onClick={() => open()}
      >
        <Mail className="size-4" />
        {t('bots.peer.title', 'Peer Q&A')}
      </Button>
      {peers?.map((p) => (
        <Button
          key={p.publicationId}
          variant="ghost-inset"
          className="h-auto min-w-0 flex-col items-start gap-0.5 hover:bg-sidebar-accent"
          onClick={() => open(p)}
        >
          <span className="max-w-full truncate">{p.displayName}</span>
          <span className="max-w-full truncate text-xs text-muted-foreground">
            {deviceAlias(p) || t('bots.peer.device', 'Device')} {shortId(p.deviceId)} /{' '}
            {shortId(p.publicationId)} ·{' '}
            {p.online
              ? t('bots.peer.recent', 'Recently online')
              : t('bots.peer.noActivity', 'No recent activity')}
          </span>
        </Button>
      ))}
      {panel}
    </section>
  )
}
