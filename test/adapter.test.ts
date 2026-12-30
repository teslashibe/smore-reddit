import { test } from "node:test"
import assert from "node:assert/strict"
import { accounts, draftPost, existingPost, liveRules, redditAdapter, replyApprovals, trackedPosts, type PostMetrics, type RedditHooks, type TrackedPost } from "../gui/adapter.ts"
import { Guard, locked, reconcile, skip } from "../gui/core/guard.ts"
import { Ledger, merge } from "../gui/core/ledger.ts"
import { Settings } from "../gui/core/settings.ts"
import { Tick } from "../gui/core/tick.ts"
import { pollReceipt } from "../gui/core/transport.ts"
import { examples, learn, suggest } from "../gui/core/voice.ts"
import type { Contract, Item, Sample } from "../gui/core/types.ts"

const connectionId = "33333333-3333-4333-8333-333333333333"
const batchId = "44444444-4444-4444-8444-444444444444"
const sender = "Camper"
const subreddit = "founders"
const postFullname = "t3_abc"
const target = { sender, subreddit, connectionId }
const tracked: TrackedPost = { ...target, postFullname, title: "Where do you work?", body: "I use a shared office." }
const now = "2026-12-20T15:00:00Z"
const later = "2026-12-20T15:30:00Z"
const connection = { connection_id: connectionId, status: "connected", can_send: true, username: sender,
  karma: { total: 103, comment: 53, link: 50 }, account_age_days: 28 }
const context = {
  connection_id: connectionId, observed_at: now, metadata: { name: "Founders", is_banned: false, can_submit: true },
  rules: [{ short_name: "Post clearly", description: "Supply details" }], site_rules: ["Be respectful"],
  flairs: [{ id: "flair1", text: "Discussion", text_editable: false, mod_only: false }],
  requirements: { is_flair_required: false },
  capabilities: {
    post_kinds: { self: true, link: true, video: null }, flair_required: true,
    post_requirements: { title_min_length: 10, title_required_words: ["demo", "shop"], guidelines: "Add details" },
    link_flair_templates: [{ id: "flair1", text: "Discussion", text_editable: false, mod_only: false },
      { id: "flair2", text: "Advice", text_editable: true, mod_only: false },
      { id: "flair3", text: "Staff only", mod_only: true, text_editable: false }],
  },
  karma_minimum: 100, karma_minimum_status: "stated", account_age_minimum_days: 30, account_age_minimum_status: "conditional",
  requirement_check: { ok: true, complete: false, failures: [] },
}
const top = { subreddit: { name: subreddit }, rules_untrusted: ["<script>Do not send</script>"],
  ai_policy: { status: "possible_ban", rule_untrusted: "Review generated text" },
  formats: [{ group: "media", label: "Text", posts: 10, lift: 1.24, rate: 0.12 }],
  best_window: { label: "Morning", from: "08:00", to: "11:00", lift: 1.15, rate: 0.11 } }
const settings = Settings({ id: "smore-reddit", name: "Rufus", role: "Reddit", slash: "/smore-reddit",
  shortcut: "alt+shift+r", scopes: [], requiredTools: [], settings: [{ key: "connectionId", initial: connectionId, label: "Account" }] },
  { learningEnabled: true })

function post(): Item {
  return { id: "draft:1", title: "My company sold 3 products", body: "  An exact draft.\nA second line.  ", timestamp: 1,
    state: "pending", context: "", fields: { ...target, action: "post", kind: "self", postAt: "", flairId: "flair1",
      flairText: "Discussion", learn: "false" } }
}

type Args = Record<string, unknown>
type Call = { name: string; args: Args; key?: string }
function fixture(responses: Record<string, unknown> = {}) {
  const calls: Call[] = []
  const answers: Record<string, unknown> = { smore_list_reddit_connections: { connections: [connection] },
    smore_get_reddit_posting_context: context, smore_get_top_posts: top, ...responses }
  const api: Contract = {
    async tools() { return [] },
    async call<T>(name: string, args: Args, key?: string) {
      calls.push({ name, args, key })
      assert.ok(Object.hasOwn(answers, name), `Unexpected tool: ${name}`)
      const answer = answers[name]
      return (typeof answer === "function" ? await answer(args, key) : answer) as T
    },
  }
  return { api, answers, calls, requests: (name: string) => calls.filter(c => c.name === name).map(c => c.args) }
}

function adapter(changes: Partial<RedditHooks> = {}) {
  return redditAdapter({ tracked: () => [tracked], queue: () => [], metrics() {}, posted() {}, ...changes })
}

function batch(status: string, row?: Args, external_id?: string) {
  return { batch_id: batchId, platform: "reddit", status: status === "sent" ? "completed" : status,
    sender: { connection_id: connectionId, submitted_connection_id: connectionId, username: sender },
    progress: { total: 1, sending: 0, queued: 0, sent: 0, send_unknown: 0, failed: 0, cancelled: 0,
      [status === "scheduled" ? "queued" : status]: 1 },
    ...(row && { rows: [{ ...row, status, external_id, attempts: 1 }] }) }
}

async function ledger() {
  const files = new Map<string, string>()
  const store = Ledger({
    async StatAsync(path) { return { exists: files.has(path), isDir: false, size: 0, modified: 0 } },
    async ReadFileAsync(path) { return { text: files.get(path) } },
    async WriteFileAsync(path, data) { files.set(path, String(data)); return { ok: true } },
  }, "smore-reddit", "local", () => true)
  await store.read("queue", [])
  return store
}

test("live rules compare current standing and combine the selected community’s capabilities, rules, AI policy and benchmarks", async () => {
  const { api, calls, requests } = fixture({ smore_list_reddit_connections: { connections: [
    { ...connection, status: "disconnected" }, { ...connection, can_send: false }, { ...connection, username: undefined },
    { ...connection, username: "u/Camper" },
  ] } })
  const item = post()
  assert.deepEqual(await accounts(api), [{ sender, connectionId, karma: 103, ageDays: 28 }])
  const live = await liveRules(api, item)
  assert.deepEqual(requests("smore_get_reddit_posting_context"),
    [{ connection_id: connectionId, subreddit, title: item.title, kind: "self", body: item.body }])
  assert.deepEqual(requests("smore_get_top_posts"), [{ subreddit }])
  assert.equal(calls.length, 4)
  assert.equal(live.flairRequired, true)
  assert.deepEqual(live.flairs, [{ id: "flair1", text: "Discussion", editable: false }, { id: "flair2", text: "Advice", editable: true }])
  assert.deepEqual(live.postKinds, context.capabilities.post_kinds)
  assert.deepEqual(live.requirements, context.capabilities.post_requirements)
  assert.deepEqual(live.check, context.requirement_check)
  assert.deepEqual(live.formats, top.formats)
  assert.deepEqual(live.bestWindow, top.best_window)
  for (const text of ["Karma: 103 · minimum: 100 (stated)", "Account age (days): 28 · minimum: 30 (conditional)",
    "Flair: required", "link: allowed", "Partial check", "Post clearly: Supply details", "Be respectful",
    "08:00–11:00 UTC", "Text 1.24×", "<script>Do not send</script>", "possible ban", "Review generated text"]) {
    assert.ok(live.summary.includes(text), text)
  }
  item.title = ""
  item.body = ""
  await liveRules(api, item)
  assert.deepEqual(requests("smore_get_reddit_posting_context")[1], { connection_id: connectionId, subreddit, kind: "self" })
})

test("the post writer forwards the reviewed plan and its key to the post drafting tool", async () => {
  const { api, calls } = fixture({ smore_draft_reddit_post: { draft_id: batchId } })
  const key = "post:fixture:1"
  const input = { subreddit, idempotency_key: key, count: 3, plan: { format: "text only", length_words: 120,
    angle: "Working from a shared office", points: [{ point: "Meeting people", evidence: "I met my neighbor" },
      { point: "Buying furniture", evidence: "I bought a chair" }], author_specifics: ["I share an office"], closing: "" } }
  assert.deepEqual(await draftPost(api, input), { draft_id: batchId })
  assert.deepEqual(calls, [{ name: "smore_draft_reddit_post", args: { ...input, model: "ember-v1" }, key }])
})

test("Guard re-reads on every review and refuses changed accounts, live failures, unsupported kinds and stale flairs", async () => {
  const { api, answers, requests } = fixture()
  const item = post()
  const guard = Guard(api, adapter(), async () => assert.fail("unexpected save"), () => true)
  const blocked = async (reason: RegExp) => {
    assert.match((await guard.send(item, settings, async () => assert.fail("unexpected preview")))!, reason)
    assert.equal(item.state, "pending")
  }
  await liveRules(api, item)
  answers.smore_list_reddit_connections = { connections: [{ ...connection, username: "SomeoneElse" }] }
  await blocked(/Reconnect/)
  answers.smore_list_reddit_connections = { connections: [connection] }
  answers.smore_get_reddit_posting_context = { ...context, requirement_check: { complete: false, ok: false,
    failures: [{ field: "title", rule: "title_required_words", values: ["community", "support"] }] } }
  await blocked(/title required words: community, support/)
  answers.smore_get_reddit_posting_context = { ...context, capabilities: { ...context.capabilities, post_kinds: { self: false } } }
  await blocked(/self posts/)
  answers.smore_get_reddit_posting_context = context
  item.fields.flairText = "Old name"
  await blocked(/flair changed/)
  item.fields.flairId = item.fields.flairText = ""
  await blocked(/required flair/)
  item.fields.flairId = "flair1"
  item.fields.flairText = "Discussion"
  assert.equal(await guard.send(item, settings, async () => false), undefined)
  const changed = await guard.send(item, settings, async () => { item.body += "changed"; return true })
  assert.match(changed!, /draft changed/)
  assert.equal(requests("smore_get_reddit_posting_context").length, 7)
  assert.equal(requests("smore_submit_reddit_outreach").length, 0)
})

test("approved scheduled text is sent exactly once and only a matching polled row persists the resulting post", async () => {
  const { api, answers, requests, calls } = fixture({ smore_submit_reddit_outreach: batch("scheduled") })
  const store = await ledger()
  const item = post()
  item.fields.postAt = new Date(Date.now() + 3600000).toISOString()
  const channel = adapter({ queue: () => [item], posted(row, id) { assert.equal(row.id, item.id); item.fields.postFullname = id } })
  const save = () => store.write("queue", [item])
  const guard = Guard(api, channel, save, () => true)
  await guard.send(item, settings, async (text, parts) => {
    assert.ok(text.includes("Review generated text"))
    assert.equal(parts.exact, `From: u/Camper\nTo: r/founders\nWhen: ${item.fields.postAt}\nText post\n` +
      `Flair: Discussion (flair1)\nTitle: ${item.title}\n\n${item.body}`)
    return true
  })
  const key = item.approval!.key
  const row = { row_id: key, action: "post", kind: "self", title: item.title, body: item.body, subreddit,
    scheduled_at: item.fields.postAt, flair_id: "flair1" }
  assert.deepEqual(requests("smore_submit_reddit_outreach"), [{ connection_id: connectionId, idempotency_key: key, rows: [row] }])
  assert.equal(calls.at(-1)?.key, key)
  assert.equal(item.state, "queued")
  assert.equal(item.receiptId, batchId)
  const responses = [batch("sending", row), batch("sent", row, postFullname)]
  answers.smore_get_reddit_outreach = () => responses.shift()
  const waits: number[] = []
  await pollReceipt(async () => {
    const result = await channel.receipt(api, item)
    reconcile(item, result)
    await save()
    return result
  }, async seconds => waits.push(seconds), () => true)
  assert.deepEqual(waits, [2])
  assert.deepEqual(requests("smore_get_reddit_outreach"), [{ batch_id: batchId }, { batch_id: batchId }])
  const [saved] = await store.read("queue", [])
  assert.equal(saved.state, "sent")
  assert.equal(saved.fields.postFullname, postFullname)
  assert.equal(learn([], saved, settings), false)
  await guard.send(item, settings, async () => true)
  assert.equal(requests("smore_submit_reddit_outreach").length, 1)
})

test("a link uses only link_url; send_unknown, mismatched and partial receipts stay locked across reload", async () => {
  const { api, answers, requests } = fixture({ smore_submit_reddit_outreach: batch("queued") })
  const item = post()
  item.fields.kind = "link"
  item.body = "https://example.test/one?a=%20&b=2"
  const store = await ledger()
  const channel = adapter({ posted() { assert.fail("unconfirmed post") } })
  const guard = Guard(api, channel, () => store.write("queue", [item]), () => true)
  await guard.send(item, settings, async (_, { exact }) => { assert.ok(exact.endsWith("\n\n" + item.body)); return true })
  const input = { subreddit, kind: "link", title: item.title, link_url: item.body }
  assert.deepEqual(requests("smore_get_reddit_posting_context"), [{ connection_id: connectionId, ...input }])
  const key = item.approval!.key
  const row = { ...input, action: "post", row_id: key, flair_id: "flair1" }
  assert.deepEqual(requests("smore_submit_reddit_outreach")[0].rows, [row])
  const sent = batch("sent", row, postFullname)
  for (const answer of [batch("send_unknown", row, postFullname), { ...sent, progress: { ...sent.progress, send_unknown: 1 } },
    { ...sent, progress: { ...sent.progress, queued: 1 } }, { ...sent, progress: { ...sent.progress, sending: 1 } },
    { ...sent, batch_id: "wrong-batch" }, { ...sent, sender: { connection_id: "wrong-account" } },
    batch("sent", { ...row, row_id: "wrong" }, postFullname), batch("sent", { ...row, title: "Changed" }, postFullname),
    batch("sent", row, "t1_wrong"), batch("sent", row), batch("sent")]) {
    answers.smore_get_reddit_outreach = answer
    reconcile(item, await channel.receipt(api, item))
    assert.equal(item.state, "checking")
    assert.equal(item.receiptId, batchId)
    assert.equal(item.fields.postFullname, undefined)
  }
  await store.write("queue", [item])
  const [pending] = await store.read("queue", [])
  assert.equal(locked(pending), true)
  await guard.send(pending, settings, async () => assert.fail("second approval"))
  assert.equal(requests("smore_submit_reddit_outreach").length, 1)
})

test("a lost submit response leaves an approved lock and cannot trigger an invented lookup or a retry", async () => {
  const { api, requests } = fixture({ smore_submit_reddit_outreach() { throw new Error("offline") } })
  const channel = adapter()
  const guard = Guard(api, channel, async () => {}, () => true)
  const item = post()
  await guard.send(item, settings, async () => true)
  assert.equal(item.state, "checking")
  assert.equal(item.receiptId, undefined)
  assert.equal((await channel.receipt(api, item)).state, "checking")
  await guard.send(item, settings, async () => true)
  assert.equal(requests("smore_submit_reddit_outreach").length, 1)
  assert.equal(requests("smore_get_reddit_outreach").length, 0)
})

test("a receipt cannot add a schedule, flair or content to the approved post or validate a changed local preview", async () => {
  const { api, answers, requests } = fixture({ smore_submit_reddit_outreach: batch("queued"),
    smore_get_reddit_posting_context: { ...context, capabilities: { ...context.capabilities, flair_required: false } } })
  const item = post()
  item.fields.flairId = item.fields.flairText = ""
  const channel = adapter({ posted() { assert.fail("inconsistent receipt") } })
  await Guard(api, channel, async () => {}, () => true).send(item, settings, async () => true)
  const [submitted] = requests("smore_submit_reddit_outreach")
  const [row] = submitted.rows as Args[]
  for (const change of [{ scheduled_at: later }, { flair_id: "flair1" }, { link_url: "https://example.test/" },
    { first_comment: "Extra text" }, { flair_text: "Unapproved" }]) {
    answers.smore_get_reddit_outreach = batch("sent", { ...row, ...change }, postFullname)
    reconcile(item, await channel.receipt(api, item))
    assert.equal(item.state, "checking")
    assert.equal(item.receiptId, batchId)
  }
  item.title = "An edited title after approval"
  answers.smore_get_reddit_outreach = batch("sent", { ...row, title: item.title }, postFullname)
  reconcile(item, await channel.receipt(api, item))
  assert.equal(item.state, "checking")
  assert.equal(requests("smore_submit_reddit_outreach").length, 1)
})

test("wrong account, bad schedule, unauthorised dispatch and a confirmed refusal cannot result in another send", async () => {
  const { api, answers, requests } = fixture({ smore_submit_reddit_outreach: batch("queued") })
  const item = post()
  const channel = adapter()
  const guard = Guard(api, channel, async () => {}, () => true)
  assert.equal((await channel.dispatch(api, item, "missing-approval")).state, "checking")
  const wrongAccount = { ...settings, channel: { connectionId, sender: "another" } }
  assert.match((await guard.send(item, wrongAccount, async () => assert.fail("changed sender")))!, /account/)
  item.fields.postAt = "2099-12-01"
  assert.match((await guard.send(item, settings, async () => assert.fail("bad schedule")))!, /time zone/)
  assert.equal(requests("smore_submit_reddit_outreach").length, 0)
  item.fields.postAt = ""
  await guard.send(item, settings, async () => true)
  const [submitted] = requests("smore_submit_reddit_outreach")
  const [row] = submitted.rows as Args[]
  answers.smore_get_reddit_outreach = batch("failed", { ...row, error_code: "flair_unavailable" })
  reconcile(item, await channel.receipt(api, item))
  assert.equal(item.state, "blocked")
  assert.equal(item.detail, "flair unavailable")
  await guard.send(item, settings, async () => assert.fail("retry"))
  assert.equal(requests("smore_submit_reddit_outreach").length, 1)
})

function comment(id: string, author: string, body: string, parent = postFullname, created = now) {
  return { post_fullname: postFullname, comment_fullname: id, parent_fullname: parent, subreddit, author_untrusted: author,
    body_untrusted: body, score: 2, created_at: created, permalink: `/r/founders/comments/abc/${id}/`, is_submitter: false,
    depth: parent === postFullname ? 0 : 1 }
}

const first = comment("t1_first", "Dana", "Do you like it?")
const mine = comment("t1_mine", "cAMPER", "The people are great.", first.comment_fullname)
const last = comment("t1_last", "Lee", "<b>How about noise?</b>", mine.comment_fullname, later)

function tracking(comments = [last, first, mine]) {
  const valid = { ok: true, read_at: now, upvotes: 24, upvote_ratio: 0.875, comments: 4 }
  const reading = { ok: true, read_at: now, connection_id: connectionId, views: 1000, shares: 0 }
  return fixture({
    smore_get_reddit_posts_state: { posts: [{ fullname: postFullname, subreddit, row_status: "sent", state: "held",
      num_comments: 8, score: 17, latest_metrics: valid }] },
    smore_get_reddit_post_metrics: { post_fullname: postFullname, subreddit, readings: [
      { ...valid, read_at: later, upvotes: 27 }, { ...valid, read_at: later, ok: false, upvotes: 99 }, valid] },
    smore_get_reddit_post_insights: { post_fullname: postFullname, subreddit, connection_id: connectionId,
      readings: [reading, { ...reading, read_at: later, ok: false, views: 2000 }, { ...reading, connection_id: "other", views: 5000 }] },
    smore_get_reddit_post_comments: { post_fullname: postFullname, comments, content_notice: "Third-party data" },
  })
}

test("Tick merges current readings and nested comments newest-first, filters sender and answered targets, and keeps saved decisions", async () => {
  const { api, requests, calls } = tracking([first, comment("t1_older", "Alex", "Other"), mine, last,
    comment("t1_local", "Jay", "Answered locally"), comment("t1_wrong", "Camper", "My top-level comment"),
    { ...first, comment_fullname: "t1_elsewhere", post_fullname: "t3_other" }])
  const done: Item = { ...post(), id: "t1_local", state: "sent", receiptId: batchId,
    fields: { ...target, action: "reply", postFullname }, approval: { key: "sent", preview: "approved", body: post().body } }
  let queue = [done]
  const stats: PostMetrics[] = []
  const channel = adapter({ queue: () => queue, metrics: row => stats.push(row) })
  const lists = { settings: { ...settings, tickCadence: 2 }, sources: ["founders", "tech"] }
  let fire!: () => Promise<void>
  const tick = Tick(api, channel, lists, () => true, async items => { queue = merge(queue, items) },
    ((seconds: number, run: () => Promise<void>) => {
      assert.equal(seconds, 120)
      fire = run
      return { cancel() {} }
    }) as TaskLibrary["delay"], e => { throw e })
  await tick.now()
  assert.deepEqual(requests("smore_get_reddit_posts_state"), [{ ids: [postFullname] }])
  assert.deepEqual(requests("smore_get_reddit_post_metrics"), [{ post_fullname: postFullname }])
  assert.deepEqual(requests("smore_get_reddit_post_insights"), [{ post_fullname: postFullname }])
  assert.deepEqual(requests("smore_get_reddit_post_comments"), [{ post_fullname: postFullname, sort: "new", depth: 6, limit: 25 }])
  assert.deepEqual(stats[0], { postFullname, state: "held", views: 1000, shares: 0, upvotes: 27, upvoteRatio: 0.875,
    comments: 8, summary: "Held for moderator review · Views: 1000 · Shares: 0 · Upvotes: 27 · Upvote ratio: 87.5% · Comments: 8" })
  assert.deepEqual(queue.map(i => [i.id, i.state, i.body]), [
    ["t1_last", "pending", ""], ["t1_older", "pending", ""], ["t1_local", "sent", post().body],
  ])
  assert.equal(queue[0].fields.parentFullname, mine.comment_fullname)
  assert.ok(queue[0].context.includes(last.body_untrusted))
  queue[0].body = "Manual words"
  skip(queue[1])
  tick.schedule()
  await fire()
  tick.dispose()
  assert.equal(stats.length, 2)
  assert.equal(calls.length, 8)
  assert.equal(queue.length, 3)
  assert.equal(queue[0].body, "Manual words")
  assert.equal(queue[1].state, "skipped")
  assert.equal(queue[2], done)
})

test("tracking a selected post can still load comments without author insights or an outreach history", async () => {
  const { api, answers } = tracking()
  answers.smore_get_reddit_posts_state = answers.smore_get_reddit_post_metrics = () => { throw { code: "invalid_response" } }
  answers.smore_get_reddit_post_insights = () => { throw { code: "account_forbidden" } }
  const stats: PostMetrics[] = []
  const channel = adapter({ metrics: row => stats.push(row) })
  const result = await channel.discover(api, { settings, sources: [] })
  assert.deepEqual(result.map(c => c.id), [last.comment_fullname])
  assert.equal(stats[0].state, "unknown")
  assert.equal(stats[0].views, null)
  answers.smore_get_reddit_posts_state = () => { throw { code: "charge_pending" } }
  await assert.rejects(() => channel.discover(api, { settings, sources: [] }), { code: "charge_pending" })
})

test("manual tracking verifies the post, author, subreddit and connection before adding a thread", async () => {
  const { api, answers, requests } = fixture()
  const live = replyContext()
  const approved = () => existingPost(api, target, subreddit, postFullname)
  await assert.rejects(() => existingPost(api, target, subreddit, "t1_wrong"), /post ID/)
  assert.equal(requests("smore_get_reddit_posting_context").length, 0)
  for (const mismatch of [{ author: "SomeoneElse" }, { subreddit: "elsewhere" }, { fullname: "t3_other" }, { post_fullname: "t3_other" }]) {
    answers.smore_get_reddit_posting_context = { ...live, thread: { ...live.thread, post: { ...live.thread.post, ...mismatch } } }
    await assert.rejects(approved, /selected account/)
  }
  for (const mismatch of [{ connection_id: "wrong" }, { metadata: { name: "Other" } }, { thread: undefined }]) {
    answers.smore_get_reddit_posting_context = { ...live, ...mismatch }
    await assert.rejects(approved, /selected account/)
  }
  answers.smore_get_reddit_posting_context = live
  const saved = await approved()
  assert.deepEqual(requests("smore_get_reddit_posting_context").at(-1), { connection_id: connectionId, subreddit, post_fullname: postFullname })
  assert.deepEqual(trackedPosts([post(), saved]), [{ ...tracked, existing: true }])
})

test("an existing post without a S’more delivery or a readable thread leaves other posts and metrics available", async () => {
  const { api, answers, requests } = tracking([first])
  const prior = { ...tracked, existing: true, postFullname: "t3_other" }
  const batch = answers.smore_get_reddit_posts_state
  const comments = answers.smore_get_reddit_post_comments
  answers.smore_get_reddit_posts_state = ({ ids }: Args) => {
    if ((ids as string[]).includes(prior.postFullname)) throw { code: "invalid_response" }
    return batch
  }
  answers.smore_get_reddit_post_comments = ({ post_fullname }: Args) => {
    if (post_fullname === prior.postFullname) throw { code: "invalid_response" }
    return comments
  }
  const stats: PostMetrics[] = []
  const channel = adapter({ tracked: () => [prior, tracked], metrics: row => stats.push(row) })
  const rows = await channel.discover(api, { settings, sources: [] })
  assert.deepEqual(requests("smore_get_reddit_posts_state"), [{ ids: [postFullname] }, { ids: [prior.postFullname] }])
  assert.deepEqual(rows.map(row => row.id), [first.comment_fullname])
  assert.equal(stats[0].state, "held")
  assert.equal(stats[0].comments, 8)
  assert.match(stats[1].summary, /Comments unavailable/)
  for (const code of ["missing_scope", "charge_pending", "credits_exhausted", "rate_limited", "offline"]) {
    answers.smore_get_reddit_post_comments = () => { throw { code } }
    await assert.rejects(() => channel.discover(api, { settings, sources: [] }), { code })
  }
})

test("Tick batches only selected posts, never imports a send_unknown thread and applies a global limit across threads", async () => {
  const { api, answers, requests } = tracking()
  const posts = [tracked, { ...tracked, postFullname: "t3_two" }, { ...tracked, postFullname: "t3_maybe" }]
  answers.smore_get_reddit_posts_state = { posts: posts.map((p, index) => ({
    fullname: p.postFullname, subreddit, state: index === 1 ? "removed" : "live", row_status: index === 2 ? "send_unknown" : "sent",
  })) }
  answers.smore_get_reddit_post_comments = ({ post_fullname }: Args) => {
    const isFirst = post_fullname === postFullname
    const c = isFirst ? first : comment("t1_two", "Alex", "A later reply", "t3_two", later)
    return { post_fullname, comments: [{ ...c, post_fullname }] }
  }
  let queue: Item[] = []
  const stats: PostMetrics[] = []
  const channel = adapter({ tracked: () => [...posts, tracked], metrics: row => stats.push(row) })
  const tick = Tick(api, channel, { settings: { ...settings, maxItemsPerTick: 1 }, sources: [] }, () => true,
    async rows => { queue = merge(queue, rows) }, () => ({ cancel() {} }), e => { throw e })
  await tick.now()
  tick.dispose()
  assert.deepEqual(requests("smore_get_reddit_posts_state"), [{ ids: posts.map(p => p.postFullname) }])
  assert.deepEqual(requests("smore_get_reddit_post_comments").map(r => r.post_fullname), [postFullname, "t3_two"])
  assert.deepEqual(stats.map(s => s.state), ["live", "removed"])
  assert.equal(stats[1].views, null)
  assert.equal(stats[1].upvotes, null)
  assert.deepEqual(queue.map(row => row.id), ["t1_two"])
})

function replyContext(c = last) {
  const common = { post_fullname: postFullname, subreddit, locked: false, archived: false, removed: false }
  return { ...context, requirement_check: undefined, thread: {
    post: { ...common, fullname: postFullname, author: sender, title: tracked.title, body: tracked.body },
    parent: { ...common, fullname: c.comment_fullname, parent_fullname: c.parent_fullname, author: c.author_untrusted, body: c.body_untrusted },
  } }
}

test("removed targets stay unavailable across refresh and reload while children keep their own drafts", async () => {
  const child = comment("t1_child", "Alex", "A public question", first.comment_fullname)
  const nested = comment("t1_nested", "Sam", "A follow-up", child.comment_fullname, later)
  const other = comment("t1_other", "Lee", "A second question")
  const { api, answers, requests } = tracking([first, child, nested, other])
  const lists = { settings, sources: [] }
  const store = await ledger()
  let queue: Item[] = [{ ...post(), id: postFullname, title: tracked.title!, body: tracked.body!,
    fields: { ...target, action: "track", postFullname } }]
  const channel = adapter({ queue: () => queue, async redacted() { await store.write("queue", queue) } })
  const read = async () => { queue = merge(queue, await channel.discover(api, lists)) }
  const row = (id: string) => queue.find(r => r.id === id)!
  await read()
  row(first.comment_fullname).body = "  My own draft\n"
  row(child.comment_fullname).body = "My reply to Alex"
  row(nested.comment_fullname).suggestion = { id: batchId, type: "reply", platform: "reddit", after: 1 }
  row(other.comment_fullname).body = "Saved for later"
  skip(row(other.comment_fullname))
  const gone = { ...first, body_untrusted: "[removed]", author_untrusted: "[deleted]" }
  answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments: [gone, { ...other, body_untrusted: "[deleted]" }] }
  await read()
  queue = await store.read("queue", [])
  await channel.restore()
  assert.equal(row(first.comment_fullname).body, "  My own draft\n")
  assert.ok(locked(row(first.comment_fullname)))
  assert.equal(row(other.comment_fullname).state, "skipped")
  assert.equal(row(other.comment_fullname).body, "Saved for later")
  assert.equal(row(child.comment_fullname).body, "My reply to Alex")
  assert.equal(row(nested.comment_fullname).suggestion, undefined)
  for (const c of [child, nested]) {
    const item = row(c.comment_fullname)
    assert.ok(!locked(item) && item.context.includes(c.body_untrusted))
    await assert.rejects(() => channel.draft(api, item, []), /incomplete/)
  }
  for (const c of [first, other]) {
    assert.ok(!JSON.stringify(queue).includes(c.author_untrusted))
    assert.ok(!JSON.stringify(queue).includes(c.body_untrusted))
  }
  assert.equal(requests("smore_draft_reddit_reply").length, 0)
  assert.equal(requests("smore_submit_reddit_outreach").length, 0)
})

test("first discovery omits explicit markers and the live check refuses an unflagged marker", async () => {
  for (const body of ["[deleted]", "[removed]"]) {
    const { api, answers, requests } = tracking([{ ...first, body_untrusted: body }, last])
    let queue: Item[] = []
    const channel = adapter({ queue: () => queue })
    queue = merge([], await channel.discover(api, { settings, sources: [] }))
    assert.deepEqual(queue.map(row => row.id), [last.comment_fullname])
    const [item] = queue
    item.body = "My reply"
    answers.smore_get_reddit_posting_context = replyContext({ ...last, body_untrusted: body })
    const guard = Guard(api, channel, async () => assert.fail("unexpected approval"), () => true)
    assert.match((await guard.send(item, settings, async () => assert.fail("unexpected review")))!, /removed or deleted/)
    assert.ok(locked(item))
    assert.equal(item.body, "My reply")
    assert.ok(!JSON.stringify(item).includes(last.body_untrusted))
    assert.equal(requests("smore_submit_reddit_outreach").length, 0)
  }
})

for (const order of ["rules first", "context first"]) {
  for (const marker of ["[deleted]", "[removed]", "flag", "intact"]) {
    test(`a failed rules lookup respects the live reply target: ${order}, ${marker}`, async () => {
      const { api, answers, requests } = tracking([first])
      const store = await ledger()
      let queue: Item[] = []
      const channel = adapter({ queue: () => queue, redacted: () => store.write("queue", queue) })
      queue = merge([], await channel.discover(api, { settings, sources: [] }))
      const [item] = queue
      item.body = "My unsent reply"
      await store.write("queue", queue)
      const live = replyContext(first)
      if (marker === "flag") live.thread.parent.removed = true
      if (marker.startsWith("[")) live.thread.parent.body = marker
      const offline = new Error("Rules unavailable")
      const next = () => new Promise<void>(resolve => setImmediate(resolve))
      answers.smore_get_reddit_posting_context = async () => {
        if (order === "rules first") await next()
        return live
      }
      answers.smore_get_top_posts = async () => {
        if (order === "context first") await next()
        throw offline
      }
      const guard = Guard(api, channel, async () => assert.fail("unexpected approval"), () => true)
      const result = guard.send(item, settings, async () => assert.fail("unexpected preview"))
      if (marker === "intact") await assert.rejects(result, offline)
      else assert.match((await result)!, /removed or deleted/)
      await next()
      const [saved] = await store.read("queue", [])
      assert.equal(saved.body, "My unsent reply")
      assert.equal(locked(saved), marker !== "intact")
      assert.equal(JSON.stringify(saved).includes(first.body_untrusted), marker === "intact")
      assert.equal(JSON.stringify(saved).includes(first.author_untrusted), marker === "intact")
      assert.equal(requests("smore_get_reddit_posting_context").length, 1)
      assert.equal(requests("smore_get_top_posts").length, 1)
      assert.equal(requests("smore_submit_reddit_outreach").length, 0)
    })
  }
}

for (const marker of ["[removed]", "[deleted]"]) {
  test(`a late comments page cannot restore ${marker} targets or ancestor text at commit`, async () => {
    const child = comment("t1_child", "Alex", "A later question", first.comment_fullname)
    const deep = comment("t1_deep", "Sam", "A follow-up", child.comment_fullname)
    const { api, answers, requests } = tracking([first, child, deep])
    let queue: Item[] = [{ ...post(), id: postFullname, fields: { ...target, action: "track", postFullname } }]
    const channel = adapter({ queue: () => queue })
    const lists = { settings, sources: [] }
    const staged = await channel.discover(api, lists)
    const initial = staged.find(row => row.id === first.comment_fullname)!
    queue = merge(queue, [structuredClone(initial)])
    const root = queue.find(item => item.id === first.comment_fullname)!
    root.body = "My saved draft"
    let release!: () => void
    const metrics = new Promise<void>(resolve => { release = resolve })
    answers.smore_get_reddit_post_metrics = async () => { await metrics; return { post_fullname: postFullname, subreddit, readings: [] } }
    const refresh = channel.discover(api, lists)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(requests("smore_get_reddit_post_comments").length, 2)
    answers.smore_get_reddit_posting_context = replyContext({ ...first, body_untrusted: marker })
    assert.match(String(await channel.validate(api, root, settings)), /removed or deleted/)
    release()
    for (const rows of [await refresh, channel.current(staged)]) {
      assert.deepEqual(rows.map(row => row.id).sort(), [child.comment_fullname, deep.comment_fullname])
      assert.ok(rows.every(row => row.fields.partialThread && row.context.includes(JSON.parse(row.fields.thread)[0].body)))
      assert.ok(!JSON.stringify(rows).includes(first.body_untrusted))
      assert.ok(!JSON.stringify(rows).includes(first.author_untrusted))
    }
    assert.ok(locked(root))
    assert.equal(root.body, "My saved draft")
  })

  test(`a fetched ancestor marked ${marker} invalidates saved suggestions without losing the reply`, async () => {
    const { api, answers, requests } = tracking([last])
    const store = await ledger()
    let queue: Item[] = []
    const save = () => store.write("queue", queue)
    const channel = adapter({ queue: () => queue, linked: save, redacted: save })
    const lists = { settings, sources: [] }
    queue = merge([], await channel.discover(api, lists))
    const [item] = queue
    item.body = "My words"
    answers.smore_get_reddit_posting_context = (args: Args) => replyContext(args.parent_comment_fullname === mine.comment_fullname ? mine : first)
    answers.smore_draft_reddit_reply = async () => {
      const saved = JSON.stringify(await store.read("queue", []))
      assert.ok(saved.includes(first.comment_fullname))
      assert.ok(!saved.includes(first.body_untrusted))
      return { draft_id: batchId, platform: "reddit", type: "reply", state: "queued", poll_after_s: 1 }
    }
    item.suggestion = (await suggest(api, channel, item, [])).pending
    assert.ok(item.suggestion)
    await save()
    queue = await store.read("queue", [])
    await channel.restore()
    answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments: [{ ...first, body_untrusted: marker }] }
    await channel.discover(api, lists)
    const [saved] = await store.read("queue", [])
    assert.ok(saved.fields.partialThread && !saved.suggestion && !locked(saved))
    assert.equal(saved.body, "My words")
    await assert.rejects(() => channel.draft(api, saved, []), /incomplete/)
    assert.equal(requests("smore_draft_reddit_reply").length, 1)
    assert.equal(requests("smore_submit_reddit_outreach").length, 0)
  })

  test(`a ${marker} grandparent in an older thread clears related targets, suggestions and approval notices`, async () => {
    const child = comment("t1_child", "Alex", "A public question", first.comment_fullname)
    const deep = comment("t1_deep", "Sam", "A follow-up", child.comment_fullname)
    const sibling = comment("t1_sibling", "Kim", "Second question", first.comment_fullname)
    const other = comment("t1_other", "Lee", "Independent question")
    const { api } = tracking([first, child, deep, sibling, other])
    const store = await ledger()
    let queue: Item[] = []
    const channel = adapter({ queue: () => queue, redacted: () => store.write("queue", queue) })
    queue = merge([], await channel.discover(api, { settings, sources: [] }))
    const row = (id: string) => queue.find(r => r.id === id)!
    for (const item of queue) {
      const chain: { id?: string; from: string; body: string }[] = JSON.parse(item.fields.thread)
      for (const m of chain) {
        if (item.id === deep.comment_fullname && m.id === first.comment_fullname) {
          m.from = "[deleted]"
          m.body = marker
        }
        delete m.id
      }
      item.fields.thread = JSON.stringify(chain)
    }
    const intact = structuredClone(row(other.comment_fullname))
    row(deep.comment_fullname).suggestion = { id: batchId, type: "reply", platform: "reddit", after: 1 }
    for (const c of [child, sibling]) {
      const item = row(c.comment_fullname)
      item.state = "checking"
      if (c === child) item.receiptId = batchId
      item.body = "My locked words"
      item.approval = { key: item.id, body: item.body, preview: `${item.context}\n\n${channel.preview(item)}` }
    }
    await store.write("queue", queue)
    for (let i = 0; i < 2; i++) {
      queue = await store.read("queue", [])
      await channel.restore()
      const saved = JSON.stringify(await store.read("queue", []))
      assert.ok(!saved.includes(first.author_untrusted) && !saved.includes(first.body_untrusted))
      assert.equal(row(first.comment_fullname).state, "skipped")
      assert.equal(row(deep.comment_fullname).suggestion, undefined)
      assert.deepEqual(row(other.comment_fullname), intact)
      for (const c of [child, sibling]) {
        const item = row(c.comment_fullname)
        assert.ok(item.fields.partialThread && item.context.includes(c.body_untrusted))
        assert.equal(item.state, "checking")
        assert.equal(item.receiptId, c === child ? batchId : undefined)
        assert.deepEqual(item.approval, { key: item.id, body: "My locked words", preview: channel.preview(item) })
      }
    }
  })
}

for (const stage of ["context", "refresh", "save"]) {
  test(`a removal during ancestor lookup stops a new draft before Ember: ${stage}`, async () => {
    const { api, answers, requests } = tracking([last])
    const lists = { settings, sources: [] }
    const store = await ledger()
    let queue: Item[] = [{ ...post(), id: postFullname, fields: { ...target, action: "track", postFullname } }]
    const save = () => store.write("queue", queue)
    const gone = { ...first, body_untrusted: "[removed]" }
    async function remove() {
      answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments: [gone] }
      await channel.discover(api, lists)
    }
    const channel = adapter({ queue: () => queue, redacted: save, async linked() {
      await save()
      if (stage === "save") await remove()
    } })
    queue = merge(queue, await channel.discover(api, lists))
    const item = queue.find(i => i.id === last.comment_fullname)!
    item.body = "My saved text"
    item.fields.draftKey = "reply:12345"
    answers.smore_get_reddit_posting_context = async (args: Args) => {
      if (args.parent_comment_fullname === mine.comment_fullname) return replyContext(mine)
      if (stage === "refresh") await remove()
      return replyContext(stage === "context" ? gone : first)
    }
    await assert.rejects(() => channel.draft(api, item, []), /removed or deleted|comment changed/)
    queue = await store.read("queue", [])
    await channel.restore()
    const saved = queue.find(i => i.id === last.comment_fullname)!
    assert.ok(saved.fields.partialThread && !saved.fields.draftKey && !locked(saved))
    assert.equal(saved.body, "My saved text")
    assert.ok(!JSON.stringify(queue).includes(first.body_untrusted))
    assert.equal(requests("smore_draft_reddit_reply").length, 0)
    assert.equal(requests("smore_submit_reddit_outreach").length, 0)
  })
}

function legacyReply(ancestor: string, ...chain: (typeof first)[]): Item {
  const c = chain.at(-1)!
  const messages = chain.map(row => ({ from: row.author_untrusted, body: row.body_untrusted }))
  return {
    id: c.comment_fullname, timestamp: 1, title: `Reply to u/${c.author_untrusted} in r/${subreddit}`,
    context: [tracked.title, ...messages.map(m => `u/${m.from}:\n${m.body}`)].join("\n\n"),
    state: "pending", body: "My own words", suggestion: { id: batchId, type: "reply", platform: "reddit", after: 1 },
    fields: { ...target, action: "reply", postFullname, author: c.author_untrusted, parentFullname: c.parent_fullname,
      thread: JSON.stringify(messages), ancestor },
  }
}

test("a sender's comment still links its cached descendants to a removed parent before filtering", async () => {
  const { api, requests } = tracking([mine, { ...first, body_untrusted: "[removed]" }])
  const store = await ledger()
  let queue = [legacyReply(mine.comment_fullname, last)]
  const channel = adapter({ queue: () => queue, redacted: () => store.write("queue", queue) })
  assert.deepEqual(await channel.discover(api, { settings, sources: [] }), [])
  assert.ok(queue[0].fields.partialThread && !queue[0].suggestion)
  queue = await store.read("queue", [])
  await channel.restore()
  assert.ok(!queue[0].suggestion && !locked(queue[0]))
  assert.equal(queue[0].body, "My own words")
  assert.equal(requests("smore_get_draft").length, 0)
})

test("two older threads can identify a removed grandparent without a standalone parent row", async () => {
  const sibling = comment("t1_also", "Sky", "How late?", mine.comment_fullname)
  const gone = { ...first, body_untrusted: "[deleted]", author_untrusted: "[deleted]" }
  const queue = [legacyReply(postFullname, gone, mine, last), legacyReply(first.comment_fullname, mine, sibling),
    legacyReply(postFullname, first)]
  const channel = adapter({ queue: () => queue })
  await channel.restore()
  assert.ok(queue[2].fields.removed && locked(queue[2]))
  assert.ok(queue.slice(0, 2).every(item => item.fields.partialThread && !locked(item)))
  assert.ok(queue.every(item => !item.suggestion && item.body === "My own words"))
  assert.ok(!JSON.stringify(queue).includes(first.body_untrusted))
})

test("an unresolved older thread on a separate branch keeps its context and suggestion after reload", async () => {
  const other = comment("t1_other", "Alex", "A different question")
  const unknown = comment("t1_earlier", "Sam", "Another response", other.comment_fullname)
  const branch = legacyReply(other.comment_fullname, unknown, { ...mine, parent_fullname: unknown.comment_fullname }, last)
  const saved = structuredClone(branch)
  const store = await ledger()
  const { api } = tracking([{ ...first, body_untrusted: "[removed]" }])
  let queue: Item[] = [{ ...post(), id: postFullname, fields: { ...target, action: "track", postFullname } },
    legacyReply(postFullname, other), branch]
  const channel = adapter({ queue: () => queue, redacted: () => store.write("queue", queue) })
  await channel.discover(api, { settings, sources: [] })
  queue = await store.read("queue", [])
  await channel.restore()
  assert.equal(queue[0].fields.removedComments, first.comment_fullname)
  assert.deepEqual(queue[2], saved)
})

function trackedRow(): Item {
  return { ...post(), id: postFullname, fields: { ...target, action: "track", postFullname } }
}

for (const marker of ["[removed]", "[deleted]"]) {
  const gone = { ...first, body_untrusted: marker, author_untrusted: "[deleted]" }

  test(`an unidentified ${marker} above a shared parent clears both older conversations`, async () => {
    const sibling = comment("t1_also", "Sky", "How late?", mine.comment_fullname)
    const second = comment("t1_else", "Kim", "Where?")
    const separate = legacyReply(postFullname, second)
    const store = await ledger()
    const { api, answers, requests } = tracking([mine, first])
    let queue = [trackedRow(), legacyReply(postFullname, first, mine, last), legacyReply(postFullname, gone, mine, sibling), separate]
    if (marker === "[deleted]") queue.reverse()
    const row = (id: string) => queue.find(r => r.id === id)!
    const channel = adapter({ queue: () => queue, redacted: () => store.write("queue", queue) })
    await store.write("queue", queue)
    for (let i = 0; i < 2; i++) {
      queue = await store.read("queue", [])
      await channel.restore()
      assert.equal(row(postFullname).fields.removedComments, undefined)
      assert.ok(!JSON.stringify(queue).includes(first.body_untrusted))
      assert.ok(!JSON.stringify(queue).includes(first.author_untrusted))
      assert.deepEqual(row(second.comment_fullname), separate)
      for (const c of [last, sibling]) {
        const reply = row(c.comment_fullname)
        assert.ok(reply.fields.partialThread && !reply.suggestion && !locked(reply))
        assert.equal(reply.body, "My own words")
        await assert.rejects(() => channel.draft(api, reply, []), /incomplete/)
      }
    }
    await channel.discover(api, { settings, sources: [] })
    assert.equal(row(postFullname).fields.removedComments, first.comment_fullname)
    answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments: [first] }
    assert.deepEqual(await channel.discover(api, { settings, sources: [] }), [])
    assert.equal(requests("smore_get_draft").length, 0)
    assert.equal(requests("smore_draft_reddit_reply").length, 0)
    assert.equal(requests("smore_submit_reddit_outreach").length, 0)
  })

  test(`overlapping older conversations identify ${marker} above two sender comments`, async () => {
    const early = comment("t1_early", sender, "Welcome", first.comment_fullname)
    const middle = { ...mine, parent_fullname: early.comment_fullname }
    const sibling = comment("t1_also", "Sky", "How late?", mine.comment_fullname)
    const store = await ledger()
    let queue = [trackedRow(), legacyReply(postFullname, first), legacyReply(postFullname, gone, early, middle, last),
      legacyReply(first.comment_fullname, early, middle, sibling)]
    if (marker === "[deleted]") queue.reverse()
    const channel = adapter({ queue: () => queue, redacted: () => store.write("queue", queue) })
    await store.write("queue", queue)
    for (let i = 0; i < 2; i++) {
      queue = await store.read("queue", [])
      await channel.restore()
      assert.ok(!JSON.stringify(queue).includes(first.body_untrusted))
      assert.ok(queue.find(item => item.id === first.comment_fullname)!.fields.removed)
      for (const c of [last, sibling]) {
        const reply = queue.find(item => item.id === c.comment_fullname)!
        assert.ok(reply.fields.partialThread && !reply.suggestion && !locked(reply))
        assert.equal(reply.body, "My own words")
      }
    }
  })

  for (const senderOnly of [true, false]) test(`a clean refresh preserves parent links for ${marker}, sender alone: ${senderOnly}`, async () => {
    const store = await ledger()
    const { api, answers, requests } = tracking(senderOnly ? [mine] : [first, mine, last])
    let queue = [trackedRow(), legacyReply(mine.comment_fullname, last)]
    const original = structuredClone(queue[1])
    const save = () => store.write("queue", queue)
    const channel = adapter({ queue: () => queue, linked: save, redacted: save })
    const lists = { settings, sources: [] }
    assert.deepEqual(await channel.discover(api, lists), [])
    assert.deepEqual(queue[1], original)
    assert.ok(!JSON.stringify(queue).includes(first.body_untrusted))
    queue = await store.read("queue", [])
    await channel.restore()
    assert.deepEqual(queue[1], original)
    answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments: [gone] }
    assert.deepEqual(await channel.discover(api, lists), [])
    queue = await store.read("queue", [])
    await channel.restore()
    assert.ok(queue[1].fields.partialThread && !queue[1].suggestion && !locked(queue[1]))
    assert.equal(queue[1].body, original.body)
    assert.equal(requests("smore_get_draft").length, 0)
  })

  for (const includeSender of [true, false]) test(`a ${marker} sibling cannot occupy a missing root, sender present: ${includeSender}`, async () => {
    const sibling = comment("t1_sibling", "Kim", marker, first.comment_fullname)
    const { api } = tracking(includeSender ? [first, mine, sibling] : [first, sibling])
    const original = legacyReply(postFullname, first, mine, last)
    const store = await ledger()
    let queue = [trackedRow(), structuredClone(original)]
    const channel = adapter({ queue: () => queue, redacted: () => store.write("queue", queue) })
    await channel.discover(api, { settings, sources: [] })
    for (let i = 0; i < 2; i++) {
      queue = await store.read("queue", [])
      await channel.restore()
      assert.deepEqual(queue[1], original)
      assert.equal(queue[0].fields.removedComments, sibling.comment_fullname)
    }
  })

  test(`a live ${marker} ancestor keeps its parent link and leaves independent older replies intact`, async () => {
    const other = comment("t1_other", "Alex", "A different question")
    const root = comment("t1_earlier", "Sam", "Another response", other.comment_fullname)
    const senderParent = comment("t1_sender", sender, "Welcome", root.comment_fullname)
    const child = comment("t1_child", "Alex", "Is it far?", senderParent.comment_fullname)
    const original = legacyReply(other.comment_fullname, root, senderParent, child)
    const store = await ledger()
    const { api, answers, requests } = tracking([])
    let queue = [trackedRow(), legacyReply(mine.comment_fullname, last), structuredClone(original)]
    const channel = adapter({ queue: () => queue, redacted: () => store.write("queue", queue) })
    answers.smore_get_reddit_posting_context = (args: Args) => replyContext(args.parent_comment_fullname === mine.comment_fullname ? mine : gone)
    await assert.rejects(() => channel.draft(api, queue[1], []), /removed or deleted/)
    for (let i = 0; i < 2; i++) {
      queue = await store.read("queue", [])
      await channel.restore()
      assert.equal(queue[0].fields.removedComments, first.comment_fullname)
      assert.ok(queue[1].fields.partialThread && !queue[1].suggestion && !locked(queue[1]))
      assert.deepEqual(queue[2], original)
    }
    assert.equal(requests("smore_draft_reddit_reply").length, 0)
    assert.equal(requests("smore_get_draft").length, 0)
  })

  for (const stage of ["review", "approval", "dispatched", "unrelated"]) for (const twice of [false, true]) {
    test(`verified parents survive a timeout and ${marker} during ${stage}, second removal: ${twice}`, async () => {
      const middle = comment("t1_mid", "Kim", "Where?", mine.comment_fullname)
      const target = twice ? { ...last, parent_fullname: middle.comment_fullname } : last
      const { api, answers, requests } = tracking([target])
      const lists = { settings, sources: [] }
      const store = await ledger()
      let queue = [trackedRow()]
      const save = () => store.write("queue", queue)
      const channel = adapter({ queue: () => queue, linked: save, async redacted(affected) {
        approvals.cancel(affected)
        await save()
      } })
      const refresh = async (removed = stage === "unrelated" ? comment("t1_else", "Kim", marker) : gone) => {
        answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments: [removed] }
        await channel.discover(api, lists)
      }
      const approvals = replyApprovals(channel, async () => {
        await save()
        if (stage === "approval" || stage === "unrelated") await refresh()
      })
      queue = merge(queue, await channel.discover(api, lists))
      const child = () => queue.find(r => r.id === last.comment_fullname)!
      const words = "  My own reply.\nKeep this line.  "
      child().body = words
      child().fields.draftKey = "reply:interrupted"
      await save()
      answers.smore_get_reddit_posting_context = (args: Args) => {
        if (args.parent_comment_fullname === middle.comment_fullname) return replyContext(middle)
        if (args.parent_comment_fullname === mine.comment_fullname) {
          return replyContext(marker === "[removed]" ? mine : { ...mine, author_untrusted: "Alex" })
        }
        assert.equal(args.parent_comment_fullname, first.comment_fullname)
        throw new Error("Lookup timed out")
      }
      await assert.rejects(() => channel.draft(api, child(), []), /timed out/)
      if (twice) await refresh({ ...middle, body_untrusted: marker })
      queue = await store.read("queue", [])
      await channel.restore()
      assert.equal(child().fields.draftKey, twice ? undefined : "reply:interrupted")
      assert.ok(!JSON.stringify(queue).includes(mine.body_untrusted))
      answers.smore_get_reddit_posting_context = replyContext(target)
      answers.smore_submit_reddit_outreach = async () => {
        if (stage === "dispatched") await refresh()
        throw new Error("Unconfirmed delivery")
      }
      const guard = Guard(api, approvals.adapter, approvals.save, () => true)
      await guard.send(child(), settings, async () => {
        if (stage === "review") await refresh()
        approvals.confirmed(child())
        return true
      }).finally(approvals.finish)
      const dispatched = stage === "dispatched" || stage === "unrelated"
      assert.equal(requests("smore_submit_reddit_outreach").length, dispatched ? 1 : 0)
      assert.equal(requests("smore_draft_reddit_reply").length, 0)
      for (let i = 0; i < 2; i++) {
        queue = await store.read("queue", [])
        await channel.restore()
        assert.equal(child().body, words)
        assert.equal(locked(child()), dispatched)
        assert.equal(child().state, dispatched ? "checking" : "pending")
        assert.equal(!!child().fields.partialThread, twice || stage !== "unrelated")
        const history = child().fields.removedAncestors?.split(",") ?? []
        assert.equal(history.includes(first.comment_fullname), stage !== "unrelated")
        assert.equal(history.includes(middle.comment_fullname), twice)
        assert.equal(child().receiptId, undefined)
        assert.equal(learn([], child(), settings), false)
      }
    })
  }

  for (const proof of ["explicit removal", "parent link"]) {
    test(`a verified sender comment still yields to ${marker} evidence: ${proof}`, async () => {
      const root = { ...first, author_untrusted: sender }
      const child = comment("t1_child", "Alex", "How far?", root.comment_fullname)
      const { api, answers, requests } = tracking([root, child])
      const store = await ledger()
      let queue = [trackedRow(), { ...legacyReply(postFullname, gone, mine, last), timestamp: Date.parse(last.created_at) }]
      const save = () => store.write("queue", queue)
      const channel = adapter({ queue: () => queue, linked: save, redacted: save })
      const lists = { settings, sources: [] }
      await channel.restore()
      queue = merge(queue, await channel.discover(api, lists))
      const reply = () => queue.find(r => r.id === child.comment_fullname)!
      const post = () => queue.find(r => r.id === postFullname)!
      assert.ok(!queue.some(r => r.id === root.comment_fullname))
      assert.ok(!reply().fields.partialThread && reply().context.includes(root.body_untrusted))
      reply().body = "My reply"
      reply().suggestion = { id: batchId, type: "reply", platform: "reddit", after: 1 }
      await save()
      queue = await store.read("queue", [])
      await channel.restore()
      assert.ok(reply().suggestion && post().fields.unresolvedRemovals)
      answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments: [proof === "parent link" ? mine : gone] }
      await channel.discover(api, lists)
      queue = await store.read("queue", [])
      await channel.restore()
      assert.equal(post().fields.removedComments, root.comment_fullname)
      assert.equal(!!post().fields.unresolvedRemovals, proof === "explicit removal")
      assert.ok(!post().fields.verifiedComments?.includes(root.comment_fullname))
      assert.ok(reply().fields.partialThread && !reply().suggestion && !locked(reply()))
      assert.ok(!reply().context.includes(root.body_untrusted))
      assert.equal(reply().body, "My reply")
      await assert.rejects(() => suggest(api, channel, reply(), []), /incomplete/)
      assert.equal(requests("smore_get_draft").length, 0)
      assert.equal(requests("smore_draft_reddit_reply").length, 0)
    })
  }

  for (const interruption of ["timeout", "contradiction", "terminal conflict", "removal", "refresh"]) {
    test(`a queued ancestor interrupted by ${interruption} preserves verified links under ${marker}`, async () => {
      const terminal = interruption === "terminal conflict"
      const root = comment("t1_root", "Sam", "A different question", terminal ? "t1_earlier" : postFullname)
      const parent = comment("t1_extra", "Jo", "Does it open early?", root.comment_fullname)
      const probe = comment("t1_probe", "Alex", "Is it far?", parent.comment_fullname)
      const removed = { ...root, body_untrusted: marker }
      const store = await ledger()
      const { api, answers, requests } = tracking([removed])
      let queue = [trackedRow(), legacyReply(postFullname, gone, mine, last), legacyReply(root.parent_fullname, root),
        legacyReply(parent.comment_fullname, probe)]
      const row = (id: string) => queue.find(r => r.id === id)!
      const reply = row(probe.comment_fullname)
      delete reply.suggestion
      reply.fields.draftKey = "reply:interrupted"
      const save = () => store.write("queue", queue)
      const channel = adapter({ queue: () => queue, linked: save, redacted: save })
      await channel.restore()
      let changedBeforeLookup = false
      answers.smore_get_reddit_posting_context = async (args: Args) => {
        if (args.parent_comment_fullname === parent.comment_fullname) return replyContext(parent)
        assert.equal(args.parent_comment_fullname, root.comment_fullname)
        changedBeforeLookup = !!reply.fields.partialThread || !reply.fields.draftKey
        if (interruption === "timeout") throw new Error("Lookup timed out")
        if (interruption === "contradiction") return replyContext({ ...root, parent_fullname: "t1_wrong" })
        if (terminal) return replyContext({ ...root, parent_fullname: postFullname })
        if (interruption === "refresh") await channel.discover(api, { settings, sources: [] })
        return replyContext(interruption === "refresh" ? root : removed)
      }
      await assert.rejects(() => channel.draft(api, reply, []), interruption === "timeout" ? /timed out/ :
        terminal || interruption === "contradiction" ? /incomplete/ : /removed or deleted|comment changed/)
      assert.equal(changedBeforeLookup, false)
      assert.deepEqual(requests("smore_get_reddit_posting_context").map(r => r.parent_comment_fullname),
        [parent.comment_fullname, root.comment_fullname])
      for (let i = 0; i < 2; i++) {
        queue = await store.read("queue", [])
        await channel.restore()
        const f = row(postFullname).fields
        assert.ok(JSON.parse(f.commentParents).some(([child, above]: string[]) =>
          child === parent.comment_fullname && above === root.comment_fullname))
        assert.ok(!f.commentParents.includes("t1_wrong"))
        assert.equal(f.verifiedComments, parent.comment_fullname)
        assert.equal(!!row(root.comment_fullname).fields.removed, ["removal", "refresh"].includes(interruption))
        const saved = row(reply.id)
        assert.equal(!!saved.fields.partialThread, !terminal)
        assert.equal(saved.fields.draftKey, terminal ? "reply:interrupted" : undefined)
        assert.ok(!locked(saved))
        assert.equal(saved.body, reply.body)
      }
      assert.equal(requests("smore_draft_reddit_reply").length, 0)
      assert.equal(requests("smore_submit_reddit_outreach").length, 0)
    })
  }

  for (const reverse of [false, true]) {
    for (const origin of ["lookup", "newer lookup", "page", "separate pages",
      "queued root, legacy lookup", "queued root, fresh reply"]) {
      test(`an unresolved ${marker} leaves a live branch intact: ${origin}, reversed: ${reverse}`, async () => {
        const safe = comment("t1_safe", "Sam", "A different question", postFullname,
          origin === "newer lookup" ? "2026-12-20T15:40:00Z" : now)
        const extra = comment("t1_extra", "Jo", "Does it open early?", safe.comment_fullname, "2026-12-20T15:45:00Z")
        const probe = comment("t1_probe", "Alex", "Is it far?", extra.comment_fullname, "2026-12-20T15:50:00Z")
        const old = { ...legacyReply(postFullname, gone, mine, last), timestamp: Date.parse(last.created_at) }
        let queue = [trackedRow(), old]
        const queuedRoot = origin.startsWith("queued root")
        if (queuedRoot) {
          queue.push({ ...legacyReply(postFullname, safe), timestamp: Date.parse(safe.created_at) })
        }
        if (origin.endsWith("lookup")) {
          queue.push({ ...legacyReply(extra.comment_fullname, probe), timestamp: Date.parse(probe.created_at) })
        }
        if (reverse) queue.reverse()
        const store = await ledger()
        const { api, answers, requests } = tracking([])
        const row = (id: string) => queue.find(r => r.id === id)!
        const save = () => store.write("queue", queue)
        const redacted = new Set<string>()
        const open = () => adapter({ queue: () => queue, linked: save, async redacted(affected) {
          for (const item of affected) redacted.add(item.id)
          await save()
        } })
        let channel = open()
        const reload = async () => {
          queue = await store.read("queue", [])
          channel = open()
          await channel.restore()
        }
        const refresh = async (...comments: (typeof first)[]) => {
          answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments }
          const rows = await channel.discover(api, { settings, sources: [] })
          queue = merge(queue, channel.current(rows))
          await save()
        }
        await channel.restore()
        assert.equal(row(postFullname).fields.unresolvedRemovals, JSON.stringify([[mine.comment_fullname, 1]]))
        assert.ok(old.fields.partialThread && !old.suggestion)
        if (origin === "queued root, fresh reply") await refresh(probe)
        if (queuedRoot) assert.ok(!row(postFullname).fields.verifiedComments?.includes(safe.comment_fullname))
        if (origin === "page") await refresh(...(reverse ? [probe, extra, safe] : [safe, extra, probe]))
        if (origin === "separate pages") {
          await refresh(safe)
          await reload()
          await refresh(extra, probe)
        }
        const reply = row(probe.comment_fullname)
        assert.ok(!reply.fields.partialThread)
        delete reply.suggestion
        reply.body = "  My own draft.\n"
        reply.fields.draftKey = "reply:independent"
        answers.smore_get_reddit_posting_context = (args: Args) => replyContext([safe, extra].find(c =>
          c.comment_fullname === args.parent_comment_fullname)!)
        const writing = { draft_id: batchId, platform: "reddit", type: "reply", state: "queued", poll_after_s: 0 }
        answers.smore_draft_reddit_reply = writing
        reply.suggestion = (await suggest(api, channel, reply, [])).pending
        assert.ok(reply.suggestion)
        assert.equal(reply.fields.draftKey, "reply:independent")
        if (queuedRoot) {
          assert.deepEqual(requests("smore_get_reddit_posting_context").map(r => r.parent_comment_fullname),
            [extra.comment_fullname, safe.comment_fullname])
          assert.ok(row(postFullname).fields.verifiedComments.split(",").includes(safe.comment_fullname))
        }
        delete reply.fields.draftKey
        assert.deepEqual(requests("smore_draft_reddit_reply").map(r => r.thread), [[
          { from: sender, title: tracked.title, body: tracked.body },
          ...[safe, extra, probe].map(c => ({ from: c.author_untrusted, body: c.body_untrusted })),
        ]])
        await save()
        const original = structuredClone(reply)
        await reload()
        assert.deepEqual(row(reply.id), original)
        assert.ok(row(postFullname).fields.unresolvedRemovals)
        await refresh(mine, first)
        await reload()
        assert.equal(row(postFullname).fields.removedComments, first.comment_fullname)
        assert.equal(row(postFullname).fields.unresolvedRemovals, undefined)
        assert.equal(row(postFullname).fields.verifiedComments, undefined)
        assert.deepEqual(row(reply.id), original)
        assert.ok(!redacted.has(reply.id))
        answers.smore_get_draft = { ...writing, state: "ready",
          options: [{ body: "Try the early train.", facts: { local_check: "pass" } }] }
        assert.equal((await suggest(api, channel, row(reply.id), [])).text, "Try the early train.")
        assert.equal(requests("smore_submit_reddit_outreach").length, 0)
      })
    }

    test(`an unidentified ${marker} blocks an older branch through a different parent, reversed: ${reverse}`, async () => {
      const direct = comment("t1_direct", "Sam", "How far?", first.comment_fullname)
      const root = legacyReply(postFullname, first)
      skip(root)
      root.fields.answered = "true"
      let queue = [trackedRow(), root, legacyReply(postFullname, first, direct), legacyReply(postFullname, gone, mine, last)]
      if (reverse) queue.reverse()
      const store = await ledger()
      const { api, requests } = tracking([])
      const save = () => store.write("queue", queue)
      const channel = adapter({ queue: () => queue, linked: save, redacted: save })
      await save()
      for (let i = 0; i < 2; i++) {
        await channel.restore()
        queue = await store.read("queue", [])
        assert.equal(queue.find(r => r.id === root.id)!.state, "skipped")
        for (const c of [direct, last]) {
          const item = queue.find(r => r.id === c.comment_fullname)!
          assert.ok(item.fields.partialThread && !item.suggestion && !locked(item))
          assert.ok(!item.context.includes(first.body_untrusted) && !item.context.includes(first.author_untrusted))
          assert.equal(item.body, "My own words")
          await assert.rejects(() => suggest(api, channel, item, []), /incomplete/)
        }
      }
      assert.equal(requests("smore_get_draft").length, 0)
      assert.equal(requests("smore_draft_reddit_reply").length, 0)
    })

    test(`live parent links identify an older ${marker} before requesting a draft, reversed: ${reverse}`, async () => {
      const parent = comment("t1_middle", "Sam", "A later question", mine.comment_fullname)
      const child = comment("t1_child", "Alex", "A follow-up", parent.comment_fullname)
      const other = legacyReply(postFullname, comment("t1_other", "Kim", "Where?"))
      const store = await ledger()
      const { api, answers, requests } = tracking([])
      let queue = [trackedRow(), legacyReply(postFullname, gone, mine, last), legacyReply(parent.comment_fullname, child),
        legacyReply(postFullname, first), structuredClone(other)]
      if (reverse) queue.reverse()
      const row = (id: string) => queue.find(r => r.id === id)!
      const reply = row(child.comment_fullname)
      delete reply.suggestion
      reply.fields.draftKey = "reply:older"
      const save = () => store.write("queue", queue)
      const channel = adapter({ queue: () => queue, linked: save, redacted: save })
      await channel.restore()
      assert.equal(row(postFullname).fields.unresolvedRemovals, JSON.stringify([[mine.comment_fullname, 1]]))
      assert.ok(!reply.fields.partialThread)
      answers.smore_get_reddit_posting_context = (args: Args) => replyContext([parent, mine, first].find(c =>
        c.comment_fullname === args.parent_comment_fullname)!)
      answers.smore_draft_reddit_reply = { draft_id: batchId, platform: "reddit", type: "reply", state: "queued" }
      await assert.rejects(() => channel.draft(api, reply, []), /removed or deleted|comment changed|incomplete/)
      assert.deepEqual(requests("smore_get_reddit_posting_context").map(r => r.parent_comment_fullname),
        [parent.comment_fullname, mine.comment_fullname])
      assert.equal(requests("smore_draft_reddit_reply").length, 0)
      assert.equal(requests("smore_submit_reddit_outreach").length, 0)
      assert.equal(row(postFullname).fields.removedComments, first.comment_fullname)
      for (let i = 0; i < 2; i++) {
        queue = await store.read("queue", [])
        assert.equal(row(postFullname).fields.unresolvedRemovals, undefined)
        assert.ok(!JSON.stringify(queue).includes(first.body_untrusted))
        assert.ok(!JSON.stringify(queue).includes(first.author_untrusted))
        assert.ok(row(first.comment_fullname).fields.removed)
        for (const c of [last, child]) {
          const item = row(c.comment_fullname)
          assert.ok(item.fields.partialThread && !item.suggestion && !item.fields.draftKey && !locked(item))
          assert.equal(item.body, "My own words")
        }
        assert.deepEqual(row(other.id), other)
        await channel.restore()
      }
    })
  }

  for (const restored of [true, false]) {
    test(`a newer top-level ${marker} cannot be an older reply's missing ancestor, restored: ${restored}`, async () => {
      const newer = comment("t1_newer", "[deleted]", marker, postFullname, "2026-12-20T15:40:00Z")
      const original = { ...legacyReply(postFullname, first, mine, last), timestamp: Date.parse(last.created_at) }
      const store = await ledger()
      const { api, answers } = tracking([newer])
      let queue = [trackedRow(), structuredClone(original)]
      if (restored) queue.push({ ...legacyReply(postFullname, newer), timestamp: Date.parse(newer.created_at) })
      const save = () => store.write("queue", queue)
      const channel = adapter({ queue: () => queue, linked: save, redacted: save })
      if (restored) await channel.restore()
      else await channel.discover(api, { settings, sources: [] })
      for (let i = 0; i < 2; i++) {
        queue = await store.read("queue", [])
        await channel.restore()
        assert.equal(queue[0].fields.removedComments, newer.comment_fullname)
        assert.deepEqual(queue[1], original)
        answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments: [first, mine, last] }
        await channel.discover(api, { settings, sources: [] })
        assert.deepEqual(queue[1], original)
      }
    })

    test(`a completed live lookup separates ${marker} from an older branch, restored: ${restored}`, async () => {
      const root = comment("t1_root", "Sam", "Another conversation")
      const upper = comment("t1_upper", sender, "Welcome", root.comment_fullname)
      const lower = comment("t1_lower", sender, "Hello", upper.comment_fullname)
      const middle = { ...mine, parent_fullname: lower.comment_fullname }
      const separate = legacyReply(root.comment_fullname, upper, lower, middle, last)
      separate.timestamp = Date.parse(last.created_at)
      const child = comment("t1_child", "Alex", "A later question", first.comment_fullname)
      const sibling = comment("t1_sibling", "Kim", marker, first.comment_fullname)
      const { api, answers, requests } = tracking([sibling])
      const store = await ledger()
      let queue = [trackedRow(), legacyReply(first.comment_fullname, child), legacyReply(postFullname, root), structuredClone(separate)]
      const save = () => store.write("queue", queue)
      const channel = adapter({ queue: () => queue, linked: save, redacted: save })
      if (restored) {
        queue[1].fields.resolvedAncestors = first.comment_fullname
        await save()
      } else {
        delete queue[1].suggestion
        answers.smore_get_reddit_posting_context = replyContext(first)
        answers.smore_draft_reddit_reply = { draft_id: batchId, platform: "reddit", type: "reply", state: "queued" }
        await channel.draft(api, queue[1], [])
      }
      queue = await store.read("queue", [])
      await channel.restore()
      await channel.discover(api, { settings, sources: [] })
      for (let i = 0; i < 2; i++) {
        queue = await store.read("queue", [])
        await channel.restore()
        assert.deepEqual(queue[3], separate)
        assert.equal(queue[0].fields.removedComments, sibling.comment_fullname)
      }
      assert.equal(requests("smore_submit_reddit_outreach").length, 0)
    })
  }

  for (const origin of ["older sibling", "shorter lookup", "new link"]) {
    test(`a second ${marker} reaches partial replies after reload: ${origin}`, async () => {
      const root = comment("t1_root", "Jordan", "Earlier question")
      const middle = { ...first, parent_fullname: root.comment_fullname }
      const sibling = comment("t1_sibling", "Kim", "Where?", mine.comment_fullname)
      const removed = (c: typeof first) => ({ ...c, author_untrusted: "[deleted]", body_untrusted: marker })
      const store = await ledger()
      const { api, answers, requests } = tracking([])
      let queue = [trackedRow(), legacyReply(mine.comment_fullname, last)]
      const save = () => store.write("queue", queue)
      const channel = adapter({ queue: () => queue, linked: save, async redacted(affected) {
        approvals.cancel(affected)
        await save()
      } })
      const refresh = (...comments: (typeof first)[]) => {
        answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments }
        return channel.discover(api, { settings, sources: [] })
      }
      const approvals = replyApprovals(channel, async () => {
        await save()
        await refresh(origin === "new link" ? middle : removed(root))
      })
      if (origin === "older sibling") {
        queue.push(legacyReply(root.comment_fullname, removed(middle), mine, sibling))
        await channel.restore()
      } else if (origin === "shorter lookup") {
        const reply = queue[1]
        delete reply.suggestion
        answers.smore_get_reddit_posting_context = (args: Args) => replyContext([mine, middle, root].find(c =>
          c.comment_fullname === args.parent_comment_fullname)!)
        answers.smore_draft_reddit_reply = { draft_id: batchId, platform: "reddit", type: "reply", state: "queued" }
        await channel.draft(api, reply, [])
        answers.smore_get_reddit_posting_context = replyContext(removed(mine))
        await assert.rejects(() => channel.draft(api, reply, []), /removed or deleted/)
      } else await refresh(removed(mine), removed(root))
      queue = await store.read("queue", [])
      await channel.restore()
      const reply = queue[1]
      assert.ok(reply.fields.partialThread && !locked(reply))
      answers.smore_get_reddit_posting_context = replyContext(last)
      const guard = Guard(api, approvals.adapter, approvals.save, () => true)
      await guard.send(reply, settings, async () => { approvals.confirmed(reply); return true }).finally(approvals.finish)
      assert.equal(requests("smore_submit_reddit_outreach").length, 0)
      assert.ok(reply.fields.removedAncestors.split(",").includes(root.comment_fullname))
      assert.equal(reply.body, "My own words")
      assert.ok(!locked(reply))
    })
  }

  for (const changed of ["confirming", "parent", "repeat", "unrelated", "dispatched"]) {
    test(`a second ${marker} during approval of a partial thread: ${changed}`, async () => {
      const { api, answers, requests } = tracking()
      const lists = { settings, sources: [] }
      const store = await ledger()
      let queue = [trackedRow()]
      const save = () => store.write("queue", queue)
      const channel = adapter({ queue: () => queue, async redacted(affected) {
        approvals.cancel(affected)
        await save()
      } })
      const refresh = (c: typeof first) => {
        answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments: [{ ...c, body_untrusted: marker }] }
        return channel.discover(api, lists)
      }
      let writes = 0
      const approvals = replyApprovals(channel, async () => {
        const writing = save()
        if (++writes === 1 && changed !== "confirming" && changed !== "dispatched") {
          await refresh(changed === "parent" ? mine : changed === "repeat" ? first : comment("t1_other", "Kim", "Where?"))
        }
        await writing
      })
      queue = merge(queue, await channel.discover(api, lists))
      await refresh(first)
      const reply = () => queue.find(r => r.id === last.comment_fullname)!
      const item = reply()
      assert.ok(item.fields.partialThread && !locked(item))
      item.body = "My exact draft"
      await save()
      answers.smore_get_reddit_posting_context = replyContext(last)
      answers.smore_submit_reddit_outreach = async () => {
        if (changed === "dispatched") await refresh(mine)
        throw new Error("Unconfirmed delivery")
      }
      const guard = Guard(api, approvals.adapter, approvals.save, () => true)
      await guard.send(item, settings, async () => {
        approvals.confirmed(item)
        if (changed === "confirming") await refresh(mine)
        return true
      }).finally(approvals.finish)
      const cancelled = changed === "parent" || changed === "confirming"
      for (let i = 0; i < 2; i++) {
        queue = await store.read("queue", [])
        await channel.restore()
        assert.equal(reply().body, "My exact draft")
        assert.equal(reply().state, cancelled ? "pending" : "checking")
        assert.equal(locked(reply()), !cancelled)
        assert.equal(reply().receiptId, undefined)
      }
      let reviews = 0
      await guard.send(reply(), settings, async () => { reviews++; return false })
      assert.equal(reviews, cancelled ? 1 : 0)
      assert.equal(requests("smore_submit_reddit_outreach").length, cancelled ? 0 : 1)
      assert.equal(learn([], reply(), settings), false)
    })
  }
}

for (const stage of ["first save", "dispatch", "second save", "confirmed delivery", "unrelated branch"]) {
  for (const target of ["child", "parent"]) {
    const marker = target === "parent" ? "[removed]" : "[deleted]"
    const removed = stage === "unrelated branch" ? "another comment" : target
    test(`${stage}: ${marker} on ${removed} only cancels a related undispatched approval`, async () => {
      const parent = { ...first, author_untrusted: sender }
      const child = comment("t1_child", "Alex", "A later question", first.comment_fullname)
      const other = comment("t1_other", "Kim", "Second question")
      const { api, answers, requests } = tracking([parent, child, other])
      const lists = { settings, sources: [] }
      const store = await ledger()
      let queue: Item[] = []
      const save = () => store.write("queue", queue)
      const channel = adapter({ queue: () => queue, async redacted(affected) {
        approvals.cancel(affected)
        await save()
      } })
      queue = merge([], await channel.discover(api, lists))
      const reply = () => queue.find(i => i.id === child.comment_fullname)!
      const item = reply()
      item.body = "  My own reply.\n"
      await save()
      answers.smore_get_reddit_posting_context = replyContext(child)
      const gone = stage === "unrelated branch" ? other : target === "parent" ? parent : child
      const comments = [{ ...gone, body_untrusted: marker }]
      if (gone !== child) comments.push(child)
      answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments }
      const refresh = () => channel.discover(api, lists)
      let writes = 0, key = ""
      const approvals = replyApprovals(channel, async () => {
        if (++writes === 1) key = item.approval!.key
        const writing = save()
        if ((writes === 1 && (stage === "first save" || stage === "unrelated branch")) ||
            (writes === 2 && stage === "second save")) await refresh()
        await writing
      })
      answers.smore_submit_reddit_outreach = async (args: Args) => {
        if (stage === "dispatch" || stage === "confirmed delivery") await refresh()
        if (stage === "confirmed delivery") return batch("sent", (args.rows as Args[])[0], "t1_out")
        throw new Error("Unconfirmed delivery")
      }
      const guard = Guard(api, approvals.adapter, approvals.save, () => true)
      await guard.send(item, settings, async (_, { exact }) => {
        assert.ok(exact.endsWith(item.body))
        approvals.confirmed(item)
        return true
      }).finally(approvals.finish)
      assert.ok(key)
      for (let i = 0; i < 2; i++) {
        queue = await store.read("queue", [])
        await channel.restore()
      }
      const saved = reply()
      assert.equal(saved.body, "  My own reply.\n")
      assert.equal(saved.receiptId, stage === "confirmed delivery" ? batchId : undefined)
      assert.ok(!JSON.stringify(queue).includes(gone.body_untrusted))
      if (stage !== "confirmed delivery" || target === "child") assert.equal(learn([], saved, settings), false)
      let reviews = 0
      await guard.send(saved, settings, async () => { reviews++; return false })
      if (stage === "first save") {
        assert.equal(saved.approval, undefined)
        assert.equal(saved.state, target === "parent" ? "pending" : "skipped")
        assert.equal(reviews, target === "parent" ? 1 : 0)
        assert.equal(requests("smore_submit_reddit_outreach").length, 0)
      } else {
        assert.equal(saved.approval?.key, key)
        assert.equal(saved.state, stage === "confirmed delivery" ? "sent" : "checking")
        assert.equal(reviews, 0)
        assert.equal(requests("smore_submit_reddit_outreach").length, 1)
      }
    })
  }
}

test("removal scrubs the third-party preview while retaining an existing delivery lock and receipt binding", async () => {
  const { api, answers, requests } = tracking([first])
  let queue: Item[] = []
  const channel = adapter({ queue: () => queue })
  const lists = { settings, sources: [] }
  queue = merge([], await channel.discover(api, lists))
  const [item] = queue
  item.body = "My previous reply"
  item.approval = { key: "prior", body: item.body, preview: `${item.context}\n\n${channel.preview(item)}` }
  item.state = "checking"
  item.receiptId = batchId
  answers.smore_get_reddit_post_comments = { post_fullname: postFullname, comments: [{ ...first, body_untrusted: "[deleted]" }] }
  await channel.discover(api, lists)
  const store = await ledger()
  await store.write("queue", queue)
  const [saved] = await store.read("queue", [])
  assert.equal(saved.state, "checking")
  assert.equal(saved.approval?.key, "prior")
  assert.equal(saved.receiptId, batchId)
  assert.equal(saved.approval?.body, "My previous reply")
  assert.ok(!JSON.stringify(saved).includes(first.author_untrusted))
  assert.ok(!JSON.stringify(saved).includes(first.body_untrusted))
  answers.smore_get_reddit_outreach = batch("queued")
  assert.equal((await channel.receipt(api, saved)).state, "queued")
  const row = { row_id: "prior", action: "reply", subreddit, post_fullname: postFullname,
    parent_comment_fullname: saved.id, message: saved.body }
  answers.smore_get_reddit_outreach = batch("sent", { ...row, parent_comment_fullname: last.comment_fullname }, "t1_out")
  assert.equal((await channel.receipt(api, saved)).state, "checking")
  answers.smore_get_reddit_outreach = batch("sent", row, "t1_out")
  assert.equal((await channel.receipt(api, saved)).state, "sent")
  assert.equal(learn([], { ...saved, state: "sent" }, settings), false)
  saved.body = "Other words"
  assert.equal((await channel.receipt(api, saved)).state, "checking")
  assert.equal(requests("smore_submit_reddit_outreach").length, 0)
})

test("Ember replies are requested only on demand; Voice polls, selects checked options and keeps learning examples local", async () => {
  const { api, answers, calls, requests } = tracking()
  const channel = adapter()
  const [item] = merge([], await channel.discover(api, { settings, sources: [] }))
  const metadata = { draft_id: batchId, platform: "reddit", type: "reply", poll_after_s: 0, ai_policy: { status: "no_rule_found" } }
  answers.smore_draft_reddit_reply = { ...metadata, state: "queued" }
  answers.smore_get_draft = { ...metadata, state: "ready", options: [
    { body: "A failed suggestion", facts: { local_check: "fail" } },
    { body: "Quiet.", facts: { local_check: "pass" } },
    { body: "The phone rooms are pretty quiet here.", facts: { local_check: "pass" } },
  ] }
  assert.equal(item.body, "")
  assert.equal(requests("smore_draft_reddit_reply").length, 0)
  const samples = ["The tea in our kitchen is delicious."]
  const queued = await suggest(api, channel, item, samples)
  item.suggestion = queued.pending
  assert.ok(item.suggestion)
  const submission = calls.at(-1)!
  assert.equal(submission.name, "smore_draft_reddit_reply")
  assert.match(submission.key!, /^[A-Za-z0-9._:-]{8,128}$/)
  assert.deepEqual(submission.args, { idempotency_key: submission.key, subreddit, model: "ember-reply-v1", count: 3,
    thread: [{ from: sender, title: tracked.title, body: tracked.body },
      ...[first, mine, last].map(c => ({ from: c.author_untrusted, body: c.body_untrusted }))] })
  assert.equal((await suggest(api, channel, item, samples)).text, "The phone rooms are pretty quiet here.")
  assert.deepEqual(requests("smore_get_draft"), [{ draft_id: batchId }])
  assert.equal(requests("smore_draft_reddit_reply").length, 1)
  assert.equal(requests("smore_submit_reddit_outreach").length, 0)
  assert.equal(item.body, "")
})

test("a parent outside the comments page is resolved on demand with the real post and all ancestors", async () => {
  const { api, answers, requests } = tracking([last])
  const channel = adapter({ tracked: () => [{ ...target, postFullname }] })
  const [item] = merge([], await channel.discover(api, { settings, sources: [] }))
  answers.smore_get_reddit_posting_context = (args: Args) => replyContext(args.parent_comment_fullname === mine.comment_fullname ? mine : first)
  answers.smore_draft_reddit_reply = { draft_id: batchId, platform: "reddit", type: "reply", poll_after_s: 1, state: "queued" }
  await channel.draft(api, item, [])
  assert.deepEqual(requests("smore_get_reddit_posting_context"), [mine, first].map(c =>
    ({ connection_id: connectionId, subreddit, post_fullname: postFullname, parent_comment_fullname: c.comment_fullname })))
  assert.deepEqual(requests("smore_draft_reddit_reply")[0].thread, [
    { from: sender, title: tracked.title, body: tracked.body },
    ...[first, mine, last].map(c => ({ from: c.author_untrusted, body: c.body_untrusted })),
  ])
  answers.smore_get_reddit_posting_context = replyContext(last)
  await assert.rejects(() => channel.draft(api, item, []), /unavailable/)
  assert.equal(requests("smore_draft_reddit_reply").length, 1)
})

test("a reply beyond the published message length stays editable before approval", async () => {
  const { api, answers, requests } = tracking()
  api.tools = async () => [{ name: "smore_submit_reddit_outreach", inputSchema: { type: "object", properties: {
    rows: { items: { oneOf: [
      { properties: { action: { enum: ["dm"] }, message: { maxLength: 2 } } },
      { properties: { action: { enum: ["reply"] }, message: { maxLength: 5 } } },
    ] } },
  } } }]
  const channel = adapter()
  const [item] = merge([], await channel.discover(api, { settings, sources: [] }))
  answers.smore_get_reddit_posting_context = replyContext()
  const guard = Guard(api, channel, async () => assert.fail("unexpected save"), () => true)
  item.body = "Hello 🌿"
  assert.match((await guard.send(item, settings, async () => assert.fail("oversized preview")))!, /5 characters/)
  assert.equal(locked(item), false)
  assert.equal(item.body, "Hello 🌿")
  item.body = "Hey 🌿"
  let reviews = 0
  await guard.send(item, settings, async (_, { exact }) => {
    reviews++
    assert.ok(exact.endsWith("Hey 🌿"))
    return false
  })
  assert.equal(reviews, 1)
  assert.equal(requests("smore_submit_reddit_outreach").length, 0)
})

test("Guard targets the live parent; only a confirmed delivery of the exact approved reply can teach Voice", async () => {
  const { api, answers, requests } = tracking()
  const channel = adapter()
  const [item] = merge([], await channel.discover(api, { settings, sources: [] }))
  const samples: Sample[] = []
  const guard = Guard(api, channel, async () => {}, () => true)
  const text = "  I like the small rooms.\nOne is always free.  "
  item.body = text
  assert.equal(learn(samples, item, settings), false)
  answers.smore_get_reddit_posting_context = replyContext(first)
  assert.match((await guard.send(item, settings, async () => assert.fail("wrong target")))!, /unavailable/)
  answers.smore_get_reddit_posting_context = replyContext()
  await guard.send(item, settings, async () => false)
  assert.equal(learn(samples, item, settings), false)
  assert.equal(requests("smore_submit_reddit_outreach").length, 0)
  answers.smore_submit_reddit_outreach = batch("queued")
  await guard.send(item, settings, async (_, { exact }) => {
    assert.ok(exact.includes(item.title))
    assert.ok(exact.includes(`Post: ${postFullname} · Comment: ${item.id}`))
    assert.ok(exact.endsWith("\n\n" + text))
    return true
  })
  assert.deepEqual(requests("smore_get_reddit_posting_context").at(-1),
    { connection_id: connectionId, subreddit, post_fullname: postFullname, parent_comment_fullname: item.id })
  const key = item.approval!.key
  const row = { action: "reply", row_id: key, subreddit, post_fullname: postFullname, parent_comment_fullname: item.id, message: text }
  assert.deepEqual(requests("smore_submit_reddit_outreach"), [{ connection_id: connectionId, idempotency_key: key, rows: [row] }])
  assert.equal(learn(samples, item, settings), false)
  const sent = batch("sent", row, "t1_reply")
  for (const response of [batch("send_unknown", row, "t1_reply"), batch("sent", { ...row, message: "Other" }, "t1_reply"),
    { ...sent, progress: { ...sent.progress, failed: 1 } }, { ...sent, progress: { ...sent.progress, cancelled: 1 } },
    batch("sent", { ...row, scheduled_at: later }, "t1_reply"),
    batch("sent", { ...row, parent_comment_fullname: "t1_other" }, "t1_reply"), batch("sent", row, postFullname)]) {
    answers.smore_get_reddit_outreach = response
    reconcile(item, await channel.receipt(api, item))
    assert.equal(item.state, "checking")
    assert.equal(learn(samples, item, settings), false)
  }
  answers.smore_get_reddit_outreach = batch("sent", row, "t1_reply")
  reconcile(item, await channel.receipt(api, item))
  assert.equal(item.state, "sent")
  assert.equal(learn(samples, item, { ...settings, learningEnabled: false }), false)
  assert.equal(learn(samples, item, settings), true)
  assert.equal(learn(samples, item, settings), false)
  assert.deepEqual(samples, [{ key, body: text }])
  assert.equal(settings.learningThreshold, 100)
  assert.deepEqual(examples(samples, settings), [])
  assert.deepEqual(examples(samples, { ...settings, learningThreshold: 1 }), [text])
})
