import { QueryClient } from '@tanstack/react-query'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { refreshCodexQuotas } from './refresh-codex-quotas'

vi.mock('@/lib/api', () => ({ api: vi.fn() }))
beforeEach(() => {
  vi.mocked(api).mockReset()
})

it('refreshes an owner’s current slot even with a fresh cached 0% reading', async () => {
  const qc = new QueryClient()
  qc.setQueryData(['panel', 'vm', 'slot-a'], {
    vm: {
      id: 'slot-a',
      platform: 'openai',
      has_token: true,
      codex_usage: { limits: { used_7d_percent: 0 } },
    },
  })
  expect(await refreshCodexQuotas(qc, '/vm/slot-a', 'user')).toEqual({
    updated: 1,
    failed: [],
  })
  expect(vi.mocked(api).mock.calls).toEqual([
    ['/api/panel/vms/slot-a/openai-quota/refresh', { method: 'POST' }],
  ])
})

it.each(['/vm/', '/overview'])(
  'refreshes only credentialed Codex slots on %s and reports partial failures',
  async (path) => {
    vi.mocked(api).mockImplementation(async (url) => {
      if (url === '/api/panel/vms')
        return {
          items: [
            { id: 'claude', platform: 'anthropic', has_token: true },
            { id: 'empty', platform: 'openai' },
            { id: 'offline', platform: 'openai', has_token: true },
            { id: 'other', platform: 'openai', has_refresh: true },
          ],
        }
      if (url.includes('/offline/')) throw new Error('quota unavailable')
      return {}
    })
    expect(await refreshCodexQuotas(new QueryClient(), path, 'admin')).toEqual({
      updated: 1,
      failed: ['offline'],
    })
    expect(vi.mocked(api).mock.calls.map(([url]) => url)).toEqual([
      '/api/panel/vms',
      '/api/panel/vms/offline/openai-quota/refresh',
      '/api/panel/vms/other/openai-quota/refresh',
    ])
  }
)

it('keeps read-only roles and unrelated pages from triggering upstream quota calls', async () => {
  const qc = new QueryClient()
  await refreshCodexQuotas(qc, '/vm/slot-a', 'super')
  await refreshCodexQuotas(qc, '/vm', undefined)
  await refreshCodexQuotas(qc, '/logs', 'admin')
  expect(api).not.toHaveBeenCalled()
})
