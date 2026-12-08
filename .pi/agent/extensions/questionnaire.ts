import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const OTHER = "Other…";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "questionnaire",
    label: "Questionnaire",
    description: "Ask the user one or more questions in a single call, answered in order; returns `id: answer` lines. Batch related clarifying questions instead of asking one per turn.",
    parameters: Type.Object({
      questions: Type.Array(Type.Object({
        id: Type.String({ description: "Short key used in the answer, e.g. 'db'" }),
        prompt: Type.String({ description: "Question shown to the user" }),
        options: Type.Optional(Type.Array(Type.String(), { description: "Choices; omit for free text" })),
        allowOther: Type.Optional(Type.Boolean({ description: "Add an 'Other…' free-text choice (default true when options given)" })),
        placeholder: Type.Optional(Type.String()),
      }), { minItems: 1 }),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (!ctx.hasUI) throw new Error("questionnaire needs an interactive UI");
      const { questions } = params;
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
    },
  });
}
