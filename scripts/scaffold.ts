import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"
import { check, files, manifest } from "./check-rules.ts"

const here = resolve(import.meta.dir, "..")
const read = (file: string) => readFileSync(file, "utf8")
const parts = ["AGENTS.md", "CLAUDE.md", "README.md", "LICENSE", "install.sh", "package.json",
  "gui/init.ts", "gui/blueprint.ts", "gui/adapter.ts", "gui/plugin.toml", "gui/icons/mic.svg",
  "scripts/check-rules.ts", "scripts/scaffold.ts", "scripts/sync-camp.ts",
  "test/contract.test.ts", "test/core.test.ts", "test/rules.test.ts", "test/scaffold.test.ts"]

function copy(root: string, out: string, name: string) {
  const file = join(out, name)
  mkdirSync(dirname(file), { recursive: true })
  copyFileSync(join(root, name), file)
}

export function syncCore(template: string, target: string) {
  if (manifest(template).id !== "smore-plugin-template") throw new Error("Choose a template checkout")
  check(template)
  check(target)
  const core = join(template, "gui/core")
  for (const name of files(core)) copy(core, join(target, "gui/core"), name)
}

interface Options {
  id: string
  name: string
  role: string
  command: string
  out: string
}

export function scaffold({ id, name, role, command, out }: Options, root = here) {
  if (!/^smore-[a-z][a-z0-9-]{0,57}$/.test(id) || id === "smore-plugin-template" ||
      !/^\/?[a-z][a-z0-9-]{0,63}$/.test(command) || !out ||
      [name, role].some(value => !value?.trim() || value.length > 100 || /[\u0000-\u001f]/.test(value))) {
    throw new Error("Expected --id smore-<name> --name <title> --role <role> --command <slash> --out <new folder>")
  }
  const dest = resolve(out)
  if (existsSync(dest) || !relative(root, dest).startsWith("..")) throw new Error("Choose a new folder outside the template")
  if (manifest(root).id !== "smore-plugin-template") throw new Error("Run scaffold from the template")
  check(root)
  mkdirSync(dirname(dest), { recursive: true })
  const stage = mkdtempSync(join(dirname(dest), ".scaffold-"))
  try {
    for (const file of parts) copy(root, stage, file)
    for (const file of files(join(root, "gui/core"))) copy(root, stage, `gui/core/${file}`)
    const pkg = JSON.parse(read(join(stage, "package.json")))
    pkg.name = id
    pkg.description = `${name}: ${role}`
    pkg.repository = `https://github.com/teslashibe/${id}`
    writeFileSync(join(stage, "package.json"), JSON.stringify(pkg, null, 2) + "\n")
    const toml = join(stage, "gui/plugin.toml")
    writeFileSync(toml, Bun.TOML.stringify({ ...Bun.TOML.parse(read(toml)), id, name, description: role }))
    const slash = "/" + command.replace(/^\//, "")
    const values: Record<string, string> = {
      "smore-plugin-template": id, "S’more Sample": name, "Draft review": role, "/smore-sample": slash,
      "alt+shift+s": `alt+shift+${id[6]}`,
    }
    for (const file of ["gui/blueprint.ts", "gui/adapter.ts"]) {
      const path = join(stage, file)
      const code = read(path).replace(/"([^"\n]+)"/g, (original, key) =>
        Object.hasOwn(values, key) ? JSON.stringify(values[key]) : original)
      writeFileSync(path, code)
    }
    writeFileSync(join(stage, "README.md"), `# ${name}\n\n${role}. Open with \`${slash}\`.\n\n` +
      "Run `bun install --no-save`, then `bun run verify`. Install locally with `sh install.sh`.\n\n" +
      "Customize `gui/blueprint.ts` and `gui/adapter.ts`. Update the shared core with `bun run sync-core -- --from <template>`.\n")
    check(stage)
    manifest(stage)
    renameSync(stage, dest)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2).filter(arg => arg !== "--")
  const { values } = parseArgs({ args, options: {
    id: { type: "string" }, name: { type: "string" }, role: { type: "string" },
    command: { type: "string" }, out: { type: "string" }, from: { type: "string" }, "sync-core": { type: "boolean" },
  } })
  if (values["sync-core"]) {
    if (!values.from) throw new Error("Provide --from <template>")
    syncCore(resolve(values.from), here)
  } else {
    scaffold({ id: values.id ?? "", name: values.name ?? "", role: values.role ?? "",
      command: values.command ?? "", out: values.out ?? "" })
  }
}
