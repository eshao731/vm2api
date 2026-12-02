// Local admission metadata. Never put these values in upstream session/cache fields.
import { createHash } from 'node:crypto'
import { CALLER_SESSION_HEADER_KEYS, CALLER_SESSION_BODY_KEYS } from '../identity/identity-rewrite.mjs'

const id = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.:@/-]{1,256}$/.test(v) ? v : '')
const namedLane = (parts) => 'named:' + createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const object = (v) => v && typeof v === 'object' && !Array.isArray(v)
const only = (obj, keys) => object(obj) && Object.keys(obj).every((k) => keys.includes(k))

function textInput(input) {
  if (typeof input === 'string') return Boolean(input.trim())
  return (
    Array.isArray(input) &&
    input.length > 0 &&
    input.at(-1)?.role === 'user' &&
    input.every(
      (m) =>
        only(m, ['type', 'role', 'content']) &&
        (!m.type || m.type === 'message') &&
        ['system', 'developer', 'user', 'assistant'].includes(m.role) &&
        (typeof m.content === 'string'
          ? Boolean(m.content.trim())
          : Array.isArray(m.content) &&
            m.content.length > 0 &&
            m.content.every(
              (p) =>
                only(p, ['type', 'text']) && p.type === 'input_text' && typeof p.text === 'string' && p.text.trim(),
            )),
    )
  )
}

// A fixed vocabulary only: never log caller IDs, headers or request content.
export function codexContinuationReason(req, b) {
  if (req?._responsesWsReplay || req?._responsesWsChainSessionId) return 'ws_continuation'
  if (req?.headers?.['x-codex-turn-state'] || b?.client_metadata?.['x-codex-turn-state'] || b?.turn_state)
    return 'turn_state'
  if (b?.previous_response_id) return 'previous_response'
  if (b?.conversation || b?.conversation_id) return 'conversation'
  if (Array.isArray(b?.input)) {
    for (const m of b.input) {
      if (m?.type && m.type !== 'message')
        return typeof m.type === 'string' && m.type.endsWith('_call_output') ? 'tool_result' : 'history_item'
      if (m?.id) return 'history_item_id'
    }
  }
  return null
}

export function codexContinuation(req, b) {
  return Boolean(codexContinuationReason(req, b))
}

const safeFields = new Set(
  (
    'model input instructions stream store prompt_cache_key prompt_cache_retention ' +
    'tools tool_choice parallel_tool_calls reasoning text max_output_tokens service_tier temperature top_p ' +
    'include truncation metadata client_metadata stream_id thread_id session_id stream_options'
  ).split(' '),
)

export function codexExecutionLane(req, b, root, options) {
  return codexLaneDecision(req, b, root, options).lane
}

const strict = (reason) => ({ lane: null, reason })
const admitted = (lane) => ({ lane, reason: lane === 'cache' ? 'cache_lane' : 'named_lane' })

export function codexLaneDecision(req, b, root, { originalBody = false } = {}) {
  if (!object(b)) return strict('invalid_body')
  if (!id(root)) return strict('invalid_root')
  if (!Number.isSafeInteger(req?.receivedJsonBytes) || req.receivedJsonBytes < 1) return strict('body_size_unknown')
  if (req.receivedJsonBytes > 4 * 1024 * 1024) return strict('body_size_limit')
  const continuation = codexContinuationReason(req, b)
  if (continuation) return strict(continuation)
  if (b.store !== false) return strict('store_not_false')
  if (Object.keys(b).some((k) => !safeFields.has(k))) return strict('unrecognized_field')
  if (!textInput(b.input)) return strict('non_independent_text')
  const h = req.headers || {}
  // Unrecognised root aliases may outrank the Codex session. Never split them.
  if (
    [
      'x-session-id',
      'x-conversation-id',
      'x-claude-code-session-id',
      'x-kin-root-session',
      'x-kin-parent-session',
    ].some((k) => h[k])
  )
    return strict('root_alias')
  const cm = b.client_metadata || {}
  if (!object(cm) || Object.keys(cm).some((k) => !['x-codex-turn-metadata', 'x-openai-subagent'].includes(k)))
    return strict('client_metadata')
  if (b.metadata && (!object(b.metadata) || Object.keys(b.metadata).length)) return strict('metadata')
  if (
    h['x-codex-turn-metadata'] &&
    cm['x-codex-turn-metadata'] &&
    h['x-codex-turn-metadata'] !== cm['x-codex-turn-metadata']
  )
    return strict('turn_metadata_conflict')
  const raw = h['x-codex-turn-metadata'] || cm['x-codex-turn-metadata']
  let m = {}
  if (raw !== undefined) {
    if (typeof raw !== 'string' || raw.length > 8192) return strict('turn_metadata_format')
    try {
      m = JSON.parse(raw)
    } catch {
      return strict('turn_metadata_format')
    }
    if (!object(m) || m.previous_response_id || m.turn_state || m['x-codex-turn-state'])
      return strict('turn_metadata_state')
  }
  const consistent = (values) => {
    const nonempty = values.filter((v) => v !== undefined && v !== null)
    return nonempty.every((v) => id(v) && v === nonempty[0]) ? nonempty[0] || '' : null
  }
  const session = consistent([h['session-id'], h.session_id, b.session_id, m.session_id])
  const thread = consistent([h['thread-id'], b.thread_id, m.thread_id])
  const stream = consistent([b.stream_id])
  const kind = consistent([m.request_kind])
  const agent = consistent([h['x-openai-subagent'], cm['x-openai-subagent']])
  if (
    [session, thread, stream, kind, agent].includes(null) ||
    (session && session !== root) ||
    !['', 'turn', 'prewarm', 'compaction', 'memory'].includes(kind)
  )
    return strict('identity_conflict')
  // A normal New API DTO drops top-level stream_id and unknown fields.
  // With that relay only distinguish explicitly identified threads: a missing
  // field cannot prove that two requests sharing a cache key are independent.
  if (!originalBody) {
    if (!thread) return strict('missing_thread')
    if (root !== session && root !== b.prompt_cache_key && root !== thread) return strict('root_mismatch')
    return admitted(namedLane([thread === root ? '' : thread, '', '', '']))
  }
  if (session || thread || stream || kind || agent) {
    if (!session && root !== thread && root !== b.prompt_cache_key) return strict('root_mismatch')
    const parts = [thread && thread !== root ? thread : '', stream, kind === 'memory' ? kind : '', thread ? '' : agent]
    return admitted(namedLane(parts))
  }
  if (
    b.prompt_cache_key !== root ||
    CALLER_SESSION_HEADER_KEYS.some((k) => h[k]) ||
    CALLER_SESSION_BODY_KEYS.some((k) => k !== 'prompt_cache_key' && b[k])
  )
    return strict('root_mismatch')
  return admitted('cache')
}
