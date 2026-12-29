import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { Grant, loopback, origin } from "../gui/core/grant.ts"
import { Transport, pollReceipt } from "../gui/core/transport.ts"
import { Contract, Refusal, refusal } from "../gui/core/contract.ts"
import type { Blueprint, RpcRequest, Result, Session } from "../gui/core/types.ts"

const space = "11111111-2222-3333-4444-555555555555"
const spec: Blueprint = { id: "smore-example", name: "Example", role: "Test", slash: "/example",
  shortcut: "alt+shift+e", scopes: ["agents:read"], requiredTools: ["smore_list_agents"] }
const verifier = "A".repeat(43)
const challenge = createHash("sha256").update(verifier).digest("base64url")
const state = "B".repeat(43)
const code = "C".repeat(43)
const callback = `http://127.0.0.1:41234/callback?state=${state}&code=${code}&iss=${encodeURIComponent(origin())}`
const list = { tools: [{ name: "smore_list_agents", inputSchema: { type: "object" } }] }
const resource = origin() + "/api/v1/mcp"
const success = (request: RpcRequest, result: unknown) => ({ status: 200, json: { id: request.id, jsonrpc: "2.0", result } })
const is = (code: string) => (error: unknown) => error instanceof Refusal && error.code === code

function fixture() {
  const vault = new Map<string, string>()
  const links: string[] = []
  const requests: HttpRequest[] = []
  let stopped = 0
  let expire: () => void = () => {}
  let accept: (url: string) => void = () => {}
  const options = { refresh: true, reject: false, revocation: true, unavailable: false, forbidden: false, scope: "agents:read" }
  const secrets = {
    Available: () => !options.unavailable,
    GetAsync: async (key: string) => vault.get(key) ?? null,
    SetAsync: async (key: string, value: string) => { vault.set(key, value); return true },
    DeleteAsync: async (key: string) => vault.delete(key),
  }
  const http = { async FetchAsync(request: HttpRequest) {
    requests.push(request)
    if (request.url === origin() + "/oauth/register") return { ok: true, json: { client_id: "native-id" } }
    if (request.url === origin() + "/oauth/token") {
      const renewing = request.body?.includes("grant_type=refresh_token")
      if (renewing && !options.refresh) return { ok: false, status: 400 }
      return { ok: true, json: { resource, token_type: "Bearer", scope: options.scope,
        access_token: renewing ? "new-access" : "private-access", refresh_token: renewing ? "new-refresh" : "private-refresh" } }
    }
    if (request.url === origin() + "/.well-known/oauth-authorization-server") return {
      ok: true, json: { issuer: origin(), revocation_endpoint: options.revocation ? origin() + "/oauth/revoke" : "https://example.net/revoke" },
    }
    if (request.url === origin() + "/oauth/revoke") return { ok: true }
    if (request.url !== resource) throw new Error("Unrecognized route")
    if (options.forbidden || (options.reject && request.headers?.Authorization === "Bearer private-access")) return { status: 401 }
    return success(request.json, request.json.method === "tools/list" ? list : { structuredContent: { agents: [] } })
  } } as HttpService
  const grant = Grant(spec, secrets, http, (onAccept, onExpire) => {
    accept = onAccept
    expire = onExpire
    return { ready: Promise.resolve({ port: 41234, verifier, challenge, state }), stop() { stopped++ } }
  }, url => links.push(url), () => {})
  const api = Contract(spec, Transport(grant))
  async function ready() {
    await grant.start()
    await grant.accept(callback)
    await grant.choose(space, api.tools)
    assert.equal(grant.phase, "ready")
  }
  return { grant, api, vault, links, requests, options, ready, secrets,
    stopped: () => stopped, expire: () => expire(), browser: (url: string) => accept(url) }
}

test("the loopback listener uses S256, rejects a foreign state and accepts the matching query", async () => {
  const host = { Spawn(spec: ProcessSpec) {
    assert.equal(spec.program, "openwork-python")
    const child = spawn(process.env.PYTHON312 || "python3", spec.args ?? [], { stdio: ["ignore", "pipe", "ignore"] })
    return {
      Running: () => child.exitCode === null, Kill: () => child.kill(),
      Output: { Connect: (f: (stream: string, text: string) => void) => child.stdout.on("data", data => {
        f("stdout", data.toString().slice(0, 5))
        f("stdout", data.toString().slice(5))
      }) },
      Exited: { Connect: (f: () => void) => child.on("exit", f) },
    }
  } } as unknown as ProcessService
  let resolve!: (url: string) => void
  const done = new Promise<string>(r => { resolve = r })
  const server = loopback(host)(resolve, () => resolve("expired"))
  try {
    const info = await server.ready
    assert.equal(createHash("sha256").update(info.verifier).digest("base64url"), info.challenge)
    const path = `http://127.0.0.1:${info.port}/callback?code=${code}&state=`
    assert.equal((await fetch(path + "wrong")).status, 400)
    const response = await fetch(path + info.state)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.equal(await done, path + info.state)
  } finally { server.stop() }
})

test("only production and explicit loopback development addresses can receive a grant", () => {
  assert.equal(origin(), "https://app.makesmores.com")
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) assert.equal(origin(`http://${host}:8080`), `http://${host}:8080`)
  for (const bad of ["http://app.makesmores.com", "https://example.com", "http://localhost:65536",
    "http://127.0.0.1:80@other", "http://127.0.0.1:1/path", "http://localhost.attacker:80", "http://0.0.0.0:80"]) {
    assert.throws(() => origin(bad))
  }
})

test("PKCE registers a native client, opens again, accepts one pasted return and verifies the workspace", async () => {
  const f = fixture()
  assert.equal(f.grant.phase, "signed_out")
  await f.grant.start()
  assert.equal(f.grant.phase, "waiting")
  const url = new URL(f.links[0])
  assert.equal(url.pathname, "/oauth/authorize")
  assert.equal(url.searchParams.get("code_challenge_method"), "S256")
  assert.equal(url.searchParams.get("code_challenge"), challenge)
  assert.equal(url.searchParams.get("resource"), resource)
  assert.equal(url.searchParams.get("scope"), "agents:read")
  assert.equal(url.searchParams.get("state"), state)
  assert.deepEqual(f.requests[0].json.redirect_uris, [url.searchParams.get("redirect_uri")])
  assert.ok(!f.links[0].includes(verifier))
  f.grant.reopen()
  assert.equal(f.links[1], f.links[0])
  for (const bad of [callback.replace(state, "wrong"), callback.replace("?", "#"), callback + "&code=second",
    callback.replace("41234", "40000"), callback.replace("127.0.0.1", "localhost"), callback.replace("makesmores", "other")]) {
    await f.grant.accept(bad)
    assert.equal(f.grant.phase, "waiting")
  }
  assert.equal(f.requests.length, 1)
  await Promise.all([f.grant.accept(callback), f.grant.accept(callback)])
  assert.equal(f.grant.phase, "workspace")
  assert.equal(f.requests.length, 2)
  assert.equal(f.stopped(), 1)
  assert.equal(new URLSearchParams(f.requests[1].body).get("code_verifier"), verifier)
  assert.deepEqual([...f.vault.keys()], ["smore.oauth.smore-example"])
  assert.doesNotMatch(JSON.stringify(f.grant), /private-access|private-refresh/)
  await f.grant.choose("bad", f.api.tools)
  assert.equal(f.grant.phase, "workspace")
  await f.grant.choose(space, f.api.tools)
  assert.equal(f.grant.phase, "ready")
  assert.equal(f.requests[2].headers?.["X-Workspace-ID"], space)
  assert.equal(f.requests[2].headers?.Authorization, "Bearer private-access")
  f.grant.dispose()
  await f.grant.restore()
  assert.equal(f.grant.phase, "ready")
  assert.equal(f.grant.workspace, space)
  await f.grant.signOut()
  assert.equal(f.grant.phase, "signed_out")
  assert.equal(f.vault.size, 0)
  assert.equal(new URLSearchParams(f.requests.at(-1)?.body).get("token"), "private-refresh")
  await assert.rejects(() => f.api.tools(), is("signed_out"))
})

test("cancel, expiry, server denial and unavailable storage keep manual review private", async () => {
  const f = fixture()
  await f.grant.start()
  f.grant.cancel()
  f.browser(callback)
  assert.equal(f.grant.phase, "signed_out")
  await f.grant.start()
  f.expire()
  assert.equal(f.grant.phase, "expired")
  await f.grant.start()
  await f.grant.accept(callback.replace(`code=${code}`, "error=access_denied"))
  assert.equal(f.grant.phase, "signed_out")
  f.options.unavailable = true
  await f.grant.start()
  assert.equal(f.grant.phase, "error")
  assert.equal(f.vault.size, 0)
  assert.ok(f.requests.every(r => r.url.endsWith("/oauth/register")))
})

test("a missing or off-origin revocation endpoint uses Connections without disclosing tokens", async () => {
  const f = fixture()
  await f.ready()
  f.options.revocation = false
  await f.grant.signOut()
  assert.equal(f.vault.size, 0)
  assert.equal(f.links.at(-1), origin() + "/app/settings/connections")
  assert.match(f.grant.message, /revoke/)
  assert.ok(f.grant.message.includes(`MCP and API, remove ${spec.name}`))
  assert.ok(f.requests.every(r => r.url.startsWith(origin() + "/")))
})

test("wrong workspaces and partial consent never enable calls or persist an unverified workspace", async () => {
  const f = fixture()
  await f.grant.start()
  await f.grant.accept(callback)
  f.options.forbidden = true
  await f.grant.choose(space, f.api.tools)
  assert.equal(f.grant.phase, "workspace")
  assert.equal(f.grant.workspace, "")
  assert.equal(JSON.parse([...f.vault.values()][0]).workspace, "")
  await assert.rejects(() => f.api.call("smore_list_agents", {}), is("signed_out"))
  assert.deepEqual(f.requests.filter(r => r.url === resource).map(r => r.json.method), ["tools/list"])
  assert.equal(f.requests.filter(r => r.body?.includes("grant_type=refresh_token")).length, 0)
  f.options.forbidden = false
  await f.grant.choose(space, f.api.tools)
  assert.equal(f.grant.phase, "ready")
  const partial = fixture()
  partial.options.scope = "other:read"
  await partial.grant.start()
  await partial.grant.accept(callback)
  await partial.grant.choose(space, partial.api.tools)
  assert.equal(partial.grant.phase, "workspace")
  assert.match(partial.grant.message, /Sign out and approve/)
  assert.equal(partial.grant.workspace, "")
  assert.ok(partial.requests.every(r => r.url !== resource))
})

test("cancelling during a slow keychain write removes the late credential", async () => {
  const f = fixture()
  await f.grant.start()
  let release!: () => void
  let writing!: () => void
  const started = new Promise<void>(resolve => { writing = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const set = f.secrets.SetAsync
  f.secrets.SetAsync = async (key, value) => {
    writing()
    await gate
    return set(key, value)
  }
  const finishing = f.grant.accept(callback)
  await started
  const cancelled = f.grant.cancel()
  release()
  await Promise.all([finishing, cancelled])
  assert.equal(f.grant.phase, "signed_out")
  assert.equal(f.vault.size, 0)
  await f.grant.restore()
  assert.equal(f.grant.workspace, "")
  assert.equal(f.grant.phase, "signed_out")
})

test("a failed keychain deletion remains visible and can be retried without restoring a token", async () => {
  const f = fixture()
  await f.ready()
  f.options.unavailable = true
  await f.grant.signOut()
  assert.equal(f.grant.phase, "error")
  assert.equal(f.grant.removalFailed, true)
  assert.equal(f.vault.size, 1)
  f.options.unavailable = false
  await f.grant.restore()
  await f.grant.start()
  assert.equal(f.grant.phase, "error")
  await assert.rejects(() => f.api.tools(), is("signed_out"))
  await f.grant.signOut()
  assert.equal(f.grant.removalFailed, false)
  assert.equal(f.grant.phase, "signed_out")
  assert.equal(f.vault.size, 0)
})

test("switching sessions during refresh prevents the original request from being replayed", async () => {
  const f = fixture()
  await f.ready()
  let current = true
  const api = Contract(spec, Transport(f.grant, () => current))
  await api.tools()
  const set = f.secrets.SetAsync
  f.secrets.SetAsync = (key, value) => {
    current = false
    return set(key, value)
  }
  f.options.reject = true
  await assert.rejects(() => api.call("smore_list_agents", {}, "one"), is("signed_out"))
  assert.equal(f.requests.filter(r => r.json?.method === "tools/call").length, 1)
  assert.equal(f.grant.phase, "ready")
  await assert.rejects(() => api.call("smore_list_agents", {}, "two"), is("signed_out"))
  assert.equal(f.requests.filter(r => r.json?.method === "tools/call").length, 1)
})

test("concurrent 401s share one refresh and preserve request IDs and idempotency keys", async () => {
  const f = fixture()
  await f.ready()
  f.options.reject = true
  await Promise.all(["a", "b"].map(key => f.api.call("smore_list_agents", {}, key)))
  const attempts = f.requests.filter(r => r.json?.method === "tools/call")
  assert.equal(attempts.length, 4)
  assert.equal(f.requests.filter(r => r.body?.includes("grant_type=refresh_token")).length, 1)
  for (const key of ["a", "b"]) {
    const pair = attempts.filter(r => r.headers?.["Idempotency-Key"] === key)
    assert.equal(pair.length, 2)
    assert.deepEqual(pair[0].json, pair[1].json)
    assert.equal(pair[1].headers?.Authorization, "Bearer new-access")
    assert.equal(pair[1].timeout, 30)
  }
  assert.doesNotMatch(JSON.stringify([...f.vault.values()]), /private-refresh/)
  f.options.forbidden = true
  await assert.rejects(() => f.api.call("smore_list_agents", {}), is("signed_out"))
  assert.equal(f.grant.phase, "expired")
  assert.equal(f.vault.size, 0)
  assert.equal(f.requests.filter(r => r.json?.method === "tools/call").length, 6)
})

test("a refused refresh expires locally without replaying the call", async () => {
  const f = fixture()
  await f.ready()
  f.options.reject = true
  f.options.refresh = false
  await assert.rejects(() => f.api.call("smore_list_agents", {}), is("signed_out"))
  assert.equal(f.grant.phase, "expired")
  assert.equal(f.requests.filter(r => r.json?.method === "tools/call").length, 1)
})

function session(post: (request: RpcRequest) => Result): Session {
  return { workspace: space, scopes: spec.scopes, revision: 1, post: async request => post(request) }
}

test("tool discovery follows cursors, checks scopes and capabilities, and caches per grant", async () => {
  const requests: RpcRequest[] = []
  const grant = { ...session(request => {
    requests.push(request)
    if (request.method === "tools/call") return success(request, { content: [{ type: "text", text: '{"answer":3}' }] })
    return success(request, request.params.cursor ? { tools: [
      { name: "live_search", inputSchema: { type: "object", required: ["query"] } },
    ] } : { ...list, nextCursor: "page2" })
  }) }
  const api = Contract(spec, Transport(grant))
  await Promise.all([api.tools(), api.tools()])
  assert.equal(requests.length, 2)
  assert.deepEqual(await api.call("live_search", { query: "sample" }), { answer: 3 })
  assert.deepEqual(requests[2].params, { name: "live_search", arguments: { query: "sample" } })
  await assert.rejects(() => api.call("live_search", {}), is("invalid_response"))
  await assert.rejects(() => api.call("unlisted", {}), is("missing_scope"))
  assert.equal(requests.length, 3)
  grant.revision++
  await api.tools()
  assert.equal(requests.length, 5)
  const missing = Contract({ ...spec, requiredTools: ["absent"] }, Transport(grant))
  await assert.rejects(() => missing.call("live_search", { query: "q" }), is("missing_scope"))
  grant.revision++
  grant.scopes = []
  await assert.rejects(() => api.tools(), is("missing_scope"))
  assert.equal(requests.filter(r => r.method === "tools/call").length, 1)
})

test("RPC envelopes, tool results and HTTP errors produce fixed, plain messages", async () => {
  for (const [status, code] of [[401, "signed_out"], [402, "credits_exhausted"], [403, "account_forbidden"],
    [429, "rate_limited"], [503, "offline"], [0, "offline"]] as const) {
    const api = Contract(spec, Transport(session(() => ({ status }))))
    await assert.rejects(() => api.tools(), is(code))
  }
  assert.equal(refusal({ code: "insufficient_scope" }).code, "missing_scope")
  assert.equal(refusal({ data: { code: "credits_exhausted" } }).code, "credits_exhausted")
  for (const [result, expected] of [
    [{ isError: true, content: [{ type: "text", text: "account_forbidden: sensitive provider details" }] }, "account_forbidden"],
    [{ isError: true, structuredContent: { code: "rate_limited" } }, "rate_limited"],
    [{ isError: true, structuredContent: { code: "credits_required", reason: "key_cap", message: "sensitive" } }, "credits_exhausted"],
    [{ isError: true, content: [{ type: "text", text: "credits_required: sensitive" }] }, "credits_exhausted"],
    [{ isError: true, content: [{ type: "text", text: "charge_pending: sensitive" }] }, "charge_pending"],
    [{ isError: true, content: [{ type: "text", text: "admin_required: sensitive" }] }, "account_forbidden"],
    [{ isError: true, content: [{ type: "text", text: "team_member_not_allowed: sensitive" }] }, "account_forbidden"],
    [{ isError: true, content: [{ type: "text", text: "account_read_budget: sensitive" }] }, "rate_limited"],
    [{ isError: true, content: [{ type: "text", text: "provider_rate_limited: sensitive" }] }, "rate_limited"],
    [{ isError: true, content: [{ type: "text", text: "posting_context_timeout: sensitive" }] }, "offline"],
    [{ isError: true, content: [{ type: "text", text: "credits_unavailable: sensitive" }] }, "offline"],
    [{ isError: true, content: [{ type: "text", text: "lookup_unavailable: sensitive" }] }, "offline"],
    [{ content: [] }, "invalid_response"],
  ] as const) {
    const api = Contract(spec, Transport(session(r => success(r, r.method === "tools/list" ? list : result))))
    await assert.rejects(() => api.call("smore_list_agents", {}), (e: Error) => is(expected)(e) && !e.message.includes("sensitive"))
  }
  const bad = Contract(spec, Transport(session(() => ({ status: 200, json: { jsonrpc: "2.0", id: 99, result: list } }))))
  await assert.rejects(() => bad.tools(), is("invalid_response"))
  const rpc = Contract(spec, Transport(session(r => ({ status: 200, json: {
    id: r.id, jsonrpc: "2.0", error: { code: -32000, data: { code: "insufficient_scope" } },
  } }))))
  await assert.rejects(() => rpc.tools(), is("missing_scope"))
})

test("receipt polling is bounded, stops on a final answer and observes session changes", async () => {
  let reads = 0
  const waits: number[] = []
  const answer = await pollReceipt(async () => ({ state: ++reads === 3 ? "sent" : "submitted" }),
    async n => waits.push(n), () => true)
  assert.equal(answer.state, "sent")
  assert.deepEqual(waits, [2, 4])
  let current = true
  await pollReceipt(async () => { reads++; return { state: "checking" } }, async () => { current = false }, () => current)
  assert.equal(reads, 4)
  await pollReceipt(async () => { reads++; return { state: "checking" } }, async () => {}, () => true)
  assert.equal(reads, 8)
})
