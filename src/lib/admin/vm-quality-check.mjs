import { randomUUID } from 'node:crypto'
import { isCodexVm } from '../vm/vm-kind.mjs'
import { codexSlotAllowsModel, isCodexSlotParked, isCodexSlotReady } from '../pool/codex-slot-pool.mjs'

export const QUALITY_INTERVAL_MS = 5 * 60_000
const TIMEOUT_MS = 90_000
const PROBE = Object.freeze({ model: 'gpt-6.2-sol', reasoning_effort: 'medium' })
const EXPECTED = '21'
// codex2api's candy-pair benchmark: shape is observable, flavor is not.
const PROMPT =
  '不允许调用工具和联网。在一个黑色的袋子里放有三种口味的糖果，每种糖果有两种不同的形状，分别为圆形和五角星形，不同的形状靠手感可以分辨，现已知苹果味圆形有7颗、苹果味五角星形有7颗、桃子味圆形有9颗、桃子味五角星形有6颗、西瓜味圆形有8颗、西瓜味五角星形有4颗，参赛者需要在活动前决定摸出的糖果数目，那么最少取出多少个糖果才能保证手中同时拥有不同形状的苹果味和桃子味的糖，同时手中有圆形苹果味匹配五角星桃子味糖果，或者有圆形桃子味匹配五角星苹果味糖果都满足要求，最终只回复数字结果。'

function slotKey(vm) {
  return JSON.stringify([vm.id, vm.created_at || '', vm.owner_user_id || ''])
}

const accountKey = (vm) => vm.org_uuid || vm.email || ''

function unavailable(vm, now) {
  if (vm.migration_pending || ['stopped', 'paused'].includes(vm.status) || !isCodexSlotReady(vm, now))
    return '槽位不可用'
  if (!vm.proxy?.url && !vm.proxy?.host) return '槽位未绑定出口'
  if (vm.quota_policy?.reason || isCodexSlotParked(vm, now, vm.quota_policy)) return '额度暂不可用'
  if (Number(vm.temp_unschedulable_until) > now || Date.parse(vm.temp_unschedulable_until) > now) return '槽位冷却中'
  if (!codexSlotAllowsModel(vm, PROBE.model)) return '槽位未启用检测模型'
  return null
}

function grade(result) {
  // Use only the visible output, never test-chat's diagnostic text fallback.
  const text = result?.visible_text
  if (!result?.ok || result.stop_reason !== 'completed' || typeof text !== 'string' || !text.trim()) {
    return { status: 'unknown', reason: String(result?.error?.code || 'no_completed_answer').slice(0, 80) }
  }
  const answer = text
    .normalize('NFKC')
    .trim()
    .replace(/^```[^\n]*\n([\s\S]*?)\n```$/, '$1')
    .trim()
  return { status: answer === EXPECTED ? 'pass' : 'mismatch', answer: answer.slice(0, 100) }
}

export class VmQualityChecks {
  constructor({ db, list, getSlot, runTest, now = Date.now }) {
    Object.assign(this, { db, list, getSlot, runTest, now })
    this.epoch = 0
  }

  row(vm) {
    return this.db().prepare('SELECT * FROM vm_quality_checks WHERE slot_key = ?').get(slotKey(vm))
  }

  view(vm) {
    const row = this.row(vm)
    return {
      enabled: Number(row?.enabled ?? 1) === 1,
      running: Boolean(row?.run_id && Number(row.lease_until) > this.now()),
      unavailable: unavailable(vm, this.now()),
      ...PROBE,
      history: row?.account_key === accountKey(vm) ? JSON.parse(row.history) : [],
    }
  }

  setEnabled(vm, enabled) {
    this.db()
      .prepare(`
      INSERT INTO vm_quality_checks (slot_key, enabled) VALUES (?, ?)
      ON CONFLICT (slot_key) DO UPDATE SET enabled = excluded.enabled
    `)
      .run(slotKey(vm), enabled ? 1 : 0)
    return this.view(vm)
  }

  launch(vm, source) {
    const now = this.now()
    if (!isCodexVm(vm) || unavailable(vm, now)) return null
    const key = slotKey(vm)
    const token = randomUUID()
    const cycle = Math.floor(now / QUALITY_INTERVAL_MS)
    const db = this.db()
    const claim = db
      .prepare(`
      INSERT INTO vm_quality_checks (slot_key, account_key, run_id, lease_until, last_cycle) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (slot_key) DO UPDATE SET account_key = excluded.account_key,
        history = CASE WHEN vm_quality_checks.account_key = excluded.account_key THEN vm_quality_checks.history ELSE '[]' END,
        run_id = excluded.run_id, lease_until = excluded.lease_until,
        last_cycle = excluded.last_cycle
      WHERE (vm_quality_checks.run_id IS NULL OR vm_quality_checks.lease_until <= ?)
        AND (? = 0 OR (vm_quality_checks.enabled = 1 AND vm_quality_checks.last_cycle < excluded.last_cycle))
    `)
      .run(key, accountKey(vm), token, now + 2 * QUALITY_INTERVAL_MS, cycle, now, source === 'auto' ? 1 : 0)
    if (!claim.changes) return null
    return this.execute(vm, key, token, source, now)
  }

  async execute(vm, key, token, source, started) {
    let result
    try {
      result = await this.runTest(vm.id, {
        ...PROBE,
        prompt: PROMPT,
        timeoutMs: TIMEOUT_MS,
        requireCodexTerminal: true,
      })
    } catch {
      result = { error: { code: 'request_failed' } }
    }
    const checked = this.now()
    const record = {
      id: token,
      at: new Date(checked).toISOString(),
      source,
      question: '糖果配对 v1',
      ...PROBE,
      response_model: result?.debug?.upstream_model || null,
      duration_ms: Math.max(0, checked - started),
      ...(result?.debug?.hit_vm && result.debug.hit_vm !== vm.id
        ? { status: 'unknown', reason: 'slot_mismatch' }
        : grade(result)),
    }
    const row = this.row(vm)
    if (row?.run_id !== token) return
    const history = [...JSON.parse(row.history), record].slice(-20)
    this.db()
      .prepare(`
      UPDATE vm_quality_checks SET history = ?, run_id = NULL, lease_until = 0 WHERE slot_key = ? AND run_id = ?
    `)
      .run(JSON.stringify(history), key, token)
  }

  async sweep() {
    if (this.sweeping) return
    this.sweeping = true
    const epoch = this.epoch
    try {
      const ids = this.list()
        .filter(isCodexVm)
        .map((vm) => vm.id)
      let next = 0
      const worker = async () => {
        while (epoch === this.epoch && next < ids.length) {
          const id = ids[next++]
          try {
            const vm = this.getSlot(id)
            if (vm && isCodexVm(vm)) await this.launch(vm, 'auto')
          } catch (e) {
            console.warn('[vm-quality-check]', id, e.message)
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker))
    } finally {
      this.sweeping = false
    }
  }

  start() {
    if (this.timer) return
    const tick = () => this.sweep().catch((e) => console.warn('[vm-quality-check]', e.message))
    this.timer = setInterval(tick, QUALITY_INTERVAL_MS)
    this.timer.unref?.()
    void tick()
  }

  stop() {
    clearInterval(this.timer)
    this.timer = null
    this.epoch++
  }
}
