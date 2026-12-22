import { useState } from 'react'
import { toast } from 'sonner'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import type {
  PeerStatus,
  PeerBotRef,
  PeerGroup,
  PeerHistoryItem
} from '../../../../../shared/bots/peer-mailbox'
import { byteCount, PeerBody, peerLabel, PeerSelect, shortId, validBody } from './PeerFields'
import { peerRpc, usePeerAction } from './use-peer-mailbox'

type AskProps = { status: PeerStatus; target: PeerBotRef; group?: PeerGroup; onSent: () => void }

export function PeerQuestion({ status, target, group, onSent }: AskProps) {
  const t = useTranslate()
  const current = status.peers?.find(
    (peer) => peer.publicationId === target.publicationId && peer.deviceId === target.deviceId
  )
  const sources =
    status.publications?.filter((p) => current?.allowedSources.includes(p.publicationId)) ?? []
  const [from, setFrom] = useState(sources.length === 1 ? sources[0].publicationId : '')
  const source = sources.find((p) => p.publicationId === from)
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const { busy, error, run } = usePeerAction()
  const [attempt, setAttempt] = useState<string>()
  const send = () => {
    if (!source || busy || attempt) {
      return
    }
    const messageId = createNonSecureContextUuid()
    setAttempt(messageId)
    void run(async () => {
      await peerRpc({
        action: 'ask',
        fromBot: source.localBotKey,
        to: target.publicationId,
        subject,
        body,
        messageId,
        group
      })
      onSent()
    })
  }
  return (
    <fieldset disabled={busy} className="grid min-w-0 gap-3">
      <h3 className="font-semibold">{t('bots.peer.ask', 'Ask an external bot')}</h3>
      <p className="select-text wrap-anywhere">
        {target.displayName}
        <br />
        device:{target.deviceId}
        <br />
        bot-peer:{target.publicationId}
      </p>
      {group && (
        <p className="text-muted-foreground">
          {t(
            'bots.peer.once',
            'Post this question to the room and ask this bot once. No members will be called and no history will be shared.'
          )}
        </p>
      )}
      <PeerSelect
        label={t('bots.peer.from', 'Send from a published bot')}
        items={sources.map((p) => ({
          id: p.publicationId,
          label: `${p.displayName} · ${shortId(p.publicationId)}`
        }))}
        value={from}
        onChange={setFrom}
      />
      {from && !source && (
        <p role="alert" className="text-destructive">
          {t('bots.peer.changed', 'The directory changed. Select the bot again.')}
        </p>
      )}
      <Input
        value={subject}
        onChange={(e) => setSubject(e.target.value)}
        placeholder={t('bots.peer.subject', 'Subject (optional)')}
        aria-label={t('bots.peer.subject', 'Subject (optional)')}
        aria-invalid={byteCount(subject) > 512}
      />
      <PeerBody value={body} onChange={setBody} />
      <Button
        disabled={!source || !validBody(body) || byteCount(subject) > 512 || !!attempt}
        onClick={send}
      >
        {busy ? t('bots.peer.sending', 'Sending…') : t('bots.peer.send', 'Send question')}
      </Button>
      {error && (
        <p className="select-text wrap-anywhere text-destructive" role="alert">
          {error} · {attempt}
          <br />
          {t('bots.peer.check', 'Check history before sending another question.')}
        </p>
      )}
    </fieldset>
  )
}

export function PeerReply({
  item,
  status,
  refresh
}: {
  item: PeerHistoryItem
  status: PeerStatus
  refresh: () => void
}) {
  const t = useTranslate()
  const [body, setBody] = useState('')
  const [forward, setForward] = useState(false)
  const [target, setTarget] = useState('')
  const { busy, error, run } = usePeerAction()
  const options =
    status.peers?.filter(
      (p) =>
        p.publicationId !== item.sourcePublicationId &&
        p.allowedSources.includes(item.targetPublicationId)
    ) ?? []
  const canForward = options.length > 0 && (item.hop ?? 0) < (item.maxHops ?? 0)
  const submit = (decline: boolean) =>
    void run(async () => {
      try {
        const result = await peerRpc<{ warning?: string }>({
          action: 'reply',
          message: item.messageId,
          messageId: createNonSecureContextUuid(),
          body: decline && !body.trim() ? t('bots.peer.declined', 'Declined') : body,
          decline,
          ...(!decline && forward ? { forwardTo: target } : {})
        })
        if (result.warning) {
          toast.warning(result.warning)
        }
      } finally {
        refresh()
      }
    })
  return (
    <fieldset disabled={busy} className="grid min-w-0 gap-2">
      <PeerBody value={body} onChange={setBody} />
      {(canForward || forward) && (
        <label className="flex items-center gap-2">
          <Checkbox checked={forward} onCheckedChange={(v) => setForward(v === true)} />
          {t('bots.peer.forward', 'Also forward my reply as a question to another external bot')}
        </label>
      )}
      {forward && (
        <PeerSelect
          label={t('bots.peer.choose', 'Choose an external bot')}
          value={target}
          onChange={setTarget}
          items={options.map((p) => ({ id: p.publicationId, label: peerLabel(p) }))}
        />
      )}
      <div className="flex gap-2">
        <Button
          size="sm"
          onClick={() => submit(false)}
          disabled={
            !validBody(body) ||
            (forward && (!canForward || !options.some((p) => p.publicationId === target)))
          }
        >
          {t('bots.peer.reply', 'Reply')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={forward || byteCount(body) > 16384}
          onClick={() => submit(true)}
        >
          {t('bots.peer.decline', 'Decline')}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </fieldset>
  )
}
