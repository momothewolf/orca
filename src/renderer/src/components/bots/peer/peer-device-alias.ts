import type { PeerBotRef } from '../../../../../shared/bots/peer-mailbox'

// A private label on this computer. The mailbox directory exposes only device IDs.
function key(peer: PeerBotRef) {
  return `orca.peer.alias:${peer.instanceId}:${peer.spaceId}:${peer.deviceId}`
}

export function deviceAlias(peer: PeerBotRef) {
  try {
    return localStorage.getItem(key(peer)) ?? ''
  } catch {
    return ''
  }
}

export function saveDeviceAlias(peer: PeerBotRef, label: string) {
  localStorage.setItem(key(peer), label.trim())
}
