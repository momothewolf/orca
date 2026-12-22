import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import {
  getPresentNonBlankRepeatedStringFlag,
  getPresentStringFlag,
  getRequiredStringFlag
} from '../arguments/flags'
import { readStdin } from '../arguments/flag-or-stdin-payload'
import { readCommandBody } from '../arguments/command-body-input'
import type { CommandHandler, HandlerContext } from '../dispatch/dispatch'
import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'
import { RuntimeClientError } from '../runtime/connection/types'

function invalid(message: string): never {
  throw new RuntimeClientError('invalid_argument', message)
}

async function invitation() {
  if (!process.stdin.isTTY) {
    invalid('Use --invite-code-stdin to read a piped invitation')
  }
  const rl = createInterface({ input: process.stdin, terminal: true, historySize: 0 })
  try {
    process.stderr.write('Invitation (hidden): ')
    const controller = new AbortController()
    rl.once('SIGINT', () => controller.abort())
    rl.once('close', () => controller.abort())
    return (await rl.question('', { signal: controller.signal })).trim()
  } finally {
    rl.close()
    process.stderr.write('\n')
  }
}

async function body({ flags, cwd }: HandlerContext) {
  if (flags.has('body-file') === flags.has('body-stdin')) {
    invalid('Choose --body-file or --body-stdin')
  }
  const input = flags.has('body-stdin') ? new Map(flags).set('body-file', '-') : flags
  return readCommandBody(input, cwd, {
    required: true,
    maximumCharacters: 16384,
    tooLargeCode: 'invalid_argument',
    label: 'Mailbox body'
  })
}

function command(action: string): CommandHandler {
  return async (ctx) => {
    const { client, flags, json } = ctx
    if (client.isRemote) {
      invalid('Run bot peer on the local mailbox owner’s computer')
    }
    const required = (name: string) => getRequiredStringFlag(flags, name)
    const optional = (name: string) => getPresentStringFlag(flags, name)
    const allow = getPresentNonBlankRepeatedStringFlag(flags, 'allow-from')
    if (allow.includes('space') && allow.length > 1) {
      invalid('Use space alone to allow all senders')
    }
    const allowFrom = allow[0] === 'space' ? 'space' : allow
    const params: Record<string, unknown> = { action }
    switch (action) {
      case 'join':
        params.url = required('url')
        params.invite = flags.has('invite-code-stdin')
          ? (await readStdin('invitation')).trim()
          : await invitation()
        break
      case 'publish':
        Object.assign(params, {
          bot: required('bot'),
          name: required('name'),
          description: optional('description'),
          replyMode: optional('reply-mode'),
          allowFrom
        })
        break
      case 'allow':
        if (!allow.length && !flags.has('clear')) {
          invalid('Supply --allow-from or --clear')
        }
        if (allow.length && flags.has('clear')) {
          invalid('Cannot combine --allow-from with --clear')
        }
        Object.assign(params, { bot: required('bot'), allowFrom })
        break
      case 'unpublish':
        params.bot = required('bot')
        break
      case 'ask':
        Object.assign(params, {
          fromBot: required('from-bot'),
          to: required('to'),
          parent: optional('parent'),
          subject: optional('subject')
        })
        break
      case 'reply':
        Object.assign(params, {
          message: required('message'),
          decline: flags.has('decline'),
          forwardTo: optional('forward-to')
        })
        break
      case 'inbox':
        params.status = optional('status')
        break
      case 'chain':
      case 'stop-chain':
        params.rootChainId = required('root-chain-id')
        break
    }
    if (action === 'ask' || action === 'reply') {
      params.messageId = optional('message-id') ?? randomUUID()
      params.body = await body(ctx)
    }
    const result = await client.call('bots.peer', params, { timeoutMs: 60000 })
    const { printResult } = await import('../output/command-result-output.js')
    printResult(result, json, (value) => JSON.stringify(value, null, 2))
  }
}

function peerSpec(
  action: string,
  summary: string,
  usage = '',
  values: string[] = [],
  switches: string[] = []
): CommandSpec {
  return {
    path: ['bot', 'peer', action],
    summary,
    usage: ['orca bot peer', action, usage, '[--json]'].filter(Boolean).join(' '),
    allowedFlags: [...GLOBAL_FLAGS, ...values, ...switches],
    booleanFlags: switches,
    valueFlags: values,
    ...(values.includes('allow-from')
      ? {
          repeatableFlags: ['allow-from'],
          notes: [
            'Any change replaces all publication IDs and expires queued mail in both directions. Repeat --allow-from for several sources.'
          ]
        }
      : {}),
    ...(['chain', 'stop-chain'].includes(action) ? { positionalArgs: ['root-chain-id'] } : {}),
    ...(['leave', 'unpublish', 'stop-chain'].includes(action) ? { destructive: true } : {})
  }
}

export const BOT_PEER_SPECS: CommandSpec[] = [
  peerSpec(
    'join',
    'Join a self-hosted mailbox using a hidden invitation',
    '--url <origin> [--invite-code-stdin]',
    ['url'],
    ['invite-code-stdin']
  ),
  peerSpec('status', 'Show this device and published bots'),
  peerSpec('leave', 'Disconnect locally. Ask the operator to revoke the device separately.'),
  peerSpec('directory', 'List reachable mailbox publications and allowed sources'),
  peerSpec(
    'publish',
    'Publish a bot for manual review. Isolated auto-reply is unavailable.',
    '--bot <id> --name <display> [--description <text>] [--allow-from <publicationId|device:id|space>] [--reply-mode manual|isolated-auto]',
    ['bot', 'name', 'description', 'allow-from', 'reply-mode']
  ),
  peerSpec(
    'allow',
    'Replace the allowed senders for a bot',
    '--bot <id> (--allow-from <publicationId|device:id|space> | --clear)',
    ['bot', 'allow-from'],
    ['clear']
  ),
  peerSpec(
    'unpublish',
    'Withdraw a bot and rotate remaining IDs, expiring queued mail',
    '--bot <id>',
    ['bot']
  ),
  peerSpec(
    'ask',
    'Send plain text or explicitly continue a chain',
    '--from-bot <id> --to <publicationId> [--parent <messageId>] [--subject <text>] (--body-file <path> | --body-stdin) [--message-id <id>]',
    ['from-bot', 'to', 'parent', 'subject', 'body-file', 'message-id'],
    ['body-stdin']
  ),
  peerSpec('inbox', 'Read pending requests or all received messages', '[--status pending|all]', [
    'status'
  ]),
  peerSpec(
    'reply',
    'Answer once. Forward sends the same text as a separate question.',
    '--message <id> (--body-file <path> | --body-stdin) [--decline] [--forward-to <publicationId>] [--message-id <id>]',
    ['message', 'body-file', 'forward-to', 'message-id'],
    ['body-stdin', 'decline']
  ),
  peerSpec('chain', 'Inspect a chain', '<rootChainId>', ['root-chain-id']),
  peerSpec('stop-chain', 'Stop all further hops', '<rootChainId>', ['root-chain-id'])
]

export const BOT_PEER_HANDLERS: Record<string, CommandHandler> = Object.fromEntries(
  BOT_PEER_SPECS.map(({ path }) => [path.join(' '), command(path[2])])
)
