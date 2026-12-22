import { BotPeerCommand } from '../../../../shared/bots/peer-mailbox'
import { mailboxFor } from '../../../bots/peer-mailbox/service'
import { defineMethod, InvalidArgumentError, notShared, type RpcContext } from '../core'

export function localMailboxOwner(context: RpcContext) {
  return (
    !context.plugin &&
    context.pairedDeviceId === undefined &&
    context.clientKind !== 'mobile' &&
    (context.callerScope === undefined || context.callerScope.kind === 'owner') &&
    (context.caller?.kind === 'local-cli' || context.caller?.kind === 'desktop')
  )
}

export const BOT_PEER_METHOD = defineMethod({
  name: 'bots.peer',
  ...notShared('accounts-admin'),
  params: BotPeerCommand,
  handler: async (params, context) => {
    if (!localMailboxOwner(context)) {
      throw new InvalidArgumentError('Mailbox access requires the local owner')
    }
    const { runtime } = context
    const mailbox = await mailboxFor(runtime, runtime.getOrchestrationDb())
    const bot =
      params.action === 'ask'
        ? params.fromBot
        : params.action === 'publish' || params.action === 'allow'
          ? params.bot
          : undefined
    if (bot && !runtime.bots.list().some((b) => b.id === bot)) {
      throw new InvalidArgumentError('Unknown local bot')
    }
    switch (params.action) {
      case 'join':
        return mailbox.join(params.url, params.invite)
      case 'status':
        return mailbox.status()
      case 'leave':
        return mailbox.leave()
      case 'publish':
      case 'allow':
      case 'unpublish':
        return mailbox.publish(params)
      case 'history':
        return mailbox.history()
      case 'ask':
        if (params.group) {
          if (context.caller?.kind !== 'desktop') {
            throw new InvalidArgumentError('Group questions require the local desktop')
          }
          runtime.bots.assertEnabled()
          const { loadBotSubsystems } = await import('../../construction/bot-subsystems-slot')
          const { askGroupPeer } = await import('../../../bots/bot-group-peer-questions')
          return askGroupPeer((await loadBotSubsystems()).runtimeBotGroups(runtime), mailbox, {
            ...params,
            group: params.group
          })
        }
        return mailbox.send(params)
      case 'reply':
        return mailbox.send(params)
      case 'chain':
      case 'stop-chain':
        return mailbox.chain(params.rootChainId, params.action === 'stop-chain')
      case 'inbox':
        return mailbox.inbox(params.status === 'all')
      case 'directory':
        return mailbox.directory()
    }
  }
})
