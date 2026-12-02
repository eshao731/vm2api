import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryObserver,
} from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { startVmListPolling } from './use-polled-vm-list'

afterEach(() => {
  vi.useRealTimers()
  focusManager.setFocused(undefined)
  onlineManager.setOnline(true)
})

it('refreshes GPT counts while seat frames arrive, without restarting a slow request', async () => {
  vi.useFakeTimers()
  const client = new QueryClient()
  const queryKey = ['panel', 'vms']
  const value = (inflight: number) => ({ items: [{ id: 'gpt', inflight }] })
  let finishRequest!: (data: ReturnType<typeof value>) => void
  const fetchList = vi.fn(
    () =>
      new Promise<ReturnType<typeof value>>((done) => {
        finishRequest = done
      })
  )
  client.setQueryData(queryKey, value(8))
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: fetchList,
    staleTime: Infinity,
  })
  const unsubscribe = observer.subscribe(() => {})
  const frames = setInterval(() => {
    client.setQueryData<ReturnType<typeof value>>(queryKey, (prev) =>
      prev ? { ...prev, items: [...prev.items] } : prev
    )
  }, 1000)
  const stop = startVmListPolling(observer.refetch, 5000)
  try {
    await vi.advanceTimersByTimeAsync(4999)
    expect(fetchList).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchList).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchList).toHaveBeenCalledTimes(1)
    finishRequest(value(2))
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.getQueryData(queryKey)).toEqual(value(2))
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetchList).toHaveBeenCalledTimes(2)
    finishRequest(value(0))
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.getQueryData(queryKey)).toEqual(value(0))
  } finally {
    stop()
    clearInterval(frames)
    unsubscribe()
    client.clear()
  }
})

it('only polls a foreground, online page and stops on cleanup', async () => {
  vi.useFakeTimers()
  const fetchList = vi.fn(async () => {})
  const stop = startVmListPolling(fetchList, 5000)
  try {
    focusManager.setFocused(false)
    await vi.advanceTimersByTimeAsync(5000)
    focusManager.setFocused(true)
    onlineManager.setOnline(false)
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchList).not.toHaveBeenCalled()
    onlineManager.setOnline(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchList).toHaveBeenCalledTimes(1)
  } finally {
    stop()
  }
  await vi.advanceTimersByTimeAsync(5000)
  expect(fetchList).toHaveBeenCalledTimes(1)
})
