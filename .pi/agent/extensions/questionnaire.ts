import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const OTHER = "Other…";

const NUDGE = "Your last reply asked the user something in plain text. Ask it now with the questionnaire tool (set `recommended` on questions that have options) and don't repeat the rest of the reply. If nothing actually needs an answer, reply with just \"ok\".";

type Q = { id: string; prompt: string; options?: string[]; allowOther?: boolean; recommended?: string; placeholder?: string };
type A = { id: string; answer: string; custom: boolean };

async function sequential(questions: Q[], signal: AbortSignal | undefined, ctx: any) {
  const answers: { id: string; answer: string; custom: boolean }[] = [];
  const lines = () => answers.map((a) => `${a.id}: ${a.answer}`).join("\n");
  for (const [i, q] of questions.entries()) {
    const title = `(${i + 1}/${questions.length}) ${q.prompt}`;
    const opts = q.options ?? [];
    let value: string | undefined;
    let custom = !opts.length;
    if (opts.length) {
      value = await ctx.ui.select(title, q.allowOther !== false ? [...opts, OTHER] : opts, { signal });
      if (value === OTHER) {
        custom = true;
        if (!signal?.aborted) value = await ctx.ui.input(title, q.placeholder ?? "Your answer", { signal });
      }
    } else value = await ctx.ui.input(title, q.placeholder, { signal });
    // RPC resolves an aborted dialog to undefined, so check the signal before treating it as a cancel
    if (signal?.aborted) throw new Error("Aborted");
    if (value === undefined) {
      const text = `User cancelled at question "${q.id}" (${i + 1}/${questions.length}). Answers so far:\n${lines() || "(none)"}. Do not assume answers for the remaining questions; ask again or proceed only with what was answered.`;
      return { content: [{ type: "text", text }], details: { answers, cancelled: true } };
    }
    answers.push({ id: q.id, answer: value.trim() || "(no answer)", custom });
  }
  return { content: [{ type: "text", text: lines() }], details: { answers, cancelled: false } };
}

// Trust boundary: the piano reply is untrusted, so re-check it against the questions.
function validate(questions: Q[], raw: string): A[] | undefined {
  let list: any;
  try { list = JSON.parse(raw)?.answers; } catch { return undefined; }
  if (!Array.isArray(list) || list.length !== questions.length) return undefined;
  const out: A[] = [];
  for (const [i, q] of questions.entries()) {
    const a = list[i];
    if (!a || a.id !== q.id || typeof a.answer !== "string" || a.answer.length > 4000 || typeof a.custom !== "boolean") return undefined;
    if (a.answer.trim()) {
      if (!a.custom && !q.options?.includes(a.answer)) return undefined;
      if (a.custom && q.options?.length && q.allowOther === false) return undefined;
    }
    out.push({ id: q.id, answer: a.answer.trim() || "(no answer)", custom: a.custom });
  }
  return out;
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
  pi.registerTool({
    name: "questionnaire",
    label: "Questionnaire",
    description: "Ask the user one or more questions in a single call, answered in order; returns `id: answer` lines. Batch related clarifying questions instead of asking one per turn.",
    promptGuidelines: ["Use questionnaire for every question to the user, including open questions from a plan and end-of-reply offers like 'Should I…?'; never end a reply with a question in text.", "The user can't see tool results (subagent output, plans, reviews, command output). Before calling questionnaire, write in the same message the context the questions depend on (the plan, its slices, the findings); a question like 'Build slices 1-7?' must never be the first time the user sees them.", "On questionnaire questions with options, set `recommended` to the option you recommend (exactly one of options)."],
    parameters: Type.Object({
      questions: Type.Array(Type.Object({
        id: Type.String({ description: "Short key used in the answer, e.g. 'db'" }),
        prompt: Type.String({ description: "Question shown to the user" }),
        options: Type.Optional(Type.Array(Type.String(), { description: "Choices; omit for free text" })),
        allowOther: Type.Optional(Type.Boolean({ description: "Add an 'Other…' free-text choice (default true when options given)" })),
        recommended: Type.Optional(Type.String({ description: "The option you recommend; must exactly match one of options" })),
        placeholder: Type.Optional(Type.String()),
      }), { minItems: 1 }),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (!ctx.hasUI) throw new Error("questionnaire needs an interactive UI");
      const { questions } = params;
      if (!(ctx.mode === "rpc" && process.env.PIANO_UI === "1")) return sequential(questions, signal, ctx);
      const raw = await ctx.ui.input("piano:questionnaire", JSON.stringify({ questions }), { signal });
      if (signal?.aborted) throw new Error("Aborted");
      if (raw === undefined) return { content: [{ type: "text", text: "User cancelled the questionnaire. Do not assume answers; ask again or proceed without them." }], details: { answers: [], cancelled: true } };
      const answers = validate(questions, raw);
      if (!answers) return sequential(questions, signal, ctx);
      return { content: [{ type: "text", text: answers.map((a) => `${a.id}: ${a.answer}`).join("\n") }], details: { answers, cancelled: false } };
    },
  });
}
