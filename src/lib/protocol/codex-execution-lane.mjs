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

export function codexContinuation(req, b) {
  return Boolean(
    req?._responsesWsReplay ||
      req?._responsesWsChainSessionId ||
      req?.headers?.['x-codex-turn-state'] ||
      b?.client_metadata?.['x-codex-turn-state'] ||
      b?.previous_response_id ||
      b?.conversation ||
      b?.conversation_id ||
      b?.turn_state ||
      (Array.isArray(b?.input) && b.input.some((m) => m?.id || (m?.type && m.type !== 'message'))),
  )
}

const safeFields = new Set(
  (
    'model input instructions stream store prompt_cache_key prompt_cache_retention ' +
    'tools tool_choice parallel_tool_calls reasoning text max_output_tokens service_tier temperature top_p ' +
    'include truncation metadata client_metadata stream_id thread_id session_id stream_options'
  ).split(' '),
)

export function codexExecutionLane(req, b, root, { originalBody = false } = {}) {
  if (
    !object(b) ||
    !id(root) ||
    !Number.isSafeInteger(req?.receivedJsonBytes) ||
    req.receivedJsonBytes < 1 ||
    req.receivedJsonBytes > 4 * 1024 * 1024 ||
    codexContinuation(req, b) ||
    b.store !== false ||
    Object.keys(b).some((k) => !safeFields.has(k)) ||
    !textInput(b.input)
  )
    return null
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
    return null
  const cm = b.client_metadata || {}
  if (!object(cm) || Object.keys(cm).some((k) => !['x-codex-turn-metadata', 'x-openai-subagent'].includes(k)))
    return null
  if (b.metadata && (!object(b.metadata) || Object.keys(b.metadata).length)) return null
  if (
    h['x-codex-turn-metadata'] &&
    cm['x-codex-turn-metadata'] &&
    h['x-codex-turn-metadata'] !== cm['x-codex-turn-metadata']
  )
    return null
  const raw = h['x-codex-turn-metadata'] || cm['x-codex-turn-metadata']
  let m = {}
  if (raw !== undefined) {
    if (typeof raw !== 'string' || raw.length > 8192) return null
    try {
      m = JSON.parse(raw)
    } catch {
      return null
    }
    if (!object(m) || m.previous_response_id || m.turn_state || m['x-codex-turn-state']) return null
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
    return null
  // A normal New API DTO drops top-level stream_id and unknown fields.
  // With that relay only distinguish explicitly identified threads: a missing
  // field cannot prove that two requests sharing a cache key are independent.
  if (!originalBody) {
    if (!thread || (root !== session && root !== b.prompt_cache_key && root !== thread)) return null
    return namedLane([thread === root ? '' : thread, '', '', ''])
  }
  if (session || thread || stream || kind || agent) {
    if (!session && root !== thread && root !== b.prompt_cache_key) return null
    const parts = [thread && thread !== root ? thread : '', stream, kind === 'memory' ? kind : '', thread ? '' : agent]
    return namedLane(parts)
  }
  if (
    b.prompt_cache_key !== root ||
    CALLER_SESSION_HEADER_KEYS.some((k) => h[k]) ||
    CALLER_SESSION_BODY_KEYS.some((k) => k !== 'prompt_cache_key' && b[k])
  )
    return null
  return 'cache'
}
