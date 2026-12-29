import { lstatSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { createRequire } from "node:module"
import ts from "typescript"
import Ajv from "ajv"

const require = createRequire(import.meta.url)
const sdk = dirname(require.resolve("@opencode/plugin/gui-experimental/plugin.schema.json"))
const rule = "Do not add or retain code comments."
const banned = /claude|anthropic|openai|firecrawl|scrapecreators|alexandria|pinned\s+session|in\s+chat\b|prose-1\b|ember(?:-reply)?-v1\b/i
const sourceFile = /\.[cm]?[jt]sx?$/
const read = (file: string) => readFileSync(file, "utf8")

export function files(root: string) {
  const paths: string[] = []
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const name = relative(root, path)
      if (entry.name === ".git" || entry.name === "node_modules") {
        if (dir !== root || !lstatSync(join(root, "package.json"), { throwIfNoEntry: false })?.isFile()) {
          throw new Error(`${name}: unexpected dependency or repository`)
        }
        continue
      }
      if (entry.isSymbolicLink() || [".claude", ".cursor", ".codex"].includes(entry.name.toLowerCase())) {
        throw new Error(`${name}: prohibited path`)
      }
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) paths.push(name)
      else throw new Error(`${name}: expected a regular file`)
    }
  }
  if (!lstatSync(root).isDirectory()) throw new Error("Expected a directory")
  walk(root)
  return paths.sort()
}

function literal(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) return node.text
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literal(node.left)
    const right = literal(node.right)
    if (left !== undefined && right !== undefined) return left + right
  }
}

function draftModel(name: string, node: ts.Node) {
  if ((name !== "gui/adapter.ts" && name !== "adapter.ts") || !ts.isStringLiteral(node)) return false
  const field = node.parent
  if (!ts.isPropertyAssignment(field) || field.initializer !== node || !ts.isIdentifier(field.name) || field.name.text !== "model") return false
  const input = field.parent
  const call = input.parent
  if (!ts.isCallExpression(call) || call.arguments[1] !== input || !ts.isPropertyAccessExpression(call.expression) ||
      !ts.isIdentifier(call.expression.expression) || call.expression.expression.text !== "api" || call.expression.name.text !== "call") return false
  const tool = call.arguments[0]
  return ts.isStringLiteral(tool) && ((tool.text === "smore_draft_reddit_post" && node.text === "ember-v1") ||
    (tool.text === "smore_draft_reddit_reply" && node.text === "ember-reply-v1") ||
    (tool.text === "smore_draft_linkedin_message" && node.text === "prose-1"))
}

export function scan(name: string, text: string, ui: boolean) {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, source.languageVariant, text)
  const literals = new Map<number, number>()
  function fail(at: number, problem: string): never {
    const { line, character } = source.getLineAndCharacterOfPosition(at)
    throw new Error(`${name}:${line + 1}:${character + 1}: ${problem}`)
  }
  function visit(node: ts.Node) {
    if (ts.isRegularExpressionLiteral(node) || ts.isTemplateLiteralToken(node) || ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
      literals.set(node.getStart(source), node.end)
    }
    if (ui) {
      const value = literal(node)
      if (value !== undefined && banned.test(value) && !draftModel(name, node)) fail(node.getStart(source), "vendor or agent wording")
      if (ts.isIdentifier(node) && /(?:Manager|Helper|Utils|ServiceImpl)$/.test(node.text)) fail(node.getStart(source), "use a concrete noun")
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  while (scanner.getTextPos() < text.length) {
    const start = scanner.getTextPos()
    const end = literals.get(start)
    if (end !== undefined && end > start) { scanner.setTextPos(end); continue }
    const kind = scanner.scan()
    if (kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia) fail(start, "code comment")
    if (scanner.getTextPos() <= start) fail(start, "unreadable source")
  }
  const diagnostics = (source as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics
  if (diagnostics.length) fail(diagnostics[0].start ?? 0, "invalid syntax")
}

export function check(root: string, guiOnly = false) {
  for (const name of files(root)) {
    const file = join(root, name)
    if (/(^|\/)(AGENTS|CLAUDE)\.md$/i.test(name)) {
      const content = read(file)
      if (content !== rule && content !== rule + "\n") throw new Error(`${name}: invalid instructions`)
    }
    if (sourceFile.test(name)) scan(name, read(file), guiOnly || name.startsWith("gui/"))
    if (name.endsWith(".json")) JSON.parse(read(file))
    if (name.endsWith(".toml")) {
      const manifest = Bun.TOML.parse(read(file))
      if (banned.test(JSON.stringify(manifest))) throw new Error(`${name}: vendor or agent wording`)
    }
    if (name.endsWith(".svg") && /<!--/.test(read(file))) throw new Error(`${name}: XML comment`)
  }
}

export function manifest(root: string) {
  const schema = JSON.parse(read(join(sdk, "plugin.schema.json")))
  const validate = new Ajv({ strict: false, formats: { uri: /^https?:\/\/\S+$/ } }).compile(schema)
  const data = Bun.TOML.parse(read(join(root, "gui/plugin.toml"))) as Record<string, unknown>
  if (!validate(data)) throw new Error(JSON.stringify(validate.errors))
  const pkg = JSON.parse(read(join(root, "package.json")))
  if (pkg.name !== data.id || pkg.version !== data.version || data.entry !== "init.ts" ||
      typeof data.id !== "string" || !/^smore-[a-z0-9][a-z0-9-]*$/.test(data.id)) throw new Error("Plugin identity mismatch")
  return { id: data.id, version: pkg.version as string }
}

export function typecheck(root: string) {
  const gui = join(root, "gui")
  const { config } = ts.readConfigFile(join(sdk, "tsconfig.json"), ts.sys.readFile)
  const { options } = ts.parseJsonConfigFileContent({ compilerOptions: config.compilerOptions, files: ["opencode.d.ts"] }, ts.sys, sdk)
  const names = [join(sdk, "opencode.d.ts"), ...files(gui).filter(path => sourceFile.test(path)).map(path => join(gui, path))]
  const program = ts.createProgram(names, options)
  const diagnostics = [...ts.getPreEmitDiagnostics(program)]
  const development = files(root).filter(name => /^(scripts|test)\/.*\.ts$/.test(name)).map(name => join(root, name))
  const tools = ts.createProgram([names[0], ...development], {
    ...options, allowImportingTsExtensions: true, types: ["bun"], skipLibCheck: true,
  })
  diagnostics.push(...ts.getPreEmitDiagnostics(tools))
  if (diagnostics.length) throw new Error(ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: x => x, getCurrentDirectory: () => root, getNewLine: () => "\n",
  }))
}

if (import.meta.main) {
  const [, , mode = "rules", dir = "."] = process.argv
  const root = resolve(dir)
  if (mode === "manifest") manifest(root)
  else if (mode === "typecheck") typecheck(root)
  else if (mode === "rules" || mode === "gui") check(root, mode === "gui")
  else throw new Error("Expected rules, gui, typecheck or manifest")
}
