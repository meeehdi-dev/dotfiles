import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const OTHER = "Other…";
const NOTE_PROMPT = "Anything else? (optional)";
const DISMISSED = "The owner closed the questionnaire to answer in their own words; their next message is the reply. Don't call questionnaire again or guess answers; end your turn.";

const NUDGE = "Your last reply asked the user something in plain text. Ask it now with the questionnaire tool alone (the context is already in your reply, so don't repeat it) and set `recommended` on one option per question. If nothing actually needs an answer, reply with just \"ok\".";

// Thinking and tool results are hidden; the owner must see the context as reply text.
const hasText = (m: any) => Array.isArray(m?.content) && m.content.some((c: any) => c.type === "text" && c.text?.trim());
const REJECT = "questionnaire rejected: the owner sees no reply text before it (thinking and tool results are hidden). Write the context (plan, findings) as reply text first, then call questionnaire again.";

type Opt = { label: string; description?: string; recommended?: boolean };
type Q = { id: string; prompt: string; options?: Opt[]; allowOther?: boolean; placeholder?: string };
type A = { id: string; answer: string; custom: boolean };
type Reply = { answers: A[]; note?: string; dismissed: boolean };

const lines = (answers: A[]) => answers.map((a) => `${a.id}: ${a.answer}`).join("\n");

// Result text formats (the piano transcript parser relies on them):
//   answered:  "id: answer" lines [+ "\n\nNote from the owner:\n<note>"]
//   dismissed: DISMISSED [+ "\n\nAnswered before closing:\n<id: answer lines>"] [+ note block]
function result({ answers, note, dismissed }: Reply) {
  const noteBlock = note ? `Note from the owner:\n${note}` : "";
  const parts = dismissed
    ? [DISMISSED, answers.length ? `Answered before closing:\n${lines(answers)}` : "", noteBlock]
    : [lines(answers), noteBlock];
  return {
    content: [{ type: "text" as const, text: parts.filter(Boolean).join("\n\n") }],
    details: { answers, ...(note ? { note } : {}), cancelled: dismissed },
    ...(dismissed ? { terminate: true } : {}),
  };
}

const show = (o: Opt) => `${o.label}${o.description ? ` — ${o.description}` : ""}${o.recommended ? " (recommended)" : ""}`;

async function sequential(questions: Q[], signal: AbortSignal | undefined, ctx: any) {
  const answers: A[] = [];
  for (const [i, q] of questions.entries()) {
    const title = `(${i + 1}/${questions.length}) ${q.prompt}`;
    const opts = q.options ?? [];
    // first recommended wins
    const rec = opts.findIndex((o) => o.recommended);
    const shown = opts.map((o, j) => show({ ...o, recommended: j === rec }));
    let value: string | undefined;
    let custom = !opts.length;
    if (opts.length) {
      const picked = await ctx.ui.select(title, q.allowOther !== false ? [...shown, OTHER] : shown, { signal });
      if (picked === OTHER) {
        custom = true;
        if (!signal?.aborted) value = await ctx.ui.input(title, q.placeholder ?? "Your answer", { signal });
      } else value = picked === undefined ? undefined : opts[shown.indexOf(picked)]?.label;
    } else value = await ctx.ui.input(title, q.placeholder, { signal });
    // RPC resolves an aborted dialog to undefined, so check the signal before treating it as a cancel
    if (signal?.aborted) throw new Error("Aborted");
    if (value === undefined) return result({ answers, dismissed: true });
    answers.push({ id: q.id, answer: value.trim() || "(no answer)", custom });
  }
  const note = (await ctx.ui.input(NOTE_PROMPT, "Press Enter to skip", { signal }))?.trim();
  if (signal?.aborted) throw new Error("Aborted");
  return result({ answers, note: note || undefined, dismissed: false });
}

// Trust boundary: the piano reply is untrusted, so re-check it against the questions.
function validate(questions: Q[], raw: string): Reply | undefined {
  let r: any;
  try { r = JSON.parse(raw); } catch { return undefined; }
  const list = r?.answers;
  const dismissed = r?.dismissed === true;
  if (r?.cancelled === true) return { answers: [], dismissed: true };
  if (!Array.isArray(list) || (dismissed ? list.length > questions.length : list.length !== questions.length)) return undefined;
  if (r.note !== undefined && (typeof r.note !== "string" || r.note.length > 4000)) return undefined;
  const out: A[] = [];
  for (const [i, a] of list.entries()) {
    const q = questions[i]!;
    if (!a || a.id !== q.id || typeof a.answer !== "string" || a.answer.length > 4000 || typeof a.custom !== "boolean") return undefined;
    if (a.answer.trim()) {
      if (!a.custom && !q.options?.some((o) => o.label === a.answer)) return undefined;
      if (a.custom && q.options?.length && q.allowOther === false) return undefined;
    }
    out.push({ id: q.id, answer: a.answer.trim() || "(no answer)", custom: a.custom });
  }
  return { answers: out, note: r.note?.trim() || undefined, dismissed };
}

export default function (pi: ExtensionAPI) {
  let nudged = false;
  pi.on("agent_start", () => { nudged = false; });
  pi.on("agent_before_settle", (event, ctx) => {
    if (nudged || !ctx.hasUI || event.outcome !== "completed" || !event.context.canContinue) return;
    const last: any = event.context.contextMessages.at(-1);
    if (last?.role !== "assistant" || !Array.isArray(last.content) || last.content.some((c: any) => c.type === "toolCall")) return;
    const text = last.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n")
      .replace(/```[\s\S]*?(```|$)/g, "").replace(/`[^`\n]*`/g, "").replace(/https?:\/\/\S+/g, "");
    if (!text.slice(-600).includes("?")) return;
    nudged = true;
    return { entries: [...event.entries, { type: "custom_message", customType: "questionnaire-nudge", content: NUDGE, display: false }], continue: true };
  });
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "questionnaire") return;
    // type "message" only: skips the hidden nudge (custom_message) and other non-message entries
    const msgs = ctx.sessionManager.getBranch().filter((e: any) => e.type === "message").map((e: any) => e.message);
    const i = msgs.findLastIndex((m: any) => m.role === "assistant" && m.content?.some?.((c: any) => c.type === "toolCall" && c.id === event.toolCallId));
    if (i < 0) return; // no owning message: don't guess
    if (hasText(msgs[i]) || (msgs[i - 1]?.role === "assistant" && hasText(msgs[i - 1]))) return;
    return { block: true, reason: REJECT };
  });
  pi.registerTool({
    name: "questionnaire",
    label: "Questionnaire",
    description: "Ask the user one or more questions in a single call, answered in order; returns `id: answer` lines (plus an optional note from the owner). Write the context the questions depend on as reply text before the call; a call without reply text is rejected. If the owner dismisses it the call ends your turn.",
    promptGuidelines: [
      "Use questionnaire for every question to the user, including open questions from a plan and end-of-reply offers like 'Should I…?'; never end a reply with a question in text.",
      "The user can't see your thinking or tool results (subagent output, plans, reviews, command output). Before calling questionnaire, write the context the questions depend on (the plan with its slices, the findings) as reply text; the questionnaire shows only the questions.",
      "Call questionnaire alone and last in the reply: no other tool calls in the same batch, no text after it.",
      "On questionnaire questions with options, set `recommended: true` on exactly one option and give every option a short `description`.",
      "If the questionnaire result says the owner closed it, end your turn and wait for their next message; don't call questionnaire again or guess answers.",
    ],
    parameters: Type.Object({
      questions: Type.Array(Type.Object({
        id: Type.String({ maxLength: 40, description: "Short key used in the answer, e.g. 'db'" }),
        prompt: Type.String({ maxLength: 2000, description: "Question shown to the user" }),
        options: Type.Optional(Type.Array(Type.Object({
          label: Type.String({ minLength: 1, maxLength: 80 }),
          description: Type.Optional(Type.String({ maxLength: 500 })),
          recommended: Type.Optional(Type.Boolean({ description: "Set on the one option you recommend" })),
        }), { maxItems: 20, description: "Choices; omit for free text" })),
        allowOther: Type.Optional(Type.Boolean({ description: "Add an 'Other…' free-text choice (default true when options given)" })),
        placeholder: Type.Optional(Type.String({ maxLength: 200 })),
      }), { minItems: 1, maxItems: 10 }),
    }),
    renderCall(args: any, theme: any) {
      const box = new Container();
      const n = args.questions?.length ?? 0;
      box.addChild(new Text(theme.fg("toolTitle", theme.bold("questionnaire ")) + theme.fg("muted", `${n} question${n === 1 ? "" : "s"}`), 0, 0));
      return box;
    },
    renderResult(result: any, _opts: any, theme: any) {
      const t = result.content?.[0];
      const text = t?.type === "text" ? t.text : "";
      return new Text(result.details?.cancelled ? theme.fg("warning", text) : theme.fg("muted", text), 0, 0);
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (!ctx.hasUI) throw new Error("questionnaire needs an interactive UI");
      const { questions } = params as { questions: Q[] };
      if (!(ctx.mode === "rpc" && process.env.PIANO_UI === "1")) return sequential(questions, signal, ctx);
      const raw = await ctx.ui.input("piano:questionnaire", JSON.stringify({ questions }), { signal });
      if (signal?.aborted) throw new Error("Aborted");
      if (raw === undefined) return result({ answers: [], dismissed: true });
      const reply = validate(questions, raw);
      return reply ? result(reply) : sequential(questions, signal, ctx);
    },
  });
}
