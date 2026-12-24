import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { getMarkdownTheme } from '@earendil-works/pi-coding-agent'
import { Container, Markdown, Text } from '@earendil-works/pi-tui'
import { Type } from 'typebox'

const OTHER = 'Other…'
const NOTE_PROMPT = 'Anything else? (optional)'
const DISMISSED =
  "The owner closed the questionnaire to answer in their own words; their next message is the reply. Don't call questionnaire again or guess answers; end your turn."

type Opt = { label: string; description?: string; recommended?: boolean }
type Q = { id: string; prompt: string; options?: Opt[]; allowOther?: boolean; placeholder?: string }
type A = { id: string; answer: string; custom: boolean }
type Reply = { answers: A[]; note?: string; dismissed: boolean }

const lines = (answers: A[]) => answers.map((a) => `${a.id}: ${a.answer}`).join('\n')

// Result text formats (the piano transcript parser relies on them):
//   answered:  "id: answer" lines [+ "\n\nNote from the owner:\n<note>"]
//   dismissed: DISMISSED [+ "\n\nAnswered before closing:\n<id: answer lines>"] [+ note block]
function result({ answers, note, dismissed }: Reply) {
  const noteBlock = note ? `Note from the owner:\n${note}` : ''
  const parts = dismissed
    ? [DISMISSED, answers.length ? `Answered before closing:\n${lines(answers)}` : '', noteBlock]
    : [lines(answers), noteBlock]
  return {
    content: [{ type: 'text' as const, text: parts.filter(Boolean).join('\n\n') }],
    details: { answers, ...(note ? { note } : {}), cancelled: dismissed },
    ...(dismissed ? { terminate: true } : {}),
  }
}

const show = (o: Opt) =>
  `${o.label}${o.description ? ` — ${o.description}` : ''}${o.recommended ? ' (recommended)' : ''}`

async function sequential(questions: Q[], signal: AbortSignal | undefined, ctx: Pick<ExtensionContext, 'ui'>) {
  const answers: A[] = []
  // oxlint-disable no-await-in-loop -- dialogs are shown one after another
  for (const [i, q] of questions.entries()) {
    const title = `(${i + 1}/${questions.length}) ${q.prompt}`
    const opts = q.options ?? []
    // first recommended wins
    const rec = opts.findIndex((o) => o.recommended)
    const shown = opts.map((o, j) => show({ ...o, recommended: j === rec }))
    let value: string | undefined
    let custom = !opts.length
    if (opts.length) {
      const picked = await ctx.ui.select(title, q.allowOther !== false ? [...shown, OTHER] : shown, { signal })
      if (picked === OTHER) {
        custom = true
        if (!signal?.aborted) value = await ctx.ui.input(title, q.placeholder ?? 'Your answer', { signal })
      } else value = picked === undefined ? undefined : opts[shown.indexOf(picked)]?.label
    } else value = await ctx.ui.input(title, q.placeholder, { signal })
    // RPC resolves an aborted dialog to undefined, so check the signal before treating it as a cancel
    if (signal?.aborted) throw new Error('Aborted')
    if (value === undefined) return result({ answers, dismissed: true })
    answers.push({ id: q.id, answer: value.trim() || '(no answer)', custom })
  }
  // oxlint-enable no-await-in-loop
  const note = (await ctx.ui.input(NOTE_PROMPT, 'Press Enter to skip', { signal }))?.trim()
  if (signal?.aborted) throw new Error('Aborted')
  return result({ answers, note: note || undefined, dismissed: false })
}

// Trust boundary: the piano reply is untrusted, so re-check it against the questions.
function validate(questions: Q[], raw: string): Reply | undefined {
  let r: { answers?: unknown; note?: unknown; dismissed?: unknown } | null
  try {
    r = JSON.parse(raw)
  } catch {
    return undefined
  }
  const list = r?.answers
  const dismissed = r?.dismissed === true
  if (!r || !Array.isArray(list) || (dismissed ? list.length > questions.length : list.length !== questions.length))
    return undefined
  if (r.note !== undefined && (typeof r.note !== 'string' || r.note.length > 4000)) return undefined
  const out: A[] = []
  // a dismissed reply skips unanswered questions, so match by id, in question order
  let next = 0
  for (const a of list) {
    const at = questions.findIndex((q, i) => i >= next && q.id === a?.id)
    if (at < 0) return undefined
    next = at + 1
    const q = questions[at]!
    if (typeof a.answer !== 'string' || a.answer.length > 4000 || typeof a.custom !== 'boolean') return undefined
    if (a.answer.trim()) {
      if (!a.custom && !q.options?.some((o) => o.label === a.answer)) return undefined
      if (a.custom && q.options?.length && q.allowOther === false) return undefined
    }
    out.push({ id: q.id, answer: a.answer.trim() || '(no answer)', custom: a.custom })
  }
  return { answers: out, note: r.note?.trim() || undefined, dismissed }
}

// Replies are matched by id and option label, so both must be unambiguous.
function check(questions: Q[]) {
  const ids = new Set<string>()
  for (const { id, options = [] } of questions) {
    if (!id.trim()) throw new Error('questionnaire: blank id; give every question a short non-blank id')
    if (ids.has(id)) throw new Error(`questionnaire: duplicate id "${id}"; give every question a unique id`)
    ids.add(id)
    const labels = new Set<string>()
    for (const { label } of options) {
      if (label === OTHER)
        throw new Error(
          `questionnaire: option label "${OTHER}" in question "${id}" is reserved; remove it (allowOther adds it)`,
        )
      if (labels.has(label))
        throw new Error(`questionnaire: duplicate option label "${label}" in question "${id}"; make the labels unique`)
      labels.add(label)
    }
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: 'questionnaire',
    label: 'Questionnaire',
    description:
      'Ask the user one or more questions in a single call, answered in order; returns `id: answer` lines (plus an optional note from the owner). `message` (markdown) is shown with the questions and holds the context they depend on. If the owner dismisses it the call ends your turn.',
    promptGuidelines: [
      "Use questionnaire for every question to the user, including open questions from a plan and end-of-reply offers like 'Should I…?'; never end a reply with a question in text.",
      "The user can't see your thinking or tool results (subagent output, plans, reviews, command output). Put the context the questions depend on (the plan with its slices, the findings) in questionnaire's `message` (markdown). `message` must be self-contained: put the full answer, table, plan or findings in it, even if you also wrote them as text. Never refer to 'above', 'my previous reply' or your thinking; the owner may see only `message`.",
      'Call questionnaire alone and last in the reply: no other tool calls in the same batch, no text after it.',
      'On questionnaire questions with options, set `recommended: true` on exactly one option and give every option a short `description`.',
      "If the questionnaire result says the owner closed it, end your turn and wait for their next message; don't call questionnaire again or guess answers.",
    ],
    parameters: Type.Object({
      message: Type.String({
        minLength: 1,
        maxLength: 20000,
        description:
          'Markdown shown above the questions: the context they depend on — self-contained: the full answer/table/plan/findings, never a reference to earlier text or thinking',
      }),
      questions: Type.Array(
        Type.Object({
          id: Type.String({ maxLength: 40, description: "Short key used in the answer, e.g. 'db'" }),
          prompt: Type.String({ maxLength: 2000, description: 'Question shown to the user' }),
          options: Type.Optional(
            Type.Array(
              Type.Object({
                label: Type.String({ minLength: 1, maxLength: 80 }),
                description: Type.Optional(Type.String({ maxLength: 500 })),
                recommended: Type.Optional(Type.Boolean({ description: 'Set on the one option you recommend' })),
              }),
              { maxItems: 20, description: 'Choices; omit for free text' },
            ),
          ),
          allowOther: Type.Optional(
            Type.Boolean({ description: "Add an 'Other…' free-text choice (default true when options given)" }),
          ),
          placeholder: Type.Optional(Type.String({ maxLength: 200 })),
        }),
        { minItems: 1, maxItems: 10 },
      ),
    }),
    renderCall(args, theme) {
      const box = new Container()
      if (args.message) box.addChild(new Markdown(args.message, 0, 0, getMarkdownTheme()))
      const n = args.questions?.length ?? 0
      box.addChild(
        new Text(
          theme.fg('toolTitle', theme.bold('questionnaire ')) + theme.fg('muted', `${n} question${n === 1 ? '' : 's'}`),
          0,
          0,
        ),
      )
      return box
    },
    renderResult(toolResult: any, _opts, theme) {
      const t = toolResult.content?.[0]
      const text = t?.type === 'text' ? t.text : ''
      return new Text(toolResult.details?.cancelled ? theme.fg('warning', text) : theme.fg('muted', text), 0, 0)
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (!ctx.hasUI) throw new Error('questionnaire needs an interactive UI')
      const { message, questions } = params
      check(questions)
      if (!(ctx.mode === 'rpc' && process.env.PIANO_UI === '1')) return sequential(questions, signal, ctx)
      const raw = await ctx.ui.input('piano:questionnaire', JSON.stringify({ message, questions }), { signal })
      if (signal?.aborted) throw new Error('Aborted')
      if (raw === undefined) return result({ answers: [], dismissed: true })
      const reply = validate(questions, raw)
      return reply ? result(reply) : sequential(questions, signal, ctx)
    },
  })
}
