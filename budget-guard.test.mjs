// Unit tests for dsh-budget-guard (node --test).
// Covers the two production bugs fixed on 2026-12-10: cache-inclusive token
// accounting, and the PTC `run_code` outer transport staying callable while
// each inner write tool is still refused at the hard limit.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from './index.js'

for (const key of Object.keys(process.env)) {
  if (key.startsWith('DSH_BUDGET_GUARD')) delete process.env[key]
}

const SOFT = '[BUDGET-SOFT]'
const HARD = '[BUDGET-HARD]'

// Keep test runs out of the production telemetry log that Phase 4 analyses.
const TEST_LOG = join(mkdtempSync(join(tmpdir(), 'budget-guard-test-')), 'budget-guard.jsonl')

function makeCtx(config = {}, services = {}) {
  const handlers = new Map()
  apply({
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    get(name, fallback) {
      return Object.hasOwn(services, name) ? services[name] : fallback
    },
  }, { logFile: TEST_LOG, ...config })
  return handlers
}

function handoffTools({ modes = ['copy', 'move', 'takeover'], histories = ['full', 'summary'], extra = {} } = {}) {
  return {
    get(name) {
      if (name !== 'handoff_session') return undefined
      return {
        name,
        description: 'hand off this session',
        parameters: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: modes },
            history: { type: 'string', enum: histories },
            start_turn: { type: 'boolean' },
            provider: { type: 'string' },
            ...extra,
          },
        },
      }
    },
  }
}

function session(id, depth = 0) { return { id, header: { id, delegationDepth: depth } } }

function emit(handlers, event, ...args) {
  for (const fn of handlers.get(event) || []) fn(...args)
}

async function preStep(handlers, sess, step, messages = []) {
  const fn = handlers.get('agent/pre-step')[0]
  return fn({ agent: { session: sess }, step, turn: 1, messages }, async () => ({ kind: 'enter', messages: [] }))
}

async function useTool(handlers, sess, name, args = {}) {
  const fn = handlers.get('tools/pre-execute')[0]
  return fn({ agent: { session: sess }, name, arguments: args }, async () => ({ kind: 'allow' }))
}

function softFired(decision) {
  return decision.messages.some((m) => JSON.stringify(m.content).includes(SOFT))
}

function noticeText(decision) {
  return decision.messages
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .join('\n')
}

test('cache-read and cache-write tokens count toward the soft budget', async () => {
  const handlers = makeCtx({ softTokens: 1000 })
  const s = session('tokens')
  emit(handlers, 'session/event', s, { type: 'assistant/message', data: { usage: { inputTokens: 244, cacheReadTokens: 43136, cacheWriteTokens: 10 } } })
  const decision = await preStep(handlers, s, 1)
  assert.equal(softFired(decision), true, '43136 cache-read tokens alone exceed 1000')
})

test('cacheCreationTokens alias counts as cache-write', async () => {
  const handlers = makeCtx({ softTokens: 1000 })
  const s = session('alias')
  emit(handlers, 'session/event', s, { type: 'assistant/message', data: { usage: { inputTokens: 5, cacheCreationTokens: 2000 } } })
  assert.equal(softFired(await preStep(handlers, s, 1)), true)
})

test('raw inputTokens only is not enough when a larger cached total exists elsewhere', async () => {
  const handlers = makeCtx({ softTokens: 1000 })
  const s = session('small')
  emit(handlers, 'session/event', s, { type: 'assistant/message', data: { usage: { inputTokens: 900 } } })
  assert.equal(softFired(await preStep(handlers, s, 1)), false)
})

test('PTC run_code stays allowed at the hard limit and inner writes are judged individually', async () => {
  const handlers = makeCtx({ hardSteps: 2 })
  const s = session('ptc')
  await preStep(handlers, s, 2)

  assert.equal((await useTool(handlers, s, 'run_code', { code: 'x' })).kind, 'allow')
  assert.equal((await useTool(handlers, s, 'handoff_session', { target: '/tmp/x' })).kind, 'allow')
  assert.equal((await useTool(handlers, s, 'read', { file_path: '/etc/hosts' })).kind, 'allow')
  assert.equal((await useTool(handlers, s, 'bash', { command: 'git status -s' })).kind, 'allow')
  assert.equal((await useTool(handlers, s, 'bash', { command: 'rm -rf build' })).kind, 'deny')
  assert.equal((await useTool(handlers, s, 'terminal_open', { type: 'shell' })).kind, 'deny')
  assert.equal((await useTool(handlers, s, 'job_list', {})).kind, 'deny')
  assert.equal((await useTool(handlers, s, 'write', { file_path: '/etc/passwd' })).kind, 'deny')
  const denied = await useTool(handlers, s, 'write', { file_path: '/etc/passwd' })
  assert.match(denied.reason, /handoff_session/)
})

test('handoff writes survive the fuse only under the allowed roots', async () => {
  const handlers = makeCtx({ hardSteps: 1 })
  const s = session('handoff')
  await preStep(handlers, s, 1)
  const allowed = [
    'refactor/handoffs/P1-04.md',
    '~/.dsh/bus/task-1.md',
    '/home/test/.dsh/bus/slices/F1.md',
    '.agent-bus/replies/step.md',
  ]
  for (const file_path of allowed) {
    assert.equal((await useTool(handlers, s, 'write', { file_path })).kind, 'allow', file_path)
  }
  const refused = [
    'refactor/handoffs/../evil.md',
    'notes.md',
    '/etc/passwd',
    '~/.dsh/bus/../../secret.md',
    '~/.dsh/bus/task.txt',
  ]
  for (const file_path of refused) {
    assert.equal((await useTool(handlers, s, 'write', { file_path })).kind, 'deny', file_path)
  }
})

test('apply_patch is allowed only when every target is a handoff path', async () => {
  const handlers = makeCtx({ hardSteps: 1 })
  const s = session('patch')
  await preStep(handlers, s, 1)
  const ok = '*** Update File: refactor/handoffs/a.md\n*** Add File: ~/.dsh/bus/b.md'
  const mixed = '*** Update File: refactor/handoffs/a.md\n*** Update File: src/index.ts'
  assert.equal((await useTool(handlers, s, 'apply_patch', { patch: ok })).kind, 'allow')
  assert.equal((await useTool(handlers, s, 'apply_patch', { patch: mixed })).kind, 'deny')
})

test('child sessions use the tighter tier and root sessions the wider one', async () => {
  const child = makeCtx()
  assert.equal(softFired(await preStep(child, session('c', 1), 55)), true)
  const root = makeCtx()
  assert.equal(softFired(await preStep(root, session('r', 0), 55)), false)
  assert.equal(softFired(await preStep(root, session('r', 0), 60)), true)
})

test('[LONG-RUN] root widens the soft tier and child hard keeps the handoff paths', async () => {
  const root = makeCtx()
  const s = session('long', 0)
  const longRun = [{ role: 'user', content: [{ type: 'text', text: '[LONG-RUN] run to delivery' }] }]
  assert.equal(softFired(await preStep(root, s, 75, longRun)), false)
  const childCtx = makeCtx({ hardSteps: 1 })
  const child = session('kid', 1)
  await preStep(childCtx, child, 1)
  const denied = await useTool(childCtx, child, 'write', { file_path: '/tmp/x' })
  assert.match(denied.reason, /refactor\/handoffs/)
})

test('soft and root hard notices discover handoff capabilities from the live schema', async () => {
  const services = { tools: handoffTools() }
  const softCtx = makeCtx({ softSteps: 1 }, services)
  const soft = await preStep(softCtx, session('soft-notice'), 1)
  const softText = noticeText(soft)
  assert.match(softText, /handoff_session 当前可用参数/)
  assert.match(softText, /mode: copy \| move \| takeover/)
  assert.match(softText, /history: full \| summary/)
  assert.match(softText, /start_turn/)
  assert.doesNotMatch(softText, /不要用 mode/)

  const hardCtx = makeCtx({ hardSteps: 1 }, services)
  const hardSession = session('hard-notice')
  await preStep(hardCtx, hardSession, 1)
  const denied = await useTool(hardCtx, hardSession, 'write', { file_path: '/tmp/notice.md' })
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /mode: copy \| move \| takeover/)
  assert.match(denied.reason, /自动换场时确保源会话不会继续自动续跑/)
})

test('an unknown handoff mode is advertised verbatim instead of being hardcoded', async () => {
  const services = { tools: handoffTools({ modes: ['copy', 'move', 'succeed'], histories: ['summary'] }) }
  const ctx = makeCtx({ softSteps: 1 }, services)
  const text = noticeText(await preStep(ctx, session('future-mode'), 1))
  assert.match(text, /mode: copy \| move \| succeed/)
  assert.match(text, /history: summary/)
  assert.doesNotMatch(text, /takeover/)
})

test('missing handoff_session degrades the notices without inventing a mode', async () => {
  const missing = { tools: { get() { return undefined } } }
  const softCtx = makeCtx({ softSteps: 1 }, missing)
  const text = noticeText(await preStep(softCtx, session('no-handoff-soft'), 1))
  assert.match(text, /当前没有可用的 handoff_session/)

  const hardCtx = makeCtx({ hardSteps: 1 }, missing)
  const hardSession = session('no-handoff-hard')
  await preStep(hardCtx, hardSession, 1)
  const denied = await useTool(hardCtx, hardSession, 'write', { file_path: '/tmp/notice.md' })
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /写完简报后结束本会话/)
  assert.doesNotMatch(denied.reason, /mode:/)
})

test('turn/start resets the step counter and the soft latch', async () => {
  const handlers = makeCtx({ softSteps: 3 })
  const s = session('turn')
  assert.equal(softFired(await preStep(handlers, s, 3)), true)
  emit(handlers, 'session/event', s, { type: 'turn/start', data: { turn: 2 } })
  assert.equal(softFired(await preStep(handlers, s, 1)), false)
})

test('a missing session id fails open and is logged instead of wedging the session', async () => {
  const logFile = '/tmp/budget-guard-test-missing.jsonl'
  const handlers = makeCtx({ logFile })
  const write = await useTool(handlers, {}, 'write', { file_path: 'x.md' })
  assert.equal(write.kind, 'allow')
  const read = await useTool(handlers, {}, 'read', { file_path: '/etc/hosts' })
  assert.equal(read.kind, 'allow')
  // The outer PTC transport dispatches without an agent on the payload at all.
  const fn = handlers.get('tools/pre-execute')[0]
  const bare = await fn({ name: 'bash', arguments: { command: 'rm -rf /' } }, async () => ({ kind: 'allow' }))
  assert.equal(bare.kind, 'allow')
  assert.match(readFileSync(logFile, 'utf8'), /missing-session-id/)
})
