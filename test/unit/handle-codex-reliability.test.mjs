import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'
import { ownsCodexKernelInFlight } from '../../src/lib/transport/codex-kernel-client.mjs'
import { handleCodexProtocol } from '../../src/lib/protocol/handle-codex.mjs'
import { openDatabase, closeDatabase } from '../../src/lib/db/database.mjs'
import { loadGptModelPolicy, syncGptIdsIntoPolicy } from '../../src/lib/protocol/gpt-model-policy.mjs'
import { createSchedulerRuntime } from '../../src/lib/scheduler/scheduler-runtime.mjs'
import { listVms } from '../../src/lib/vm/vm-registry.mjs'
import { codexSingleAccountBinding } from '../../src/lib/vm/codex-slot.mjs'
import { SchedulerApiError } from '../../src/lib/transport/scheduler-client.mjs'
import { classifyUpstream400 } from '../../src/lib/core/refusal-guard.mjs'

const rejectedToolSchema = {
  ok: false,
  status: 400,
  committed: false,
  body: {
    error: {
      code: 'invalid_json_schema',
      message:
        "Invalid schema for 'tools[0].parameters': Unsatisfiable schema: required property 'id' is unsatisfiable.",
    },
  },
}

const toolParameters = {
  type: 'object',
  properties: { id: { $ref: '#/$defs/id' } },
  required: ['id'],
  $defs: { id: { type: 'string' } },
}

test('a kernel-wrapped agent replay rejection suppresses only the same failed item for that session and credential', async (t) => {
  const error = {
    type: 'invalid_request_error',
    code: 'invalid_encrypted_content',
    message: 'The encrypted content for item amsg_fixture could not be verified.',
    param: null,
  }
  const item = {
    type: 'agent_message',
    id: 'amsg_fixture',
    content: [{ type: 'encrypted_content', encrypted_content: 'gAAAAfixture' }],
  }
  let hops = 0
  const fx = fixture(t, {
    headers: { 'session-id': '4a736c90-fdeb-4339-b643-0226e0732047' },
    body: { stream: false, input: [item] },
    hop: async ({ body }) => {
      hops++
      if (!body.input.some((i) => i.content?.[0]?.encrypted_content === 'gAAAAfixture'))
        return { ok: true, status: 200, body: response }
      return {
        ok: false,
        status: 400,
        body: {
          error: {
            type: 'api_error',
            code: 'upstream_status',
            message: 'upstream status 400: ' + JSON.stringify({ error }),
          },
        },
      }
    },
  })
  let verdict
  fx.args.req.apiKeyKind = 'managed'
  fx.args.req.apiKeyRecord = { id: 'key-a' }
  fx.args.recordFinal400 = (result) => {
    verdict = classifyUpstream400(result)
  }
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 400)
  assert.deepEqual(fx.res.body.error, error)
  assert.equal(fx.args.logBag.attempt_count, 1)
  assert.equal(verdict.category, 'agent_history_invalid')
  assert.equal(verdict.blockSession, false)
  async function again(input) {
    fx.args.ctx = { body: { ...fx.args.ctx.body, input } }
    fx.args.inbound = fx.args.ctx.body
    fx.args.logBag = {}
    await handleCodexProtocol(fx.args)
    return [fx.res.statusCode, fx.args.logBag.attempt_count, hops]
  }
  const user = { role: 'user', content: 'continue' }
  assert.deepEqual(await again([item, user]), [400, 0, 1])
  assert.equal(fx.res.body.error.code, 'invalid_encrypted_content')
  assert.deepEqual(await again([user]), [200, 1, 2])
  assert.deepEqual(
    await again([{ ...item, content: [{ type: 'input_text', text: 'restored task' }] }, user]),
    [200, 1, 3],
  )
  fx.args.req.apiKeyRecord = { id: 'key-b' }
  assert.deepEqual(await again([item]), [400, 1, 4])
})

test('agent ciphertext with an extra transport wrapper reaches upstream intact in one attempt', async (t) => {
  const token = Buffer.concat([Buffer.from([0x80]), Buffer.alloc(72)]).toString('base64url')
  const sealed = (encrypted_content) => ({ type: 'encrypted_content', encrypted_content })
  const item = {
    type: 'agent_message',
    id: 'amsg_wrapped',
    content: [
      sealed(JSON.stringify(token)),
      sealed(token.slice(0, 48) + '\r\n' + token.slice(48)),
      sealed(token),
      sealed('gAAAA-malformed opaque'),
    ],
  }
  const original = structuredClone(item)
  const fx = fixture(t, {
    body: { input: [item] },
    hop: async ({ body }) => {
      assert.deepEqual(body.input, [
        { ...item, content: [sealed(token), sealed(token), sealed(token), item.content[3]] },
      ])
      return { ok: true, status: 200, body: response }
    },
  })
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 200)
  assert.equal(fx.args.logBag.attempt_count, 1)
  assert.equal(fx.args.logBag.hop_meta.responses_replay_repair.agent_tokens_unwrapped, 2)
  assert.deepEqual(item, original)
})

test('other and malformed kernel rejection envelopes are returned unchanged', async () => {
  const { unwrapCodexReplayError } = await import('../../src/lib/protocol/responses-replay.mjs')
  for (const message of [
    'upstream status 400: {"error":',
    'upstream status 400: {"error":{"code":"invalid_json_schema","message":"bad schema"}}',
  ]) {
    const result = { status: 400, body: { error: { code: 'upstream_status', message } } }
    assert.equal(unwrapCodexReplayError(result), result)
  }
})

test('Codex schema recovery retries the same session once with the full tool set', async (t) => {
  const tools = [
    { type: 'function', function: { name: 'nested', parameters: toolParameters } },
    { type: 'function', name: 'flat', parameters: toolParameters },
    { type: 'function', name: 'explicit', parameters: toolParameters, strict: true },
    { type: 'web_search' },
  ]
  const seen = []
  const fx = fixture(t, {
    body: { tools },
    hop: async ({ body, exec, envelope, onEvent }) => {
      seen.push({ body, slot: exec.vmId, session: envelope.session.session_id })
      assert.equal(envelope.body, body)
      if (seen.length === 1) return rejectedToolSchema
      await onEvent(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`)
      return { ok: true, status: 200, body: response, usage: response.usage, terminalState: 'verified' }
    },
  })
  fx.args.captureOutbound = true
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 200)
  assert.equal(seen.length, 2)
  assert.equal(seen[0].slot, seen[1].slot)
  assert.equal(seen[0].session, seen[1].session)
  assert.deepEqual(seen[0].body.tools, tools)
  assert.deepEqual(seen[1].body, {
    ...seen[0].body,
    tools: [
      { type: 'function', ...tools[0].function, strict: false },
      { ...tools[1], strict: false },
      tools[2],
      tools[3],
    ],
  })
  assert.equal(fx.args.logBag.attempt_count, 2)
  assert.equal(fx.args.logBag.outbound_body, seen[1].body)
  assert.equal(fx.args.logBag.codex_failed_over, undefined)
})

test('Codex schema recovery returns the upstream error after one compatibility attempt', async (t) => {
  let hops = 0
  const fx = fixture(t, {
    body: { tools: [{ type: 'function', name: 'implicit', parameters: toolParameters }] },
    hop: async () => {
      hops += 1
      return rejectedToolSchema
    },
  })
  await handleCodexProtocol(fx.args)
  assert.equal(hops, 2)
  assert.equal(fx.res.statusCode, 400)
  assert.deepEqual(fx.res.body, rejectedToolSchema.body)
})

test('Codex failover counts the schema recovery attempt', async (t) => {
  const slots = []
  const fx = fixture(t, {
    body: { tools: [{ type: 'function', name: 'implicit', parameters: toolParameters }] },
    hop: async ({ body, exec }) => {
      slots.push(exec.vmId)
      if (slots.length === 1) return rejectedToolSchema
      assert.equal(body.tools[0].strict, false)
      if (slots.length === 2) {
        return { ok: false, status: 503, body: { error: { code: 'no_capacity', message: 'credential busy' } } }
      }
      return { ok: true, status: 200, body: response }
    },
  })
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 200)
  assert.equal(slots.length, 3)
  assert.equal(slots[0], slots[1])
  assert.notEqual(slots[1], slots[2])
  assert.equal(fx.args.logBag.attempt_count, 3)
})

test('Codex Responses accepts a messages body while preserving explicit tool strictness', async (t) => {
  const tools = [
    { type: 'function', function: { name: 'implicit', parameters: toolParameters } },
    { type: 'function', function: { name: 'strict', parameters: toolParameters, strict: true } },
    { type: 'function', name: 'non_strict', parameters: toolParameters, strict: false },
  ]
  const sent = []
  const fx = fixture(t, {
    body: { input: undefined, messages: [{ role: 'user', content: 'hello' }], tools },
    hop: async ({ body }) => {
      sent.push(body)
      return sent.length === 1 ? rejectedToolSchema : { ok: true, status: 200, body: response }
    },
  })
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 200)
  assert.deepEqual(
    sent.map((body) => body.tools.map((tool) => tool.strict)),
    [
      [undefined, true, false],
      [false, true, false],
    ],
  )
  assert.deepEqual(sent[1].input, sent[0].input)
  assert.ok(sent[1].tools.every((tool) => tool.parameters === toolParameters))
})

for (const boundary of ['explicit strict', 'event', 'committed', 'attempt budget']) {
  test(`Codex schema recovery skips retry with ${boundary}`, async (t) => {
    let hops = 0
    const fx = fixture(t, {
      body: {
        stream: true,
        tools: [
          {
            type: 'function',
            name: 'tool',
            parameters: toolParameters,
            ...(boundary === 'explicit strict' && { strict: true }),
          },
        ],
      },
      hop: async ({ onEvent }) => {
        hops += 1
        if (boundary === 'event') await onEvent('data: {"type":"response.created"}\n\n')
        return { ...rejectedToolSchema, committed: boundary === 'committed' }
      },
    })
    if (boundary === 'attempt budget') fx.args.routing.failover = { max_total_attempts: 1 }
    await handleCodexProtocol(fx.args)
    assert.equal(hops, 1)
  })
}

const response = {
  id: 'resp_test',
  object: 'response',
  model: 'gpt-5.5',
  status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }],
  usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
}

function fixture(t, { body = {}, headers = {}, protocol = 'openai.responses', hop, refresh, fetchImpl } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-relay-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const id of ['gpt-a', 'gpt-b']) {
    fs.mkdirSync(path.join(root, 'vms', id), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'vms', `${id}.json`),
      JSON.stringify({
        id,
        platform: 'openai',
        family: 'codex',
        schedulable: true,
        status: 'running',
        has_token: true,
      }),
    )
    fs.writeFileSync(
      path.join(root, 'vms', id, 'codex-credentials.json'),
      JSON.stringify({
        accounts: [{ id, access_token: 'test-only', refresh_token: 'test-only', chatgpt_account_id: id }],
      }),
    )
  }
  const inbound = { model: 'gpt-5.5', input: 'hi', ...body }
  const chunks = []
  const res = {
    headersSent: false,
    statusCode: 0,
    body: null,
    write(chunk) {
      chunks.push(chunk)
    },
    end() {},
  }
  let leaseSeq = 0
  const acquired = []
  const slotIds = ['gpt-a', 'gpt-b']
  const mockSchedulerRuntime = {
    async acquireNode(params) {
      acquired.push(params)
      const excluded = new Set(params.excludeNodes || [])
      const picked = slotIds.find((id) => !excluded.has(`codex_vm:${id}`) && !excluded.has(id))
      if (!picked) {
        throw new SchedulerApiError({ status: 503, code: 'pool_exhausted', message: 'No codex slot available' })
      }
      return {
        lease_id: `codex-lease-${++leaseSeq}`,
        lease_ttl_ms: 30_000,
        resolved_pool_id: params.originPoolId || '__default_codex__',
        selected_node: { node_type: 'codex_vm', node_id: picked, node_key: `codex_vm:${picked}` },
      }
    },
    async switchNode(body) {
      return this.acquireNode(body.next_attempt || {})
    },
    async commitLease() {},
    async releaseLease() {},
  }
  const args = {
    req: { headers, receivedJsonBytes: Buffer.byteLength(JSON.stringify(inbound)), apiKeyKind: 'user' },
    res,
    protocol,
    ctx: { body: inbound },
    inbound,
    logBag: {},
    stats: { errors: 0, requests: 0, by_route: {} },
    json(_res, status, value) {
      res.statusCode = status
      res.body = value
    },
    writeSSEHeaders() {
      res.statusCode = 200
      res.headersSent = true
    },
    projectRoot: root,
    routing: {},
    schedulerRuntime: mockSchedulerRuntime,
    ops: {
      writeCodexKernelConfig() {},
      ensureCodexKernel: async (exec, opts) => {
        assert.equal(ownsCodexKernelInFlight(exec.vmId, opts?.requestLease), true)
        return { ok: true }
      },
      ...(refresh ? { refreshCodexAccessToken: refresh } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
      streamCodexKernel:
        hop ||
        (async ({ onEvent }) => {
          await onEvent(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`)
          return { ok: true, status: 200, body: response, usage: response.usage, terminalState: 'verified' }
        }),
    },
  }
  return { args, res, chunks, acquired }
}

test('Codex speed settings apply to the outgoing model and the native streaming client only', async (t) => {
  openDatabase({ dbPath: ':memory:' })
  loadGptModelPolicy({ force: true })
  t.after(() => {
    closeDatabase()
    loadGptModelPolicy({ force: true })
  })
  syncGptIdsIntoPolicy([
    { id: 'gpt-6.2-astra', catalog: { service_tiers: [{ id: 'priority' }] } },
    { id: 'gpt-6.2-sol', catalog: { service_tiers: [] } },
  ])
  for (const [enabled, model, protocol, stream, tier, early] of [
    [true, 'gpt-6.2-astra', 'openai.responses', true, 'priority', true],
    [true, 'gpt-6.2-astra', 'openai.responses', false, 'priority', false],
    [true, 'gpt-6.2-astra', 'openai.chat', true, 'priority', false],
    [true, 'gpt-6.2-sol', 'openai.responses', true, 'flex', true],
    [false, 'gpt-6.2-astra', 'openai.responses', true, 'flex', false],
  ]) {
    let sent
    const fx = fixture(t, {
      protocol,
      body: {
        model,
        stream,
        service_tier: 'flex',
        reasoning: { effort: 'high' },
        ...(protocol === 'openai.chat' && { messages: [{ role: 'user', content: 'hi' }] }),
      },
      hop: async (args) => {
        sent = args
        return { ok: true, status: 200, body: response, usage: response.usage, terminalState: 'verified' }
      },
    })
    fx.args.routing.codex = { force_fast_mode: enabled, preflight_metadata_passthrough: enabled }
    await handleCodexProtocol(fx.args)
    assert.equal(sent.envelope.body.service_tier, tier)
    assert.equal(sent.envelope.body.model, model)
    if (protocol === 'openai.responses') assert.equal(sent.envelope.body.reasoning.effort, 'high')
    assert.equal(sent.envelope.headers['x-codex-routing-hint'], `model=${model};tier=${tier}`)
    assert.equal(sent.preflightMetadataPassthrough, early)
    assert.equal(fx.args.logBag.usage.service_tier, tier)
    assert.equal(fx.args.inbound.service_tier, 'flex')
  }
})

for (const [name, toggle, previous, protocol = 'openai.responses'] of [
  ['default without routing', undefined, null],
  ['explicitly disabled', false, null],
  ['enabled without previous response', true, null],
  ['body previous response', true, 'body'],
  ['inboundSession previous response only', true, 'inboundSession'],
  ['non-boolean toggle', 'true', null],
  ['Chat compatibility', true, null, 'openai.chat'],
  ['Completions compatibility', true, null, 'openai.completions'],
]) {
  test(`Codex SessionGate: ${name}`, async (t) => {
    const fx = fixture(t, {
      protocol,
      headers: { 'x-session-id': 'gate-session' },
      body: {
        ...(protocol === 'openai.chat' && { messages: [{ role: 'user', content: 'hi' }] }),
        ...(protocol === 'openai.completions' && { prompt: 'hi' }),
        ...(previous === 'inboundSession' && { previous_response_id: 'resp_previous' }),
      },
    })
    if (toggle === undefined) delete fx.args.routing
    else fx.args.routing = { codex: { skip_session_gate: toggle } }
    if (previous === 'body') fx.args.body = { previous_response_id: 'resp_previous' }
    await handleCodexProtocol(fx.args)
    assert.equal(fx.res.statusCode, 200)
    assert.equal(fx.acquired.length, 1)
    const params = fx.acquired[0]
    const shouldSkip = toggle === true && !previous
    assert.equal(Object.hasOwn(params, 'skipSessionGate'), shouldSkip)
    assert.equal(params.skipSessionGate, shouldSkip ? true : undefined)
    assert.equal(params.sessionId, 'gate-session')
  })
}

for (const [name, body, headers, streamed] of [
  ['omitted stream', {}, {}, false],
  ['explicit false', { stream: false }, {}, false],
  ['explicit true', { stream: true }, {}, true],
  ['Accept SSE', {}, { accept: 'text/event-stream' }, true],
  ['Accept JSON and SSE', {}, { accept: 'application/json, text/event-stream' }, false],
  ['false overrides Accept', { stream: false }, { accept: 'text/event-stream' }, false],
]) {
  test(`Codex Responses respects ${name}`, async (t) => {
    const fx = fixture(t, { body, headers })
    await handleCodexProtocol(fx.args)
    assert.equal(fx.res.statusCode, 200)
    if (streamed) {
      assert.equal(fx.res.body, null)
      assert.match(fx.chunks.join(''), /event: response.completed/)
    } else {
      assert.deepEqual(fx.chunks, [])
      assert.equal(fx.res.body.object, 'response')
      assert.equal(fx.res.body.output[0].content[0].text, 'hello')
      assert.equal(fx.res.body.usage.total_tokens, 12)
    }
  })
}

for (const stream of [true, false]) {
  test(`Codex 6.2 preserves a large tool catalog and the incomplete terminal (stream=${stream})`, async (t) => {
    const members = Array.from({ length: 150 }, (_, index) => ({
      type: 'function',
      name: `lookup_${index}`,
      description: `Tool description ${'long '.repeat(240)}`,
      parameters: { type: 'object', properties: { max_output_tokens: { type: 'integer' } } },
    }))
    const tools = [
      { type: 'namespace', name: 'catalog', tools: members },
      { type: 'tool_search', execution: 'client' },
    ]
    const toolChoice = { type: 'function', namespace: 'catalog', name: members.at(-1).name }
    const terminal = {
      ...response,
      model: 'gpt-6.2-sol',
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [],
      usage: { input_tokens: 20000, output_tokens: 0 },
    }
    const event = { type: 'response.incomplete', response: terminal }
    let attempts = 0
    const fx = fixture(t, {
      body: { model: terminal.model, stream, tools, tool_choice: toolChoice, max_completion_tokens: 10 },
      hop: async ({ envelope, onEvent }) => {
        attempts++
        assert.deepEqual(envelope.body.tools, tools)
        assert.deepEqual(envelope.body.tool_choice, toolChoice)
        assert.equal(Object.hasOwn(envelope.body, 'max_completion_tokens'), false)
        await onEvent(`data: ${JSON.stringify(event)}`)
        await onEvent('')
        return { ok: true, status: 200, body: terminal, terminalState: 'incomplete' }
      },
    })
    await handleCodexProtocol(fx.args)
    assert.equal(attempts, 1)
    assert.equal(fx.res.statusCode, 200)
    assert.equal(fx.args.logBag.final_state, 'incomplete')
    assert.equal(fx.args.logBag.stop_reason, 'max_output_tokens')
    assert.equal(fx.args.logBag.input_tokens, 20000)
    if (stream) assert.equal(fx.chunks.join(''), `event: response.incomplete\ndata: ${JSON.stringify(event)}\n\n`)
    else assert.deepEqual(fx.res.body, terminal)
  })
}

test('non-stream Codex Chat returns Chat content, tool calls and usage', async (t) => {
  const result = {
    ...response,
    output: [
      ...response.output,
      {
        type: 'function_call',
        call_id: 'call_test',
        name: 'lookup',
        arguments: '{"q":"hello"}',
      },
    ],
  }
  const fx = fixture(t, {
    protocol: 'openai.chat',
    body: { messages: [{ role: 'user', content: 'hi' }] },
    hop: async ({ onEvent, envelope }) => {
      assert.equal(envelope.stream, true)
      await onEvent(`data: ${JSON.stringify({ type: 'response.completed', response: result })}\n\n`)
      return { ok: true, status: 200, usage: result.usage, body: result }
    },
  })
  await handleCodexProtocol(fx.args)
  assert.deepEqual(fx.chunks, [])
  assert.equal(fx.res.body.object, 'chat.completion')
  const choice = fx.res.body.choices[0]
  assert.equal(choice.message.content, 'hello')
  assert.deepEqual(choice.message.tool_calls, [
    {
      id: 'call_test',
      type: 'function',
      function: { name: 'lookup', arguments: '{"q":"hello"}' },
    },
  ])
  assert.equal(choice.finish_reason, 'tool_calls')
  assert.equal(fx.res.body.usage.total_tokens, 12)
})

for (const [code, status, committed, expectedHops] of [
  ['no_capacity', 503, false, 2],
  ['no_capacity', 503, true, 1],
  ['body_too_large', 413, false, 1],
  ['invalid_request', 400, false, 1],
]) {
  test(`Codex failover: ${status} ${code}, committed=${committed}`, async (t) => {
    const seen = []
    const fx = fixture(t, {
      hop: async ({ exec }) => {
        seen.push(exec.vmId)
        return seen.length === 1
          ? {
              ok: false,
              status,
              committed,
              body: { error: { type: 'api_error', code, message: code === 'no_capacity' ? 'credential busy' : code } },
            }
          : { ok: true, status: 200, body: response, usage: response.usage }
      },
    })
    await handleCodexProtocol(fx.args)
    assert.equal(seen.length, expectedHops)
    assert.equal(fx.args.logBag.attempt_count, expectedHops)
    if (expectedHops === 2) {
      assert.notEqual(seen[0], seen[1])
      assert.equal(fx.res.statusCode, 200)
    } else {
      assert.equal(fx.res.statusCode, status === 503 ? 429 : status)
      if (status === 503) assert.equal(fx.res.body.error.message, '负载过高稍后重试')
    }
  })
}

// Drive a real client disconnect through the handler; only the scheduler and kernel are simulated.
function leaseHandoff(t, { beforeSwitch, onSwitch = ({ grant }) => grant() } = {}) {
  const hops = []
  const releases = []
  const live = new Set(['codex-lease-1', 'unrelated'])
  const fx = fixture(t, {
    hop: async ({ exec }) => {
      hops.push(exec.vmId)
      if (hops.length > 1) return { ok: true, status: 200, body: response }
      beforeSwitch?.(abort)
      return { ok: false, status: 503, body: { error: { code: 'no_capacity', message: 'credential busy' } } }
    },
  })
  fx.args.req = Object.assign(new EventEmitter(), fx.args.req)
  const abort = () => fx.args.req.emit('aborted')
  const rt = fx.args.schedulerRuntime
  const switchNode = t.mock.method(rt, 'switchNode', async ({ release_lease_id, next_attempt }) => {
    const consume = () => assert.ok(live.delete(release_lease_id))
    const grant = async () => {
      consume()
      const next = await rt.acquireNode(next_attempt)
      live.add(next.lease_id)
      return next
    }
    return onSwitch({ abort, consume, grant })
  })
  rt.releaseLease = async (id, { outcome }) => {
    const released = live.delete(id)
    releases.push([id, outcome, released])
    return { ok: true, released }
  }
  return { ...fx, run: () => handleCodexProtocol(fx.args), hops, releases, live, switchNode }
}

test('lease handoff: cancellation before switch skips the RPC and releases the original lease', async (t) => {
  const fx = leaseHandoff(t, { beforeSwitch: (abort) => abort() })
  await fx.run()
  assert.equal(fx.switchNode.mock.callCount(), 0)
  assert.deepEqual(fx.hops, ['gpt-a'])
  assert.deepEqual(fx.releases, [['codex-lease-1', 'aborted', true]])
  assert.equal(fx.args.logBag.final_state, 'cancelled')
})

for (const consumed of [false, true]) {
  test(`lease handoff: cancellation during switch, old lease consumed=${consumed}`, async (t) => {
    const fx = leaseHandoff(t, {
      onSwitch({ abort, consume }) {
        if (consumed) consume()
        abort()
        throw new DOMException('client disconnected', 'AbortError')
      },
    })
    await fx.run()
    assert.deepEqual(fx.hops, ['gpt-a'])
    assert.deepEqual(fx.releases, [['codex-lease-1', 'aborted', !consumed]])
    assert.deepEqual([...fx.live], ['unrelated'])
    assert.equal(fx.args.logBag.final_state, 'cancelled')
  })
}

test('lease handoff: cancellation as switch acknowledges releases the replacement without dispatch', async (t) => {
  const fx = leaseHandoff(t, {
    async onSwitch({ abort, grant }) {
      const next = await grant()
      abort()
      return next
    },
  })
  await fx.run()
  assert.deepEqual(fx.hops, ['gpt-a'])
  assert.deepEqual(fx.releases, [['codex-lease-2', 'aborted', true]])
  assert.deepEqual([...fx.live], ['unrelated'])
  assert.equal(fx.args.logBag.final_state, 'cancelled')
})

test('lease handoff: successful switch uses the replacement and releases it after the hop', async (t) => {
  const fx = leaseHandoff(t, { onSwitch: ({ grant }) => grant() })
  await fx.run()
  assert.deepEqual(fx.hops, ['gpt-a', 'gpt-b'])
  assert.deepEqual(fx.releases, [['codex-lease-2', 'ok', true]])
  assert.equal(fx.res.statusCode, 200)
})

test('lease handoff: ordinary switch rejection after consumption keeps the original failure', async (t) => {
  const fx = leaseHandoff(t, {
    onSwitch({ consume }) {
      consume()
      throw new SchedulerApiError({ status: 503, code: 'pool_exhausted', message: 'no replacement' })
    },
  })
  await fx.run()
  assert.deepEqual(fx.hops, ['gpt-a'])
  assert.deepEqual(fx.releases, [])
  assert.deepEqual([...fx.live], ['unrelated'])
  assert.equal(fx.res.body.error.code, 'no_capacity')
})

test('busy failover respects the attempt budget and preserves the last error', async (t) => {
  let hops = 0
  const fx = fixture(t, {
    hop: async () => {
      hops++
      return { ok: false, status: 503, body: { error: { code: 'no_capacity', message: 'credential busy' } } }
    },
  })
  fx.args.routing = { failover: { max_total_attempts: 1 } }
  await handleCodexProtocol(fx.args)
  assert.equal(hops, 1)
  assert.equal(fx.res.statusCode, 429)
  assert.equal(fx.res.body.error.code, 'no_capacity')
  assert.equal(fx.res.body.error.message, '负载过高稍后重试')
  assert.equal(fx.args.logBag.error_code, 'no_capacity')
})

for (const [name, cfg, routing, expected] of [
  ['defaults', null, {}, [600_000, 180_000]],
  [
    'configured limits',
    { limits: { upstream_timeout_ms: 45_000, stream_idle_timeout_ms: 70_000 } },
    {},
    [45_000, 70_000],
  ],
  [
    'panel idle override',
    { limits: { upstream_timeout_ms: 45_000, stream_idle_timeout_ms: 70_000 } },
    { failover: { stream_idle_timeout_ms: 90_000 } },
    [45_000, 90_000],
  ],
]) {
  test(`Codex passes ${name} to every kernel hop`, async (t) => {
    let calls = 0
    const fx = fixture(t, {
      hop: async ({ timeoutMs, idleTimeoutMs, routing: forwarded }) => {
        calls++
        assert.deepEqual([timeoutMs, idleTimeoutMs], expected)
        assert.equal(forwarded, routing)
        if (calls === 1)
          return { ok: false, status: 0, transportError: true, body: { error: { code: 'worker_timeout' } } }
        return { ok: true, status: 200, body: response, usage: response.usage }
      },
    })
    fx.args.cfg = cfg
    fx.args.routing = routing
    await handleCodexProtocol(fx.args)
    assert.equal(calls, 2)
    assert.equal(fx.res.statusCode, 200)
  })
}

test('upstream_sent=unknown halts both same-account retry and cross-slot failover', async (t) => {
  let hops = 0
  const fx = fixture(t, {
    body: { stream: false },
    hop: async () => {
      hops++
      return {
        ok: false,
        status: 502,
        committed: false,
        transportError: true,
        upstreamSent: 'unknown',
        hopRequestId: 'kreq-unknown-1',
        turnTiming: { transport: 'http', setup_ms: 3 },
        body: { error: { type: 'api_error', code: 'upstream_transport', message: 'broken pipe' } },
      }
    },
  })
  await handleCodexProtocol(fx.args)
  assert.equal(hops, 1)
  assert.equal(fx.args.logBag.attempt_count, 1)
  assert.equal(fx.res.statusCode, 502)
  assert.equal(fx.args.logBag.hop_meta?.codex_vm_timing?.attempts?.length, 1)
  assert.equal(fx.args.logBag.hop_meta.codex_vm_timing.attempts[0].upstream_sent, 'unknown')
})

for (const [scenario, status, errorCode, abort] of [
  ['client disconnect', 499, 'upstream_closed', true],
  ['kernel-reported client cancellation', 499, 'client_cancelled', false],
  ['upstream failure', 502, 'upstream_stream_error', false],
]) {
  test(`Codex committed stream releases its lease: ${scenario}`, async (t) => {
    const fx = fixture(t, {
      body: { stream: true },
      hop: async ({ onEvent }) => {
        await onEvent(
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n',
        )
        if (abort) fx.args.req.emit('aborted')
        return { ok: false, committed: true, status, body: { error: { code: errorCode } } }
      },
    })
    fx.args.req = Object.assign(new EventEmitter(), fx.args.req)
    const release = t.mock.method(fx.args.schedulerRuntime, 'releaseLease')
    const switchNode = t.mock.method(fx.args.schedulerRuntime, 'switchNode')
    await handleCodexProtocol(fx.args)
    assert.equal(fx.args.logBag.attempt_count, 1)
    assert.equal(switchNode.mock.callCount(), 0)
    assert.equal(release.mock.callCount(), 1)
    const [lease, payload] = release.mock.calls[0].arguments
    assert.equal(lease, 'codex-lease-1')
    if (status === 499) {
      assert.deepEqual(payload, { outcome: 'aborted' })
    } else {
      assert.equal(payload.outcome, 'error')
      assert.equal(payload.http_status, 502)
      assert.equal(payload.error_class, 'unknown')
      assert.equal(payload.error_signature, errorCode)
    }
  })
}

test('handleCodexProtocol forwards ws_replay, workerStatus, onInterruptReady, and records codex_vm_timing attempts', async (t) => {
  let captured = null
  const readyPayloads = []
  const fx = fixture(t, {
    body: { stream: true },
    hop: async (args) => {
      captured = args
      args.onInterruptReady?.({
        requestId: 'kreq-ws-1',
        interruptMode: 'websocket',
        interrupt: async () => ({ ok: true, accepted: true, status: 204 }),
      })
      await args.onEvent(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`)
      return {
        ok: true,
        status: 200,
        body: response,
        usage: response.usage,
        terminalState: 'verified',
        hopRequestId: 'kreq-ws-1',
        upstreamSent: '1',
        turnTiming: { transport: 'websocket', setup_ms: 2, first_byte_ms: 9, first_text_ms: 12 },
        udsPacked: { used: true, delta: true, retriedFull: false },
        nodeTiming: {
          firstGeneratedEventType: 'response.completed',
          firstReleaseType: 'response.completed',
          clientFirstWriteSourceType: 'response.completed',
        },
      }
    },
  })
  fx.args.ops.ensureCodexKernel = async () => ({ ok: true, health: { ok: true, uds_packed_v1: true } })
  fx.args.req._responsesWsReplay = { previous_response_id: 'resp_prev_9' }
  fx.args.req._onCodexInterruptReady = (info) => readyPayloads.push(info)

  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 200)
  assert.deepEqual(captured?.exec?.workerStatus, { ok: true, uds_packed_v1: true })
  assert.deepEqual(captured?.envelope?.options?.ws_replay, { previous_response_id: 'resp_prev_9' })
  assert.equal(readyPayloads.length, 1)
  assert.equal(readyPayloads[0].interruptMode, 'websocket')
  const attempt = fx.args.logBag.hop_meta?.codex_vm_timing?.attempts?.[0]
  assert.equal(attempt?.kernel_request_id, 'kreq-ws-1')
  assert.equal(attempt?.upstream?.first_text_ms, 12)
  assert.deepEqual(attempt?.uds_packed, { used: true, delta: true, retriedFull: false })
  assert.equal(attempt?.node?.first_generated_event_type, 'response.completed')
})

const expired401 = {
  ok: false,
  status: 401,
  committed: false,
  body: {
    error: {
      code: 'invalid_api_key',
      message: 'Provided authentication token is expired. Please try signing in again.',
    },
  },
}

const revoked401 = {
  ok: false,
  status: 401,
  committed: false,
  body: { error: { code: 'invalid_api_key', message: 'invalidated oauth token' } },
}

test('Codex 401 token-expired rotates the access token and retries the same hop', async (t) => {
  let hops = 0
  const refreshCalls = []
  const fx = fixture(t, {
    hop: async ({ onEvent }) => {
      hops += 1
      if (hops === 1) return expired401
      await onEvent(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`)
      return { ok: true, status: 200, body: response, usage: response.usage, terminalState: 'verified' }
    },
    refresh: async (args) => {
      refreshCalls.push(args)
      return {
        ok: true,
        access_token: 'at-rotated-2',
        refresh_token: 'rt-kept',
        expires_at: Date.now() + 240 * 3600_000,
      }
    },
  })
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 200)
  assert.equal(hops, 2)
  assert.equal(fx.args.logBag.codex_access_rotated, true)
  assert.equal(fx.args.logBag.attempt_count, 2)
  assert.equal(refreshCalls.length, 1)
  assert.equal(refreshCalls[0].refreshToken, 'test-only')
  const cred = JSON.parse(
    fs.readFileSync(path.join(fx.args.projectRoot, 'vms', 'gpt-a', 'codex-credentials.json'), 'utf8'),
  )
  assert.equal(cred.accounts[0].access_token, 'at-rotated-2')
})

test('Codex 401 revoked does not rotate or retry', async (t) => {
  let hops = 0
  let refreshCalls = 0
  const fx = fixture(t, {
    hop: async () => {
      hops += 1
      return revoked401
    },
    refresh: async () => {
      refreshCalls += 1
      return { ok: true, access_token: 'should-not-happen' }
    },
  })
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 401)
  // 两跳是既有跨槽 failover（revoked 号被排除后换 gpt-b 再试）——不是自愈轮换
  assert.equal(hops, 2)
  assert.equal(fx.args.logBag.codex_access_rotated, undefined)
  // 两个槽都没碰 token 端点
  assert.equal(refreshCalls, 0)
})

test('Codex 401 invalid_grant rotation race refreshes and retries without parking', async (t) => {
  let hops = 0
  let refreshes = 0
  const fx = fixture(t, {
    hop: async ({ onEvent }) => {
      hops++
      if (hops === 1) return { ok: false, status: 401, body: { error: { code: 'invalid_grant' } } }
      await onEvent(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`)
      return { ok: true, status: 200, body: response, usage: response.usage, terminalState: 'verified' }
    },
    refresh: async () => {
      refreshes++
      return { ok: true, access_token: 'at-race', refresh_token: 'rt-race' }
    },
  })
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 200)
  assert.equal(hops, 2)
  assert.equal(refreshes, 1)
  assert.equal(fx.args.logBag.codex_access_rotated, true)
  assert.equal(fx.args.logBag.vm_id, 'gpt-a')
  const vm = JSON.parse(fs.readFileSync(path.join(fx.args.projectRoot, 'vms', 'gpt-a.json'), 'utf8'))
  assert.equal(vm.schedulable, true)
  assert.equal(vm.unschedulable, undefined)
})

test('Codex 401 token-expired passes through when the rotation fails', async (t) => {
  let hops = 0
  const fx = fixture(t, {
    hop: async () => {
      hops += 1
      return expired401
    },
    refresh: async () => ({ ok: false, error: 'refresh_failed' }),
  })
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 401)
  // 第一槽自愈失败后 401 属可 failover：换号再试一轮=既有行为，共两跳两槽
  assert.equal(hops, 2)
  assert.equal(fx.args.logBag.codex_access_rotated, undefined)
})

test('Codex token-expired rotates once per slot and stops after failover', async (t) => {
  let hops = 0
  let refreshCalls = 0
  const fx = fixture(t, {
    hop: async () => {
      hops += 1
      return expired401
    },
    refresh: async () => {
      refreshCalls += 1
      return { ok: true, access_token: `at-rotated-${refreshCalls}`, refresh_token: 'rt-kept' }
    },
  })
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 401)
  // gpt-a 自愈重试一次后仍 401 → 换 gpt-b 又自愈一次（两槽各一轮=上限）→ 终止透传
  assert.equal(hops, 4)
  assert.equal(refreshCalls, 2)
})

// ops = {} 是生产形态（deps.codexOps 从未被设置）：自愈必须靠内置的 refreshCodexAccessToken，
// 不能依赖测试注入的 refresh。这里只注入 fetchImpl，走真实的令牌刷新与落盘逻辑，不碰网络。
function tokenEndpointFetch(calls, answer) {
  return async (url, init) => {
    calls.push({ url: String(url), body: String(init?.body || '') })
    return {
      status: answer.status,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(answer.json),
      json: async () => answer.json,
    }
  }
}

test('Codex 401 token-expired self-heals with the built-in refresh when ops carries none (production shape)', async (t) => {
  let hops = 0
  const endpointCalls = []
  const fx = fixture(t, {
    hop: async ({ onEvent }) => {
      hops += 1
      if (hops === 1) return expired401
      await onEvent(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`)
      return { ok: true, status: 200, body: response, usage: response.usage, terminalState: 'verified' }
    },
    fetchImpl: tokenEndpointFetch(endpointCalls, {
      status: 200,
      json: { access_token: 'at-built-in', refresh_token: 'rt-built-in', expires_in: 3600 },
    }),
  })
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 200)
  assert.equal(hops, 2)
  assert.equal(fx.args.logBag.codex_access_rotated, true)
  assert.equal(endpointCalls.length, 1)
  assert.match(endpointCalls[0].body, /grant_type=refresh_token/)
  assert.match(endpointCalls[0].body, /refresh_token=test-only/)
  const cred = JSON.parse(
    fs.readFileSync(path.join(fx.args.projectRoot, 'vms', 'gpt-a', 'codex-credentials.json'), 'utf8'),
  )
  assert.equal(cred.accounts[0].access_token, 'at-built-in')
})

test('Codex 401 token-expired with a revoked refresh token parks the slot and asks the token endpoint once per slot', async (t) => {
  const endpointCalls = []
  const fx = fixture(t, {
    hop: async () => expired401,
    fetchImpl: tokenEndpointFetch(endpointCalls, { status: 401, json: { error: 'token_revoked' } }),
  })
  await handleCodexProtocol(fx.args)
  // 请求以 401 结束（两个槽的 token 都过期且 RT 已吊销），没有死循环。
  assert.equal(fx.res.statusCode, 401)
  // 吊销只需发现一次：每个槽各问一次令牌端点，随后被标记为 oauth_revoked 不可调度。
  assert.equal(endpointCalls.length, 2)
  for (const id of ['gpt-a', 'gpt-b']) {
    const parked = JSON.parse(fs.readFileSync(path.join(fx.args.projectRoot, 'vms', `${id}.json`), 'utf8'))
    assert.equal(parked.unschedulable?.reason, 'oauth_revoked', `${id} must be parked`)
  }
})

for (const closeMode of ['terminal_hangup', 'post_end_close_before_finish']) {
  test(`Codex /v1/responses stream bills api_keys and persists one 200 verified usage_logs row (${closeMode}, #2370)`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-close-log-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    fs.mkdirSync(path.join(root, 'vms', 'gpt-a'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'vms', 'gpt-a.json'),
      JSON.stringify({
        id: 'gpt-a',
        platform: 'openai',
        family: 'codex',
        schedulable: true,
        status: 'running',
        has_token: true,
      }),
    )
    fs.writeFileSync(
      path.join(root, 'vms', 'gpt-a', 'codex-credentials.json'),
      JSON.stringify({
        accounts: [{ id: 'gpt-a', access_token: 'test-only', refresh_token: 'test-only', chatgpt_account_id: 'gpt-a' }],
      }),
    )
    const routingFile = path.join(root, 'routing.json')
    fs.writeFileSync(routingFile, JSON.stringify({}))

    const store = new RequestLogStore({ dataDir: root, mode: 'normal' })
    t.after(() => store.close())
    let abortCalls = 0
    const origAbort = store.abort.bind(store)
    store.abort = (ctx) => {
      abortCalls++
      return origAbort(ctx)
    }

    const billed = []
    const codexResponse = {
      id: 'resp_codex_close',
      object: 'response',
      model: 'gpt-5.5',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }],
      usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 },
    }
    const inbound = { model: 'gpt-5.5', input: 'hi', stream: true }
    const handler = createHandleProtocol({
      json: (res, status, payload) => {
        if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      },
      writeSSEHeaders: (res) =>
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }),
      readBody: async () => inbound,
      requireAuth: () => true,
      cfg: {
        rewrite: { enabled: false },
        intercept: { rules: [] },
        distill: { enabled: false },
        limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 5000 },
        paths: { data: root, project: root },
      },
      requestLog: store,
      stickyRouter: {},
      accountQuota: {},
      apiKeyStore: {
        acquire: () => ({ ok: true }),
        release() {},
        recordUsage: (key, cost, usage) => billed.push({ id: key.id, cost, usage }),
      },
      schedulerRuntime: {
        async acquireNode() {
          return {
            lease_id: 'codex-close-lease-1',
            lease_ttl_ms: 30_000,
            resolved_pool_id: '__default_codex__',
            selected_node: { node_type: 'codex_vm', node_id: 'gpt-a', node_key: 'codex_vm:gpt-a' },
          }
        },
        async commitLease() {},
        async releaseLease() {},
      },
      refusalGuards: { get: () => undefined, remember() {} },
      settings: { get: (_key, fallback) => fallback },
      stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
      routingConfigPath: routingFile,
      routingConfig: { failover: {} },
      groupsRepo: { rateMultiplier: () => 1 },
      codexOps: {
        writeCodexKernelConfig() {},
        ensureCodexKernel: async () => ({ ok: true }),
        streamCodexKernel: async ({ onEvent }) => {
          await onEvent(`data: ${JSON.stringify({ type: 'response.completed', response: codexResponse })}\n\n`)
          if (closeMode === 'terminal_hangup') {
            await new Promise((r) => setTimeout(r, 120))
          }
          return {
            ok: true,
            status: 200,
            body: codexResponse,
            usage: codexResponse.usage,
            terminalState: 'verified',
          }
        },
      },
    })

    const thrown = []
    let handlerDone = null
    const handlerFinished = new Promise((resolve) => {
      handlerDone = resolve
    })
    const server = http.createServer(async (req, res) => {
      req.apiKeyKind = 'managed'
      req.apiKeyRecord = { id: 'key-codex-1', group_id: 1, group_type: 'all' }
      let holdClose = null
      if (closeMode === 'post_end_close_before_finish') {
        res.end = () => {
          Object.defineProperty(res, 'writableEnded', { value: true, configurable: true })
          Object.defineProperty(res, 'writableFinished', { value: false, configurable: true })
          holdClose = () => {
            res.socket?.destroy()
          }
          return res
        }
      }
      try {
        await handler.handleProtocol(req, res, 'openai.responses', '/v1/responses')
      } catch (error) {
        thrown.push(String(error?.message || error))
      } finally {
        if (holdClose) holdClose()
        handlerDone()
      }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => {
      server.closeAllConnections?.()
      return new Promise((resolve) => server.close(resolve))
    })

    await new Promise((resolve) => {
      let seen = ''
      const creq = http.request(
        {
          host: '127.0.0.1',
          port: server.address().port,
          agent: false,
          method: 'POST',
          path: '/v1/responses',
          headers: { 'content-type': 'application/json', connection: 'close' },
        },
        (cres) => {
          cres.on('data', (chunk) => {
            seen += chunk
            if (closeMode === 'terminal_hangup' && seen.includes('response.completed')) {
              creq.destroy()
              resolve()
            }
          })
          cres.on('end', resolve)
          cres.on('close', resolve)
          cres.on('error', () => resolve())
        },
      )
      creq.on('error', () => resolve())
      creq.end(JSON.stringify(inbound))
    })
    await handlerFinished
    await new Promise((resolve) => setTimeout(resolve, 100))

    assert.deepEqual(thrown, [])
    assert.equal(billed.length, 1, 'managed key must be billed exactly once')
    assert.equal(billed[0].id, 'key-codex-1')
    if (closeMode === 'post_end_close_before_finish') {
      assert.equal(abortCalls, 0, 'bindLifecycle abort must not wipe live state before close fallback persists')
    }
    const rows = store.db
      .prepare(
        'SELECT status, final_state, input_tokens, output_tokens, api_key_id FROM usage_logs ORDER BY created_at',
      )
      .all()
    assert.deepEqual(
      rows.map((r) => ({ ...r })),
      [{ status: 200, final_state: 'verified', input_tokens: 120, output_tokens: 30, api_key_id: 'key-codex-1' }],
    )
  })
}

test('Responses history: disabled by default; opt-in filters only gateway-marked opaque state', async (t) => {
  const { codexViewOfResponsesHistory, geminiResponsesReasoningId } = await import(
    '../../src/lib/protocol/responses-replay.mjs'
  )
  const flag = 'KIN_GEMINI_MARKED_REASONING_REPLAY'
  const prior = process.env[flag]
  t.after(() => {
    if (prior === undefined) delete process.env[flag]
    else process.env[flag] = prior
  })
  delete process.env[flag]
  const suffix = 'a'.repeat(24)
  const marked = {
    type: 'reasoning',
    id: 'rs_gemini_' + suffix,
    status: 'completed',
    summary: [],
    encrypted_content: 'fixture',
  }
  const pure = {
    input: [
      { role: 'user', content: 'hi' },
      { type: 'agent_message', content: 'agent report' },
      { role: 'user', content: 'continue' },
      { ...marked, id: 'rs_' + suffix },
      { ...marked, id: 'rs_unknown_format' },
      { type: 'function_call_output', call_id: 'c', output: 'fixture' },
    ],
  }
  const uncertain = [
    { ...marked, summary: [{ type: 'summary_text', text: 'keep' }] },
    { ...marked, content: ['keep'] },
    { ...marked, future_field: 'keep' },
  ]
  const mixed = { input: [...pure.input, marked, ...uncertain] }
  const bytes = JSON.stringify(pure)
  assert.equal(geminiResponsesReasoningId(suffix), 'rs_' + suffix)
  assert.equal(codexViewOfResponsesHistory(mixed), mixed)
  process.env[flag] = '1'
  assert.equal(geminiResponsesReasoningId(suffix), marked.id)
  assert.equal(codexViewOfResponsesHistory(pure), pure)
  assert.equal(JSON.stringify(codexViewOfResponsesHistory(pure)), bytes)
  const fx = fixture(t, {
    body: { input: mixed.input },
    hop: async ({ body }) => {
      assert.deepEqual(body.input, [...pure.input, ...uncertain])
      return { ok: true, status: 200, body: response }
    },
  })
  await handleCodexProtocol(fx.args)
  assert.equal(fx.res.statusCode, 200)
  assert.equal(mixed.input[pure.input.length], marked)
})

test('Codex forwards full foreign messages and mislabeled plaintext agent tasks in one hop without changing the source history', async (t) => {
  const id = 'item_a856c42142ce32ff6ca91e91'
  const content = [{ type: 'output_text', text: 'history' }]
  const opaque = { type: 'encrypted_content', encrypted_content: 'gAAAAsyntheticOpaque' }
  const parts = [
    { type: 'encrypted_content', encrypted_content: 'Return OK' },
    opaque,
    { type: 'encrypted_content', encrypted_content: '请保留这条子任务。' },
    { type: 'encrypted_content', encrypted_content: 'Read /tmp/SEAGLASS_fixture' },
    { type: 'encrypted_content', encrypted_content: 'Inspect src/lib/replay' },
  ]
  const input = [
    { type: 'message', id, role: 'assistant', phase: 'commentary', status: 'completed', content },
    { type: 'agent_message', id: 'amsg_fixture', author: 'parent', recipient: 'child', content: parts },
    { type: 'function_call', id: 'item_tool', call_id: 'call_a', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_a', output: 'ok' },
  ]
  const source = structuredClone(input)
  const sent = []
  const fx = fixture(t, {
    body: { input },
    hop: async ({ body }) => {
      sent.push(body.input)
      return { ok: true, status: 200, body: response }
    },
  })
  await handleCodexProtocol(fx.args)
  const { id: _foreignId, ...message } = input[0]
  assert.deepEqual(sent, [
    [
      message,
      {
        ...input[1],
        content: [
          { type: 'input_text', text: 'Return OK' },
          opaque,
          { type: 'input_text', text: '请保留这条子任务。' },
          { type: 'input_text', text: 'Read /tmp/SEAGLASS_fixture' },
          { type: 'input_text', text: 'Inspect src/lib/replay' },
        ],
      },
      ...input.slice(2),
    ],
  ])
  assert.deepEqual(input, source)
  assert.deepEqual(fx.args.logBag.hop_meta.responses_replay_repair, { message_ids_omitted: 1, agent_parts_retyped: 4 })
})

test('foreign ID repair respects references and skips incomplete messages; opaque agent parts stay opaque', async () => {
  const { repairCodexReplay } = await import('../../src/lib/protocol/responses-replay.mjs')
  const message = (id, fields = {}) => ({ type: 'message', id, role: 'assistant', content: 'text', ...fields })
  const untouched = [
    message('item_ref'),
    { type: 'item_reference', id: 'item_ref' },
    message('item_bare'),
    { id: 'item_bare' },
    message('item_pointer'),
    { type: 'future_item', nested: [{ item_id: 'item_pointer' }] },
    message('item_duplicate'),
    message('item_duplicate'),
    message('msg_native'),
    message('item_pending', { status: 'in_progress' }),
    message('item_empty', { content: [] }),
    message('item_unknown', { encrypted_content: 'opaque' }),
    { type: 'reasoning', id: 'item_r', encrypted_content: 'Return OK' },
    {
      type: 'agent_message',
      content: [
        ...[
          'gAAAAopaque',
          'YWJjZA==',
          'YWJj\r\nZA==',
          'eyJ.test.sig',
          'enc_prefixed token',
          'YWJj ZA==',
          'bG9y ZW0g aXBz',
          '/tmp/SEAGLASS_fixture',
          'Read YWJjZA== /tmp/test',
          'aGVs bG8vYQ',
          'opaque-token',
          '',
        ].map((encrypted_content) => ({ type: 'encrypted_content', encrypted_content })),
        { type: 'encrypted_content', encrypted_content: 'Return OK', text: 'conflict' },
      ],
    },
  ]
  assert.equal(repairCodexReplay({ input: untouched }), null)
  assert.equal(repairCodexReplay({ input: [message('item_outer')], metadata: { pointer: 'item_outer' } }), null)
  const fixed = repairCodexReplay({ input: [...untouched, message('item_free')] })
  assert.deepEqual(fixed.body.input.slice(0, -1), untouched)
  assert.equal(Object.hasOwn(fixed.body.input.at(-1), 'id'), false)
  assert.equal(repairCodexReplay(fixed.body), null)
})

test('rejected replay diagnostics identify the structure without exposing caller strings', async () => {
  const { rejectedAgentReplayShape } = await import('../../src/lib/protocol/responses-replay.mjs')
  const agentId = 'amsg_private'
  const agentError = {
    code: 'invalid_encrypted_content',
    message: 'The encrypted content for item amsg_private could not be verified.',
  }
  const agent = {
    type: 'agent_message',
    id: agentId,
    content: [
      { type: 'encrypted_content', encrypted_content: 'gAAAAprivate' },
      { type: 'encrypted_content', encrypted_content: 'secret_fixture_token' },
    ],
  }
  assert.deepEqual(rejectedAgentReplayShape({ input: [agent] }, agentError), {
    item: 'agent_message',
    parts: ['fernet_prefix', 'unrecognized'],
  })
  assert.deepEqual(rejectedAgentReplayShape({ input: [] }, agentError), { item: 'not_in_input' })
  assert.equal(rejectedAgentReplayShape({ input: [agent] }, { message: 'amsg_private' }), null)
  const { rejectedReplayIdShape } = await import('../../src/lib/protocol/responses-replay.mjs')
  const body = {
    input: [
      {
        id: 'item_test',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'private text' }],
        private_field: 'private value',
      },
      { type: 'item_reference', id: 'item_test' },
    ],
  }
  const error = {
    message: "[invalid_id_prefix] Invalid 'input[0].id': 'item_test'. Expected an ID that begins with 'msg'.",
  }
  const shape = rejectedReplayIdShape(body, error)
  assert.equal(shape.id_occurrences, 2)
  assert.equal(shape.other_field_count, 1)
  assert.deepEqual(shape.parts, ['output_text'])
  assert.doesNotMatch(JSON.stringify(shape), /private|item_test/)
  assert.equal(rejectedReplayIdShape(body, { message: 'invalid_id_prefix' }), null)
})

test('global slot cooldown sets the GPT account park, including zero, without dropping an explicit deadline', async (t) => {
  for (const [seconds, headers, expected] of [
    [null, {}, 60],
    [-1, {}, 60],
    [-7, {}, 60],
    [0, {}, 0],
    [7, {}, 7],
    [0, { 'retry-after': '33' }, 33],
  ]) {
    const fx = fixture(t, {
      hop: async () => ({
        ok: false,
        status: 429,
        headers,
        body: { error: { code: 'rate_limited' } },
      }),
    })
    fx.args.routing.failover = { slot_cooldown_seconds: seconds }
    const start = Date.now()
    await handleCodexProtocol(fx.args)
    const vm = JSON.parse(fs.readFileSync(path.join(fx.args.projectRoot, 'vms/gpt-a.json'), 'utf8'))
    const until = vm.codex?.extra?.codex_limited_until
    if (expected === 0) assert.equal(until, undefined)
    else {
      assert.ok(Date.parse(until) >= start + expected * 1000, String(until))
      assert.ok(Date.parse(until) <= Date.now() + expected * 1000, String(until))
    }
  }
})

test('Codex admission uses authenticated key, preserves root/cache and only changes transport for an actual sibling', async (t) => {
  const runs = []
  for (const [key, granted] of [
    ['key53', false],
    ['key53', true],
    ['unlisted', false],
  ]) {
    let envelope
    const fx = fixture(t, {
      body: { prompt_cache_key: 'shared-root', store: false },
      hop: async (args) => {
        envelope = args.envelope
        return { ok: true, status: 200, body: response, usage: response.usage, terminalState: 'verified' }
      },
    })
    fx.args.req.apiKeyKind = 'managed'
    fx.args.req.apiKeyRecord = { id: key, group_type: 'all' }
    fx.args.routing = { codex: { execution_lane_key_ids: ['key53'], execution_lane_raw_body_key_ids: ['key53'] } }
    const real = fx.args.schedulerRuntime.acquireNode.bind(fx.args.schedulerRuntime)
    fx.args.schedulerRuntime.acquireNode = async (...args) => ({
      ...(await real(...args)),
      explain: {
        session_gate: {
          same_account_sibling: granted,
          ...(granted ? { codex_account_binding: codexSingleAccountBinding(fx.args.projectRoot, 'gpt-a') } : {}),
        },
      },
    })
    await handleCodexProtocol(fx.args)
    assert.equal(fx.res.statusCode, 200)
    assert.equal(fx.acquired[0].sessionId, 'shared-root')
    assert.equal(fx.acquired[0].codexExecutionLane, key === 'key53' ? 'cache' : undefined)
    assert.equal(envelope.options.upstream_transport, granted ? 'http' : 'prefer_websocket')
    runs.push([envelope.headers['session-id'], envelope.body.prompt_cache_key])
  }
  assert.deepEqual(runs[0], runs[1])
})

test('a forwarded child Thread-Id never replaces the existing root cache or account identity', async (t) => {
  let first
  for (const [child, bodyOnly] of [
    ['child-A', false],
    ['child-B', true],
  ]) {
    let sent
    const fx = fixture(t, {
      headers: bodyOnly ? {} : { 'thread-id': child },
      body: {
        prompt_cache_key: 'stable-root',
        store: false,
        ...(bodyOnly && { thread_id: child, stream_id: 'secondary' }),
      },
      hop: async (a) => {
        sent = a.envelope
        return { ok: true, status: 200, body: response, usage: response.usage, terminalState: 'verified' }
      },
    })
    fx.args.req.apiKeyKind = 'managed'
    fx.args.req.apiKeyRecord = { id: 'key53', group_type: 'all' }
    fx.args.routing = { codex: { execution_lane_key_ids: ['key53'], execution_lane_raw_body_key_ids: ['key53'] } }
    fx.args.inboundIdentity = { sessionId: child, sessionSource: 'explicit' }
    await handleCodexProtocol(fx.args)
    assert.equal(fx.res.statusCode, 200)
    const [r] = fx.acquired
    assert.equal(r.sessionId, 'stable-root')
    assert.match(r.codexExecutionLane, /^named:/)
    assert.equal(sent.headers['thread-id'], bodyOnly ? undefined : child)
    assert.equal(sent.body.thread_id, undefined)
    assert.equal(sent.body.stream_id, undefined)
    assert.equal(sent.headers['x-kin-codex-context'], undefined)
    if (first) {
      assert.notEqual(first.lane, r.codexExecutionLane)
      assert.equal(first.cache, sent.body.prompt_cache_key)
    }
    first = { lane: r.codexExecutionLane, cache: sent.body.prompt_cache_key }
  }
})

test('an account change after reservation releases the sibling without any upstream hop', async (t) => {
  let hops = 0
  const fx = fixture(t, {
    body: { prompt_cache_key: 'root', store: false },
    hop: async () => {
      hops++
      throw new Error('unexpected hop')
    },
  })
  fx.args.req.apiKeyKind = 'managed'
  fx.args.req.apiKeyRecord = { id: '53', group_type: 'all' }
  fx.args.routing = { codex: { execution_lane_key_ids: ['53'] } }
  let released
  const rt = fx.args.schedulerRuntime
  const acquire = rt.acquireNode.bind(rt)
  rt.acquireNode = async (...args) => ({
    ...(await acquire(...args)),
    explain: { session_gate: { same_account_sibling: true, codex_account_binding: 'previous-account' } },
  })
  rt.releaseLease = async (id, payload) => {
    released = { id, ...payload }
  }
  await handleCodexProtocol(fx.args)
  assert.equal(hops, 0)
  assert.equal(released.outcome, 'aborted')
  assert.equal(fx.args.logBag.error_code, 'codex_account_binding_changed')
})

for (const rawBody of [false, true])
  test(`real scheduler: ${rawBody ? 'verified original cache siblings' : 'channel 53 forwarded child threads'} can overlap before the first byte`, {
    skip: !process.env.KIN_SCHEDULER_BIN && !fs.existsSync('bin/kin-scheduler') ? 'build kin-scheduler first' : false,
  }, async (t) => {
    const first = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const seen = []
    const make = (text) =>
      fixture(t, {
        headers: rawBody ? {} : { 'session-id': 'shared-cache', 'thread-id': 'thread-' + text },
        body: { input: text, store: false, prompt_cache_key: 'shared-cache' },
        hop: async ({ exec, envelope }) => {
          seen.push([exec.vmId, envelope.body.prompt_cache_key, envelope.options.upstream_transport])
          if (text === 'first') {
            first.resolve()
            await finish.promise
          }
          return { ok: true, status: 200, body: response, usage: response.usage, terminalState: 'verified' }
        },
      })
    const a = make('first'),
      b = make('second')
    const root = a.args.projectRoot
    const routing = {
      codex: { execution_lane_key_ids: ['53'], execution_lane_raw_body_key_ids: rawBody ? ['53'] : [] },
    }
    const rt = createSchedulerRuntime({
      cfg: { paths: { project: root, data: root } },
      getVms: () => listVms(root),
      getRoutingConfig: () => routing,
      telemetryIntervalMs: 0,
      clientOptions: {
        binPath: process.env.KIN_SCHEDULER_BIN || path.resolve('bin/kin-scheduler'),
        socketPath: path.join(root, 'run', 'scheduler.sock'),
        tokenPath: path.join(root, 'run', 'scheduler.token'),
        capFile: path.join(root, 'run', 'cap.json'),
        manageProcess: true,
      },
    })
    await rt.start({ waitMs: 5000, startLoops: false })
    try {
      await rt.pushTelemetryNow()
      for (const f of [a, b]) {
        Object.assign(f.args, { projectRoot: root, routing, schedulerRuntime: rt })
        Object.assign(f.args.req, { apiKeyKind: 'managed', apiKeyRecord: { id: '53', group_type: 'all' } })
      }
      const run = handleCodexProtocol(a.args)
      try {
        await Promise.race([
          first.promise,
          run.then(() => {
            throw new Error('primary did not reach kernel: ' + String(a.args.logBag.error_code))
          }),
        ])
        const timer = setTimeout(() => finish.resolve(), 4500)
        try {
          await handleCodexProtocol(b.args)
        } finally {
          clearTimeout(timer)
        }
        assert.equal(b.res.statusCode, 200)
        assert.equal(b.args.logBag.hop_meta.codex_execution.sibling, true)
        assert.deepEqual(seen, [
          [seen[0][0], seen[0][1], 'prefer_websocket'],
          [seen[0][0], seen[0][1], 'http'],
        ])
      } finally {
        finish.resolve()
        await run
      }
    } finally {
      await rt.shutdown({ drain: false, stopProcess: true })
    }
  })

test('normal usage logs distinguish FIFO admission decisions and pool exclusions without exposing scheduler data', async (t) => {
  const fx = fixture(t, { body: { store: false, prompt_cache_key: 'root' }, headers: { 'session-id': 'root' } })
  fx.args.req.apiKeyKind = 'managed'
  fx.args.req.apiKeyRecord = { id: '53' }
  fx.args.routing = { codex: { execution_lane_key_ids: ['53'] } }
  const store = new RequestLogStore({ dataDir: fx.args.projectRoot, mode: 'normal' })
  t.after(() => store.close())
  for (const [error, reason, blocked, summary] of [
    [
      new SchedulerApiError({
        status: 429,
        code: 'session_queue_timeout',
        message: 'session FIFO queue wait timed out',
        gateTimeout: { head_blocker: 'strict_holder', waiters_ahead: 2, queue_depth: 3, sibling_retry: false },
      }),
      'missing_thread',
      'earlier_waiters',
      'head=strict_holder; ahead=2; depth=3',
    ],
    [
      new SchedulerApiError({
        status: 503,
        code: 'pool_exhausted',
        message: 'no eligible available node in pool',
        explain: {
          excluded: [{ node: 'PRIVATE-NODE', reason: 'not_schedulable', detail: 'PRIVATE-PROMPT' }],
          reservation_failures: {
            'PRIVATE-POOL': { 'PRIVATE-SECOND-NODE': { reason: 'capacity_full', usage: [100, 100] } },
          },
          prompt_policy: { text: 'PRIVATE-PROMPT' },
        },
      }),
      'multiple_constraints',
      undefined,
      'filter:not_schedulable x1; reserve:capacity_full(100/100) x1',
    ],
  ]) {
    fx.args.schedulerRuntime.acquireNode = async () => {
      throw error
    }
    fx.args.logBag = {}
    await handleCodexProtocol(fx.args)
    assert.equal(fx.res.statusCode, 429)
    const ctx = store.start(
      { method: 'POST', headers: {}, socket: {} },
      { protocol: 'openai.responses', pathName: '/v1/responses' },
    )
    store.finish(ctx, { ...fx.args.logBag, status: fx.res.statusCode })
    const row = store.listNormal({ limit: 10 }).find((r) => r.request_id === ctx.request_id)
    assert.equal(row.error_details.reason, reason)
    assert.equal(row.error_details.blocked_by, blocked)
    assert.equal(row.error_details.root_cause, summary)
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE-/)
    assert.doesNotMatch(JSON.stringify(fx.res.body), /PRIVATE-|strict_holder|missing_thread|capacity_full/)
  }
})

test('capacity routing uses the managed HTTP key and preserves continuation and tool identity', async (t) => {
  for (const [kind, id, replay, active] of [
    ['managed', 'channel53', false, true],
    ['managed', 'other', false, false],
    ['master', 'channel53', false, false],
    ['managed', 'channel53', true, false],
  ]) {
    let sent
    const fx = fixture(t, {
      headers: { 'thread-id': 'same', 'x-kin-concurrent-http': 'true' },
      body: {
        prompt_cache_key: 'root',
        previous_response_id: 'resp_parent',
        input: [{ type: 'function_call_output', call_id: 'call_tool', output: 'result' }],
      },
      hop: async ({ envelope }) => {
        sent = envelope
        return { ok: true, status: 200, body: response, usage: response.usage, terminalState: 'verified' }
      },
    })
    Object.assign(fx.args.req, {
      apiKeyKind: kind,
      apiKeyRecord: { id, group_type: 'all' },
      ...(replay && { _responsesWsReplay: {} }),
    })
    fx.args.routing.codex = { concurrent_http_key_ids: ['channel53'], execution_lane_key_ids: ['channel53'] }
    await handleCodexProtocol(fx.args)
    assert.equal(fx.res.statusCode, 200)
    assert.equal(fx.acquired[0].skipSessionGate === true, active)
    assert.equal(sent.options.upstream_transport, active ? 'http' : 'prefer_websocket')
    if (active) {
      assert.equal(fx.acquired[0].sessionId, 'root')
      assert.equal(fx.acquired[0].codexExecutionLane, undefined)
      assert.equal(fx.acquired[0].isEphemeralProbe, false)
      assert.equal(sent.body.previous_response_id, 'resp_parent')
      assert.equal(sent.body.input[0].call_id, 'call_tool')
    }
  }
})
