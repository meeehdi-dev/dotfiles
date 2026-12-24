import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadExtension } from './load-extension.mjs'

const extension = await loadExtension('questionnaire.ts')
const tool = extension.tools.get('questionnaire').definition

// Scripted dialogs: each call shifts the next answer and records [kind, title, options/placeholder].
function run(questions, script, { hasUI = true, signal } = {}) {
  const calls = []
  const next = (kind) => (title, arg) => {
    calls.push([kind, title, arg])
    return Promise.resolve(script.shift())
  }
  const ctx = { hasUI, ui: { select: next('select'), input: next('input') } }
  return { calls, done: tool.execute('q-1', { message: 'ctx', questions }, signal, undefined, ctx) }
}
const qs = [
  { id: 'db', prompt: 'Which DB?', options: [{ label: 'pg' }, { label: 'sqlite' }] },
  { id: 'name', prompt: 'Name?', placeholder: 'e.g. app' },
]

test('answers come back as id: answer lines with (i/N) titles', async () => {
  const { calls, done } = run(qs, ['pg', '  demo ', undefined])
  const r = await done
  assert.equal(r.content[0].text, 'db: pg\nname: demo')
  assert.deepEqual(
    calls.map((c) => c[1]),
    ['(1/2) Which DB?', '(2/2) Name?', 'Anything else? (optional)'],
  )
  assert.deepEqual(calls[2], ['input', 'Anything else? (optional)', 'Press Enter to skip'])
  assert.deepEqual(calls[0][2], ['pg', 'sqlite', 'Other…'])
  assert.deepEqual(r.details, {
    answers: [
      { id: 'db', answer: 'pg', custom: false },
      { id: 'name', answer: 'demo', custom: true },
    ],
    cancelled: false,
  })
})

test('Other… asks for free text and marks the answer custom', async () => {
  const { calls, done } = run(qs.slice(0, 1), ['Other…', 'mysql', ''])
  const r = await done
  assert.equal(r.content[0].text, 'db: mysql')
  assert.deepEqual(calls[1], ['input', '(1/1) Which DB?', 'Your answer'])
  assert.equal(r.details.answers[0].custom, true)
})

test('allowOther:false omits Other…', async () => {
  const { calls, done } = run([{ ...qs[0], allowOther: false }], ['sqlite'])
  await done
  assert.deepEqual(calls[0][2], ['pg', 'sqlite'])
})

test('owner note is appended after the answers', async () => {
  const r = await run(qs.slice(0, 1), ['pg', '  also use WAL ']).done
  assert.equal(r.content[0].text, 'db: pg\n\nNote from the owner:\nalso use WAL')
  assert.equal(r.details.note, 'also use WAL')
  assert.equal(r.terminate, undefined)
})

test('select shows description and first recommended only, answer is the label', async () => {
  const q = {
    id: 'db',
    prompt: 'DB?',
    options: [
      { label: 'pg', description: 'solid', recommended: true },
      { label: 'sqlite', recommended: true },
    ],
  }
  const { calls, done } = run([q], ['pg — solid (recommended)'])
  const r = await done
  assert.deepEqual(calls[0][2], ['pg — solid (recommended)', 'sqlite', 'Other…'])
  assert.equal(r.content[0].text, 'db: pg')
  assert.deepEqual(r.details.answers, [{ id: 'db', answer: 'pg', custom: false }])
})

test('empty answers become (no answer)', async () => {
  const r = await run(qs.slice(1), ['  ', '']).done
  assert.equal(r.content[0].text, 'name: (no answer)')
})

const DISMISSED =
  "The owner closed the questionnaire to answer in their own words; their next message is the reply. Don't call questionnaire again or guess answers; end your turn."

test('dismiss at q2 returns DISMISSED, earlier answers, cancelled and terminate', async () => {
  const r = await run(qs, ['pg', undefined]).done
  assert.equal(r.details.cancelled, true)
  assert.equal(r.terminate, true)
  assert.equal(r.content[0].text, `${DISMISSED}\n\nAnswered before closing:\ndb: pg`)
  assert.deepEqual(r.details.answers, [{ id: 'db', answer: 'pg', custom: false }])
})

test('dismiss at q1 returns just DISMISSED', async () => {
  const r = await run(qs, [undefined]).done
  assert.equal(r.content[0].text, DISMISSED)
  assert.equal(r.terminate, true)
})

test('no UI or pre-aborted signal throws', async () => {
  await assert.rejects(run(qs, [], { hasUI: false }).done, /interactive UI/)
  await assert.rejects(run(qs, [undefined], { signal: AbortSignal.abort() }).done, /Aborted/)
})

test('no tool_call handler is registered', () => {
  assert.equal(extension.handlers.get('tool_call'), undefined)
})

test('piano:questionnaire payload includes message', async () => {
  const prev = process.env.PIANO_UI
  process.env.PIANO_UI = '1'
  try {
    const inputs = []
    const ctx = {
      hasUI: true,
      mode: 'rpc',
      ui: {
        input: (title, raw) => {
          inputs.push([title, raw])
          return Promise.resolve(
            JSON.stringify({ answers: [{ id: 'name', answer: 'x', custom: true }], dismissed: false }),
          )
        },
      },
    }
    const r = await tool.execute('q-1', { message: 'ctx **md**', questions: qs.slice(1) }, undefined, undefined, ctx)
    assert.equal(inputs[0][0], 'piano:questionnaire')
    assert.deepEqual(JSON.parse(inputs[0][1]), { message: 'ctx **md**', questions: qs.slice(1) })
    assert.equal(r.content[0].text, 'name: x')
  } finally {
    if (prev === undefined) delete process.env.PIANO_UI
    else process.env.PIANO_UI = prev
  }
})

const choice = (id, ...labels) => ({ id, prompt: 'P?', options: labels.map((label) => ({ label })) })

test('rejects ids and labels the replies cannot tell apart', async () => {
  const cases = [
    [[choice('  ', 'x')], /blank id/],
    [[choice('a', 'x'), choice('a', 'y')], /duplicate id "a"/],
    [[choice('a', 'x', 'x')], /duplicate option label "x" in question "a"/],
    [[choice('a', 'Other…')], /"Other…" in question "a" is reserved/],
  ]
  await Promise.all(
    cases.map(async ([questions, error]) => {
      const { calls, done } = run(questions, [])
      await assert.rejects(done, error)
      assert.deepEqual(calls, [])
    }),
  )
})

test('piano dismissed form keeps a later answer and opens no dialog', async () => {
  const prev = process.env.PIANO_UI
  process.env.PIANO_UI = '1'
  try {
    const titles = []
    const reply = { answers: [{ id: 'name', answer: 'x', custom: true }], dismissed: true }
    const ctx = {
      hasUI: true,
      mode: 'rpc',
      ui: {
        input: (title) => {
          titles.push(title)
          return Promise.resolve(JSON.stringify(reply))
        },
      },
    }
    const r = await tool.execute('q-1', { message: 'ctx', questions: qs }, undefined, undefined, ctx)
    assert.deepEqual(titles, ['piano:questionnaire'])
    assert.deepEqual(r.details.answers, reply.answers)
    assert.equal(r.terminate, true)
  } finally {
    if (prev === undefined) delete process.env.PIANO_UI
    else process.env.PIANO_UI = prev
  }
})
