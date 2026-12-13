/**
 * dsh-budget-guard — a hard budget fuse for DeepSeek Harness sessions.
 *
 * Budget is measured per turn: the loop's own step counter (1-based, reset at
 * every turn/start) plus the full input context of the most recent
 * assistant/message: inputTokens + cacheReadTokens + cacheWriteTokens.
 *
 *   child session (delegationDepth >= 1): soft 50 steps / 110_000 tokens
 *   root session  (delegationDepth === 0): soft 60 steps / 120_000 tokens
 *   [LONG-RUN] root:                       soft 100 steps / 135_000 tokens
 *     -> inject ONE [BUDGET-SOFT] notice into the next model step
 *   hard:  child 80 / 140_000, root 140 / 165_000, long-run root 200 / 180_000
 *     -> deny every write tool and every bash execution with [BUDGET-HARD];
 *        read-only tools, `git status`, a handoff block under
 *        refactor/handoffs/*.md, any .md under ~/.dsh/bus or .agent-bus,
 *        and handoff_session itself stay allowed.
 *
 * Escape hatches: DSH_BUDGET_GUARD=off at launch, or a "!nobudget" message
 * prefix (disarms the guard for the whole session).
 *
 * Implementation notes (verified against DSH 0.2.3-alpha.2 app.asar):
 * - agent/pre-step is a waterfall returning {kind:'enter', messages}; every
 *   returned message whose source.kind is not 'runtime-context' is appended to
 *   the session as a durable user/message (dsh-agent-loop/src/agent.ts:453-464),
 *   so the notice renders as a notice and reaches the model exactly once.
 * - tools/pre-execute is a waterfall returning {kind:'allow'|'deny',...};
 *   {kind:'deny', reason} is delivered to the model as the tool result.
 * - In PTC mode `run_code` is the single outer transport: the tools it calls
 *   (bash/write/edit/apply_patch/terminal* and job*) each pass through
 *   tools/pre-execute on their own (dsh-tool-executor-ptc/src/run-code.ts:L28),
 *   so the container must stay ALLOWED and each inner call is judged here.
 * - Message source kind 'budget-guard' is intentionally undeclared: unknown
 *   kinds fall through to the generic notice rendering.
 *
 * The plugin has zero imports beyond node builtins so it loads from a local
 * bundle directory that has no node_modules.
 */
import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

export const name = 'budget-guard'

const SOFT_TEXT = '[BUDGET-SOFT] 已达软阈值，请立刻完成当前原子改动、运行 verify_cmd 并准备收口；需要换场时使用可用的交接工具。禁止开启新调查。'
const HARD_TEXT_ROOT = '[BUDGET-HARD] 触发硬熔断：立即停止新增改动，写五段简报并准备换场；不要再创建新 goal；不要向用户求助。'
const HARD_TEXT_CHILD = '[BUDGET-HARD] 触发硬熔断：禁止继续编辑；写交接块（refactor/handoffs 或 ~/.dsh/bus/**）并结束本会话。'
const HANDOFF_TOOL = 'handoff_session'

const DEFAULTS = {
  root: { softSteps: 60, softTokens: 120000, hardSteps: 140, hardTokens: 165000 },
  longRunRoot: { softSteps: 100, softTokens: 135000, hardSteps: 200, hardTokens: 180000 },
  child: { softSteps: 50, softTokens: 110000, hardSteps: 80, hardTokens: 140000 },
}

const LIMIT_KEYS = ['softSteps', 'softTokens', 'hardSteps', 'hardTokens']
const ENV_KEYS = {
  softSteps: 'DSH_BUDGET_GUARD_SOFT_STEPS',
  softTokens: 'DSH_BUDGET_GUARD_SOFT_TOKENS',
  hardSteps: 'DSH_BUDGET_GUARD_HARD_STEPS',
  hardTokens: 'DSH_BUDGET_GUARD_HARD_TOKENS',
}

// Write-capable tools the fuse refuses at the hard limit. `run_code` is the
// PTC outer transport and must stay allowed: its inner calls arrive here as
// their own tool names (bug fixed 2026-12-10).
const WRITE_TOOLS = new Set(['bash', 'write', 'edit', 'apply_patch'])
const ALLOWED_TOOLS = new Set(['run_code', 'handoff_session'])
const EXEC_PREFIX = /^(terminal|job)/

function intEnv(raw) {
  if (raw === undefined || raw === '') return undefined
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : undefined
}

function stringValues(schema) {
  if (!schema || !Array.isArray(schema.enum)) return []
  const values = []
  for (const value of schema.enum) {
    if (typeof value === 'string' && !values.includes(value)) values.push(value)
  }
  return values
}

function pickLimits(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object') return out
  for (const key of LIMIT_KEYS) {
    const value = raw[key]
    if (Number.isInteger(value) && value > 0) out[key] = value
  }
  return out
}

function messageText(message) {
  const content = message && message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

// Context size of one request: the uncached delta PLUS both cache buckets.
// `usage.inputTokens` alone is only the cache-miss portion (observed
// { inputTokens: 244, cacheReadTokens: 43136, cacheWriteTokens: 0 }).
function tokenTotal(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const input = usage.inputTokens ?? usage.input_tokens
  const cacheRead = usage.cacheReadTokens ?? usage.cacheReadInputTokens
  const cacheWrite = usage.cacheWriteTokens ?? usage.cacheCreationTokens
  if (input === undefined && cacheRead === undefined && cacheWrite === undefined) return undefined
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
  return num(input) + num(cacheRead) + num(cacheWrite)
}

function delegationDepth(session) {
  const header = session && session.header
  if (!header) return 0
  const depth = header.delegationDepth
  if (Number.isInteger(depth) && depth > 0) return depth
  return header.origin === 'subagent' ? 1 : 0
}

// Any of these lets a second command ride along or rewrite the shell stream.
// A bare `git status` never needs one, so their presence refuses the command.
const SHELL_META = /[;&|><`$\r\n\x00]/

// Read-only `git status` flags only. Pathspecs, --help, aliases and anything
// that is not on this list are refused instead of being interpreted.
const SAFE_STATUS_FLAGS = new Set([
  '-s', '--short',
  '-b', '--branch',
  '--porcelain', '--porcelain=v1',
  '-u', '--untracked-files',
  '-uno', '-unormal', '-uall',
  '--untracked-files=no', '--untracked-files=normal', '--untracked-files=all',
])

function isMarkdownName(file) {
  return typeof file === 'string' && file.length > 3 && !file.startsWith('.') && file.endsWith('.md')
}

/**
 * Handoff targets that survive the hard fuse:
 *   refactor/handoffs/<file>.md   (repo-local slice handoff)
 *   ~/.dsh/bus/...md              (cross-session bus, literal ~ or absolute)
 *   .agent-bus/...md              (agent-to-agent bus)
 * Absolute paths are only accepted under a `.dsh/bus` segment; `..` and
 * control characters are refused everywhere.
 */
function isHandoffPath(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return false
  if (/[\x00-\x1f]/.test(filePath)) return false
  const normalized = filePath.replace(/\\/g, '/')
  const parts = normalized.split('/')
  if (parts.some((part) => part === '..')) return false
  if (!isMarkdownName(parts[parts.length - 1])) return false

  const absolute = /^[\/]/.test(normalized) || /^[A-Za-z]:/.test(normalized)
  if (!absolute) {
    const n = parts.length
    if (n >= 3 && parts[n - 3] === 'refactor' && parts[n - 2] === 'handoffs') return true
  }

  for (let i = 0; i + 2 < parts.length; i += 1) {
    if (parts[i] === '.dsh' && parts[i + 1] === 'bus') return true
  }
  return parts.includes('.agent-bus') && parts.length >= 2
}

function isGitStatus(command) {
  if (typeof command !== 'string' || command.length === 0) return false
  if (SHELL_META.test(command)) return false
  const tokens = command.trim().split(/[ \t]+/)
  if (tokens[0] !== 'git') return false
  let i = 1
  // Optional read-only `-C <dir>`; the directory must be a plain literal path.
  if (tokens[i] === '-C') {
    const dir = tokens[i + 1]
    if (typeof dir !== 'string' || dir.length === 0 || dir.startsWith('-')) return false
    if (!/^[A-Za-z0-9._\/-]+$/.test(dir)) return false
    i += 2
  }
  if (tokens[i] !== 'status') return false
  for (i += 1; i < tokens.length; i += 1) {
    if (!SAFE_STATUS_FLAGS.has(tokens[i])) return false
  }
  return true
}

function applyPatchTargets(raw) {
  if (typeof raw !== 'string') return undefined
  const targets = []
  const re = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm
  let match
  while ((match = re.exec(raw)) !== null) targets.push(match[1].trim())
  return targets.length === 0 ? undefined : targets
}

export function apply(ctx, config = {}) {
  if (String(process.env.DSH_BUDGET_GUARD || '').toLowerCase() === 'off') return

  // Flat config fields keep working for every tier; per-tier objects override
  // them, and environment variables override everything at check time.
  const flat = pickLimits(config)
  const tiers = {
    root: { ...DEFAULTS.root, ...flat, ...pickLimits(config.root) },
    longRunRoot: { ...DEFAULTS.longRunRoot, ...flat, ...pickLimits(config.longRunRoot) },
    child: { ...DEFAULTS.child, ...flat, ...pickLimits(config.child) },
  }
  const logFile = config.logFile || process.env.DSH_BUDGET_GUARD_LOG
    || (process.env.HOME || '') + '/.dsh/logs/budget-guard.jsonl'

  function log(entry) {
    if (!logFile) return
    try {
      appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n')
    } catch {
      /* logging must never break the guard */
    }
  }

  /**
   * Session state. `longRun` marks a session whose prompt carried a
   * [LONG-RUN] prefix; `depth` is the durable delegationDepth of the session
   * header (0 for a top-level session).
   */
  const sessions = new Map()

  function stateFor(session) {
    const id = session && session.id
    if (typeof id !== 'string' || id.length === 0) return undefined
    let state = sessions.get(id)
    if (state === undefined) {
      state = { step: 0, turn: 0, tokens: 0, softFired: false, disarmed: false, longRun: false, hardLogged: false, depth: delegationDepth(session) }
      sessions.set(id, state)
    } else {
      state.depth = delegationDepth(session)
    }
    return state
  }

  function tierName(state) {
    if (state.depth >= 1) return 'child'
    return state.longRun ? 'longRunRoot' : 'root'
  }

  function limitsFor(state) {
    const limits = { ...tiers[tierName(state)] }
    for (const key of LIMIT_KEYS) {
      const value = intEnv(process.env[ENV_KEYS[key]])
      if (value !== undefined) limits[key] = value
    }
    return limits
  }

  /**
   * Read the live handoff tool schema from the tools registry. The guard does
   * not know which modes or options handoff offers; it discovers them at notice
   * time and lets the model choose. A missing tool or an unreadable registry is
   * not an error: the notice then degrades to a plain "finish and stop".
   */
  function handoffCapabilities() {
    let definition
    try {
      const tools = typeof ctx.get === 'function' ? ctx.get('tools', false) : undefined
      if (!tools || typeof tools.get !== 'function') return null
      definition = tools.get(HANDOFF_TOOL)
    } catch {
      return null
    }
    if (definition === undefined || definition === null) return null
    const parameters = definition.parameters
    const properties = parameters && typeof parameters === 'object' ? parameters.properties : undefined
    if (!properties || typeof properties !== 'object') return {}
    const options = Object.keys(properties).filter((name) => name !== 'mode' && name !== 'history')
    return { modes: stringValues(properties.mode), histories: stringValues(properties.history), options }
  }

  function handoffHint() {
    const capabilities = handoffCapabilities()
    if (capabilities === null) {
      return ' 当前没有可用的 handoff_session；写完简报后结束本会话。'
    }
    const parts = []
    if (capabilities.modes.length > 0) parts.push(`mode: ${capabilities.modes.join(' | ')}`)
    if (capabilities.histories.length > 0) parts.push(`history: ${capabilities.histories.join(' | ')}`)
    if (capabilities.options.length > 0) parts.push(`其他参数: ${capabilities.options.join(', ')}`)
    if (parts.length === 0) {
      return ' 按 handoff_session 的工具说明选择模式与参数；自动换场时确保源会话不会继续自动续跑。'
    }
    return ` handoff_session 当前可用参数：${parts.join('；')}；按它的工具说明选择模式与参数，自动换场时确保源会话不会继续自动续跑。`
  }

  function softText() {
    return SOFT_TEXT + handoffHint()
  }

  function hardText(state) {
    return state.depth >= 1 ? HARD_TEXT_CHILD : HARD_TEXT_ROOT + handoffHint()
  }

  function hardActive(state, limits) {
    if (state.disarmed) return false
    return state.step >= limits.hardSteps || state.tokens >= limits.hardTokens
  }

  ctx.on('session/event', (session, event) => {
    try {
      const state = stateFor(session)
      if (state === undefined) return
      if (event.type === 'turn/start') {
        state.turn = event.data.turn
        state.step = 0
        state.softFired = false
        state.hardLogged = false
      } else if (event.type === 'step/start') {
        state.turn = event.data.turn
        state.step = event.data.step
      } else if (event.type === 'assistant/message') {
        const total = tokenTotal(event.data && event.data.usage)
        if (total !== undefined) state.tokens = total
      }
    } catch {
      /* observation must never break the loop */
    }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      if (decision.kind !== 'enter') return decision
      const session = payload.agent && payload.agent.session
      const state = stateFor(session)
      if (state === undefined) return decision

      for (const message of Array.isArray(payload.messages) ? payload.messages : []) {
        if (!message) continue
        const text = messageText(message).trim()
        if (text.startsWith('!nobudget') && !state.disarmed) {
          state.disarmed = true
          log({ event: 'disarmed', session: session.id, step: payload.step, turn: payload.turn })
        }
        if (text.startsWith('[LONG-RUN]')) state.longRun = true
      }

      state.turn = payload.turn
      state.step = payload.step
      const limits = limitsFor(state)
      const tier = tierName(state)
      const reason = hardText(state)
      const hard = hardActive(state, limits)
      if (hard && !state.hardLogged) {
        state.hardLogged = true
        log({
          event: 'hard-armed', session: session.id, step: payload.step, turn: payload.turn, tier,
          tokens: state.tokens, tool: null, args: null, reason, ...limits,
        })
      }
      const soft = state.step >= limits.softSteps || state.tokens >= limits.softTokens
      if (!hard && !state.disarmed && !state.softFired && soft) {
        state.softFired = true
        const text = softText()
        log({
          event: 'soft-reminder', session: session.id, step: payload.step, turn: payload.turn, tier,
          tokens: state.tokens, text, ...limits,
        })
        const reminder = {
          role: 'user',
          id: randomUUID(),
          content: [{ type: 'text', text }],
          source: { kind: 'budget-guard', form: 'notice', summary: 'budget soft threshold reached' },
        }
        return { ...decision, messages: [...decision.messages, reminder] }
      }
      return decision
    } catch {
      return decision
    }
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      const session = exec && exec.agent && exec.agent.session
      const sessionId = session && session.id
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        // Fail open: some transports dispatch a tool without the agent on the
        // execution payload (observed for PTC inner calls), so a missing id says
        // nothing about this session's budget. Refusing here wedged every
        // session's writes instead of protecting one; log it and allow.
        log({ event: 'missing-session-id', session: null, tool: exec && exec.name, args: preview(exec && exec.arguments) })
        return next()
      }
      const state = stateFor(session)
      if (state !== undefined) {
        const limits = limitsFor(state)
        if (hardActive(state, limits) && denies(exec)) {
          const reason = hardText(state)
          log({
            event: 'hard-deny', session: sessionId, step: state.step, turn: state.turn, tier: tierName(state),
            tokens: state.tokens, tool: exec.name, args: preview(exec.arguments), reason, ...limits,
          })
          return { kind: 'deny', reason }
        }
      }
    } catch {
      /* fall through to allow: a broken guard must not wedge the session */
    }
    return next()
  })

  function denies(exec) {
    const tool = exec && exec.name
    if (typeof tool !== 'string') return false
    if (ALLOWED_TOOLS.has(tool)) return false
    if (tool === 'bash') return !isGitStatus(exec.arguments && exec.arguments.command)
    if (tool === 'write' || tool === 'edit') return !isHandoffPath(exec.arguments && exec.arguments.file_path)
    if (tool === 'apply_patch') {
      const targets = applyPatchTargets(exec.arguments && exec.arguments.patch)
      return targets === undefined || !targets.every(isHandoffPath)
    }
    if (WRITE_TOOLS.has(tool) || EXEC_PREFIX.test(tool)) return true
    return false
  }

  function preview(args) {
    try {
      const text = typeof args === 'string' ? args : JSON.stringify(args)
      return typeof text === 'string' ? text.slice(0, 300) : undefined
    } catch {
      return undefined
    }
  }

  log({ event: 'plugin-loaded', pid: process.pid, tiers, logFile: logFile || null })
}