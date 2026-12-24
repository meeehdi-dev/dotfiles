import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadExtension } from './load-extension.mjs'

const extension = await loadExtension('web-search.ts')
const tool = extension.tools.get('web_search').definition
const execute = (ctx, query = 'test query', signal) => tool.execute('search-1', { query }, signal, undefined, ctx)

test('unsupported models, blank queries, and cancellation do not start a search', async () => {
  const ctx = {
    model: { provider: 'claude-code', id: 'test-claude' },
    modelRegistry: { getProviderAuth: () => assert.fail('must not start a search') },
  }
  await assert.rejects(execute({ ...ctx, model: { provider: 'other' } }), /requires a claude-code model/)
  await assert.rejects(execute(ctx, '  '), /must not be blank/)
  await assert.rejects(execute(ctx, 'query', AbortSignal.abort()), { name: 'AbortError' })
})

async function claude(t, mode = 'success') {
  const root = await mkdtemp(join(tmpdir(), 'pi-search-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const command = join(root, 'claude.cjs')
  const capture = join(root, 'capture.json')
  await writeFile(
    command,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const mode = process.env.SEARCH_TEST_MODE;
if (args[0] === "auth") {
  console.log(process.env.SEARCH_TEST_AUTH || JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }));
  if (mode === "logged-out") process.exitCode = 1;
} else {
  fs.writeFileSync(process.env.SEARCH_TEST_CAPTURE, JSON.stringify({ args, env: {
    config: process.env.CLAUDE_CONFIG_DIR, apiKey: process.env.ANTHROPIC_API_KEY,
    extraBody: process.env.CLAUDE_CODE_EXTRA_BODY, updater: process.env.DISABLE_AUTOUPDATER,
    fileMentions: process.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS,
  } }));
  if (mode === "exit") process.exit(2);
  if (mode === "stderr") { console.error("boom on stderr"); process.exit(2); }
  if (mode === "garbage") { console.log("not json " + "x".repeat(400)); return; }
  if (mode === "junk-stderr") { console.log("junk line"); console.error("boom on stderr"); process.exit(1); }
  if (mode === "warning-api-error") console.log("Warning: something");
  if (mode.endsWith("api-error")) {
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Usage limit reached" }));
    process.exit(1);
  }
  if (mode === "bad-exit") process.exitCode = 1;
  if (mode === "hang") { setInterval(() => {}, 1000); return; }
  const events = [
    { type: "assistant", message: { content: [{ type: "tool_use", name: "WebSearch", id: "s1" }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "s1", is_error: mode === "tool-error" }] } },
    { type: "result", subtype: "success", result: mode === "big" ? "result\\n".repeat(3000) : "Answer: https://example.org/", usage: { input_tokens: 4, output_tokens: 5, cache_read_input_tokens: 6 }, total_cost_usd: 0.01,
      permission_denials: mode === "denied" ? [{ tool_name: "WebSearch" }] : [] },
  ];
  if (mode === "overage-failed") Object.assign(events[2], { is_error: true, result: "Usage limit reached" });
  if (mode.startsWith("overage")) events.unshift({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true } });
  console.log((mode === "no-search" ? events.slice(-1) : events).map(e => JSON.stringify(e)).join("\\n"));
}
`,
    { mode: 0o700 },
  )
  const env = {
    PI_CLAUDE_CODE_COMMAND: command,
    PI_CLAUDE_CODE_CONFIG_DIR: join(root, 'profile'),
    SEARCH_TEST_CAPTURE: capture,
    SEARCH_TEST_MODE: mode,
    ANTHROPIC_API_KEY: 'must-not-be-used',
    CLAUDE_CODE_EXTRA_BODY: '{"tools":[]}',
    SEARCH_TEST_AUTH: '',
    PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS: '',
  }
  for (const key of [
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_FOUNDRY_API_KEY',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
  ])
    env[key] = ''
  return {
    ctx: {
      model: { provider: 'claude-code', id: 'test-claude' },
      modelRegistry: { getProviderAuth: async () => ({ env }) },
    },
    capture,
    env,
  }
}

test("Claude delegates to the search-only CLI with the provider's login profile", async (t) => {
  const { ctx, capture } = await claude(t)
  const query = '-query "quotes"; $(touch /should-not-run)'
  const result = await execute(ctx, query)
  assert.equal(result.content[0].text, 'Answer: https://example.org/')
  assert.equal(result.usage.totalTokens, 15)
  assert.equal(result.usage.cost.total, 0.01)
  const { args, env } = JSON.parse(await readFile(capture, 'utf8'))
  for (const flag of ['--tools', '--allowedTools']) assert.equal(args[args.indexOf(flag) + 1], 'WebSearch')
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(args.includes(flag))
  assert.equal(args[args.indexOf('--model') + 1], 'test-claude')
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk')
  assert.deepEqual(args.slice(-2), ['--', query])
  assert.match(env.config, /profile$/)
  assert.equal(env.apiKey, undefined)
  assert.equal(env.extraBody, undefined)
  assert.equal(env.updater, '1')
  assert.equal(env.fileMentions, '1')
  assert.equal(args[args.indexOf('--setting-sources') + 1], '')
})

const started = (capture) =>
  readFile(capture).then(
    () => true,
    () => false,
  )

async function waitForSearch(capture) {
  for (let i = 0; i < 200; i++) {
    // oxlint-disable-next-line no-await-in-loop -- polling must be sequential
    if (await started(capture)) return
    // oxlint-disable-next-line no-await-in-loop -- polling must be sequential
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail('search did not start')
}

test('Claude reports why a search failed', async (t) => {
  const cases = [
    ['no-search', /no successful WebSearch result/],
    ['tool-error', /no successful WebSearch result/],
    ['denied', /Answer: https/],
    ['exit', /^Claude exited: code 2$/],
    ['stderr', /^Claude exited: boom on stderr$/],
    ['bad-exit', /^Claude exited: code 1$/],
    ['api-error', /^Usage limit reached$/],
    ['warning-api-error', /^Usage limit reached$/],
    ['junk-stderr', /^Claude exited: boom on stderr$/],
    ['overage-failed', /charged to Claude usage credits/],
    ['garbage', /^Invalid Claude output: not json x{291}$/],
  ]
  for (const [mode, message] of cases) {
    // oxlint-disable-next-line no-await-in-loop -- sequential test cases
    const { ctx } = await claude(t, mode)
    // oxlint-disable-next-line no-await-in-loop -- sequential test cases
    await assert.rejects(execute(ctx), { message }, mode)
  }
})

test('Claude starts no search without a subscription login or with backend overrides', async (t) => {
  const login = /requires a subscription login; run claude auth login/
  const cases = [
    ['logged-out', { SEARCH_TEST_AUTH: '{"loggedIn":false}' }, login],
    ['success', { SEARCH_TEST_AUTH: '{"loggedIn":true,"authMethod":"api_key","subscriptionType":"max"}' }, login],
    ['success', { SEARCH_TEST_AUTH: '{"loggedIn":true,"authMethod":"claude.ai"}' }, login],
    ['success', { ANTHROPIC_AUTH_TOKEN: 'must-not-be-used' }, /refuses backend overrides: ANTHROPIC_AUTH_TOKEN/],
    ['success', { CLAUDE_CODE_USE_BEDROCK: '1' }, /refuses backend overrides: CLAUDE_CODE_USE_BEDROCK/],
  ]
  for (const [mode, overrides, message] of cases) {
    // oxlint-disable-next-line no-await-in-loop -- sequential test cases
    const { ctx, env, capture } = await claude(t, mode)
    Object.assign(env, overrides)
    // oxlint-disable-next-line no-await-in-loop -- sequential test cases
    await assert.rejects(execute(ctx), message)
    // oxlint-disable-next-line no-await-in-loop -- sequential test cases
    assert.equal(await started(capture), false)
  }
  const { ctx, env } = await claude(t)
  env.CLAUDE_CODE_USE_VERTEX = ' OFF '
  env.CLAUDE_CODE_USE_FOUNDRY = 'No'
  await execute(ctx)
})

test('Claude stops on paid usage credits unless they are allowed', async (t) => {
  const { ctx, env } = await claude(t, 'overage')
  env.PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS = 'off'
  await assert.rejects(execute(ctx), /charged to Claude usage credits/)
  env.PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS = '1'
  assert.equal((await execute(ctx)).content[0].text, 'Answer: https://example.org/')
})

test('cancelling Claude terminates the subprocess', async (t) => {
  const { ctx, capture } = await claude(t, 'hang')
  const controller = new AbortController()
  const pending = assert.rejects(execute(ctx, 'query', controller.signal), { name: 'AbortError' })
  await waitForSearch(capture)
  controller.abort()
  await pending
})

test('the search deadline is reported as a timeout', async (t) => {
  const { ctx, capture } = await claude(t, 'hang')
  const deadline = new AbortController()
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const pending = assert.rejects(execute(ctx), { name: 'TimeoutError' })
  await waitForSearch(capture)
  deadline.abort(new DOMException('timed out', 'TimeoutError'))
  await pending
  assert.deepEqual(timeout.mock.calls[0].arguments, [120_000])
})

test('oversized search results are bounded and preserved in a private temporary file', async (t) => {
  const text = 'result\n'.repeat(3000)
  const result = await execute((await claude(t, 'big')).ctx)
  const full = result.details.fullOutputPath
  try {
    assert.match(result.content[0].text, /Output truncated/)
    assert.ok(result.content[0].text.length < text.length)
    assert.ok((await readFile(full, 'utf8')).startsWith(text))
  } finally {
    await rm(join(full, '..'), { recursive: true, force: true })
  }
})
