import { getSecretStore, type SecretStore } from '../../../shared/secure-storage/secret-store'
import { peerId, type PeerProfile } from '../../../shared/bots/peer-mailbox'

export function protectedStore(store: SecretStore = getSecretStore()) {
  const protection = store.describeSealing?.()
  if (
    !protection ||
    protection.kind === 'none' ||
    store.mockKeychain?.() ||
    !store.isEncryptionAvailable()
  ) {
    throw new Error('A protected keychain or host key is required to join')
  }
  return store
}

export async function sealDevice(store: SecretStore, profile: PeerProfile, token: string) {
  try {
    const value = JSON.stringify([profile, token])
    const sealed = await (store.encryptStringAsync?.(value) ?? store.encryptString(value))
    if (!sealed.length || sealed.includes(token)) {
      throw new Error('Unsafe ciphertext')
    }
    return sealed.toString('base64')
  } catch {
    throw new Error('Unable to protect mailbox credential')
  }
}

export async function openDevice(store: SecretStore, profile: PeerProfile, sealed: string) {
  try {
    const bytes = Buffer.from(sealed, 'base64')
    const value = await (store.decryptStringAsync?.(bytes) ?? store.decryptString(bytes))
    const [bound, token] = JSON.parse(value)
    if (JSON.stringify(bound) !== JSON.stringify(profile)) {
      throw new Error('Profile mismatch')
    }
    return peerId.parse(token)
  } catch {
    throw new Error('Unable to unlock mailbox credential')
  }
}
