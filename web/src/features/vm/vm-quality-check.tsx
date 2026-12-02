import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { useVmPerms } from './vm-perms'

type Check = {
  id: string
  at: string
  source: 'auto' | 'manual'
  status: 'pass' | 'mismatch' | 'unknown'
  question: string
  model: string
  reasoning_effort?: string
  response_model: string | null
  duration_ms: number
  answer?: string
  reason?: string
}
type State = {
  enabled: boolean
  running: boolean
  unavailable: string | null
  model: string
  history: Check[]
}
const labels = { pass: '通过', mismatch: '答案不符', unknown: '未判定' }
const colors = {
  pass: 'var(--status-ok)',
  mismatch: 'var(--status-bad)',
  unknown: 'var(--text-tertiary)',
}

const qualityUrl = (id: string) =>
  `/api/panel/vms/${encodeURIComponent(id)}/quality-check`

export function VmQualityCheck({ id }: { id: string }) {
  const perms = useVmPerms()
  const client = useQueryClient()
  const key = ['panel', 'vm', id, 'quality-check'] as const
  const query = useQuery({
    queryKey: key,
    queryFn: () => api<State>(qualityUrl(id)),
    enabled: perms.test,
    refetchInterval: (q) => (q.state.data?.running ? 2000 : 30_000),
  })
  const mutation = useMutation({
    mutationFn: (enabled: boolean | 'run') =>
      api<State>(
        qualityUrl(id),
        enabled === 'run'
          ? { method: 'POST' }
          : {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ enabled }),
            }
      ),
    onMutate: () => client.cancelQueries({ queryKey: key }),
    onSuccess: (state) => client.setQueryData(key, state),
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  })
  const [selection, setSelection] = useState<string | null>(null)
  if (!perms.test) return null
  const data = query.data
  const rows = data?.history ?? []
  const selected = rows.find((r) => r.id === selection) ?? rows[rows.length - 1]
  const graded = rows.filter((r) => r.status !== 'unknown')
  const passed = graded.filter((r) => r.status === 'pass').length
  return (
    <section
      aria-label='降智检测'
      className='min-w-0 rounded-lg border bg-card p-3 text-xs'
    >
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <b>降智检测</b>
        <div className='flex flex-wrap items-center gap-2'>
          <label
            className='flex items-center gap-1'
            title='开启后由服务端检测，关闭页面仍会消耗该槽位的模型用量'
          >
            <input
              type='checkbox'
              checked={data?.enabled ?? false}
              disabled={!data || mutation.isPending}
              onChange={(e) => mutation.mutate(e.target.checked)}
            />{' '}
            每 5 分钟自动检测
          </label>
          <Button
            size='sm'
            variant='outline'
            className='h-6'
            disabled={
              !data || !!data.unavailable || data.running || mutation.isPending
            }
            onClick={() => mutation.mutate('run')}
          >
            {data?.running ? '检测中…' : '立即检测'}
          </Button>
        </div>
      </div>
      {(mutation.error || query.error) && (
        <p role='alert'>{(mutation.error || query.error)?.message}</p>
      )}
      {data ? (
        <>
          <p className='my-2 text-muted-foreground'>
            最近 20 次 · 每格一次 ·{' '}
            {graded.length
              ? `通过 ${passed}/${graded.length}`
              : '暂无可判定结果'}
            {data.unavailable && ` · ${data.unavailable}`}
          </p>
          <div className='flex gap-0.5' aria-label='最近检测结果'>
            {Array.from({ length: 20 - rows.length }, (_, i) => (
              <span key={i} className='h-4 flex-1 rounded-sm bg-muted' />
            ))}
            {rows.map((r) => (
              <button
                key={r.id}
                type='button'
                aria-pressed={selected?.id === r.id}
                aria-label={`${new Date(r.at).toLocaleString()} · ${labels[r.status]}`}
                title={`${new Date(r.at).toLocaleString()} · ${labels[r.status]}`}
                onClick={() => setSelection(r.id)}
                className='h-4 flex-1 rounded-sm'
                style={{ backgroundColor: colors[r.status] }}
              />
            ))}
          </div>
          {selected && (
            <p className='mt-2 break-words text-muted-foreground'>
              {new Date(selected.at).toLocaleString()} ·{' '}
              {selected.source === 'auto' ? '自动' : '手动'} ·{' '}
              {selected.question} · {labels[selected.status]} ·{' '}
              {(selected.duration_ms / 1000).toFixed(1)} 秒
              <br />
              请求模型 {selected.model} · 推理强度{' '}
              {selected.reasoning_effort || '未记录'} · 回报模型{' '}
              {selected.response_model || '—'} ·{' '}
              {selected.reason
                ? `原因：${selected.reason}`
                : `答案：${selected.answer ?? '—'}`}
            </p>
          )}
        </>
      ) : (
        query.isPending && (
          <p className='mt-2 text-muted-foreground'>正在读取检测记录…</p>
        )
      )}
    </section>
  )
}
