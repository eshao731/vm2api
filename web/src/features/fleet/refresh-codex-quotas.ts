import type { QueryClient } from '@tanstack/react-query'
import type { PanelRole } from '@/types/panel-auth'
import { api } from '@/lib/api'
import { isCodexVm } from '@/lib/vm-kind'
import { vmQueryOptions, vmsListQueryOptions } from '@/features/vm/queries'
import { vmPermsFor } from '@/features/vm/vm-perms'

/** Called only by the header's refresh button, never by page polling. */
export async function refreshCodexQuotas(
  qc: QueryClient,
  pathname: string,
  role: PanelRole | undefined
) {
  const result = { updated: 0, failed: [] as string[] }
  if (!vmPermsFor(role).usageQuery) return result
  const path = pathname.replace(/\/$/, '')
  const detail = /^\/vm\/([^/]+)$/.exec(path)
  if (!detail && path !== '/overview' && path !== '/vm') return result

  const vms = detail
    ? [
        (
          await qc.ensureQueryData(
            vmQueryOptions(decodeURIComponent(detail[1]))
          )
        ).vm,
      ]
    : (await qc.ensureQueryData(vmsListQueryOptions())).items
  const targets = vms.flatMap((vm) =>
    vm && isCodexVm(vm) && (vm.has_token || vm.has_refresh) ? [vm.id] : []
  )
  for (let i = 0; i < targets.length; i += 2) {
    const batch = targets.slice(i, i + 2)
    const attempts = await Promise.allSettled(
      batch.map((id) =>
        api(`/api/panel/vms/${encodeURIComponent(id)}/openai-quota/refresh`, {
          method: 'POST',
        })
      )
    )
    attempts.forEach((attempt, index) => {
      if (attempt.status === 'fulfilled') result.updated++
      else result.failed.push(batch[index])
    })
  }
  return result
}
