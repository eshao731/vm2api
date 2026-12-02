import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { QUALITY_INTERVAL_MS, VmQualityChecks } from '../../src/lib/admin/vm-quality-check.mjs'

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(readFileSync(new URL('../../src/lib/db/migrations/078_vm_quality_checks.sql', import.meta.url), 'utf8'))
  const vm = { id: 'a', family: 'codex', status: 'running', has_token: true, proxy: { host: '127.0.0.1' } }
  const vms = [vm]
  let now = 1700000100000
  const calls = []
  const create = (reply) =>
    new VmQualityChecks({
      db: () => db,
      list: () => vms,
      getSlot: (id) => vms.find((v) => v.id === id),
      now: () => now,
      runTest: async (id, options) => {
        calls.push({ id, ...options })
        return reply()
      },
    })
  return {
    vm,
    vms,
    calls,
    create,
    advance: () => {
      now += QUALITY_INTERVAL_MS
    },
  }
}

const pass = () => ({
  ok: true,
  stop_reason: 'completed',
  visible_text: ' ２１ ',
  debug: { upstream_model: 'reported' },
})

test('default-on auto checks run every five minutes only on eligible Codex slots; toggle persists across restarts', async (t) => {
  const { vm, vms, calls, create, advance } = fixture(t)
  vms.push(
    { ...vm, id: 'claude', family: 'claude' },
    { ...vm, id: 'empty', has_token: false },
    { ...vm, id: 'parked', quota_policy: { reason: 'quota_limited' } },
    { ...vm, id: 'off', schedulable: false },
  )
  const service = create(pass)
  assert.equal(service.view(vm).enabled, true)
  await service.sweep()
  await create(pass).sweep()
  assert.deepEqual(
    calls.map((c) => c.id),
    ['a'],
  )
  assert.equal(calls[0].requireCodexTerminal, true)
  advance()
  await service.sweep()
  assert.equal(calls.length, 2)
  const state = service.setEnabled(vm, false)
  assert.equal(state.history[1].response_model, 'reported')
  const restart = create(pass)
  advance()
  await restart.sweep()
  assert.equal(calls.length, 2)
  await restart.launch(vm, 'manual')
  assert.equal(restart.view(vm).history.at(-1).source, 'manual')
  assert.equal(restart.view(vm).enabled, false)
  restart.setEnabled(vm, true)
  advance()
  await restart.sweep()
  assert.equal(calls.length, 4)
  for (const run of [...calls, ...restart.view(vm).history]) {
    assert.equal(run.model, 'gpt-6.2-sol')
    assert.equal(run.reasoning_effort, 'medium')
  }
})

test('manual and automatic triggers share a database claim; in-flight completion preserves the toggle', async (t) => {
  const { vm, create } = fixture(t)
  const deferred = Promise.withResolvers()
  const first = create(() => deferred.promise)
  const second = create(pass)
  const pending = first.launch(vm, 'manual')
  assert.equal(second.view(vm).running, true)
  assert.equal(second.launch(vm, 'auto'), null)
  assert.equal(second.launch(vm, 'manual'), null)
  second.setEnabled(vm, false)
  deferred.resolve(pass())
  await pending
  const state = second.view(vm)
  assert.equal(state.enabled, false)
  assert.equal(state.running, false)
  assert.deepEqual(
    state.history.map((r) => r.status),
    ['pass'],
  )
})

test('only complete visible answers are graded; retains 20 results and isolates replacement accounts', async (t) => {
  const { vm, create } = fixture(t)
  let result = { ok: true, visible_text: '21', stop_reason: 'incomplete' }
  const service = create(() => result)
  await service.launch(vm, 'manual')
  assert.equal(service.view(vm).history.at(-1).status, 'unknown')
  result = { ok: false, error: { code: 'rate_limited' } }
  await service.launch(vm, 'manual')
  assert.equal(service.view(vm).history.at(-1).reason, 'rate_limited')
  result = { ok: true, visible_text: '', text: '21', stop_reason: 'completed' }
  await service.launch(vm, 'manual')
  assert.equal(service.view(vm).history.at(-1).status, 'unknown')
  result = { ok: true, visible_text: '29', stop_reason: 'completed' }
  for (let n = 0; n < 22; n++) await service.launch(vm, 'manual')
  const records = service.view(vm).history
  assert.equal(records.length, 20)
  assert.equal(
    records.every((r) => r.status === 'mismatch' && r.answer === '29'),
    true,
  )
  assert.deepEqual(service.view({ ...vm, org_uuid: 'replacement' }).history, [])
})
