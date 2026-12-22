import { useState } from 'react'
import { useHostBots } from '@/lib/bot-catalog'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { PeerSelect, shortId, byteCount } from '@/components/bots/peer/PeerFields'
import type {
  PeerCommand,
  PeerPublication,
  PeerStatus
} from '../../../../../shared/bots/peer-mailbox'
type Change = (command: PeerCommand) => void
function PublicationEditor({
  bot,
  name: initial,
  published,
  change
}: {
  bot: string
  name: string
  published?: PeerPublication
  change: Change
}) {
  const t = useTranslate()
  const [name, setName] = useState(published?.displayName ?? initial)
  const [description, setDescription] = useState(published?.description ?? '')
  const [space, setSpace] = useState(published?.allowFrom === 'space')
  const [list, setList] = useState(
    Array.isArray(published?.allowFrom) ? published.allowFrom.join('\n') : ''
  )
  const allowFrom = space ? 'space' : list.split(/[\s,]+/).filter(Boolean)
  const valid =
    space ||
    (Array.isArray(allowFrom) &&
      allowFrom.length <= 128 &&
      allowFrom.every((id) => /^(?:device:)?[\w-]{1,128}$/.test(id)))
  return (
    <div className="grid gap-2">
      {published && (
        <p className="select-text wrap-anywhere font-mono text-xs">{published.publicationId}</p>
      )}
      <label>
        {t('bots.peer.name', 'Display name')}
        <Input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        {t('bots.peer.description', 'Description (optional)')}
        <Input value={description} onChange={(e) => setDescription(e.target.value)} />
      </label>
      <label className="flex items-center gap-2">
        <Checkbox checked={space} onCheckedChange={(v) => setSpace(v === true)} />
        {t('bots.peer.whole', 'Allow the entire space')}
      </label>
      {!space && (
        <label>
          {t(
            'bots.peer.allow',
            'Allowed senders · one device:<id> or publication ID per line. Leave empty to allow nobody.'
          )}
          <Textarea value={list} onChange={(e) => setList(e.target.value)} aria-invalid={!valid} />
        </label>
      )}
      <p className="text-muted-foreground">
        {t(
          'bots.peer.generation',
          'Changing any publication replaces all publication IDs on this device and expires undelivered mail in both directions.'
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={
            !valid || !name.trim() || byteCount(name) > 128 || byteCount(description) > 1024
          }
          onClick={() => {
            if (
              published &&
              name === published.displayName &&
              description === published.description
            ) {
              change({ action: 'allow', bot, allowFrom })
            } else {
              change({ action: 'publish', bot, name, description, allowFrom, replyMode: 'manual' })
            }
          }}
        >
          {published
            ? t('bots.peer.update', 'Update publication and access')
            : t('bots.peer.publish', 'Publish')}
        </Button>
        {published && (
          <Button
            size="sm"
            variant="destructive"
            onClick={() => change({ action: 'unpublish', bot })}
          >
            {t('bots.peer.unpublish', 'Unpublish')}
          </Button>
        )}
      </div>
    </div>
  )
}

export function Publications({ status, change }: { status: PeerStatus; change: Change }) {
  const t = useTranslate()
  const bots = useHostBots('local')
  const [bot, setBot] = useState('')
  const selected = bots.find((b) => b.id === bot)
  const published = status.publications?.find((p) => p.localBotKey === bot)
  return (
    <>
      <PeerSelect
        label={t('bots.peer.chooseLocal', 'Choose a local bot')}
        items={bots.map((b) => ({ id: b.id, label: `${b.name} · ${shortId(b.id)}` }))}
        value={bot}
        onChange={setBot}
      />
      {selected && (
        <PublicationEditor
          key={`${bot}:${published?.publicationId}`}
          bot={bot}
          name={selected.name}
          published={published}
          change={change}
        />
      )}
      {status.publications?.map((p) => (
        <div className="select-text wrap-anywhere" key={p.publicationId}>
          {p.displayName} · {p.publicationId}
          {!bots.some((b) => b.id === p.localBotKey) && (
            <Button
              size="sm"
              variant="destructive"
              onClick={() => change({ action: 'unpublish', bot: p.localBotKey })}
            >
              {t('bots.peer.unpublish', 'Unpublish')}
            </Button>
          )}
        </div>
      ))}
    </>
  )
}
