import { useEffect } from 'react'
import { focusManager, onlineManager, useQuery } from '@tanstack/react-query'
import { vmsListQueryOptions } from './queries'

// A seat frame can write this query every second without updating GPT inflight
// or billing. Keep the HTTP poll clock independent of those cache writes.
export function startVmListPolling(
  refetch: (options: { cancelRefetch: false }) => Promise<unknown>,
  intervalMs: number
) {
  const timer = setInterval(() => {
    if (focusManager.isFocused() && onlineManager.isOnline()) {
      void refetch({ cancelRefetch: false })
    }
  }, intervalMs)
  return () => clearInterval(timer)
}

export function usePolledVmList(intervalMs: number) {
  const query = useQuery({
    ...vmsListQueryOptions(),
    refetchOnWindowFocus: false,
  })
  const { refetch } = query
  useEffect(
    () => startVmListPolling(refetch, intervalMs),
    [refetch, intervalMs]
  )
  return query
}
