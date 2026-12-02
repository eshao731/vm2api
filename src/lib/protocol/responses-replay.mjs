import { createHash } from 'node:crypto'
import { BoundedLruCache } from '../cache/cache-client.mjs'

// Opt-in until there is a real cross-provider replay fixture. Never infer the
// provider from an ordinary rs_* ID; legacy IDs from both providers overlap.
const enabled = () => process.env.KIN_GEMINI_MARKED_REASONING_REPLAY === '1'
const markedId = /^rs_gemini_(?:[0-9a-f]{20}|[0-9a-f]{24})$/
const knownFields = new Set(['type', 'id', 'status', 'encrypted_content', 'summary', 'content'])

export function geminiResponsesReasoningId(suffix) {
  return enabled() ? `rs_gemini_${suffix}` : `rs_${suffix}`
}

function opaqueGeminiItem(item) {
  return (
    item?.type === 'reasoning' &&
    typeof item.id === 'string' &&
    markedId.test(item.id) &&
    item.status === 'completed' &&
    typeof item.encrypted_content === 'string' &&
    item.encrypted_content.length > 0 &&
    (item.summary == null || (Array.isArray(item.summary) && item.summary.length === 0)) &&
    (item.content == null || (Array.isArray(item.content) && item.content.length === 0)) &&
    Object.keys(item).every((key) => knownFields.has(key))
  )
}

export function codexViewOfResponsesHistory(body) {
  if (!enabled() || !Array.isArray(body?.input) || !body.input.some(opaqueGeminiItem)) return body
  return { ...body, input: body.input.filter((item) => !opaqueGeminiItem(item)) }
}

const messageFields = new Set(['type', 'role', 'content', 'id', 'status', 'phase'])
const messageRoles = new Set(['assistant', 'user', 'system', 'developer'])

function replayableMessageWithForeignId(item) {
  if (
    typeof item?.id !== 'string' ||
    !/^item_[A-Za-z0-9_-]+$/.test(item.id) ||
    (item.type !== undefined && item.type !== 'message') ||
    !messageRoles.has(item.role) ||
    (item.status !== undefined && item.status !== 'completed') ||
    !Object.keys(item).every((key) => messageFields.has(key))
  )
    return false
  const text = (s) => typeof s === 'string' && s.trim().length > 0
  // A completed assistant turn can explicitly emit an empty output_text part.
  // Keep that part verbatim; its presence is different from omitted history.
  const explicitOutput = (p) =>
    item.type === 'message' &&
    item.role === 'assistant' &&
    item.status === 'completed' &&
    p?.type === 'output_text' &&
    typeof p.text === 'string'
  return (
    text(item.content) ||
    (Array.isArray(item.content) &&
      item.content.length > 0 &&
      item.content.every(
        (p) => explicitOutput(p) || ((p?.type === 'input_text' || p?.type === 'output_text') && text(p.text)),
      ))
  )
}

// Count exact uses in the complete body, including nested item pointers, bare
// references and duplicate declarations. Only the declaring occurrence is safe.
function foreignMessageIdUses(body) {
  const uses = new Map()
  for (const item of body.input) if (replayableMessageWithForeignId(item)) uses.set(item.id, 0)
  if (uses.size === 0) return uses
  return countMessageIdUses(body, uses)
}

function countMessageIdUses(body, uses) {
  const stack = [body]
  while (stack.length) {
    const obj = stack.pop()
    for (const value of Object.values(obj)) {
      if (typeof value === 'string' && value.startsWith('item_') && uses.has(value)) {
        uses.set(value, uses.get(value) + 1)
      } else if (value && typeof value === 'object') stack.push(value)
    }
  }
  return uses
}

function clearlyPlainAgentText(value) {
  if (typeof value !== 'string' || /[^\S\r\n\t ]/u.test(value) || /[\p{Cs}\p{Cf}]/u.test(value)) return false
  const s = value.trim()
  if (!s || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value) || /^"?(?:gAAAA|eyJ|enc_|-----BEGIN)/.test(s))
    return false
  // Reject common encodings and wrapped blobs. For ambiguous ASCII-only
  // values require at least one ordinary word, not mixed-case encoded chunks.
  if (/^[A-Za-z0-9+/=_\s-]+$/.test(s) && (/[=+/_]|[\r\n]/.test(s) || !/\b[A-Z]?[a-z]{2,15}\b/.test(s))) {
    // A prose instruction with a path can use only base64 characters too.
    // Require separate words and a recognizable directory/file boundary;
    // a single path, a wrapped token or a padded blob is not a task.
    if (
      /[+=\r\n\t]/.test(s) ||
      !/^[A-Z]?[a-z]{2,20} /.test(s) ||
      !/(?:^| )\/?[a-z][a-z0-9_-]{0,31}\/[A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_-]+)*(?: |$)/.test(s)
    )
      return false
  }
  return /(?=[^\x00-\x7f])\p{L}/u.test(s) || (s.includes(' ') && /\p{L}/u.test(s) && /\S\s+\S/u.test(s))
}

// An extra JSON string wrapper or line wrapping can damage a replay on the wire.
// Only recover the original token spelling. The upstream still authenticates its bytes.
function unwrapAgentCiphertext(value) {
  if (typeof value !== 'string' || (!value.includes('"') && !/\s/.test(value))) return null
  let token = value.trim()
  if (!token.startsWith('gAAAA') && !token.startsWith('"gAAAA')) return null
  if (token.startsWith('"')) {
    try {
      token = JSON.parse(token)
    } catch {
      return null
    }
  }
  token = token.replace(/[ \t\r\n]/g, '')
  if (token === value || token.length < 98 || !/^gAAAA[A-Za-z0-9_-]+={0,2}$/.test(token)) return null
  const length = Buffer.byteLength(token, 'base64url')
  return length >= 73 && (length - 57) % 16 === 0 ? token : null
}

// The HTTP kernel can wrap a Responses error in the message of an upstream_status error.
// Recover the structured replay rejection so clients and the session guard see its actual code.
export function unwrapCodexReplayError(result) {
  if (result?.status !== 400) return result
  const outer = result?.body?.error
  const nested = result.body?.response?.error
  if (!outer && nested?.code === 'invalid_encrypted_content' && typeof nested.message === 'string') {
    return { ...result, body: { ...result.body, error: nested } }
  }
  const prefix = 'upstream status 400: '
  if (outer?.code !== 'upstream_status' || typeof outer.message !== 'string' || !outer.message.startsWith(prefix))
    return result
  try {
    const error = JSON.parse(outer.message.slice(prefix.length))?.error
    if (error?.code === 'invalid_encrypted_content' && typeof error.message === 'string') {
      return { ...result, body: { ...result.body, error } }
    }
  } catch {
    // Truncated or non-JSON kernel messages retain the original error.
  }
  return result
}

function rejectedAgentId(error) {
  if (error?.code !== 'invalid_encrypted_content' || typeof error.message !== 'string') return null
  return /\bitem (amsg_[A-Za-z0-9_-]{1,100}) could not be verified\b/i.exec(error.message)?.[1] || null
}

// Keep only hashes, never caller content or raw upstream errors. A rotated credential,
// changed payload or separate session must have an independent chance upstream.
const rejectedAgents = new BoundedLruCache(2048)
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function rememberRejectedAgent(scope, body, error) {
  const id = rejectedAgentId(error)
  if (!scope || !id || !Array.isArray(body?.input)) return
  const items = body.input.filter((item) => item?.id === id)
  if (items.length !== 1 || items[0].type !== 'agent_message') return
  rejectedAgents.set(digest([scope, id]), digest(items[0]), 10 * 60_000)
}

export function cachedAgentRejection(scope, body) {
  if (!scope || !rejectedAgents.size() || !Array.isArray(body?.input)) return null
  for (const item of body.input) {
    if (item?.type !== 'agent_message' || typeof item.id !== 'string' || !/^amsg_[\w-]{1,100}$/.test(item.id)) continue
    const entry = rejectedAgents.get(digest([scope, item.id]))
    if (entry.hit && entry.value === digest(item))
      return {
        type: 'invalid_request_error',
        code: 'invalid_encrypted_content',
        message: `The encrypted content for item ${item.id} could not be verified. Resend this item with valid content; the session remains available.`,
        param: null,
      }
  }
  return null
}

// Report only categories for the item named by the upstream, never its ID or content.
export function rejectedAgentReplayShape(body, error) {
  const id = rejectedAgentId(error)
  if (!id) return null
  const item = Array.isArray(body?.input) ? body.input.find((i) => i?.id === id) : null
  if (!item) return { item: 'not_in_input' }
  if (item.type !== 'agent_message') return { item: 'other' }
  const kinds = new Set()
  for (const part of Array.isArray(item.content) ? item.content : []) {
    if (part?.type === 'input_text') kinds.add('input_text')
    else if (part?.type !== 'encrypted_content') kinds.add('other')
    else if (Object.hasOwn(part, 'text')) kinds.add('conflicting_text')
    else if (typeof part.encrypted_content !== 'string') kinds.add('missing_string')
    else if (clearlyPlainAgentText(part.encrypted_content)) kinds.add('plaintext')
    else if (/^gAAAA/.test(part.encrypted_content.trim())) kinds.add('fernet_prefix')
    else kinds.add('unrecognized')
  }
  return { item: 'agent_message', parts: [...kinds] }
}

// Only emit known schema words and counts. Never log a caller's strings,
// unknown field names, the rejected ID, text, tool arguments or ciphertext.
export function rejectedReplayIdShape(body, error) {
  const message = error?.message
  if (typeof message !== 'string' || !message.includes('invalid_id_prefix')) return null
  const match = /Invalid 'input\[(\d+)\]\.id': '(item_[A-Za-z0-9_-]+)'\. Expected an ID that begins with 'msg'/.exec(
    message,
  )
  if (!match) return null
  const index = Number(match[1])
  const item = body?.input?.[index]
  const id = match[2]
  if (!item || typeof item !== 'object') return { index, item_at_index: false }
  const safe = (value, allowed) => (value == null ? null : allowed.includes(value) ? value : 'other')
  const fields = [
    'item_id',
    'call_id',
    'output',
    'name',
    'arguments',
    'author',
    'recipient',
    'end_turn',
    'channel',
    'metadata',
    'internal_chat_message_metadata_passthrough',
    'encrypted_content',
    'summary',
  ]
  const keys = Object.keys(item)
  const parts = Array.isArray(item.content) ? item.content : []
  return {
    index,
    id_matches: item.id === id,
    type: safe(item.type, [
      'message',
      'item_reference',
      'agent_message',
      'reasoning',
      'function_call',
      'function_call_output',
      'compaction',
    ]),
    role: safe(item.role, [...messageRoles]),
    status: safe(item.status, ['completed', 'in_progress', 'incomplete']),
    known_fields: keys.filter((k) => messageFields.has(k) || fields.includes(k)),
    other_field_count: keys.filter((k) => !messageFields.has(k) && !fields.includes(k)).length,
    content: Array.isArray(item.content) ? 'array' : typeof item.content,
    parts: [
      ...new Set(
        parts.map((p) =>
          safe(p?.type, [
            'input_text',
            'output_text',
            'text',
            'refusal',
            'input_image',
            'input_file',
            'encrypted_content',
          ]),
        ),
      ),
    ],
    has_text:
      typeof item.content === 'string'
        ? Boolean(item.content.trim())
        : parts.some((p) => typeof p?.text === 'string' && p.text.trim().length > 0),
    text_kinds: [
      ...new Set(
        parts.map((p) =>
          typeof p?.text === 'string' ? (p.text.trim() ? 'nonempty' : 'blank') : p?.text == null ? 'absent' : 'other',
        ),
      ),
    ],
    id_occurrences: countMessageIdUses(body, new Map([[id, 0]])).get(id),
  }
}

// Only the Codex-facing copy is repaired. Never drop an opaque agent task,
// turn a reference into an empty item, or mutate the request used for failover.
export function repairCodexReplay(body) {
  if (!Array.isArray(body?.input)) return null
  const uses = foreignMessageIdUses(body)
  let input
  let messageIds = 0
  let agentParts = 0
  let agentTokens = 0
  for (const [i, item] of body.input.entries()) {
    let next = item
    if (uses.get(item?.id) === 1) {
      const { id, ...message } = item
      next = message
      messageIds++
    } else if (item?.type === 'agent_message' && Array.isArray(item.content)) {
      let content
      for (const [j, part] of item.content.entries()) {
        if (part?.type !== 'encrypted_content' || Object.hasOwn(part, 'text')) continue
        const token = unwrapAgentCiphertext(part.encrypted_content)
        if (token) {
          content ??= item.content.slice()
          content[j] = { ...part, encrypted_content: token }
          agentTokens++
          continue
        }
        if (!clearlyPlainAgentText(part.encrypted_content)) continue
        const { encrypted_content, ...rest } = part
        content ??= item.content.slice()
        content[j] = { ...rest, type: 'input_text', text: encrypted_content }
        agentParts++
      }
      if (content) next = { ...item, content }
    }
    if (next !== item) {
      input ??= body.input.slice()
      input[i] = next
    }
  }
  return input
    ? {
        body: { ...body, input },
        counts: {
          message_ids_omitted: messageIds,
          agent_parts_retyped: agentParts,
          ...(agentTokens && { agent_tokens_unwrapped: agentTokens }),
        },
      }
    : null
}
