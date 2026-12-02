import { zonedParts } from '../core/timezone.mjs'

/** Keep the 14-digit format on a collision, including when the next second is a new day. */
export function nextTimestampVmId(isTaken, now = Date.now()) {
  for (let ms = now; ; ms += 1000) {
    const { year, month, day, hour, minute, second } = zonedParts(ms, 'Asia/Shanghai')
    const digits = [month, day, hour, minute, second].map((n) => String(n).padStart(2, '0')).join('')
    const id = `vm-${year}${digits}`
    if (!isTaken(id)) return id
  }
}

/** A timestamp is a label, not a 14-digit Linux UID. Pack its seconds above the usual legacy indices. */
export function slotRuntimeIndex(value) {
  const s = String(value || '')
  const stamp = /^vm-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/i.exec(s)
  if (stamp) {
    const [, year, month, day, hour, minute, second] = stamp.map(Number)
    const seconds = Date.UTC(year, month - 1, day, hour, minute, second) / 1000
    return 65536 + (seconds & 0x3fffffff)
  }
  const index = /^(?:vm-)?(\d+)$/i.exec(s)
  return index ? Number(index[1]) : null
}
