import assert from 'node:assert/strict'
import test from 'node:test'
import { repairCodexReplay } from '../../src/lib/protocol/responses-replay.mjs'

const message = (parts, fields = {}) => ({
  type: 'message',
  id: 'item_placeholder',
  role: 'assistant',
  status: 'completed',
  content: parts,
  ...fields,
})
const output = (text) => ({ type: 'output_text', text, annotations: [] })

test('omit the unreferenced foreign ID of an explicit blank assistant output without altering its place or content', () => {
  const before = { type: 'message', role: 'user', content: 'remember this' }
  const after = { type: 'function_call_output', call_id: 'call_keep', output: 'result' }
  for (const content of [[output('')], [output('   '), output('hello')]]) {
    const item = message(content)
    const source = { input: [before, item, after] }
    const fixed = repairCodexReplay(source)
    const { id, ...rest } = item
    assert.deepEqual(fixed.body.input, [before, rest, after])
    assert.equal(fixed.body.input[1].content, item.content)
    assert.equal(source.input[1].id, 'item_placeholder')
    assert.equal(fixed.counts.message_ids_omitted, 1)
    assert.equal(repairCodexReplay(fixed.body), null)
  }
})

test('keep referenced, incomplete or malformed empty records intact', () => {
  const blank = message([output('')])
  for (const input of [
    [blank, { type: 'item_reference', id: blank.id }],
    [message([])],
    [message([{ type: 'output_text' }])],
    [message([output(null)])],
    [message([output('')], { status: 'incomplete' })],
    [message([{ type: 'input_text', text: '' }], { role: 'user' })],
  ])
    assert.equal(repairCodexReplay({ input }), null)
})
