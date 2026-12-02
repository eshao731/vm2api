const DATA_TRACKS = {
  today: ['今日请求数', 76],
  seats: ['执行位/在途', 80],
  queue: ['排队', 40],
  inflight: ['请求中', 40],
  spend: ['7 天窗口花费', 80],
  tokens: ['Token', 60],
  perReq: ['$/请求', 62],
  total: ['总费用', 64],
  __ops__: ['操作', 56],
} as const

const COLUMNS = {
  detail: ['详情页', 34],
  slot: ['槽位', 240],
  account: ['账号', 96],
  exit: ['出口', 96],
  schedule: ['调度 · 优先级', 170],
  health: ['健康 · 1h', 190],
  '5h': ['5H', 104],
  '7d': ['7D', 104],
  fable: ['Fable', 104],
  ...DATA_TRACKS,
} as const

export type VmListColumn = keyof typeof COLUMNS
export type MetricColumn = Exclude<
  VmListColumn,
  'detail' | 'slot' | 'account' | 'exit' | '__ops__'
>

const COLUMN_ORDER = Object.keys(COLUMNS) as VmListColumn[]
export const DATA_COL_KEYS: readonly string[] = Object.keys(DATA_TRACKS)
export const FIRST_COL_DEFAULT_MIN = COLUMNS.slot[1]

export function defaultTrack(id: VmListColumn): string {
  const min = COLUMNS[id][1]
  if (id === 'detail' || id === '__ops__') return `${min}px`
  return `minmax(${min}px,${id === 'slot' ? 'max-content' : 'auto'})`
}

export const DATA_COL_DEFAULTS = (
  Object.keys(DATA_TRACKS) as (keyof typeof DATA_TRACKS)[]
).map(defaultTrack)

export function listColumns(pinned: boolean) {
  return COLUMN_ORDER.filter(
    (id) => pinned || (id !== 'account' && id !== 'exit')
  )
}

export function columnLabel(
  id: VmListColumn,
  hasGemini: boolean,
  pureGemini: boolean
) {
  if (hasGemini && id === 'schedule')
    return pureGemini ? 'Gemini 状态' : '调度 · 优先级 / Gemini 状态'
  if (hasGemini && id === 'fable')
    return pureGemini ? '模型 · 遥测' : 'Fable / 模型'
  return COLUMNS[id][0]
}

export function isMetricColumn(id: VmListColumn): id is MetricColumn {
  return (
    id !== 'slot' &&
    id !== 'detail' &&
    id !== 'account' &&
    id !== 'exit' &&
    id !== '__ops__'
  )
}

export const HIDDEN_COLUMNS_KEY = 'kin.vm.list-hidden-columns'

export function readHiddenColumns(): VmListColumn[] {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(HIDDEN_COLUMNS_KEY) ?? '[]'
    )
    return Array.isArray(parsed)
      ? COLUMN_ORDER.filter((id) => parsed.includes(id))
      : []
  } catch {
    return []
  }
}

export function writeHiddenColumns(hidden: readonly VmListColumn[]) {
  try {
    if (hidden.length)
      localStorage.setItem(HIDDEN_COLUMNS_KEY, JSON.stringify(hidden))
    else localStorage.removeItem(HIDDEN_COLUMNS_KEY)
  } catch {
    // Storage may be unavailable; the current view still updates.
  }
}
