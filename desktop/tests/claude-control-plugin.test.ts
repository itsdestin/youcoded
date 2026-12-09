import { describe, expect, it, vi } from 'vitest'
import { CLAUDE_CONTROL_PLUGIN_SOURCE } from '../src/main/claude-control-plugin'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}
function harness(operations: Record<string, unknown>[]) {
  const hooks = new Map<string, Function>()
  const timers: (() => unknown)[] = []
  let autoTimers = false
  const results: any[] = []
  const claims: string[] = []
  const submitted: string[] = []
  const commands: any[] = []
  const aborted: string[] = []
  const hold = deferred<any>()
  const waitingPoll = deferred<void>()
  const $ = {
    env: { get: vi.fn(async (key: string) => key === 'YOUCODED_CC_CONTROL_URL' ? 'http://127.0.0.1:1234' : 'secret') },
    clock: { now: async () => 123, after: (_ms: number, fn: () => unknown) => { if (autoTimers) queueMicrotask(() => { void fn() }); else timers.push(fn); return { cancel() {} } }, sleep: () => hold.promise },
    session: { id: async () => 'cc-id', model: async () => 'opus' },
    http: { fetch: vi.fn(async (url: string, init: any) => {
      const body = JSON.parse(init.body)
      let value: any = {}
      if (url.endsWith('/hello')) value = { incarnation: body.incarnation }
      if (url.endsWith('/poll')) {
        if (!operations.length) { waitingPoll.resolve(); return hold.promise }
        value = { ...operations.shift(), incarnation: body.incarnation }
      }
      if (url.endsWith('/claim')) claims.push(body.requestId)
      if (url.endsWith('/result')) results.push(body)
      return { ok: true, status: 200, text: JSON.stringify(value), headers: {} }
    }) },
    prompt: { submit: vi.fn(async ({ text }: any) => { submitted.push(text); return { text } }) },
    command: { run: vi.fn(async (args: any) => { commands.push(args); return { text: 'done' } }) },
    turn: { abort: vi.fn(async ({ turnId }: any) => { aborted.push(turnId); return {} }) },
  }
  const register = new Function(CLAUDE_CONTROL_PLUGIN_SOURCE.replace('export function register', 'function register') + '\nreturn register')()
  register((event: string, fn: Function) => { const previous = hooks.get(event); hooks.set(event, previous ? ($: any, e: any, next: any) => fn($, e, (v: any) => previous($, v, next)) : fn); return { catch() {} } })
  const event = async (name: string, e = {}) => hooks.get(name)!($, e, async (value: any) => value)
  const start = async () => {
    await event('session.start')
    autoTimers = true
    for (const timer of timers.splice(0)) await timer()
  }
  return { $, hooks, timers, results, claims, submitted, commands, aborted, start, event, waitingPoll, hold, manualTimers: () => { autoTimers = false } }
}
const op = (requestId: string, request: any, extra = {}) => ({ requestId, request, ...extra })

describe('standalone Claude control mod', () => {
  it('executes text and the three commands through the exact API with a fresh claim for each', async () => {
    const h = harness([
      op('1', { kind: 'send-text', text: 'hello', sendId: 'one' }),
      ...['model', 'clear', 'compact'].map((command, i) => op(String(i + 2), { kind: 'command', command, args: command === 'model' ? 'opus' : '' })),
    ])
    await h.start()
    await vi.waitFor(() => expect(h.results).toHaveLength(4))
    expect(h.submitted).toEqual(['hello'])
    expect(h.$.prompt.submit).toHaveBeenCalledWith({ text: 'hello', asUser: true })
    expect(h.commands.map(c => c.command)).toEqual(['model', 'clear', 'compact'])
    expect(h.claims).toEqual(['1', '2', '3', '4'])
    expect(h.results.every(r => r.result.status === 'accepted')).toBe(true)
    expect(h.results[0].result).toMatchObject({ model: 'opus', claudeSessionId: 'cc-id' })
  })
  it.each(['clear', 'resume'])('keeps controls alive when session.end means %s rather than process exit', async (reason) => {
    const h = harness([op('clear', { kind: 'command', command: 'clear' }), op('after', { kind: 'send-text', text: 'after boundary', sendId: 'after' })])
    h.$.command.run.mockImplementationOnce(async () => { await h.event('session.end', { reason }); return { text: '' } })
    await h.start()
    await vi.waitFor(() => expect(h.submitted).toEqual(['after boundary']))
    expect(h.results.find(r => r.requestId === 'clear').result.status).toBe('accepted')
  })

  it('carries Claude Code\'s own error text in a separate field, cut short, leaving the message as it was', async () => {
    const h = harness([op('clear', { kind: 'command', command: 'clear' })])
    h.$.command.run.mockImplementationOnce(async () => { throw Object.assign(new Error('cannot clear\nwhile busy ' + 'x'.repeat(400)), { name: 'CommandRefused' }) })
    await h.start()
    await vi.waitFor(() => expect(h.results.find(r => r.requestId === 'clear')).toBeTruthy())
    const r = h.results.find(r => r.requestId === 'clear').result
    expect(r.status).toBe('unknown')
    expect(r.message).toBe('Control operation may have executed; its receipt is unknown')
    expect(r.why).toMatch(/^CommandRefused: cannot clear while busy x+$/); expect(r.why.length).toBeLessThanOrEqual(200)
  })
  it('never attaches an error reason to a send-text result (it could quote the person\'s words)', async () => {
    const h = harness([op('say', { kind: 'send-text', text: 'my secret words', sendId: 'one' })])
    h.$.prompt.submit.mockImplementationOnce(async () => { throw new Error('could not submit: my secret words') })
    await h.start()
    await vi.waitFor(() => expect(h.results.find(r => r.requestId === 'say')).toBeTruthy())
    const r = h.results.find(r => r.requestId === 'say').result
    expect(r).toEqual({ status: 'unknown', message: 'Control operation may have executed; its receipt is unknown' })
    expect(JSON.stringify(h.results)).not.toContain('secret')
  })
  it('calls Claude Code\'s "stopped and nobody has sent input" refusal a clean refusal, not unknown', async () => {
    const h = harness([op('clear', { kind: 'command', command: 'clear' })])
    h.$.command.run.mockImplementationOnce(async () => { throw Object.assign(new Error('youcoded-control-bridge: $.command.run: the session was stopped and nobody has sent input since'), { name: 'HooksError' }) })
    await h.start()
    await vi.waitFor(() => expect(h.results.find(r => r.requestId === 'clear')).toBeTruthy())
    expect(h.results.find(r => r.requestId === 'clear').result).toEqual({ status: 'rejected', message: 'Claude Code refused: the session was stopped and nobody has sent input since' })
  })
  describe('settling a Stop pressed before any reply', () => {
    const SENT = 'Write a 3000 word story about a ferry pilot named Quillon, slowly.'
    async function stoppedEarly(opts: { box?: string; reply?: boolean; sent?: unknown } = {}) {
      const h = harness([op('settle', { kind: 'settle-stop' })])
      const fills: any[] = []; let box = opts.box ?? SENT
      ;(h.$.prompt as any).read = vi.fn(async () => ({ text: box }))
      ;(h.$.prompt as any).fill = vi.fn(async (a: any) => { fills.push(a); box = a.text; return { isFilled: true } })
      await h.event('session.append', { door: 'prompt', uuid: 'user-1', message: { type: 'user', message: { content: opts.sent ?? SENT } } })
      await h.event('turn.start', { turnId: 'turn-1' })
      if (opts.reply) await h.event('session.append', { message: { type: 'assistant', message: { content: [{ type: 'text', text: 'Once' }] } } })
      await h.start()
      await vi.waitFor(() => expect(h.results.find(r => r.requestId === 'settle')).toBeTruthy())
      return { h, fills, result: h.results.find(r => r.requestId === 'settle').result, box: () => box }
    }
    it('clears the box when the turn had no reply and the box holds exactly the message that opened it', async () => {
      const { fills, result, box, h } = await stoppedEarly()
      expect(result.status).toBe('accepted'); expect(fills).toEqual([{ text: '', mode: 'replace' }]); expect(box()).toBe('')
      // The helper no longer reports that turn running.
      await vi.waitFor(() => expect(h.$.http.fetch.mock.calls.some(([u, i]: any) => String(u).endsWith('/state') && JSON.parse(i.body).state.turnId === null)).toBe(true))
    })
    it('works for the SECOND turn of a chat, after a first turn that was answered, and when the helper never saw a turn start', async () => {
      const h = harness([op('settle', { kind: 'settle-stop' })])
      let box = 'Reply with just the word: plum'
      ;(h.$.prompt as any).read = vi.fn(async () => ({ text: box }))
      ;(h.$.prompt as any).fill = vi.fn(async (a: any) => { box = a.text; return { isFilled: true } })
      await h.event('session.append', { door: 'prompt', uuid: 'u1', message: { type: 'user', message: { content: 'Reply with just the word: pear' } } })
      await h.event('turn.start', { turnId: 't1' })
      await h.event('session.append', { message: { type: 'assistant', message: { content: [{ type: 'text', text: 'pear' }] } } })
      await h.event('turn.complete', { turnId: 't1' })
      // Second turn: its user row is written, then nothing (no turn.start reaches the helper at all).
      await h.event('session.append', { door: 'prompt', uuid: 'u2', message: { type: 'user', message: { content: 'Reply with just the word: plum' } } })
      await h.start()
      await vi.waitFor(() => expect(h.results.find(r => r.requestId === 'settle')).toBeTruthy())
      expect(h.results.find(r => r.requestId === 'settle').result.status).toBe('accepted'); expect(box).toBe('')
    })
    it.each([
      ['the helper\'s own shape: the message with a list of text blocks', { type: 'user', content: [{ type: 'text', text: 'Reply with just the word: plum' }] }],
      ['a message whose content is a plain string', { type: 'user', content: 'Reply with just the word: plum' }],
    ])('reads %s, with attachment and bookkeeping rows written after it', async (_n, message) => {
      const h = harness([op('settle', { kind: 'settle-stop' })])
      let box = 'Reply with just the word: plum'
      ;(h.$.prompt as any).read = vi.fn(async () => ({ text: box }))
      ;(h.$.prompt as any).fill = vi.fn(async (a: any) => { box = a.text; return { isFilled: true } })
      await h.event('session.append', { door: 'prompt', uuid: 'u1', origin: { kind: 'human' }, message })
      for (const type of ['attachment', 'attachment', 'last-prompt', 'mode', 'api-request']) await h.event('session.append', { door: 'attachment', uuid: 'x-' + type, message: { type, content: [{ type: 'attachment-data' }] } })
      await h.start()
      await vi.waitFor(() => expect(h.results.find(r => r.requestId === 'settle')).toBeTruthy())
      expect(h.results.find(r => r.requestId === 'settle').result.status).toBe('accepted'); expect(box).toBe('')
    })
    it('a helper agent\'s or meta user row never replaces the last human message', async () => {
      const h = harness([op('settle', { kind: 'settle-stop' })])
      let box = 'my real message'
      ;(h.$.prompt as any).read = vi.fn(async () => ({ text: box }))
      ;(h.$.prompt as any).fill = vi.fn(async (a: any) => { box = a.text; return { isFilled: true } })
      await h.event('session.append', { door: 'prompt', uuid: 'u1', message: { type: 'user', content: 'my real message' } })
      await h.event('session.append', { door: 'prompt', uuid: 'u2', agentId: 'sub-1', message: { type: 'user', content: 'briefing for a helper' } })
      await h.event('session.append', { door: 'prompt', uuid: 'u3', message: { type: 'user', isMeta: true, content: 'a note that is not the person\'s' } })
      await h.event('session.append', { door: 'prompt', uuid: 'u4', message: { type: 'user', content: [{ type: 'tool_result', tool_use_id: 't' }] } })
      await h.start()
      await vi.waitFor(() => expect(h.results.find(r => r.requestId === 'settle')).toBeTruthy())
      expect(h.results.find(r => r.requestId === 'settle').result.status).toBe('accepted'); expect(box).toBe('')
    })
    it('answers with the id (never the words) of the message it judged by', async () => {
      const { result } = await stoppedEarly()
      expect(result).toMatchObject({ status: 'accepted', settledUuid: 'user-1' }); expect(JSON.stringify(result)).not.toContain('Quillon')
    })
    it('a slash-command row is never taken as the last human message', async () => {
      const h = harness([op('settle', { kind: 'settle-stop' })])
      let box = '/clear'
      ;(h.$.prompt as any).read = vi.fn(async () => ({ text: box }))
      ;(h.$.prompt as any).fill = vi.fn(async (a: any) => { box = a.text; return { isFilled: true } })
      await h.event('session.append', { door: 'prompt', uuid: 'cmd-1', message: { type: 'user', content: '/clear' } })
      await h.event('session.append', { door: 'prompt', uuid: 'cmd-2', message: { type: 'user', content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>' } })
      await h.start()
      await vi.waitFor(() => expect(h.results.find(r => r.requestId === 'settle')).toBeTruthy())
      expect(h.results.find(r => r.requestId === 'settle').result.status).toBe('rejected'); expect(box).toBe('/clear')
    })
    it('skips the clear when the box changed between its two reads', async () => {
      const h = harness([op('settle', { kind: 'settle-stop' })])
      const reads = ['hello there', 'hello there plus typing']; let n = 0; const fills: any[] = []
      ;(h.$.prompt as any).read = vi.fn(async () => ({ text: reads[Math.min(n++, 1)] }))
      ;(h.$.prompt as any).fill = vi.fn(async (a: any) => { fills.push(a); return { isFilled: true } })
      await h.event('session.append', { door: 'prompt', uuid: 'u1', message: { type: 'user', content: 'hello there' } })
      await h.start()
      await vi.waitFor(() => expect(h.results.find(r => r.requestId === 'settle')).toBeTruthy())
      expect(h.results.find(r => r.requestId === 'settle').result).toMatchObject({ status: 'rejected' }); expect(fills).toEqual([])
    })
    it('names why it declined, without any chat text', async () => {
      const a = await stoppedEarly({ reply: true }); expect(a.result.message).toBe('Nothing to settle: the last message has a reply')
      const b = await stoppedEarly({ box: 'other words here' }); expect(b.result.message).toMatch(/^Nothing to settle: the message box holds something else \(box \d+ characters, message \d+\)$/)
      const c = await stoppedEarly({ sent: [{ type: 'image' }] }); expect(c.result.message).toBe('Nothing to settle: the last message is not plain text (list of 1 (image))')
      expect(JSON.stringify([a.result, b.result, c.result])).not.toContain('Quillon')
    })
    it('touches nothing when the box holds anything else (the person may have typed there)', async () => {
      const { fills, result, box } = await stoppedEarly({ box: SENT + ' plus my own words' })
      expect(result.status).toBe('rejected'); expect(fills).toEqual([]); expect(box()).toContain('my own words')
    })
    it('touches nothing when the turn had begun to reply', async () => {
      const { fills, result } = await stoppedEarly({ reply: true })
      expect(result.status).toBe('rejected'); expect(fills).toEqual([])
    })
    it('touches nothing when the opening message was not plain text (attachments, images)', async () => {
      const { fills, result } = await stoppedEarly({ sent: [{ type: 'image' }], box: '[Image #1]' })
      expect(result.status).toBe('rejected'); expect(fills).toEqual([])
    })
  })
  it('keeps controls alive when session.end gives any other reason and Claude Code carries on', async () => {
    // It used to switch the helper off for good, so every later send in the chat said "Queue identity is not ready".
    const h = harness([op('end', { kind: 'command', command: 'compact' }), op('after', { kind: 'send-text', text: 'still here', sendId: 'after' })])
    h.$.command.run.mockImplementationOnce(async () => { await h.event('session.end', { reason: 'other' }); return { text: '' } })
    await h.start()
    await vi.waitFor(() => expect(h.submitted).toEqual(['still here']))
  })
  it('reports the conversation even when the model name is missing, and tries again when a report is lost', async () => {
    const h = harness([])
    h.$.session.model = async () => null as any
    const states = () => h.$.http.fetch.mock.calls.filter(([url]: any) => url.endsWith('/state')).map(([, init]: any) => JSON.parse(init.body).state)
    let refuse = 1
    const real = h.$.http.fetch.getMockImplementation()!
    h.$.http.fetch.mockImplementation(async (url: string, init: any) => url.endsWith('/state') && refuse-- > 0 ? { ok: false, status: 503, text: '{}', headers: {} } : real(url, init))
    await h.start()
    await vi.waitFor(() => expect(states().length).toBeGreaterThanOrEqual(2))
    // The host refuses a whole report holding an empty field, and the conversation id in it is what links the chat.
    expect(states().every((st: any) => !('model' in st) && st.claudeSessionId === 'cc-id')).toBe(true)
  })
  it('serializes mutation operations but keeps polling and addressed Stop independent', async () => {
    const h = harness([
      op('1', { kind: 'send-text', text: 'first', sendId: 'one' }),
      op('2', { kind: 'command', command: 'clear' }),
      op('3', { kind: 'stop' }, { turnId: 'active' }),
    ])
    const effect = deferred<any>()
    h.$.prompt.submit.mockImplementationOnce(() => effect.promise)
    await h.event('turn.start', { turnId: 'active' })
    await h.start()
    await vi.waitFor(() => expect(h.aborted).toEqual(['active']))
    expect(h.commands).toEqual([])
    expect(h.claims).toEqual(['1', '3'])
    effect.resolve({ text: 'first' })
    await vi.waitFor(() => expect(h.results).toHaveLength(3))
    expect(h.commands[0].command).toBe('clear')
  })
  it('distinguishes explicit drops from an effect-then-throw and does not stop a newer turn', async () => {
    const h = harness([
      op('1', { kind: 'send-text', text: 'drop', sendId: 'one' }),
      op('2', { kind: 'send-text', text: 'throw', sendId: 'two' }),
      op('3', { kind: 'stop' }, { turnId: 'old' }),
    ])
    h.$.prompt.submit.mockResolvedValueOnce({ drop: 'blocked' } as any)
    h.$.prompt.submit.mockRejectedValueOnce(new Error('effect may have happened'))
    await h.event('turn.start', { turnId: 'new' })
    await h.start()
    await vi.waitFor(() => expect(h.results).toHaveLength(3))
    expect(h.results.find(r => r.requestId === '1').result).toMatchObject({ status: 'rejected', message: 'blocked' })
    expect(h.results.find(r => r.requestId === '2').result.status).toBe('unknown')
    expect(h.aborted).toEqual([])
  })
  it('never invokes an operation when its authenticated claim fails', async () => {
    const h = harness([op('1', { kind: 'send-text', text: 'hello', sendId: 'one' })])
    const original = h.$.http.fetch.getMockImplementation()!
    h.$.http.fetch.mockImplementation(async (url, init) => url.endsWith('/claim')
      ? { ok: false, status: 409, text: '{}', headers: {} } : original(url, init))
    await h.start()
    await h.waitingPoll.promise
    // Settle the serial task using its positive completion signal, not elapsed time.
    await vi.waitFor(() => expect(h.results).toHaveLength(1))
    expect(h.submitted).toEqual([])
  })
  it('binds a turn to its exact opening transcript UUID, never a previous prompt or child row', async () => {
    const h = harness([])
    await h.start()
    h.manualTimers()
    await h.event('session.append', { door: 'prompt', uuid: 'user-one', message: { type: 'user' } })
    await h.event('session.append', { door: 'prompt', agentId: 'child', uuid: 'child-user', message: { type: 'user' } })
    await h.event('turn.start', { turnId: 'main', text: 'hello' })
    for (const timer of h.timers.splice(0)) await timer()
    const posts = () => h.$.http.fetch.mock.calls.filter(([url]) => url.endsWith('/state')).map(([, init]) => JSON.parse(init.body).state)
    expect(posts().at(-1)).toMatchObject({ turnId: 'main', turnUserUuid: 'user-one' })
    await h.event('turn.complete', { turnId: 'main' })
    await h.event('turn.start', { turnId: 'continuation', text: '' })
    for (const timer of h.timers.splice(0)) await timer()
    expect(posts().at(-1)).toMatchObject({ turnId: 'continuation', turnUserUuid: null })
  })
  it('observes only main-agent turns and never awaits network state in model hooks', async () => {
    const h = harness([])
    await h.start()
    await vi.waitFor(() => expect(h.$.http.fetch.mock.calls.some(([url]) => url.endsWith('/state'))).toBe(true))
    h.$.http.fetch.mockClear()
    h.manualTimers()
    await h.event('turn.start', { agentId: 'child', turnId: 'child' })
    expect(h.timers).toHaveLength(0)
    await h.event('turn.start', { turnId: 'main' })
    expect(h.timers).toHaveLength(1)
    await h.timers.shift()!()
    const statePosts = h.$.http.fetch.mock.calls.filter(([url]) => url.endsWith('/state'))
    expect(JSON.parse(statePosts[0][1].body).state.turnId).toBe('main')
    await h.event('turn.complete', { agentId: 'child', turnId: 'child' })
    expect(h.timers).toHaveLength(0)
  })
})
