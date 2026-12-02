import { type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { VmDetailCard } from './vm-detail-card'
import { VmQualityCheck } from './vm-quality-check'
import { VmRowDetail } from './vm-row-detail'

vi.mock('./vm-actions-context', () => ({ useVmActions: () => ({}) }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children?: ReactNode }) => <a>{children}</a>,
}))
vi.mock('@/components/ui/dialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/dialog')>()),
  DialogContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

const vm = { id: 'vm-01', today_cost: 1.25, today_requests: 3 } as Vm

function render(node: ReactNode) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
  )
}

async function renderLoaded(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(['panel', 'vm', 'vm-01', 'health', '1h'], {
    range: '1h',
    slot_min: 1,
    start: '2026-11-21T00:00:00.000Z',
    buckets: [[1, 0]],
    top_errors: [],
  })
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  )
}

describe('VM card today cost wording', () => {
  it('keeps manual detection available with automation off and excludes unknown checks from the pass rate', () => {
    const client = new QueryClient()
    client.setQueryData(['panel', 'me'], { role: 'admin' })
    client.setQueryData(['panel', 'vm', vm.id, 'quality-check'], {
      enabled: false,
      running: false,
      history: ['pass', 'mismatch', 'unknown'].map((status, i) => ({
        id: String(i),
        at: '2026-12-01T00:00:00Z',
        status,
        source: 'auto',
        question: '糖果配对 v1',
        model: 'gpt-6.2-sol',
        reasoning_effort: 'medium',
        duration_ms: 100,
      })),
    })
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <VmQualityCheck id={vm.id} />
      </QueryClientProvider>
    )
    expect(html).toContain('通过 1/2')
    expect(html).toContain('推理强度 medium')
    expect(html).toContain('最近检测结果')
    expect(html).toContain('立即检测')
    expect(html).not.toContain('disabled=""')
  })

  it('shows the full seven-day forecast directly after actual spend and leaves an unavailable estimate blank', () => {
    function costRows(status: 'ok' | 'log_gap') {
      const slot = {
        ...vm,
        estimate_7d: {
          status,
          spent_usd: 30,
          used_ratio: 0.25,
          total_usd: 120,
          remaining_usd: 90,
          total_tokens: null,
        },
      }
      const markup = render(
        <VmRowDetail vm={slot} now={0} id='detail' onOpenDetail={() => {}} />
      )
      return Array.from(markup.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs), (match) =>
        match[1].replace(/<[^>]*>/g, '')
      )
    }
    const rows = costRows('ok')
    const actual = rows.findIndex((row) => row.startsWith('7 天额度窗口'))
    expect(actual).toBeGreaterThanOrEqual(0)
    expect(rows[actual + 1]).toBe('7天额度窗口预测——≈$120.00')
    expect(costRows('log_gap')[actual + 1]).toBe('7天额度窗口预测———')
  })

  it('names Shanghai-calendar spend as Beijing time', async () => {
    const card = render(<VmDetailCard vm={vm} onOpenChange={() => undefined} />)
    const row = await renderLoaded(
      <VmRowDetail
        vm={vm}
        now={0}
        onOpenDetail={() => undefined}
        id='vm-row-detail-vm-01'
      />
    )

    for (const html of [card, row]) {
      expect(html).toContain('今日 · 北京时间')
      expect(html).toContain('$1.25')
    }
    expect(card).toContain('7 天窗口请求')
    expect(card).toContain('7 天窗口 · 成功 / 失败')
    expect(card).not.toContain('7D 请求')
    expect(card).not.toContain('7D 窗口')
    expect(row).toContain('近 7 天')
    expect(row).toContain('7 天额度窗口')
    expect(row).toContain('7 天额度窗口 · 成功 / 失败')
    expect(row).toContain('每请求 · 7 天额度窗口')
    expect(row).not.toContain('>7D</button>')
    expect(row).not.toContain('7D 成功 / 失败')
    expect(row).not.toContain('每请求 · 7D')
    expect(row).toContain('有请求的时间段')
    expect(row).toContain('1 段 · 每段 1 分钟')
    expect(row).not.toContain('有请求时长')
  })
})
