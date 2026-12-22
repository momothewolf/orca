import {
  Select,
  SelectTrigger,
  SelectContent,
  SelectValue,
  SelectItem
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useTranslate } from '@/i18n/use-translate'
import type { PeerBotRef } from '../../../../../shared/bots/peer-mailbox'

export const shortId = (id: string) => id.slice(0, 8)
export const peerLabel = (p: PeerBotRef) =>
  `${p.displayName} · ${shortId(p.deviceId)} / ${shortId(p.publicationId)}`
export const byteCount = (value: string) => new TextEncoder().encode(value).length
export const validBody = (value: string) => !!value.trim() && byteCount(value) <= 16384

export function PeerSelect({
  label,
  value,
  onChange,
  items
}: {
  label: string
  value: string
  onChange: (id: string) => void
  items: { id: string; label: string }[]
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={!items.length}>
      <SelectTrigger aria-label={label} className="w-full min-w-0">
        <SelectValue placeholder={label} />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.id} value={item.id}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function PeerBody({
  value,
  onChange
}: {
  value: string
  onChange: (value: string) => void
}) {
  const t = useTranslate()
  const count = byteCount(value)
  return (
    <label className="grid gap-1">
      {t('bots.peer.body', 'Plain text')}
      <Textarea
        rows={4}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={count > 16384}
      />
      <span className="text-right text-xs text-muted-foreground">
        {count} / 16,384 {t('bots.peer.bytes', 'bytes')}
      </span>
    </label>
  )
}
