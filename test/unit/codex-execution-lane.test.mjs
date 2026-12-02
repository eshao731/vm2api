import assert from 'node:assert/strict'
import test from 'node:test'
import { codexExecutionLane } from '../../src/lib/protocol/codex-execution-lane.mjs'
import { normalizeCodexRouting, validateInferenceWebsocketPatch } from '../../src/lib/protocol/codex-route.mjs'

const root = 'root-53'
const plain = {
  store: false,
  prompt_cache_key: root,
  input: [{ role: 'user', content: [{ type: 'input_text', text: 'task' }] }],
}
const classify = (body = plain, headers = {}, req = {}, originalBody = true) =>
  codexExecutionLane({ receivedJsonBytes: Buffer.byteLength(JSON.stringify(body)), headers, ...req }, body, root, {
    originalBody,
  })

test('cache-only admission requires a complete HTTP text request and no other session identity', () => {
  assert.equal(classify(), 'cache')
  assert.equal(classify(plain, {}, { receivedJsonBytes: 4 * 1024 * 1024 + 1 }), null)
  assert.equal(classify(plain, {}, { receivedJsonBytes: undefined }), null)
  assert.equal(classify({ ...plain, store: undefined }), null)
  for (const b of [
    { previous_response_id: 'resp_1' },
    { conversation: { id: 'c1' } },
    { turn_state: 'opaque' },
    { input: [{ type: 'function_call_output', call_id: 'call', output: 'ok' }] },
    { input: [{ type: 'item_reference', id: 'msg_1' }] },
    { input: [{ role: 'assistant', content: 'delta' }] },
    { prompt: { id: 'server-prompt' } },
    { client_metadata: { 'x-codex-turn-state': 'opaque' } },
    { store: true },
    { stream_id: {} },
    { metadata: { user_id: 'another-root' } },
  ])
    assert.equal(classify({ ...plain, ...b }), null)
  for (const h of [{ 'x-session-id': root }, { 'x-codex-turn-state': 'state' }, { 'x-codex-turn-metadata': '{' }]) {
    assert.equal(classify(plain, h), null)
  }
  assert.equal(classify(plain, {}, { _responsesWsReplay: { previous_response_id: 'resp_a' } }), null)
  assert.equal(classify(plain, {}, { _responsesWsReplay: {} }), null)
})

test('thread and stream names are stable across turns, unique by stream and separate background memory', () => {
  const h = { 'session-id': root, 'thread-id': 'child' }
  const lane = classify(plain, h)
  assert.equal(classify({ ...plain, thread_id: 'child', session_id: root }), lane)
  assert.match(lane, /^named:[a-f0-9]{64}$/)
  assert.notEqual(classify(plain, { 'session-id': root, 'thread-id': 'other' }), lane)
  assert.notEqual(classify({ ...plain, stream_id: 'secondary' }, h), lane)
  for (const request_kind of ['compaction', 'prewarm', 'turn']) {
    assert.equal(
      classify({
        ...plain,
        client_metadata: {
          'x-codex-turn-metadata': JSON.stringify({
            thread_id: 'child',
            session_id: root,
            request_kind,
            turn_id: 'turn-change',
          }),
        },
      }),
      lane,
    )
  }
  assert.notEqual(classify(plain, { ...h, 'x-codex-turn-metadata': '{"request_kind":"memory"}' }), lane)
  assert.equal(classify(plain, { ...h, 'x-codex-turn-metadata': '{"thread_id":"conflict"}' }), null)
})

test('a converting relay permits named threads only and never infers cache independence from missing fields', () => {
  const classified = (body, headers) => classify(body, headers, {}, false)
  assert.equal(classified(plain, {}), null)
  assert.equal(classified(plain, { 'x-kin-codex-context': '{"thread_id":"forged"}' }), null)
  const child = { 'session-id': root, 'thread-id': 'child' }
  const lane = classified(plain, child)
  assert.match(lane, /^named:/)
  assert.notEqual(classified(plain, { ...child, 'thread-id': 'other' }), lane)
  assert.equal(classified({ ...plain, stream_id: 'another-stream' }, child), lane)
  assert.equal(classified(plain, { ...child, 'x-codex-turn-state': 'continuation' }), null)
  assert.equal(classified({ ...plain, previous_response_id: 'resp_x' }, child), null)
  assert.equal(classified({ ...plain, thread_id: 'conflict' }, child), null)
})

test('routing only enables explicitly listed managed keys', () => {
  assert.deepEqual(normalizeCodexRouting({}).execution_lane_key_ids, [])
  assert.throws(() => validateInferenceWebsocketPatch({ codex: { execution_lane_key_ids: '*' } }))
  assert.deepEqual(normalizeCodexRouting({ execution_lane_key_ids: ['channel53'] }).execution_lane_key_ids, [
    'channel53',
  ])
})
