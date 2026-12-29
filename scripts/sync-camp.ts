import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { check, files, manifest } from "./check-rules.ts"

function notices(text: string, id: string, version: string, license: string, commit: string) {
  const title = `## ${id}`
  const link = `https://github.com/teslashibe/${id}/tree/${commit}`
  const entry = `${title}\n\n[${id} v${version}](${link})\n\n${license.trim()}\n`
  const sections = text.split(/^---\n\n/m)
  const index = sections.findIndex(section => section.startsWith(title + "\n"))
  if (index < 0) return `${text.trimEnd()}\n\n---\n\n${entry}`
  sections[index] = entry + (index < sections.length - 1 ? "\n" : "")
  return sections.join("---\n\n")
}

export function syncCamp(root: string, camp: string) {
  check(root)
  const { id, version } = manifest(root)
  const source = join(root, "gui")
  const desktop = join(realpathSync(camp), "packages/desktop")
  const plugins = join(desktop, "plugins")
  const target = join(plugins, id)
  const notice = join(desktop, "THIRD_PARTY_NOTICES.md")
  const noticeInfo = lstatSync(notice)
  if (realpathSync(plugins) !== plugins || !noticeInfo.isFile() || noticeInfo.nlink !== 1) throw new Error("Invalid Camp checkout")
  const names = files(source)
  if (!names.includes("core/runtime.ts") || !names.includes("init.ts")) throw new Error("Expected a sidebar plugin")
  if (lstatSync(target, { throwIfNoEntry: false })) {
    const previous = files(target)
    if (previous.some(name => !names.includes(name) || lstatSync(join(target, name)).nlink !== 1) ||
        !previous.includes("core/runtime.ts") || !existsSync(join(target, "plugin.toml")) ||
        (Bun.TOML.parse(readFileSync(join(target, "plugin.toml"), "utf8")) as { id: string }).id !== id) {
      throw new Error("Review existing plugin files before syncing")
    }
  }
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim()
  if (realpathSync(git("rev-parse", "--show-toplevel")) !== realpathSync(root) ||
      git("ls-tree", "-r", "--name-only", "-z", "HEAD", "--", "gui", "package.json", "LICENSE").split("\0").sort().join("\0") !==
        ["", "LICENSE", "package.json", ...names.map(name => `gui/${name}`)].sort().join("\0") ||
      git("status", "--porcelain", "--untracked-files=all", "--", "gui", "package.json", "LICENSE")) {
    throw new Error("Commit the plugin before syncing")
  }
  const updated = notices(readFileSync(notice, "utf8"), id, version,
    readFileSync(join(root, "LICENSE"), "utf8"), git("rev-parse", "HEAD"))
  for (const name of names) {
    const dest = join(target, name)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(source, name), dest)
  }
  check(target, true)
  if (JSON.stringify(files(target)) !== JSON.stringify(names) ||
      names.some(name => !readFileSync(join(source, name)).equals(readFileSync(join(target, name))))) {
    throw new Error("Plugin files differ")
  }
  writeFileSync(notice, updated)
  return target
}

if (import.meta.main) {
  const args = process.argv.slice(2).filter(arg => arg !== "--")
  if (args.length !== 1) throw new Error("Expected the Camp checkout path")
  syncCamp(resolve(import.meta.dir, ".."), resolve(args[0]))
}
