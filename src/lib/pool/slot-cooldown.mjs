// Negative (default -1) or missing: do not override the existing provider-specific policy.
export function slotCooldownSeconds(failover) {
  const value = failover?.slot_cooldown_seconds
  return Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null
}

export function validateSlotCooldownPatch(body) {
  const failover = body?.failover
  const value = failover?.slot_cooldown_seconds
  if (value == null || (Number.isSafeInteger(value) && value <= 2_147_483_647)) return
  const err = new RangeError('failover.slot_cooldown_seconds 必须是整数秒（最大 2147483647，负数沿用原策略）')
  err.code = 'invalid_slot_cooldown'
  throw err
}

// A real upstream quota deadline is an independent admission gate, not a local backoff.
export function slotCooldownUntil(seconds, fallback, now, requiredUntil = null) {
  if (seconds == null) return fallback
  const until = Math.max(now + seconds * 1000, requiredUntil || 0)
  return until > now ? until : null
}
