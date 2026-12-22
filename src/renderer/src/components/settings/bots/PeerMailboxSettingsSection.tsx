import { getIntlLocale } from '@/i18n/i18n'
import { useState } from 'react'
import { Publications } from './PeerPublications'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { deviceAlias, saveDeviceAlias } from '@/components/bots/peer/peer-device-alias'
import { shortId } from '@/components/bots/peer/PeerFields'
import {
  peerRpc,
  refreshPeerStatus,
  usePeerAction,
  usePeerMailbox
} from '@/components/bots/peer/use-peer-mailbox'
import type { PeerCommand } from '../../../../../shared/bots/peer-mailbox'
import { SettingsSubsectionHeader } from '../form-controls/SettingsFormControls'
import { SETTINGS_GROUP_BLOCK_CLASS } from '../section-layout/SettingsGroup'

type Change = (command: PeerCommand) => void

function JoinSpace({ change }: { change: Change }) {
  const t = useTranslate()
  const [url, setUrl] = useState('')
  const [invite, setInvite] = useState('')
  const valid = /^https:\/\/[^/?#@\\\s]+\/?$/i.test(url) && URL.canParse(url)
  const code = /^[\w-]{1,128}$/.test(invite)
  return (
    <div className="grid gap-2">
      <Input
        type="url"
        aria-label={t('bots.peer.url', 'HTTPS service address')}
        placeholder="https://mailbox.example.com"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        aria-invalid={!!url && !valid}
      />
      <Input
        type="password"
        autoComplete="off"
        aria-label={t('bots.peer.invite', 'Invitation code')}
        placeholder={t('bots.peer.invite', 'Invitation code')}
        value={invite}
        onChange={(e) => setInvite(e.target.value)}
        aria-invalid={!!invite && !code}
      />
      {url && !valid && (
        <p className="text-destructive">
          {t('bots.peer.invalidUrl', 'Enter an HTTPS origin without a path, credentials or query.')}
        </p>
      )}
      <Button
        size="sm"
        className="justify-self-start"
        disabled={!valid || !code}
        onClick={() => {
          setInvite('')
          change({ action: 'join', url, invite })
        }}
      >
        {t('bots.peer.join', 'Join space')}
      </Button>
    </div>
  )
}

export function PeerMailboxSettingsSection() {
  const t = useTranslate()
  const status = usePeerMailbox()
  const { busy, error, run } = usePeerAction()
  if (!status) {
    return null
  }
  const change: Change = (command) => {
    void run(
      async () => {
        await peerRpc(command)
        await refreshPeerStatus()
      },
      command.action === 'join'
        ? t(
            'bots.peer.joinFailed',
            'Could not join. Check the service address, invitation code and secure storage.'
          )
        : undefined
    )
  }
  return (
    <section className={SETTINGS_GROUP_BLOCK_CLASS}>
      <SettingsSubsectionHeader
        title={t('bots.peer.title', 'Peer Q&A')}
        description={t(
          'bots.peer.manual',
          'Manual replies (manual). Automatic replies are unavailable because ACP cannot fully isolate tools and user directories.'
        )}
      />
      <fieldset disabled={busy} className="grid min-w-0 gap-3 text-settings-detail">
        {!status.joined ? (
          <JoinSpace change={change} />
        ) : (
          <>
            <p>
              {status.locked
                ? t('bots.peer.locked', 'Locked')
                : status.offline
                  ? t('bots.peer.offline', 'Offline')
                  : status.lastSyncAt
                    ? t('bots.peer.online', 'Online')
                    : status.permissions?.every((p) => p === 'publish')
                      ? t('bots.peer.publishOnly', 'Publish only')
                      : t('bots.peer.connecting', 'Connecting')}{' '}
              · {t('bots.peer.synced', 'Last sync')}{' '}
              {status.lastSyncAt
                ? new Date(status.lastSyncAt).toLocaleString(getIntlLocale())
                : '—'}
            </p>
            {status.deviceId && (
              <p className="select-text wrap-anywhere">
                {status.origin} · {t('bots.peer.instance', 'Instance')}{' '}
                {shortId(status.instanceId!)} · {t('bots.peer.space', 'Space')}{' '}
                {shortId(status.spaceId!)}
                <br />
                device:{status.deviceId}
              </p>
            )}
            {status.permissions?.includes('publish') && (
              <Publications status={status} change={change} />
            )}
            {status.permissions?.includes('send') && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  className="justify-self-start"
                  onClick={() => change({ action: 'directory' })}
                >
                  {t('bots.peer.refreshDirectory', 'Refresh directory')}
                </Button>
                {status.peers?.map((p) => (
                  <div key={p.publicationId} className="select-text wrap-anywhere">
                    <strong>
                      {p.displayName} · {shortId(p.publicationId)}
                    </strong>
                    <br />
                    device:{p.deviceId}
                    <br />
                    {p.publicationId}
                    <Input
                      aria-label={t('bots.peer.alias', 'Local device alias')}
                      placeholder={t('bots.peer.alias', 'Local device alias')}
                      maxLength={64}
                      defaultValue={deviceAlias(p)}
                      onBlur={(event) => {
                        const alias = event.target.value.trim()
                        if (alias !== deviceAlias(p)) {
                          void run(async () => {
                            saveDeviceAlias(p, alias)
                            await refreshPeerStatus()
                          })
                        }
                      }}
                    />
                  </div>
                ))}
              </>
            )}
            <p className="text-muted-foreground">
              {t(
                'bots.peer.revoke',
                'Leaving only disconnects this computer. Ask the administrator to revoke the device on the service.'
              )}
            </p>
            <Button
              size="sm"
              variant="destructive"
              className="justify-self-start"
              onClick={() => change({ action: 'leave' })}
            >
              {t('bots.peer.leave', 'Leave space')}
            </Button>
          </>
        )}
        {busy && <p role="status">{t('bots.peer.working', 'Updating…')}</p>}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
      </fieldset>
    </section>
  )
}
