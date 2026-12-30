import type { Adapter, Contract, Item, Lists, Receipt, Source, Writing } from "./core/types"

export interface Account {
  connectionId: string
  sender: string
  karma: number | null
  ageDays: number | null
}

export interface TrackedPost {
  postFullname: string
  existing?: boolean
  connectionId: string
  sender: string
  subreddit: string
  title?: string
  body?: string
}

export interface PostMetrics {
  postFullname: string
  state: string
  views: number | null
  shares: number | null
  upvotes: number | null
  upvoteRatio: number | null
  comments: number | null
  summary: string
}

export interface RedditHooks {
  tracked(): readonly TrackedPost[]
  queue(): readonly Item[]
  metrics(result: PostMetrics): void
  posted(item: Item, postFullname: string): void
  answered?(postFullname: string, parent: string): boolean | void
  redacted?(affected: readonly Item[]): Promise<void>
  linked?(): Promise<void>
  reviewed?(item: Item, live: LiveRules): void
}

interface Connection {
  connection_id: string
  username?: string
  status: string
  can_send: boolean
  karma?: { total: number }
  account_age_days?: number | null
}

const postId = /^t3_[a-z0-9]{1,16}$/
const commentId = /^t1_[a-z0-9]{1,32}$/
const removedBody = (body?: string) => /^\[(removed|deleted)\]$/i.test(body?.trim() ?? "")
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const handle = (name: string) => name.replace(/^\/?u\//i, "")
const value = (n?: number | null) => typeof n === "number" && Number.isFinite(n) ? n : null
const label = (name: string) => name.replace(/_/g, " ")

export async function accounts(api: Contract): Promise<Account[]> {
  const { connections } = await api.call<{ connections: Connection[] }>("smore_list_reddit_connections", {})
  return connections.flatMap(row => {
    const sender = handle(row.username ?? "")
    if (!row.connection_id || row.can_send !== true || row.status !== "connected" || !sender) return []
    return [{ connectionId: row.connection_id, sender, karma: value(row.karma?.total), ageDays: value(row.account_age_days) }]
  })
}

export function draftPost(api: Contract, args: {
  subreddit: string; idempotency_key: string; count: number; plan: object; confirm_rules_allow_ai?: true
}) {
  return api.call("smore_draft_reddit_post", { ...args, model: "ember-v1" }, args.idempotency_key)
}

interface Thing {
  fullname: string
  post_fullname: string
  parent_fullname?: string
  subreddit: string
  author: string
  title?: string
  body?: string
  locked: boolean
  archived: boolean
  removed: boolean
}

interface Template { id: string; text: string; text_editable: boolean; mod_only: boolean }
interface RequirementCheck { ok: boolean; complete: boolean; failures: { field: string; rule: string; values: string[] }[] }
type Requirements = Record<string, string | number | string[] | null>

interface Context {
  connection_id: string
  observed_at: string
  metadata: { name: string; can_submit: boolean | null; is_banned: boolean }
  rules: { short_name: string; description: string }[]
  site_rules: string[]
  flairs: Template[]
  capabilities: {
    flair_required: boolean | null
    link_flair_templates: Template[]
    post_kinds: Record<string, boolean | null>
    post_requirements: Requirements
  }
  requirements: { is_flair_required: boolean }
  karma_minimum: number | null
  karma_minimum_status: string
  account_age_minimum_days: number | null
  account_age_minimum_status: string
  missing?: { part: string; code: string }[] | null
  requirement_check?: RequirementCheck
  thread?: { post: Thing; parent: Thing }
}

interface Benchmarks {
  subreddit: { name: string }
  rules_untrusted: string[]
  ai_policy: { status: string; rule_untrusted: string | null }
  formats: { group: string; label: string; lift: number; posts: number; rate: number }[]
  best_window: { label: string; from: string; to: string; lift: number; rate: number } | null
}

export interface LiveRules {
  account: Account
  observedAt: string
  rules: string[]
  aiPolicy: { status: string; rule: string | null }
  flairs: { id: string; text: string; editable: boolean }[]
  flairRequired: boolean | null
  postKinds: Record<string, boolean | null>
  canSubmit: boolean | null
  canReply: boolean
  missing: { part: string; code: string }[]
  requirements: Requirements
  check: RequirementCheck | null
  karmaMinimum: number | null
  karmaStatus: string
  ageMinimumDays: number | null
  ageStatus: string
  formats: Benchmarks["formats"]
  bestWindow: Benchmarks["best_window"]
  summary: string
}

export class ReviewError extends Error {}

class RemovedComment extends ReviewError {
  id: string
  parent?: string
  constructor(id: string, parent?: string) {
    super("This comment was removed or deleted.")
    this.id = id
    this.parent = parent
  }
}

export function trackedPosts(items: readonly Item[]): TrackedPost[] {
  return items.filter(i => i.fields.action === "track" ||
    (i.fields.action === "post" && i.state === "sent" && i.fields.postFullname)).map(item => ({
    connectionId: item.fields.connectionId, sender: item.fields.sender, subreddit: item.fields.subreddit,
    postFullname: item.fields.postFullname, existing: item.fields.action === "track", title: item.title, body: item.body,
  }))
}

export async function existingPost(api: Contract, account: Pick<Account, "connectionId" | "sender">,
                                   subreddit: string, postFullname: string): Promise<Item> {
  if (!postId.test(postFullname) || !/^[a-zA-Z0-9_]{2,21}$/.test(subreddit)) {
    throw new ReviewError("Enter the community and post ID, for example r/gardening t3_abc123.")
  }
  const { connectionId, sender } = account
  const ctx = await api.call<Context>("smore_get_reddit_posting_context",
    { connection_id: connectionId, subreddit, post_fullname: postFullname })
  const post = ctx.thread?.post
  if (!post || post.fullname !== postFullname || post.post_fullname !== postFullname || !same(ctx.metadata.name, subreddit) ||
      ctx.connection_id !== connectionId || !same(post.subreddit, subreddit) || !same(handle(post.author), sender)) {
    throw new ReviewError("Choose a post by your selected account in this community.")
  }
  return { id: postFullname, title: post.title ?? "", body: post.body ?? "", context: "", timestamp: Date.now(),
    state: "pending", fields: { connectionId, sender, subreddit, postFullname, action: "track", learn: "false" } }
}

function content(item: Item) {
  return item.fields.kind === "link" ? { link_url: item.body } : { body: item.body }
}

async function postingContext(api: Contract, item: Item, parent = item.id) {
  const { connectionId, subreddit, action, kind, postFullname } = item.fields
  const input = action === "reply" ? { post_fullname: postFullname, parent_comment_fullname: parent } :
    { kind, ...(item.title.trim() && { title: item.title }), ...(item.body && content(item)) }
  const ctx = await api.call<Context>("smore_get_reddit_posting_context", { connection_id: connectionId, subreddit, ...input })
  if (ctx.connection_id !== connectionId || !same(ctx.metadata.name, subreddit)) {
    throw new ReviewError("The live rules are for a different account or subreddit. Check again.")
  }
  if (action === "reply") {
    const thread = ctx.thread
    if (!thread || thread.post.fullname !== postFullname || thread.parent.fullname !== parent ||
        [thread.post, thread.parent].some(t => t.post_fullname !== postFullname || !same(t.subreddit, subreddit))) {
      throw new ReviewError("This thread is unavailable for replies.")
    }
    if (thread.parent.removed || removedBody(thread.parent.body)) {
      const id = thread.parent.parent_fullname
      throw new RemovedComment(parent, id && id !== parent && (id === postFullname || commentId.test(id)) ? id : undefined)
    }
    if (thread.post.removed || removedBody(thread.post.body) || [thread.post, thread.parent].some(t => t.locked || t.archived)) {
      throw new ReviewError("This thread is unavailable for replies.")
    }
  }
  return ctx
}

function minimum(name: string, current: number | null, min: number | null, status: string) {
  const note = status === "stated" && current != null && min != null && current < min ? " · below minimum" : ""
  return `${name}: ${current ?? "unknown"} · minimum: ${min ?? "—"} (${label(status)})${note}`
}

function failures(check: RequirementCheck) {
  return check.failures.map(f => `${label(f.field)} · ${label(f.rule)}: ${f.values.join(", ")}`).join("\n")
}

function describe(r: LiveRules, ctx: Context, item: Item) {
  const lines = [`r/${item.fields.subreddit} · u/${r.account.sender}`]
  if (ctx.metadata.is_banned) lines.push("Account banned from this community.")
  if (item.fields.action === "post") {
    const kinds = Object.entries(r.postKinds).map(([k, v]) => `${k}: ${v == null ? "unknown" : v ? "allowed" : "unavailable"}`)
    lines.push(`Post types · ${kinds.join(" · ")}`, `Flair: ${r.flairRequired == null ? "unknown" : r.flairRequired ? "required" : "optional"}`,
      minimum("Karma", r.account.karma, r.karmaMinimum, r.karmaStatus),
      minimum("Account age (days)", r.account.ageDays, r.ageMinimumDays, r.ageStatus))
    if (r.canSubmit === false) lines.push("This account cannot post here.")
    for (const [k, v] of Object.entries(r.requirements)) {
      if (v != null && String(v)) lines.push(`${label(k)}: ${Array.isArray(v) ? v.join(", ") : v}`)
    }
    if (!r.check) lines.push("Draft requirements have not been checked.")
    else {
      lines.push(r.check.ok ? "No reported requirement failures." : `Requirements failed:\n${failures(r.check)}`)
      if (!r.check.complete) lines.push("Partial check. Review the community rules before sending.")
    }
    if (r.bestWindow) lines.push(`Best window: ${r.bestWindow.from}–${r.bestWindow.to} UTC`)
    if (r.formats.length) lines.push(`Format lift: ${r.formats.map(f => `${f.label} ${f.lift}×`).join(" · ")}`)
  } else if (ctx.thread) {
    lines.push(`Comment by u/${handle(ctx.thread.parent.author)} (third-party text):\n${ctx.thread.parent.body ?? ""}`)
  }
  for (const m of r.missing) lines.push(`Unavailable: ${label(m.part)} (${label(m.code)})`)
  lines.push(`AI policy: ${label(r.aiPolicy.status)}${r.aiPolicy.rule ? ` · ${r.aiPolicy.rule}` : ""}`,
    "Community rules (third-party text):", ...r.rules.map((rule, i) => `${i + 1}. ${rule}`))
  if (!r.rules.length) lines.push("No rules returned.")
  return lines.join("\n")
}

export async function liveRules(api: Contract, item: Item): Promise<LiveRules> {
  const { connectionId, sender, subreddit } = item.fields
  const account = (await accounts(api)).find(a => a.connectionId === connectionId && same(a.sender, sender))
  if (!account) throw new ReviewError("Reconnect the Reddit account or select its current username.")
  const [ctx, benchmarks] = await Promise.all([
    postingContext(api, item),
    api.call<Benchmarks>("smore_get_top_posts", { subreddit }).then(top => ({ top }), error => ({ error })),
  ])
  if ("error" in benchmarks) throw benchmarks.error
  const { top } = benchmarks
  if (!same(top.subreddit.name, subreddit)) throw new ReviewError("Check the subreddit and refresh its rules.")
  const caps = ctx.capabilities
  const author = ctx.thread && handle(ctx.thread.parent.author)
  const choices = new Map<string, LiveRules["flairs"][number]>()
  for (const f of [...caps.link_flair_templates, ...ctx.flairs]) {
    if (!f.mod_only && f.id) choices.set(f.id, { id: f.id, text: f.text, editable: f.text_editable })
  }
  const rules = [...new Set([...top.rules_untrusted,
    ...ctx.rules.map(r => [r.short_name, r.description].filter(Boolean).join(": ")), ...ctx.site_rules].filter(Boolean))]
  const result: LiveRules = {
    account, observedAt: ctx.observed_at, rules, aiPolicy: { status: top.ai_policy.status, rule: top.ai_policy.rule_untrusted },
    flairs: [...choices.values()], flairRequired: ctx.requirements.is_flair_required || caps.flair_required,
    postKinds: caps.post_kinds, canSubmit: ctx.metadata.is_banned ? false : ctx.metadata.can_submit,
    canReply: !ctx.metadata.is_banned && !!author && !same(author, sender) && (!item.fields.author || same(author, item.fields.author)),
    requirements: caps.post_requirements, check: ctx.requirement_check ?? null, missing: ctx.missing ?? [],
    karmaMinimum: value(ctx.karma_minimum), karmaStatus: ctx.karma_minimum_status ?? "unknown",
    ageMinimumDays: value(ctx.account_age_minimum_days), ageStatus: ctx.account_age_minimum_status ?? "unknown",
    formats: top.formats, bestWindow: top.best_window, summary: "",
  }
  result.summary = describe(result, ctx, item)
  return result
}

function postProblem(item: Item, live: LiveRules) {
  const { kind, flairId, flairText } = item.fields
  if (live.canSubmit === false) return "This account cannot post in this subreddit."
  if (live.postKinds[kind] !== true) return `Live rules do not confirm that ${kind} posts are allowed.`
  if (!live.check) return "Check the live requirements for this draft before sending."
  if (!live.check.ok || live.check.failures.length) return `Check the live requirements:\n${failures(live.check)}`
  if (live.flairRequired && !flairId) return "Choose a required flair."
  const flair = live.flairs.find(f => f.id === flairId)
  if ((flairId || flairText) && (!flair || flair.text !== flairText)) return "The selected flair changed. Choose it again."
  if (live.karmaStatus === "stated" && live.karmaMinimum != null && live.account.karma != null && live.account.karma < live.karmaMinimum) {
    return minimum("Karma", live.account.karma, live.karmaMinimum, live.karmaStatus)
  }
}

function preview(item: Item) {
  const { sender, subreddit, action, kind, flairId, flairText, postFullname, postAt } = item.fields
  const target = action === "reply" ? `${item.title}\nPost: ${postFullname} · Comment: ${item.id}` :
    `${kind === "link" ? "Link" : "Text"} post\nFlair: ${flairId ? `${flairText} (${flairId})` : "none"}\nTitle: ${item.title}`
  return `From: u/${sender}\nTo: r/${subreddit}\nWhen: ${postAt || "Now"}\n${target}\n\n${item.body}`
}

function submission(item: Item, key: string) {
  const { subreddit, action, kind, postAt, flairId, postFullname } = item.fields
  const common = { row_id: key, action, subreddit, ...(postAt && { scheduled_at: postAt }) }
  return action === "reply" ?
    { ...common, post_fullname: postFullname, parent_comment_fullname: item.id, message: item.body } :
    { ...common, kind, title: item.title, ...content(item), ...(flairId && { flair_id: flairId }) }
}

interface Batch {
  batch_id: string
  platform?: string
  status: string
  sender: { connection_id: string; submitted_connection_id?: string; username?: string }
  progress: { total: number; queued: number; sending: number; send_unknown: number; sent: number; failed: number; cancelled: number }
  rows?: (Record<string, unknown> & { status: string; external_id?: string; error_code?: string; scheduled_at?: string })[]
}

async function replyLimit(api: Contract) {
  type Variant = { properties?: { action?: { enum?: string[] }; message?: { maxLength?: number } } }
  const tool = (await api.tools()).find(t => t.name === "smore_submit_reddit_outreach")
  const rows = tool?.inputSchema.properties?.rows as { items?: { oneOf?: Variant[] } } | undefined
  const reply = rows?.items?.oneOf?.find(v => v.properties?.action?.enum?.includes("reply"))
  return reply?.properties?.message?.maxLength
}

function uncertain(receiptId?: string): Receipt {
  return { state: "checking", receiptId, detail: "Delivery is unconfirmed. Check the original batch in S’more. Do not resend." }
}

function approvedKey(item: Item) {
  const approval = item.approval
  if (approval && approval.body === item.body && approval.preview.endsWith(preview(item))) return approval.key
}

export function replyApprovals(adapter: Adapter, save: () => Promise<void>) {
  let pending: { item: Item; approval?: Item["approval"] } | undefined
  function finish() { pending = undefined }
  return {
    confirmed(item: Item) {
      if (item.fields.action === "reply" && item.state === "pending" && !item.approval && !item.receiptId) pending = { item }
    },
    save() {
      if (pending && !pending.approval) pending.approval = pending.item.approval
      return save()
    },
    adapter: {
      ...adapter,
      dispatch(client: Contract, item: Item, key: string) {
        finish()
        return adapter.dispatch(client, item, key)
      },
    },
    cancel(affected: readonly Item[]) {
      if (!pending?.approval || !affected.includes(pending.item)) return
      const { item, approval } = pending
      if (item.approval !== approval || item.state !== "checking" || item.receiptId) return
      finish()
      delete item.approval
      item.state = item.fields.removed ? "skipped" : "pending"
      return true
    },
    finish,
  }
}

function delivery(batch: Batch, item: Item, hooks: RedditHooks): Receipt {
  const { connectionId, sender, action } = item.fields
  const id = batch?.batch_id
  const key = approvedKey(item)
  if (!key || !id?.trim() || (item.receiptId && id !== item.receiptId) ||
      (batch.platform && batch.platform !== "reddit") || batch.sender?.connection_id !== connectionId ||
      (batch.sender.submitted_connection_id && batch.sender.submitted_connection_id !== connectionId) ||
      (batch.sender.username && !same(handle(batch.sender.username), sender)) || batch.progress?.total !== 1) {
    return uncertain(item.receiptId)
  }
  if (batch.progress.send_unknown !== 0 || batch.status === "send_unknown") return uncertain(id)
  const states = ["queued", "sending", "sent", "failed", "cancelled"] as const
  const stage = states.find(s => batch.progress[s] === 1)
  if (!stage || states.some(s => s !== stage && batch.progress[s] !== 0)) return uncertain(id)
  const row = batch.rows?.[0]
  if (!row) {
    if (stage === "queued") return { state: "queued", receiptId: id }
    if (stage === "sending") return { state: "submitted", receiptId: id }
    return uncertain(id)
  }
  const expected = submission(item, key)
  const optional = ["scheduled_at", "flair_id", "flair_text", "title", "body", "link_url", "first_comment", "message"]
  if (batch.rows?.length !== 1 || row.unknown_operation || row.status !== stage ||
      optional.some(k => !Object.hasOwn(expected, k) && row[k] != null && row[k] !== "") ||
      Object.entries(expected).some(([k, v]) => k === "scheduled_at" ?
        Date.parse(row.scheduled_at ?? "") !== Date.parse(v) : row[k] !== v)) return uncertain(id)
  if (row.status === "queued") return { state: "queued", receiptId: id }
  if (row.status === "sending") return { state: "submitted", receiptId: id }
  if (row.status === "cancelled" || row.status === "failed") {
    return { state: "blocked", receiptId: id, detail: label(row.error_code || row.status) }
  }
  const fullname = row.external_id
  if (row.status !== "sent" || !fullname ||
      !(action === "post" ? postId : commentId).test(fullname) || fullname === item.id) return uncertain(id)
  if (action === "post") {
    const saved = hooks.queue().find(row => row.id === item.id && row.approval?.key === key)
    hooks.posted(saved ?? item, fullname)
  }
  return { state: "sent", receiptId: id, detail: `Sent · ${fullname}` }
}

interface Reading {
  ok: boolean
  read_at: string
  observed_at?: string | null
  upvotes?: number | null
  upvote_ratio?: number | null
  comments?: number | null
  state?: string | null
  views?: number | null
  shares?: number | null
  connection_id?: string
}

interface History { post_fullname: string; subreddit: string; connection_id?: string; readings: Reading[] }
interface PostState {
  fullname: string
  subreddit: string
  state: string
  row_status?: string
  num_comments: number
  latest_metrics: Reading | null
}

function latest(readings: Reading[]) {
  const at = (r: Reading) => Date.parse(r.observed_at || r.read_at)
  return readings.filter(r => r.ok === true).sort((a, b) => at(b) - at(a))[0]
}

function measure(post: TrackedPost, stateRow?: PostState, metrics?: History, insights?: History): PostMetrics {
  const { postFullname, connectionId, subreddit } = post
  const history = (h?: History) => h?.post_fullname === postFullname && same(h.subreddit, subreddit) ? h.readings : []
  const readings = history(metrics)
  const counts = latest(stateRow?.latest_metrics ? [...readings, stateRow.latest_metrics] : readings)
  const author = insights?.connection_id === connectionId ?
    latest(history(insights).filter(r => r.connection_id === connectionId)) : undefined
  const state = stateRow?.state ?? counts?.state ?? "unknown"
  const views = value(author?.views), shares = value(author?.shares), upvotes = value(counts?.upvotes)
  const upvoteRatio = value(counts?.upvote_ratio), comments = value(stateRow?.num_comments ?? counts?.comments)
  const ratio = upvoteRatio == null ? "—" : `${Math.round(upvoteRatio * 1000) / 10}%`
  const summary = `${state === "held" ? "Held for moderator review" : state} · Views: ${views ?? "—"} · Shares: ${shares ?? "—"}` +
    ` · Upvotes: ${upvotes ?? "—"} · Upvote ratio: ${ratio} · Comments: ${comments ?? "—"}`
  return { postFullname, state, views, shares, upvotes, upvoteRatio, comments, summary }
}

interface Comment {
  comment_fullname: string
  parent_fullname: string
  post_fullname: string
  subreddit: string
  author_untrusted: string
  body_untrusted: string
  created_at: string
  score: number
  permalink: string
}

interface Message { id?: string; from: string; body: string }

function contextText(post: TrackedPost, chain: Message[]) {
  return [post.title || post.postFullname, ...chain.map(m => `u/${m.from}:\n${m.body}`)].join("\n\n")
}

function savedRemovals(post: TrackedPost, queue: readonly Item[]) {
  const rows = queue.filter(i => i.fields.postFullname === post.postFullname && i.fields.connectionId === post.connectionId)
  const source = rows.find(i => i.fields.action !== "reply")
  const removed = new Set((source?.fields.removedComments ?? "").split(",").filter(id => commentId.test(id)))
  const replies = rows.filter(i => i.fields.action === "reply")
  for (const item of replies) if (item.fields.removed) removed.add(item.id)
  return { removed, source, replies }
}

type ParentLinks = Map<string, { id: string; distance: number }>

function connect(parents: ParentLinks, child: string, id: string, distance = 1) {
  if (!Number.isInteger(distance) || distance < 1 || distance > 100 || !(postId.test(id) || commentId.test(id))) return
  while (commentId.test(child) && child !== id) {
    const known = parents.get(child)
    if (!known || known.distance > distance) {
      parents.set(child, { id, distance })
      if (!known || known.id === id) return
      child = id
      id = known.id
      distance = known.distance - distance
    } else {
      if (known.distance === distance || known.id === id) return
      child = known.id
      distance -= known.distance
    }
  }
}

function lineage(parents: ParentLinks, id: string) {
  const path = [id]
  let next = parents.get(id)
  while (next && !path.includes(next.id)) {
    path[path.length - 1 + next.distance] = next.id
    next = parents.get(next.id)
  }
  return path
}

function fits(path: string[], offset: number, branch: string[]) {
  if (postId.test(path.at(-1)!) && offset + branch.length > path.length) return false
  if (postId.test(branch.at(-1)!) && offset + branch.length < path.length) return false
  return branch.every((id, index) => {
    const position = path.indexOf(id)
    return position < 0 ? !path[offset + index] : position === offset + index
  })
}

function couldContain(path: string[], distance: number, removed: string[]) {
  for (let offset = 1; offset < distance; offset++) {
    if (fits(path, offset, removed)) return true
  }
  return false
}

interface Evidence {
  parents?: Map<string, string>
  created?: Map<string, number>
  page?: Map<string, Comment>
  live?: boolean
}

function threadGraph(rows: readonly Source[], removed: Set<string>, source: Item | undefined, evidence: Evidence) {
  const chains = new Map<Source, Message[]>()
  const parents: ParentLinks = new Map()
  const saved: [string, string, number?][] = JSON.parse(source?.fields.commentParents || source?.fields.removedParents || "[]")
  for (const [child, parent, distance] of saved) connect(parents, child, parent, distance)
  const created = new Map<string, number>(JSON.parse(source?.fields.removedCreated || "[]"))
  for (const [id, time] of evidence.created ?? []) if (Number.isFinite(time)) created.set(id, time)
  const missing = new Set<string>()
  const children = new Map<string, Set<string>>()
  const markers: [string, number][] = JSON.parse(source?.fields.unresolvedRemovals || "[]")
  const verifiedIds = new Set((source?.fields.verifiedComments ?? "").split(",").filter(id => commentId.test(id)))
  function link(parent: string, child: string) {
    if (!commentId.test(parent)) return
    if (!children.has(parent)) children.set(parent, new Set())
    children.get(parent)!.add(child)
  }
  for (const item of rows) {
    const f = item.fields
    created.set(item.id, item.timestamp)
    const chain: Message[] = JSON.parse(f.thread || "[]")
    chains.set(item, chain)
    if (f.partialThread) missing.add(item.id)
    connect(parents, item.id, f.parentFullname)
    link(f.ancestor, item.id)
    if (!f.partialThread && chain.length) connect(parents, item.id, f.ancestor, chain.length)
    for (let i = 1; i < chain.length; i++) {
      const child = chain[i].id, parent = chain[i - 1].id
      if (child && parent) connect(parents, child, parent)
    }
    const resolved = f.resolvedAncestors?.split(",") ?? []
    for (const id of resolved) link(id, item.id)
    for (const id of f.removedAncestors?.split(",") ?? []) link(id, item.id)
    for (let i = 1; i < resolved.length; i++) connect(parents, resolved[i - 1], resolved[i])
    if (resolved.length && resolved[0] === f.ancestor && !f.removed && !f.partialThread && !resolved.some(id => removed.has(id))) {
      connect(parents, resolved.at(-1)!, f.postFullname)
    }
    for (const [index, message] of chain.entries()) {
      if (message.id && message.id !== item.id) link(message.id, item.id)
      if (removedBody(message.body)) {
        if (message.id) removed.add(message.id)
        else markers.push([item.id, chain.length - 1 - index])
      }
    }
  }
  let conflict = false
  for (const [child, parent] of evidence.parents ?? []) {
    if (!fits(lineage(parents, child), 1, lineage(parents, parent))) {
      if (evidence.live) {
        conflict = true
        break
      }
      continue
    }
    connect(parents, child, parent)
    if (markers.length && (evidence.live || evidence.page?.has(child))) verifiedIds.add(child)
  }
  const unresolved: [string, number][] = []
  for (const [child, distance] of markers) {
    const path = lineage(parents, child)
    let index = Math.min(distance, path.length - 1)
    while (index > 0 && !path[index]) index--
    const id = path[index]
    if (!commentId.test(id)) continue
    if (index === distance) removed.add(id)
    else {
      missing.add(id)
      const steps = distance - index
      if (!unresolved.some(([node, count]) => node === id && count === steps)) unresolved.push([id, steps])
    }
  }
  return { chains, parents, created, missing, children, link, unresolved, verifiedIds, removed, conflict }
}

function threadLinks(rows: readonly Source[], removed: Set<string>, source?: Item, evidence: Evidence = {}) {
  const { chains, parents, created, missing, children, link, unresolved, verifiedIds, conflict } =
    threadGraph(rows, removed, source, evidence)
  const removedPaths = [...removed].map(id => lineage(parents, id))
  const latest = new Map<string, number>()
  if (unresolved.length || removed.size) {
    for (const item of rows) {
      for (const id of lineage(parents, item.id)) {
        if (id) latest.set(id, Math.min(item.timestamp, latest.get(id) ?? Infinity))
      }
    }
  }
  const possible = (id: string, child: string) => (created.get(id) ?? -Infinity) <= (latest.get(child) ?? Infinity)
  for (const [child, distance] of unresolved) {
    const marker = lineage(parents, child)
    for (const item of rows) {
      const path = lineage(parents, item.id)
      for (let i = 1; i < path.length; i++) {
        if (postId.test(path[i]) || verifiedIds.has(path[i]) || !possible(path[i], child)) continue
        const branch = path.slice(i)
        if (branch.some((id, j) => marker[distance + j] === id) && fits(marker, distance, branch)) {
          missing.add(item.id)
          break
        }
      }
    }
  }
  for (const [child, parent] of parents) {
    link(parent.id, child)
    if (parent.distance === 1 || !removedPaths.length) continue
    const path = lineage(parents, child)
    if (removedPaths.some(branch => possible(branch[0], child) && couldContain(path, parent.distance, branch))) missing.add(child)
  }
  function descendants(ids: Set<string>) {
    for (const id of ids) {
      for (const child of children.get(id) ?? []) ids.add(child)
    }
    return ids
  }
  const ancestors = new Map<string, string[]>()
  for (const id of [...removed].sort()) {
    verifiedIds.delete(id)
    missing.add(id)
    for (const child of descendants(new Set([id]))) {
      if (removed.has(child)) continue
      if (!ancestors.has(child)) ancestors.set(child, [])
      ancestors.get(child)!.push(id)
    }
  }
  const removedCreated = [...created].filter(([id]) => removed.has(id)).sort()
  return { chains, missing: descendants(missing), ancestors, parents, unresolved, removedCreated, verifiedIds, conflict }
}

function trimThread(post: TrackedPost, item: Source, chain: Message[], ancestors?: string[]) {
  const current = chain.slice(-1)
  if (current.length) current[0].id = item.id
  item.fields.partialThread = "true"
  if (ancestors?.length) item.fields.removedAncestors = ancestors.join(",")
  item.fields.thread = JSON.stringify(current)
  item.context = contextText(post, current)
}

function currentComments(rows: Source[], hooks: RedditHooks) {
  if (!rows.length) return rows
  const omitted = new Set<Source>()
  for (const post of hooks.tracked()) {
    const incoming = rows.filter(r => r.fields.postFullname === post.postFullname && r.fields.connectionId === post.connectionId)
    if (!incoming.length) continue
    const { removed, source, replies } = savedRemovals(post, hooks.queue())
    if (!removed.size && !source?.fields.unresolvedRemovals && !replies.some(i => i.fields.partialThread)) continue
    const { chains, missing, ancestors } = threadLinks([...replies, ...incoming], removed, source)
    for (const item of incoming) {
      if (removed.has(item.id)) omitted.add(item)
      else if (missing.has(item.id)) trimThread(post, item, chains.get(item)!, ancestors.get(item.id))
    }
  }
  return rows.filter(row => !omitted.has(row))
}

async function redact(post: TrackedPost, hooks: RedditHooks, ids: string[], options: Evidence & { restore?: boolean } = {}) {
  const { removed, source, replies } = savedRemovals(post, hooks.queue())
  for (const id of ids) removed.add(id)
  const { chains, missing, ancestors, parents, unresolved, removedCreated, verifiedIds, conflict } =
    threadLinks(replies, removed, source, options)
  const affected: Item[] = []
  for (const item of replies) {
    const f = item.fields
    const target = removed.has(item.id)
    if (!missing.has(item.id)) continue
    const prior = ancestors.get(item.id)
    if (!options.restore && (target ? f.removed : f.partialThread && f.removedAncestors === prior?.join(","))) continue
    const before = JSON.stringify(item)
    const verified = approvedKey(item)
    delete item.suggestion
    delete f.draftKey
    if (!item.approval) delete item.detail
    if (target) {
      f.removed = "true"
      f.learn = "false"
      delete f.author
      delete f.permalink
      f.thread = "[]"
      item.title = `Unavailable comment in r/${f.subreddit}`
      item.context = "This comment was removed or deleted."
      if (item.state === "pending") item.state = "skipped"
    } else trimThread(post, item, chains.get(item)!, prior)
    if (item.approval) item.approval.preview = verified ? preview(item) : ""
    if (JSON.stringify(item) !== before) affected.push(item)
  }
  let updated = false
  if (source && (options.parents?.size || removed.size || unresolved.length)) {
    const f = source.fields
    const before = JSON.stringify(f)
    if (removed.size) f.removedComments = [...removed].sort().join(",")
    if (removedCreated.length) f.removedCreated = JSON.stringify(removedCreated)
    if (unresolved.length) f.unresolvedRemovals = JSON.stringify(unresolved.sort())
    else delete f.unresolvedRemovals
    if (unresolved.length && verifiedIds.size) f.verifiedComments = [...verifiedIds].sort().join(",")
    else delete f.verifiedComments
    f.commentParents = JSON.stringify([...parents].map(([child, { id, distance }]) => [child, id, distance]).sort())
    delete f.removedParents
    updated = before !== JSON.stringify(f)
  }
  const replied = new Set<string>()
  let answered = false
  for (const c of options.page?.values() ?? []) {
    if (removed.has(c.comment_fullname) || !same(handle(c.author_untrusted), post.sender)) continue
    replied.add(c.parent_fullname)
    if (commentId.test(c.parent_fullname) && hooks.answered?.(post.postFullname, c.parent_fullname)) answered = true
  }
  if (affected.length || (updated && (removed.size || unresolved.length))) await hooks.redacted?.(affected)
  else if (answered || (updated && replies.length)) await hooks.linked?.()
  return { removed, replied, conflict }
}

async function incoming(post: TrackedPost, comments: Comment[], known: Set<string>, hooks: RedditHooks) {
  const { postFullname, subreddit, sender, connectionId } = post
  const page = new Map<string, Comment>()
  const parents = new Map<string, string>()
  const created = new Map<string, number>()
  const markers: string[] = []
  for (const c of comments) {
    if (c.post_fullname !== postFullname || !same(c.subreddit, subreddit) || !commentId.test(c.comment_fullname) ||
        !(c.parent_fullname === postFullname || commentId.test(c.parent_fullname))) continue
    parents.set(c.comment_fullname, c.parent_fullname)
    created.set(c.comment_fullname, Date.parse(c.created_at))
    if (removedBody(c.body_untrusted)) markers.push(c.comment_fullname)
    else page.set(c.comment_fullname, c)
  }
  const { removed, replied } = await redact(post, hooks, markers, { parents, created, page })
  for (const id of removed) page.delete(id)
  const rows: Source[] = []
  for (const [id, c] of page) {
    const timestamp = Date.parse(c.created_at)
    const author = handle(c.author_untrusted)
    if (!Number.isFinite(timestamp) || same(author, sender) || replied.has(id) || known.has(id)) continue
    const chain: Message[] = []
    let ancestor = id
    const seen = new Set<string>()
    while (page.has(ancestor) && !seen.has(ancestor)) {
      seen.add(ancestor)
      const current = page.get(ancestor)!
      chain.unshift({ id: ancestor, from: handle(current.author_untrusted), body: current.body_untrusted })
      ancestor = current.parent_fullname
    }
    if (seen.has(ancestor)) continue
    if (removed.has(ancestor)) chain.splice(0, chain.length - 1)
    rows.push({
      id, timestamp, title: `Reply to u/${author} in r/${subreddit}`,
      context: contextText(post, chain),
      fields: { connectionId, sender, subreddit, postFullname, action: "reply", author, parentFullname: c.parent_fullname,
        thread: JSON.stringify(chain), ancestor, score: String(c.score), permalink: c.permalink,
        ...(removed.has(ancestor) && { partialThread: "true" }) },
    })
    known.add(id)
  }
  return rows
}

async function optionalHistory<T>(read: Promise<T>, authorOnly = false) {
  try { return await read }
  catch (error) {
    const code = (error as { code?: string })?.code
    if (code !== "invalid_response" && !(authorOnly && code === "account_forbidden")) throw error
  }
}

function stateGroups(posts: TrackedPost[]) {
  const submitted = posts.filter(p => !p.existing)
  const groups: TrackedPost[][] = []
  for (let i = 0; i < submitted.length; i += 100) groups.push(submitted.slice(i, i + 100))
  for (const post of posts) if (post.existing) groups.push([post])
  return groups
}

async function discover(api: Contract, lists: Lists, hooks: RedditHooks) {
  const known = new Set(hooks.queue().map(item => item.id))
  const tracked = new Map(hooks.tracked().filter(p => postId.test(p.postFullname)).map(p => [p.postFullname, p]))
  const items: Source[] = []
  for (const group of stateGroups([...tracked.values()])) {
    const batch = await optionalHistory(api.call<{ posts: PostState[] }>("smore_get_reddit_posts_state",
      { ids: group.map(p => p.postFullname) }))
    for (const post of group) {
      const query = { post_fullname: post.postFullname }
      const state = batch?.posts.find(s => s.fullname === post.postFullname && same(s.subreddit, post.subreddit))
      if (state?.row_status === "send_unknown") continue
      const [metrics, insights, comments] = await Promise.all([
        optionalHistory(api.call<History>("smore_get_reddit_post_metrics", query)),
        optionalHistory(api.call<History>("smore_get_reddit_post_insights", query), true),
        optionalHistory(api.call<{ post_fullname: string; comments: Comment[] }>("smore_get_reddit_post_comments",
          { ...query, sort: "new", depth: 6, limit: lists.settings.maxItemsPerTick }).then(page =>
            page?.post_fullname === post.postFullname && Array.isArray(page.comments) ?
              incoming(post, page.comments, known, hooks) : undefined)),
      ])
      const current = measure(post, state, metrics, insights)
      if (comments) {
        items.push(...comments)
      } else {
        current.summary += "\nComments unavailable. Check again to refresh this thread."
      }
      hooks.metrics(current)
    }
  }
  return currentComments(items, hooks).sort((a, b) => b.timestamp - a.timestamp)
}

function walkRemovals(post: TrackedPost, hooks: RedditHooks, parents: Map<string, string>) {
  const { replies, removed, source } = savedRemovals(post, hooks.queue())
  if (!parents.size) return removed
  const graph = threadGraph(replies, removed, source, { parents, live: true })
  if (graph.conflict) throw new ReviewError("The comment thread is incomplete.")
  return graph.removed
}

async function replyThread(api: Contract, item: Item, hooks: RedditHooks, resolved: string[], parents: Map<string, string>) {
  const { connectionId, postFullname, sender, subreddit, ancestor } = item.fields
  if (item.fields.action !== "reply" || item.state !== "pending" || item.approval || !commentId.test(item.id)) {
    throw new ReviewError("Select an unanswered comment to request a draft.")
  }
  const post = hooks.tracked().find(p => p.postFullname === postFullname && p.connectionId === connectionId &&
    same(p.subreddit, subreddit) && same(p.sender, sender))
  if (!post) throw new ReviewError("Track the original post to request a draft.")
  if (item.fields.removed || item.fields.partialThread) throw new ReviewError("The comment thread is incomplete.")
  const comments: Message[] = JSON.parse(item.fields.thread)
  for (const message of comments) if (message.id && removedBody(message.body)) throw new RemovedComment(message.id)
  const seen = new Set([item.id, ...comments.flatMap(m => m.id ? [m.id] : [])])
  let next = ancestor
  let original: Thing | undefined
  while (next !== postFullname) {
    if (!commentId.test(next) || seen.has(next) || comments.length >= 9) throw new ReviewError("The comment thread is incomplete.")
    resolved.push(next)
    const removed = walkRemovals(post, hooks, parents)
    const gone = resolved.find(id => removed.has(id))
    if (gone) throw new RemovedComment(gone)
    seen.add(next)
    const { post: livePost, parent } = (await postingContext(api, item, next)).thread!
    const above = parent.parent_fullname
    if (!above || seen.has(above) || (above !== postFullname && !commentId.test(above))) {
      throw new ReviewError("The comment thread is incomplete.")
    }
    parents.set(next, above)
    if (item.state !== "pending" || item.approval || item.fields.removed) throw new ReviewError("The comment changed. Review it again.")
    original = livePost
    comments.unshift({ id: next, from: parent.author, body: parent.body ?? "" })
    next = above
  }
  if (!original && !post.title && !post.body) original = (await postingContext(api, item)).thread!.post
  const title = original?.title ?? post.title, body = original?.body ?? post.body
  const removed = savedRemovals(post, hooks.queue()).removed
  for (const message of comments) if (message.id && removed.has(message.id)) throw new RemovedComment(message.id)
  if ((!title && !body) || removedBody(body) || !comments.length || comments.length > 9 ||
      comments.some(m => !m.from || !m.body.trim() || removedBody(m.body))) {
    throw new ReviewError("The comment thread is incomplete.")
  }
  const thread = [{ from: original?.author || sender, ...(title && { title }), ...(body && { body: [...body].slice(0, 10000).join("") }) },
    ...comments.map(({ from, body }) => ({ from, body }))]
  return { post, thread }
}

export function redditAdapter(hooks: RedditHooks): Adapter & { restore(): Promise<void>; current(rows: Source[]): Source[] } {
  async function remember(item: Item, error: unknown, parents = new Map<string, string>()) {
    const removal = error instanceof RemovedComment ? error : undefined
    if (!removal && !parents.size) return
    const post = hooks.tracked().find(p => p.postFullname === item.fields.postFullname && p.connectionId === item.fields.connectionId)
    const live = parents.size > 0
    if (removal?.parent) parents.set(removal.id, removal.parent)
    if (post) await redact(post, hooks, removal ? [removal.id] : [], { parents, live })
  }
  return {
    async restore() {
      for (const post of hooks.tracked()) await redact(post, hooks, [], { restore: true })
    },
    current: rows => currentComments(rows, hooks),
    discover: (api, lists) => discover(api, lists, hooks),
    async validate(api, item, settings) {
      const { connectionId, action, kind, postFullname, postAt } = item.fields
      if ((settings.channel.connectionId && settings.channel.connectionId !== connectionId) ||
          (settings.channel.sender && !same(settings.channel.sender, item.fields.sender))) return "Select the original Reddit account."
      if (action === "post") {
        if (kind !== "self" && kind !== "link") return "Select a text or link post."
        if (!item.title.trim()) return "Enter the post title."
      } else if (action !== "reply" || !commentId.test(item.id) || !postId.test(postFullname)) return "Select a Reddit comment."
      if (item.fields.answered) return "This account already replied to the comment."
      if (item.fields.removed) return "This comment was removed or deleted."
      if (action === "reply") {
        const limit = await replyLimit(api)
        if (limit && [...item.body].length > limit) return `Shorten your reply to ${limit} characters or fewer.`
      }
      if (postAt && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(postAt) ||
          !(Date.parse(postAt) > Date.now()))) return "Choose a future time with a time zone or clear the schedule."
      try {
        const live = await liveRules(api, item)
        hooks.reviewed?.(item, live)
        if (action === "reply" && !live.canReply) return "This account cannot reply to that target."
        const problem = action === "post" && postProblem(item, live)
        return problem || { notice: live.summary }
      } catch (error) {
        await remember(item, error)
        if (error instanceof ReviewError) return error.message
        throw error
      }
    },
    preview,
    async dispatch(api, item, key) {
      if (!key || approvedKey(item) !== key || item.state !== "checking" || item.receiptId || item.fields.removed || item.fields.answered) {
        return uncertain(item.receiptId)
      }
      const batch = await api.call<Batch>("smore_submit_reddit_outreach", {
        connection_id: item.fields.connectionId, idempotency_key: key, rows: [submission(item, key)],
      }, key)
      return delivery(batch, item, hooks)
    },
    async receipt(api, item) {
      if (!item.receiptId || !item.approval) return uncertain()
      return delivery(await api.call<Batch>("smore_get_reddit_outreach", { batch_id: item.receiptId }), item, hooks)
    },
    async draft(api, item, examples) {
      const before = JSON.stringify(item)
      const resolved: string[] = []
      const parents = new Map<string, string>()
      const { post, thread } = await replyThread(api, item, hooks, resolved, parents).catch(async error => {
        if (error instanceof RemovedComment && resolved.includes(error.id)) {
          const previous = item.fields.resolvedAncestors?.split(",")
          if (!resolved.every((id, i) => previous?.[i] === id)) item.fields.resolvedAncestors = resolved.join(",")
        }
        await remember(item, error, parents)
        throw error
      })
      if (parents.size) {
        const { conflict } = await redact(post, hooks, [], { parents, live: true })
        if (conflict) throw new ReviewError("The comment thread is incomplete.")
      }
      if (before !== JSON.stringify(item)) throw new ReviewError("The comment changed. Review it again.")
      const path = resolved.join(",")
      if (path && item.fields.resolvedAncestors !== path) {
        item.fields.resolvedAncestors = path
        const linked = JSON.stringify(item)
        await hooks.linked?.()
        if (linked !== JSON.stringify(item)) throw new ReviewError("The comment changed. Review it again.")
      }
      if (resolved.length) {
        const { removed } = savedRemovals(post, hooks.queue())
        const id = resolved.find(id => removed.has(id))
        if (id) {
          await redact(post, hooks, [id])
          throw new RemovedComment(id)
        }
      }
      const key = item.fields.draftKey ?? `reply:${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`
      const draft = await api.call<Writing>("smore_draft_reddit_reply", {
        model: "ember-reply-v1", idempotency_key: key, subreddit: item.fields.subreddit, thread, count: examples.length ? 3 : 1,
      }, key)
      if (draft.platform !== "reddit" || draft.type !== "reply") throw new ReviewError("Couldn’t verify the reply draft.")
      return draft
    },
  }
}
