const WINDOWS = {
  '1h': { slots: 60, slotMin: 1 },
  '24h': { slots: 48, slotMin: 30 },
  '7d': { slots: 84, slotMin: 120 },
}

export function vmRequestHealth(requestLog, vmId, requestedRange, now = Date.now()) {
  const range = Object.hasOwn(WINDOWS, requestedRange) ? requestedRange : '24h'
  const { slots, slotMin } = WINDOWS[range]
  const start = new Date(now - slots * slotMin * 60_000).toISOString()
  return {
    range,
    slot_min: slotMin,
    start,
    buckets: requestLog.healthBuckets({ vmId, now, slots, slotMin }).get(vmId) || null,
    top_errors: requestLog.topErrors?.({ vmId, since: start }) || [],
  }
}
