import { useState, useSyncExternalStore } from 'react'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { useBotsEnabled } from '@/lib/bot-catalog'
import { callBotRpc, ownBotHost } from '@/lib/bot-hosts'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import type { PeerCommand, PeerStatus } from '../../../../../shared/bots/peer-mailbox'

export function peerRpc<T = unknown>(command: PeerCommand) {
  return callBotRpc<T>(ownBotHost(), 'bots.peer', command, { timeoutMs: 60000 })
}

let snapshot: PeerStatus | undefined
let revision = 0
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | undefined

// Read the host's in-memory directory. Only an explicit refresh requests a directory over HTTP.
export async function refreshPeerStatus() {
  const read = ++revision
  clearTimeout(timer)
  const status = await peerRpc<PeerStatus>({ action: 'status' }).catch(() => undefined)
  if (read !== revision) {
    return
  }
  snapshot = status
  for (const notify of listeners) {
    notify()
  }
  if (
    listeners.size &&
    status?.joined &&
    !status.locked &&
    status.permissions?.some((p) => p === 'receive' || p === 'send')
  ) {
    timer = setTimeout(refreshPeerStatus, 15000)
  }
}

function subscribe(notify: () => void) {
  listeners.add(notify)
  if (listeners.size === 1) {
    void refreshPeerStatus()
  }
  return () => {
    listeners.delete(notify)
    if (!listeners.size) {
      revision++
      clearTimeout(timer)
      snapshot = undefined
    }
  }
}
function idle() {
  return () => {}
}
function current() {
  return snapshot
}
function empty() {
  return undefined
}

export function usePeerMailbox(enabled = true) {
  const host = useAppStoreKey('activeWorkspaceExecutionHostId')
  const local =
    useBotsEnabled() &&
    enabled &&
    !isWebClientLocation() &&
    (host == null || host === LOCAL_EXECUTION_HOST_ID)
  return useSyncExternalStore(local ? subscribe : idle, local ? current : empty, empty)
}

export function usePeerAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(work: () => Promise<void>, fallback?: string) {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (e) {
      setError(fallback ?? (e instanceof Error ? e.message : 'Mailbox unavailable'))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}
