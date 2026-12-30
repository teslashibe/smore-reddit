import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { blueprint } from "../gui/blueprint.ts"
import { Contract } from "../gui/core/contract.ts"
import { Settings } from "../gui/core/settings.ts"

const pluginRoot = join(import.meta.dirname, "..")
const readGui = (file: string) => readFileSync(join(pluginRoot, "gui", file), "utf8")

if (typeof Bun !== "undefined") {
  const { check, manifest, scan } = await import("../scripts/check-rules.ts")

  test("the SDK schema validates the packaged plugin", () => {
    assert.equal(manifest(pluginRoot).id, blueprint.id)
  })

  test("the TypeScript scanner identifies comments without mistaking literals or a leading shebang for trivia", () => {
    for (const suffix of ["ts", "tsx", "js", "mjs", "cjs"]) {
      const scanFile = (text: string) => scan("example." + suffix, text, true)
      for (const text of [
        "// initial", "const value = 'ok' /* hidden */", "const value = `item ${1 /* hidden */} next`",
        "const value = `item ${1} next` // hidden", "/** docs */ function run() {}", "const a = /[/]/; // end",
        "const s = 'x';\n#!second",
      ]) assert.throws(() => scanFile(text))
      scanFile("#!/usr/bin/env bun\nconst value = 'https://example.net/*path*/'")
      scanFile("const value = `https://example.net/${1}/**`")
      scanFile("const value = /https?:\\/\\//")
    }
    scan("panel.tsx", "const v = <label>https://example.com</label>", true)
    assert.throws(() => scan("panel.tsx", "const v = <label>{/* hidden */}</label>", true), /comment/)
  })

  test("visible text rejects vendor and agent names in literals, templates and JSX", () => {
    for (const word of ["Claude", "anthropic", "OpenAI", "firecrawl", "scrapecreators", "alexandria", "Pinned session", "in chat",
      "ember-v1", "ember-reply-v1", "prose-1"]) {
      for (const text of [`ui.text("${word}")`, `ui.text(\`a \${n} ${word}\`)`, `const v = <label>${word}</label>`]) {
        assert.throws(() => scan("panel.tsx", text, true), /wording/)
      }
    }
    assert.throws(() => scan("panel.ts", 'ui.text("Open" + "AI")', true), /wording/)
    assert.throws(() => scan("panel.ts", "class DraftManager {}", true), /noun/)
    scan("tests.ts", 'const vendor = "anthropic"', false)
  })

  test("a writer ID is only valid in the model argument of its own draft request", () => {
    for (const name of ["gui/adapter.ts", "adapter.ts"]) {
      for (const [tool, model] of [["reddit_post", "ember-v1"], ["reddit_reply", "ember-reply-v1"], ["linkedin_message", "prose-1"]]) {
        const request = `api.call<Writing>("smore_draft_${tool}", { model: "${model}" }, key)`
        scan(name, request, true)
        for (const bad of [request.replace("model:", "title:"), request.replace(model, "OpenAI"),
          request.replace("api.call", "ui.text"), request.replace(tool, "other"), `const data = { model: "${model}" }`]) {
          assert.throws(() => scan(name, bad, true), /wording/)
        }
        assert.throws(() => scan("gui/core/surface.ts", request, true), /wording/)
      }
    }
  })

  test("instructions allow only the one-line rule at every depth; prohibited folders and links fail closed", () => {
    const root = mkdtempSync(join(tmpdir(), "smore-rules-"))
    try {
      const nested = join(root, "gui", "nested")
      mkdirSync(nested, { recursive: true })
      for (const name of ["AGENTS.md", "CLAUDE.md"]) {
        const file = join(nested, name)
        for (const invalid of ["", "more", "Do not add or retain code comments.\n\n"]) {
          writeFileSync(file, invalid)
          assert.throws(() => check(root), /instructions/)
        }
        writeFileSync(file, "Do not add or retain code comments.\n")
        check(root)
      }
      for (const dir of [".claude", ".cursor", ".codex"]) {
        mkdirSync(join(nested, dir))
        assert.throws(() => check(root), /prohibited/)
        rmSync(join(nested, dir), { recursive: true })
      }
      symlinkSync(root, join(nested, "link"))
      assert.throws(() => check(root), /prohibited/)
    } finally { rmSync(root, { force: true, recursive: true }) }
  })
}

test("Rufus opens the Reddit panel from Camp Team and shares only the teammate descriptor", () => {
  assert.partialDeepStrictEqual(blueprint, {
    id: "smore-reddit", name: "S’more Reddit", slash: "/smore-reddit", shortcut: "alt+shift+r",
  })
  assert.equal(blueprint.developmentOrigin, undefined)
  assert.ok(blueprint.teammate)
  const { line, says, faceSvg, ...descriptor } = blueprint.teammate
  assert.match(line, /^\S.{0,159}$/)
  assert.match(says, /^\S.{0,159}$/)
  assert.equal(typeof faceSvg, "string")
  assert.deepEqual(descriptor, {
    id: "rufus", pluginId: blueprint.id, name: "Rufus", role: "Reddit outreach",
    panelId: `${blueprint.id}:main`, slash: blueprint.slash, requiresSmoreAuth: true, jobs: [],
  })
})

test("the inline badger matches the packaged static Camp face", () => {
  const svg = readGui("icons/face.svg").trim()
  assert.equal(blueprint.teammate?.faceSvg, svg)
  assert.ok(svg.length <= 16384)
  assert.match(svg, /^<svg\b[^>]*\bviewBox="0 0 24 24">(?:\s*<(?:circle|path)\b[^<>]+\/>)+\s*<\/svg>$/)
  assert.doesNotMatch(svg, /\b(?:on\w+|href|style|transform)\s*=|url\s*\(|&/i)
})

test("the desktop manifest matches the package and permissions used by the sidebar", () => {
  const input = readGui("plugin.toml")
  const pkg = JSON.parse(readFileSync(join(pluginRoot, "package.json"), "utf8"))
  const data = typeof Bun !== "undefined" ? Bun.TOML.parse(input) : JSON.parse(execFileSync(process.env.PYTHON312 || "python3",
    ["-I", "-B", "-c", "import json, sys, tomllib\njson.dump(tomllib.load(sys.stdin.buffer), sys.stdout)"], { input, encoding: "utf8" }))
  assert.equal(pkg.name, blueprint.id)
  assert.deepEqual(data, {
    id: blueprint.id, version: pkg.version, name: blueprint.name, description: blueprint.role,
    entry: "init.ts", contract: "1.22", license: "MIT", os: ["macos", "windows", "linux"],
    capabilities: ["network", "process", "secrets", "workspace-write", "microphone", "server-rpc"],
  })
})

test("settings restore only the selected Reddit account and start with manual checks and learning off", () => {
  assert.partialDeepStrictEqual(Settings(blueprint), { learningEnabled: false, learningThreshold: 100, tickCadence: 0 })
  assert.deepEqual(Settings(blueprint).channel, { connectionId: "", sender: "" })
  const account = { connectionId: "connection-1", sender: "camp_reader" }
  assert.deepEqual(Settings(blueprint, { channel: { ...account, trackedPosts: "t3_abc" } }).channel, account)
})

test("Reddit discovery requires exactly the tools and scopes for trends, drafts, publishing and comments", async () => {
  const scopes = [
    "reddit:signals:read", "reddit:signals:write", "reddit:posts:read", "reddit:posts:write",
    "viral:score", "reddit:outreach:read", "reddit:outreach:send",
  ]
  const tools = [
    "smore_list_reddit_connections", "smore_get_watching", "smore_set_watching", "smore_search_subreddits",
    "smore_get_signals", "smore_get_pain_points", "smore_get_solution_requests", "smore_get_top_posts",
    "smore_draft_reddit_post", "smore_get_draft", "predict_viral_score", "smore_choose_draft",
    "smore_get_reddit_posting_context", "smore_submit_reddit_outreach", "smore_get_reddit_outreach",
    "smore_get_reddit_posts_state", "smore_get_reddit_post_metrics", "smore_get_reddit_post_insights",
    "smore_get_reddit_post_comments", "smore_draft_reddit_reply",
  ]
  assert.deepEqual([...blueprint.scopes].sort(), [...scopes].sort())
  assert.deepEqual([...blueprint.requiredTools].sort(), [...tools].sort())
  function discover(missing?: string) {
    return Contract(blueprint, {
      revision: 1, workspace: "fixture", scopes: scopes.filter(scope => scope !== missing),
      async rpc(method) {
        assert.equal(method, "tools/list")
        return { tools: tools.filter(name => name !== missing).map(name => ({ name, inputSchema: { type: "object" } })) }
      },
    }).tools()
  }
  assert.deepEqual((await discover()).map(tool => tool.name), tools)
  for (const missing of [...tools, ...scopes]) {
    await assert.rejects(discover(missing), { code: "missing_scope" })
  }
})

type Args = Record<string, unknown>
type Call = { name: string; arguments: Args }
const workspace = "20000000-1000-4000-8000-000000000001"
const connection = "20000000-1000-4000-8000-000000000002"
const secondConnection = "20000000-1000-4000-8000-000000000012"
const batch = "20000000-1000-4000-8000-000000000003"
const draft = "20000000-1000-4000-8000-000000000004"
const reply = "20000000-1000-4000-8000-000000000005"
const resource = "https://app.makesmores.com/api/v1/mcp"
const name = "gardening"
const post = "t3_garden"
const comment = "t1_basil"
const when = "2026-03-03T08:00:00Z"
const policy = { status: "no_rule_found", rule_untrusted: null }
const rule = "<b>Keep examples local</b> [read](file:///invalid)"
const question = "Which variety? <b>Details</b>"
const watched = { name, key: name, stage: "ready", status: "breaking", delayed: false, eta_seconds: null }
const plan = { schema_version: 2, draft_id: draft, platform: "reddit", type: "post", state: "queued",
  poll_after_s: 0, ai_policy: policy }
const facts = { local_check: "pass", added_numbers: [], missing_numbers: [], missing_names: [] }
const options = ["A", "B", "C"].map(option => ({ option, title: `My basil ${option}`, body: `Leaves ${option}`,
  facts, claims: { status: "pass", issues: [] } }))

function fixtureTools() {
  let row: Args
  const calls: Call[] = []
  const controls = { unknown: false, answered: false, offlineDraft: false, chargePending: false, offlineMetrics: false, cancelledRecordings: 0 }
  const incoming = { comment_fullname: comment, post_fullname: post, parent_fullname: post, subreddit: name,
    author_untrusted: "Fern", body_untrusted: question, score: 9, permalink: "/example", created_at: when }
  const common = { post_fullname: post, subreddit: name, archived: false, removed: false, locked: false }
  const thread = { post: { ...common, author: "Cedar", fullname: post, title: "My basil", body: "Fresh leaves" },
    parent: { ...common, author: "Fern", fullname: comment, body: question } }
  const watch = { schema_version: 1, subreddits: [watched], limit: 5 }
  const progress = { total: 1, queued: 0, sending: 0, sent: 0, failed: 0, cancelled: 0, send_unknown: 0 }
  function answer(call: Call) {
    const args = call.arguments
    calls.push(call)
    switch (call.name) {
      case "smore_list_reddit_connections": return { connections: [
        { connection_id: connection, username: "Cedar", status: "connected", can_send: true, karma: { total: 211 }, account_age_days: 44 },
        { connection_id: secondConnection, username: "Maple", status: "connected", can_send: true },
      ] }
      case "smore_get_watching": return watch
      case "smore_search_subreddits": return { results: [{ name, state: "new" }] }
      case "smore_set_watching": return watch
      case "smore_get_signals": return { schema_version: 1, summary: { sub: name, built_at: when,
        terms: [{ sub: name, term: "Indoor basil", status: "Breaking", last_24h: 98, context: null, examples: [] }] } }
      case "smore_get_pain_points": return { schema_version: 1, pain_points: [] }
      case "smore_get_solution_requests": return { schema_version: 1, solution_requests: [] }
      case "smore_get_top_posts": return { schema_version: 1, subreddit: { name, partial: false }, as_of: when,
        base_rate: 0.1, eligible_posts: 200, formats: [{ group: "Length", label: "Short", posts: 10, lift: 1.8, rate: 0.18 }],
        best_window: { label: "Morning", from: "08:00", to: "11:00", lift: 1.4, rate: 0.14 },
        top_posts: [], rules_untrusted: [rule], ai_policy: policy, next: null }
      case "smore_get_reddit_posting_context": return {
        connection_id: connection, metadata: { name, is_banned: false, can_submit: true }, observed_at: when,
        flairs: [{ id: "tips", text: "Plant tips", mod_only: false }], rules: [], site_rules: [], requirements: {},
        capabilities: { flair_required: true, post_kinds: { self: true, link: true }, link_flair_templates: [], post_requirements: {} },
        requirement_check: { ok: true, complete: false, failures: [] }, thread: args.post_fullname ? thread : undefined,
      }
      case "smore_draft_reddit_post":
        if (controls.offlineDraft) throw new Error("No response")
        return plan
      case "smore_draft_reddit_reply": return { ...plan, type: "reply", draft_id: reply }
      case "smore_get_draft": return args.draft_id === reply ?
        { ...plan, type: "reply", draft_id: reply, state: "ready", options: [{ body: "Try Genovese.", facts }] } :
        { ...plan, state: "ready", subreddit: name, options, choice: null, notes: [], rules_to_check_untrusted: [rule],
          error: null, fact_check: { checked_by_smore: "numbers_and_names", how: "Review facts.", plan_facts: [] } }
      case "predict_viral_score": {
        const title = (args.titles as string[])[0]
        return { network: "reddit", subreddit: { name }, scored_at: when, scored_for: args.post_at,
          variants: [{ title, lift: title.endsWith("B") ? 3 : 1, rank: 1, p_top10: 0.2, pct: 77 }] }
      }
      case "smore_choose_draft": return { schema_version: 2, draft_id: draft, choice: { option: args.option } }
      case "smore_submit_reddit_outreach":
        row = (args.rows as Args[])[0]
        return { batch_id: batch, sender: { connection_id: connection }, status: "queued",
          progress: { ...progress, queued: 1 } }
      case "smore_get_reddit_outreach": {
        const status = controls.unknown ? "send_unknown" : "sent"
        return { batch_id: batch, sender: { connection_id: connection }, status: "completed",
          progress: { ...progress, [status]: 1 },
          rows: [{ ...row, status, external_id: row.action === "reply" ? "t1_mine" : post }] }
      }
      case "smore_get_reddit_posts_state": return { posts: [{ fullname: post, subreddit: name, state: "live", num_comments: 2 }] }
      case "smore_get_reddit_post_metrics": return { post_fullname: post, subreddit: name,
        readings: [{ read_at: when, ok: true, upvotes: 24, upvote_ratio: 0.95 }] }
      case "smore_get_reddit_post_insights": return { post_fullname: post, subreddit: name, connection_id: connection,
        readings: [{ read_at: when, ok: true, views: 101, shares: 2, connection_id: connection }] }
      case "smore_get_reddit_post_comments": return { post_fullname: post, comments: [
        incoming, { ...incoming, author_untrusted: "cedar", comment_fullname: controls.answered ? "t1_answer" : "t1_other",
          parent_fullname: controls.answered ? comment : post },
      ] }
      default: throw new Error(`Unexpected tool ${call.name}`)
    }
  }
  return { answer, controls, calls, requests: (tool: string) => calls.filter(c => c.name === tool).map(c => c.arguments) }
}

const host = new Proxy({ defineWindow: (setup: unknown) => setup }, {
  get: (target, name) => name === "defineWindow" ? target.defineWindow : (...args: unknown[]) => ({ name, args }),
})
export default host

async function loadWindow() {
  const modules = ["@opencode/plugin", "@opencode/ui"]
  const load = async () => (await import("../gui/init.ts")).default as unknown as (ctx: WindowContext) => void
  if (typeof Bun !== "undefined") {
    const { mock } = await import("bun:test")
    for (const id of modules) mock.module(id, () => ({ default: host }))
    try { return await load() } finally { mock.restore() }
  }
  const { registerHooks } = await import("node:module")
  const entry = new URL("../gui/init.ts", import.meta.url).href
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (context.parentURL === entry) {
        if (modules.includes(id)) return { url: import.meta.url, shortCircuit: true }
        if (id.startsWith("./")) return next(`${id}.ts`, context)
      }
      return next(id, context)
    },
  })
  try { return await load() } finally { hooks.deregister() }
}

async function desktop() {
  const setup = await loadWindow()
  const data = fixtureTools()
  const saved = new Map<string, string>()
  let writing: ((text: string) => Promise<void>) | undefined
  const events: unknown[] = []
  const commands: CommandSpec[] = []
  const prompts: string[] = []
  let panel!: PanelSpec
  let session = "one"
  let route!: () => void
  let dispose!: () => void
  let cleared = false
  const services: Record<string, unknown> = {
    Contracts: { Use: () => ({ Get: () => ({
      register(value: unknown) { events.push(value); return "rufus" },
      setBadge(key: string, count: number) { events.push([key, count]) },
      unregister(key: string) { events.push(key) },
    }), Changed: { Connect() {} } }) },
    Sessions: { Routed: () => ({ id: session, serverId: "local", directory: "/home" }),
      RoutedChanged: { Connect: (f: () => void) => { route = f } } },
    Layout: { PanelState: () => "visible" },
    Server: { IsLocal: () => true, RpcAsync: async () => ({ ok: true, json: { text: "Genovese." } }) },
    Audio: { StartCaptureAsync: async () => ({ StopAsync: async () => new Uint8Array([0, 1, 2]),
      Cancel() { data.controls.cancelledRecordings++ } }) },
    System: { RandomId: () => crypto.randomUUID(), OpenExternal() {} },
    Workspace: {
      StatAsync: async (path: string) => ({ exists: saved.has(path) }),
      ReadFileAsync: async (path: string) => ({ text: saved.get(path) }),
      WriteFileAsync: async (path: string, text: string) => {
        if (writing && path.endsWith("-queue.json")) await writing(text)
        saved.set(path, text)
        return { ok: true }
      },
    },
    Secrets: { Available: () => true, GetAsync: async (key: string) => {
      assert.equal(key, "smore.oauth.smore-reddit")
      return JSON.stringify({ resource, workspace, client: "test", access: "fixture-access", refresh: "fixture-refresh", scopes: blueprint.scopes })
    }, DeleteAsync: async () => { cleared = true; return true } },
    Dialog: { PromptAsync: async () => prompts.shift() ?? null, SelectAsync: async () => prompts.shift() ?? null },
    Http: { FetchAsync: async (request: { url: string; json?: { method: string; id: number; params: Call }; headers: Args }) => {
      if (!request.json) return { ok: false }
      assert.equal(request.url, resource)
      assert.equal(request.headers["X-Workspace-ID"], workspace)
      const { method, id, params } = request.json
      if (data.controls.offlineMetrics && params.name === "smore_get_reddit_post_metrics") throw new Error("Offline")
      if (data.controls.chargePending && params.name === "smore_get_reddit_post_comments") {
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      const result = method === "tools/list" ?
        { tools: blueprint.requiredTools.map(name => ({ name, inputSchema: { type: "object" } })) } :
        data.controls.chargePending && params.name === "smore_get_reddit_post_comments" ?
        { isError: true, content: [{ type: "text", text: "charge_pending: fixture billing details" }] } :
        { structuredContent: data.answer(params) }
      return { status: 200, json: { jsonrpc: "2.0", id, result } }
    } },
  }
  function createEditor() {
    let value = ""
    let changed = () => {}
    function set(text: string) { value = text; changed() }
    return { Text: () => value, SetText: set, Insert: (s: string) => set(value + s),
      Changed: { Connect(fn: () => void) { changed = fn } } }
  }
  const ctx = {
    GetService: (key: string) => services[key], CreateEditor: createEditor, CreateSignal: () => ({ Fire() {}, Version: () => 1 }),
    AddPanel(spec: PanelSpec) { panel = spec }, AddCommand(spec: CommandSpec) { commands.push(spec) }, AddSlot() {},
    Disposing: { Connect: (fn: () => void) => { dispose = fn } },
  } as unknown as WindowContext
  setup(ctx)
  const settle = () => new Promise<void>(resolve => setImmediate(resolve))
  await settle()
  function view() {
    const buttons = new Map<string, () => void>()
    const fields = new Map<string, Editor>()
    const text: string[] = []
    JSON.stringify(panel.render!({ dark: false } as View, {} as PanelProps), (_, v) => {
      if (v?.name === "button" && !v.args[0].disabled) buttons.set(v.args[0].text, v.args[0].onPress)
      if (v?.name === "field") fields.set(v.args[0].label, v.args[0].editor)
      if (v?.name === "text") text.push(v.args[0])
      return v
    })
    return { buttons, fields, text: text.join("\n") }
  }
  async function press(label: string, choice?: string) {
    const rendered = view()
    const action = rendered.buttons.get(label)
    if (!action) throw new Error(`Missing ${label} in ${[...rendered.buttons.keys()].join(", ")}\n${rendered.text}`)
    if (choice !== undefined) prompts.push(choice)
    action()
    await settle()
  }
  return { ...data, view, press, saved, events, commands, dispose, cleared: () => cleared,
    pauseNextWrite(containing: string) {
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let snapshot = ""
      writing = async text => {
        if (!text.includes(containing)) return
        snapshot = text
        writing = undefined
        await gate
      }
      return { snapshot: () => snapshot, release }
    },
    field: (name: string) => view().fields.get(name)!,
    async switchTo(id: string) { session = id; route(); await settle() },
    async close() { (panel.onClose as () => void)(); await settle() } }
}

type Timer = { seconds: number; fire: () => Promise<void> }

async function walkthrough(run: (app: Awaited<ReturnType<typeof desktop>>) => Promise<void>, timers?: Set<Timer>) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "task")
  Object.defineProperty(globalThis, "task", { configurable: true, value: {
    delay(seconds: number, fire: () => Promise<void>) {
      if (!timers) throw new Error("Unrequested timer")
      const timer = { seconds, fire: async () => { assert.ok(timers.delete(timer)); await fire() } }
      timers.add(timer)
      return { cancel() { timers.delete(timer) } }
    }, wait: async () => {},
  } })
  try {
    const app = await desktop()
    try { await run(app) }
    finally { app.dispose() }
    assert.equal(app.events.at(-1), "rufus")
    if (timers) assert.equal(timers.size, 0)
    assert.doesNotMatch(JSON.stringify([...app.saved.values()]), /fixture-access|fixture-refresh/)
    assert.ok(!JSON.stringify(app.events).includes(question))
  } finally {
    if (previous) Object.defineProperty(globalThis, "task", previous)
    else Reflect.deleteProperty(globalThis, "task")
  }
}

test("the sidebar keeps review, delivery, tracking and learning bound to one local session", () =>
  walkthrough(async app => {
    const { press, field, view, requests } = app
    assert.deepEqual(app.events[0], blueprint.teammate)
    assert.deepEqual(app.commands[0].slash, { name: "smore-reddit" })
    assert.equal(app.commands[0].bind, "alt+shift+r")
    await press("Choose a Reddit account", connection)
    await press("Settings")
    await press("Search subreddits", name)
    await press("Watch")
    await press("Cancel")
    assert.equal(requests("smore_set_watching").length, 0)
    await press("Watch")
    await press("Watch")
    assert.deepEqual(requests("smore_set_watching"), [{ add: [name] }])
    await press("Turn learning on")
    await press("Trends")
    await press("Refresh list")
    await press("r/gardening")
    assert.ok(view().text.includes(rule))
    assert.ok(view().text.includes("1.8× lift"))
    assert.ok(view().text.includes("08:00–11:00 UTC"))
    assert.equal(requests("smore_get_reddit_posting_context").length, 0)
    await press("Draft from trend")
    assert.equal(requests("smore_get_reddit_posting_context").length, 1)
    assert.ok(field("Topic").Text().includes("Indoor basil"))
    field("Facts · 2–8 lines").SetText("I have a north window\nThe pot has drainage")
    field("Your experience · 1–8 lines").SetText("This is my second year growing herbs")
    const at = new Date(Date.now() + 86400000).toISOString()
    await press("Set time", at)
    await press("Choose required flair", "tips")
    await press("Draft with Ember")
    assert.equal(requests("smore_draft_reddit_post")[0].model, "ember-v1")
    assert.deepEqual(requests("predict_viral_score").map(r => r.post_at), [at, at, at])
    assert.match(view().text, /B · 3×.*A · 1×/s)
    assert.ok(view().text.includes("Facts: pass"))
    await press("Choose B")
    assert.deepEqual(requests("smore_choose_draft"), [{ draft_id: draft, option: "B" }])
    assert.equal(field("Post text").Text(), "Leaves B")
    field("Title").SetText("Basil on my windowsill")
    field("Post text").SetText("  The exact leaves.\nSecond line.  ")
    await press("Check live rules")
    await press("Review post")
    assert.equal(requests("smore_get_reddit_posting_context").length, 3)
    assert.ok(view().text.includes(`From: u/Cedar\nTo: r/gardening\nWhen: ${at}\nText post\nFlair: Plant tips (tips)`))
    assert.ok(view().text.includes("Title: Basil on my windowsill\n\n  The exact leaves.\nSecond line.  "))
    const stale = view().buttons.get("Schedule post")!
    await app.close()
    stale()
    assert.equal(requests("smore_submit_reddit_outreach").length, 0)
    await press("Review post")
    await press("Schedule post")
    const scheduled = requests("smore_submit_reddit_outreach")[0]
    assert.deepEqual(scheduled.rows, [
      { row_id: scheduled.idempotency_key, action: "post", subreddit: name, kind: "self", title: "Basil on my windowsill",
        scheduled_at: at, flair_id: "tips", body: "  The exact leaves.\nSecond line.  " },
    ])
    assert.ok(view().text.includes(`Sent · ${post}`))
    await press("Threads")
    await press("Tick now")
    assert.ok(view().text.includes("Views: 101 · Shares: 2 · Upvotes: 24 · Upvote ratio: 95% · Comments: 2"))
    assert.deepEqual(app.events.at(-1), ["rufus", 1])
    await press("Reply")
    assert.ok(view().text.includes(question))
    assert.equal(field("Your reply").Text(), "")
    assert.equal(requests("smore_draft_reddit_reply").length, 0)
    await press("Dictate")
    await press("Stop dictation")
    assert.equal(field("Your reply").Text(), "Genovese.")
    await press("Draft with Ember")
    await press("Check suggestion")
    await press("Use draft")
    assert.equal(field("Your reply").Text(), "Try Genovese.")
    await press("Review reply")
    await press("Cancel")
    assert.equal(requests("smore_submit_reddit_outreach").length, 1)
    await press("Review reply")
    await press("Send reply")
    const response = requests("smore_submit_reddit_outreach")[1]
    assert.deepEqual(response.rows, [
      { row_id: response.idempotency_key, action: "reply", subreddit: name,
        post_fullname: post, parent_comment_fullname: comment, message: "Try Genovese." },
    ])
    assert.deepEqual(app.events.at(-1), ["rufus", 0])
    assert.deepEqual([...new Set(app.calls.map(c => c.name))].sort(), [...blueprint.requiredTools].sort())
    await press("Settings")
    assert.ok(view().text.includes("1 / 100 confirmed replies"))
    await app.switchTo("two")
    assert.ok(view().buttons.has("Choose a Reddit account"))
    await app.switchTo("one")
    await press("Threads")
    await press("Tick now")
    assert.ok(!view().buttons.has("Reply"))
    await press("Replied")
    assert.ok(view().text.includes(question))
    await press("Settings")
    await press("Sign out")
    assert.ok(app.cleared())
    assert.ok(view().buttons.has("Sign in to S’more"))
  }))

test("a reply elsewhere suppresses the local draft after refresh without teaching the other account", () =>
  walkthrough(async app => {
    const { press, field, view, requests } = app
    await press("Choose a Reddit account", connection)
    await press("Settings")
    await press("Turn learning on")
    await press("Threads")
    await press("Track a post", `r/${name} ${post}`)
    await press("Track a post", `${name} ${post}`)
    assert.ok(view().text.includes("already tracking"))
    assert.deepEqual(requests("smore_get_reddit_posting_context"), [{ connection_id: connection, subreddit: name, post_fullname: post }])
    await press("Tick now")
    await press("Reply")
    field("Your reply").SetText("My private draft")
    await press("Back to comments")
    await press("u/Cedar · Switch account", secondConnection)
    await press("Threads")
    assert.ok(!view().text.includes(post))
    assert.ok(!view().buttons.has("Continue reply"))
    await press("Settings")
    assert.ok(view().buttons.has("Turn learning on"))
    await press("u/Maple · Switch account", connection)
    await press("Threads (1)")
    await press("Continue reply")
    assert.equal(field("Your reply").Text(), "My private draft")
    await press("Back to comments")
    app.controls.answered = true
    await press("Tick now")
    assert.ok(!view().buttons.has("Continue reply"))
    assert.deepEqual(app.events.at(-1), ["rufus", 0])
    await press("Skipped")
    await press("View reply")
    assert.ok(view().text.includes("already replied"))
    assert.ok(view().text.includes("My private draft"))
    assert.ok(!view().buttons.has("Review reply"))
    await press("Settings")
    assert.ok(view().text.includes("0 / 100 confirmed replies"))
    assert.equal(requests("smore_submit_reddit_outreach").length, 0)
    assert.equal(requests("smore_draft_reddit_reply").length, 0)
  }))

for (const stage of ["dictation", "review"]) {
  test(`a scheduled check ends ${stage} when the same account has already replied elsewhere`, async () => {
    const timers = new Set<Timer>()
    await walkthrough(async app => {
      const { press, field, view, requests } = app
      await press("Choose a Reddit account", connection)
      await press("Settings")
      await press("Turn learning on")
      await press("Minutes between checks: Manual", "5")
      await press("Threads")
      await press("Track a post", `${name} ${post}`)
      await press("Tick now")
      await press("Reply")
      field("Your reply").SetText("Keep my unsent words")
      await press(stage === "dictation" ? "Dictate" : "Review reply")
      const stale = view().buttons.get(stage === "dictation" ? "Stop dictation" : "Send reply")
      assert.ok(stale)
      app.controls.answered = true
      const [timer] = timers
      await timer.fire()
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(app.controls.cancelledRecordings, stage === "dictation" ? 1 : 0)
      assert.ok(view().text.includes("already replied"))
      assert.ok(view().text.includes("Keep my unsent words"))
      assert.ok(!view().buttons.has("Send reply"))
      stale()
      await press("Back to comments")
      await press("Settings")
      assert.ok(view().text.includes("0 / 100 confirmed replies"))
      assert.equal(requests("smore_submit_reddit_outreach").length, 0)
    }, timers)
  })
}

for (const stage of ["preview", "approval", "dispatched"]) {
  test(`another reply discovered during ${stage} takes effect before the queue write completes`, async () => {
    const timers = new Set<Timer>()
    await walkthrough(async app => {
      const { press, field, view, requests } = app
      await press("Choose a Reddit account", connection)
      await press("Settings")
      await press("Minutes between checks: Manual", "5")
      await press("Threads")
      await press("Track a post", `${name} ${post}`)
      await press("Tick now")
      await press("Reply")
      const words = "  My own draft.\nKeep this line.  "
      field("Your reply").SetText(words)
      await press("Review reply")
      const stale = view().buttons.get("Send reply")!
      assert.ok(stale)
      app.controls.unknown = true
      if (stage === "dispatched") await press("Send reply")
      const write = app.pauseNextWrite(stage === "approval" ? `"checking"` : "t1_answer")
      if (stage === "approval") await press("Send reply")
      app.controls.answered = true
      const [timer] = timers
      const refresh = timer.fire()
      try {
        await new Promise<void>(resolve => setImmediate(resolve))
        assert.ok(write.snapshot())
        assert.equal(requests("smore_get_reddit_post_comments").length, 2)
        assert.ok(!view().buttons.has("Send reply"))
        stale()
      } finally { write.release() }
      await refresh
      for (let i = 0; i < 2; i++) {
        await app.switchTo("two")
        await app.switchTo("one")
        await press("Threads")
        await press("All")
        await press("View reply")
        assert.ok(view().text.includes(words))
        assert.ok(view().text.includes(stage === "dispatched" ? "Delivery is uncertain" : "already replied"))
        assert.ok(!view().buttons.has("Review reply"))
        assert.equal(view().buttons.has("Check receipt"), stage === "dispatched")
        assert.equal(requests("smore_submit_reddit_outreach").length, stage === "dispatched" ? 1 : 0)
      }
    }, timers)
  })
}

test("a link draft reuses its key after a lost response and never retries an uncertain publication", () =>
  walkthrough(async app => {
    const { press, field, view, requests } = app
    const url = "https://example.test/garden?p=2"
    await press("Choose a Reddit account", connection)
    await press("Post")
    await press("Link post", name)
    field("Link URL").SetText(url)
    field("Topic").SetText("Choosing herbs for a window box")
    field("Facts · 2–8 lines").SetText("I have a north window\nThe pot has drainage")
    field("Your experience · 1–8 lines").SetText("I grow herbs indoors")
    app.controls.offlineDraft = true
    await press("Draft with Ember")
    assert.ok(view().text.includes("Can’t reach S’more"))
    await app.switchTo("two")
    await app.switchTo("one")
    await press("Post")
    await press("Continue draft")
    assert.equal(requests("smore_get_reddit_posting_context").length, 2)
    assert.ok(view().buttons.has("Choose required flair"))
    app.controls.offlineDraft = false
    await press("Draft with Ember")
    const drafts = requests("smore_draft_reddit_post")
    assert.equal(drafts.length, 2)
    assert.deepEqual(drafts[0], drafts[1])
    assert.ok(view().text.includes("Link titles ranked by Viral Score"))
    assert.ok(!view().text.includes("Leaves A"))
    assert.deepEqual(requests("predict_viral_score"), options.map(o => ({
      network: "reddit", subreddit: name, titles: [o.title], post_type: "link",
    })))
    await press("Choose A")
    assert.equal(field("Link URL").Text(), url)
    await press("Choose required flair", "tips")
    await press("Review post")
    assert.ok(view().text.includes(`When: Now\nLink post\nFlair: Plant tips (tips)\nTitle: My basil A\n\n${url}`))
    app.controls.unknown = true
    await press("Publish post")
    const submitted = requests("smore_submit_reddit_outreach")
    assert.equal(submitted.length, 1)
    assert.deepEqual(submitted[0].rows, [{ row_id: submitted[0].idempotency_key, action: "post", subreddit: name,
      kind: "link", title: "My basil A", link_url: url, flair_id: "tips" }])
    assert.ok(view().text.includes("Checking delivery"))
    assert.ok(!view().buttons.has("Review post"))
    await app.switchTo("two")
    await app.switchTo("one")
    await press("Threads")
    await press("Tick now")
    assert.equal(requests("smore_get_reddit_post_comments").length, 0)
    await press("Post")
    await press("View delivery")
    await press("Check receipt")
    assert.ok(view().text.includes("Checking delivery"))
    app.controls.unknown = false
    await press("Check receipt")
    assert.ok(view().text.includes(`Sent · ${post}`))
    assert.equal(requests("smore_submit_reddit_outreach").length, 1)
  }))

test("a schedule that expires while reviewing stays editable and never becomes an immediate post", () =>
  walkthrough(async ({ press, field, view, requests }) => {
    await press("Choose a Reddit account", connection)
    await press("Post")
    await press("Text post", name)
    field("Title").SetText("My indoor garden")
    field("Post text").SetText("I grow herbs indoors.")
    await press("Choose required flair", "tips")
    const deadline = Date.now() + 3600000
    await press("Set time", new Date(deadline).toISOString())
    await press("Review post")
    const now = Date.now
    try {
      Date.now = () => deadline + 1
      await press("Schedule post")
    } finally { Date.now = now }
    assert.ok(view().text.includes("Choose a future time"))
    assert.ok(view().buttons.has("Change time"))
    assert.equal(field("Post text").Text(), "I grow herbs indoors.")
    assert.equal(requests("smore_submit_reddit_outreach").length, 0)
    await press("Change time", "")
    await press("Review post")
    assert.ok(view().text.includes("When: Now"))
    await press("Cancel")
    assert.equal(requests("smore_submit_reddit_outreach").length, 0)
  }))

async function pendingCharge(offlineMetrics: boolean) {
  const timers = new Set<Timer>()
  async function check() {
    assert.equal(timers.size, 1)
    const [timer] = timers
    assert.equal(timer.seconds, 300)
    await timer.fire()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  await walkthrough(async app => {
    const { press, requests, view } = app
    await press("Choose a Reddit account", connection)
    await press("Threads")
    await press("Track a post", `${name} ${post}`)
    await press("Settings")
    await press("Max comments per check: 25", "7")
    assert.equal(timers.size, 0)
    await press("Minutes between checks: Manual", "5")
    await check()
    assert.deepEqual(requests("smore_get_reddit_post_comments"), [{ post_fullname: post, sort: "new", depth: 6, limit: 7 }])
    assert.deepEqual(app.events.at(-1), ["rufus", 1])
    await press("u/Cedar · Switch account", secondConnection)
    assert.equal(timers.size, 0)
    await press("u/Maple · Switch account", connection)
    app.controls.chargePending = true
    app.controls.offlineMetrics = offlineMetrics
    await check()
    assert.ok(view().text.includes("Scheduled checks are off"))
    assert.ok(!view().text.includes("fixture billing details"))
    assert.equal(timers.size, 0)
    await app.switchTo("two")
    await app.switchTo("one")
    await press("Settings")
    assert.ok(view().buttons.has("Minutes between checks: Manual"))
    assert.ok(view().buttons.has("Max comments per check: 7"))
    assert.equal(requests("smore_submit_reddit_outreach").length, 0)
    assert.equal(requests("smore_draft_reddit_reply").length, 0)
  }, timers)
}

test("scheduled checks respect the selected account, stop on a pending charge and stay paused after reopening", () => pendingCharge(false))
test("scheduled checks respect a pending charge even when another lookup fails first", () => pendingCharge(true))
