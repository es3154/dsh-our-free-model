/**
 * Per-request timing line.
 *
 * Pins the diagnostic that separates plugin time from upstream time:
 * resolve (prepareCall) → first delta → first answer delta → total.
 */
import assert from 'node:assert/strict'
import http from 'node:http'

process.env.OFM_NO_NETWORK = '1'
const { FreeModelAdapter } = await import('../src/adapter.js')

const lines = []

// A fake host `prepareCall` is not needed: we stub runChannel's dependencies by
// driving a channel entry through a fake prepareChannelCall.
const adapter = new FreeModelAdapter({
  state: () => ({ settings: {} }),
  warn: () => {},
  log: message => lines.push(message),
  recordTurn: () => {},
  recordUsage: () => {},
  prepareChannelCall: async () => ({
    config: { provider: 'fake', model: 'm' },
    stream: async function* () {
      await new Promise(resolve => setTimeout(resolve, 30))
      yield { type: 'reasoning-delta', text: 'thinking' }
      await new Promise(resolve => setTimeout(resolve, 30))
      yield { type: 'text-delta', text: 'answer' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }),
})

const entry = { id: 'channel:fake/m', channel: 'channel:fake' }
const chunks = []
for await (const chunk of adapter.runChannel({ messages: [], signal: undefined }, entry)) chunks.push(chunk)

const timing = lines.find(line => line.includes('timing'))
assert.ok(timing, 'a timing line is emitted')
assert.ok(/resolve=\d+ms/.test(timing), 'resolve phase is measured')
assert.ok(/first=\d+ms/.test(timing), 'first delta is measured')
assert.ok(/body=\d+ms/.test(timing), 'first answer delta is measured')
assert.ok(/total=\d+ms/.test(timing), 'total is measured')
assert.ok(timing.includes('ok=true'), 'success is reported')
assert.ok(chunks.some(chunk => chunk.type === 'text-delta'), 'chunks still flow')

// A tool-call turn is a success: its finish token is `tool-calls`, not `stop`.
{
  const toolLines = []
  const toolAdapter = new FreeModelAdapter({
    state: () => ({ settings: {} }),
    warn: () => {},
    log: message => toolLines.push(message),
    recordTurn: () => {},
    recordUsage: () => {},
    prepareChannelCall: async () => ({
      config: { provider: 'fake', model: 'm' },
      stream: async function* () {
        yield { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'read' }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    }),
  })
  for await (const _ of toolAdapter.runChannel({ messages: [] }, { id: 'channel:fake/m', channel: 'channel:fake' })) { /* drain */ }
  const line = toolLines.find(entry => entry.includes('timing'))
  assert.ok(line, 'a timing line is emitted for a tool-call turn')
  assert.ok(line.includes('ok=true'), 'a tool-call turn is reported as success')
}

// The phases must be ordered: resolve <= first <= body <= total.
const num = key => Number(new RegExp(`${key}=(\\d+)ms`).exec(timing)[1])
assert.ok(num('resolve') <= num('first'), 'resolve happens before the first delta')
assert.ok(num('first') <= num('body'), 'first delta happens before the answer')
assert.ok(num('body') <= num('total'), 'answer happens before the end')

console.log('timing-test: ok —', timing.replace(/^our-free-model: /, ''))
