// Normal usage logs must survive debug logging being off. Only project known
// scheduler decisions here: a DecisionExplain may contain private prompt text,
// node keys, account bindings and unconstrained detail strings.
const filters = new Set(
  'member_disabled node_missing node_disabled key_scope_filtered tenant_mismatch model_unsupported not_schedulable inactive_hours quota_exhausted memory_pressure proxy_not_ready license_invalid permanent_unschedulable node_cooldown model_cooldown explicit_exclude capacity_full rpm_exceeded subagent_limit_exceeded cross_prompt_fallback_blocked capability_mismatch new_session_blocked'.split(
    ' ',
  ),
)
const reservations = new Set(
  'permanent_unschedulable not_schedulable inactive_hours probe_busy node_cooldown model_cooldown capacity_full session_limit primary_session_limit subagent_limit_exceeded rpm_exceeded'.split(
    ' ',
  ),
)
const gateReasons = new Set(
  'state_changed strict_waiter strict_holder different_owner same_lane incompatible_lane home_not_published sibling_busy cache_grace'.split(
    ' ',
  ),
)
const integer = (n) => Number.isSafeInteger(n) && n >= 0

export function schedulerFailureDetails(code, err, admissionReason) {
  const base = { source: 'local_scheduler', sub_category: code }
  if (code === 'session_queue_timeout') {
    const gate = err.gateTimeout
    const head = gateReasons.has(gate?.head_blocker) ? gate.head_blocker : 'unobserved'
    const retry = gate?.sibling_rejection
    const sameAccount =
      retry?.stage === 'filter' && filters.has(retry.block)
        ? retry.block
        : retry?.stage === 'reserve' && reservations.has(retry.block?.reason)
          ? retry.block.reason
          : retry?.stage === 'home_mismatch'
            ? 'home_mismatch'
            : null
    const ahead = gate?.waiters_ahead
    return {
      ...base,
      reason: admissionReason || 'unobserved',
      blocked_by: integer(ahead) && ahead > 0 ? 'earlier_waiters' : head,
      root_cause: [
        'head=' + head,
        integer(ahead) && 'ahead=' + ahead,
        integer(gate?.queue_depth) && 'depth=' + gate.queue_depth,
        sameAccount && 'same_account=' + sameAccount,
      ]
        .filter(Boolean)
        .join('; '),
    }
  }
  const counts = new Map()
  const codes = new Set()
  const add = (stage, reason, usage) => {
    const label =
      stage +
      ':' +
      reason +
      (Array.isArray(usage) && usage.length === 2 && usage.every(integer) ? '(' + usage.join('/') + ')' : '')
    counts.set(label, (counts.get(label) || 0) + 1)
    codes.add(reason)
  }
  const explain = err.explain
  for (const item of explain?.excluded || []) {
    if (filters.has(item?.reason)) add('filter', item.reason)
  }
  for (const pool of Object.values(explain?.reservation_failures || {})) {
    for (const block of Object.values(pool || {})) {
      if (reservations.has(block?.reason)) add('reserve', block.reason, block.usage)
    }
  }
  return {
    ...base,
    reason: codes.size === 1 ? [...codes][0] : codes.size ? 'multiple_constraints' : 'unobserved',
    root_cause:
      [...counts]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([label, n]) => label + ' x' + n)
        .join('; ') || 'No member rejection recorded',
  }
}
