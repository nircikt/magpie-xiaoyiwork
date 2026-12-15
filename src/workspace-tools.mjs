import { lstat, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises"
import path from "node:path"

const MAX_READ_BYTES = 256 * 1024
const MAX_EDIT_BYTES = 1024 * 1024
const MAX_LIST_ENTRIES = 200

function json(value) {
  return JSON.stringify(value, null, 2)
}

function resolveRelative(root, input) {
  const relative = String(input ?? "").trim()
  if (!relative || path.isAbsolute(relative) || path.win32.isAbsolute(relative) || relative.includes("\0")) {
    throw new Error("path 必须是工作区内的相对路径")
  }
  const target = path.resolve(root, relative)
  const rel = path.relative(root, target)
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error("不允许访问工作区根目录本身或根目录之外的路径")
  }
  return target
}

async function assertContained(root, target, { allowMissing = false } = {}) {
  const rel = path.relative(root, target)
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error("路径不在配置的工作区内")
  }
  try {
    const actual = await realpath(target)
    const actualRel = path.relative(root, actual)
    if (!actualRel || actualRel === ".." || actualRel.startsWith(`..${path.sep}`) || path.isAbsolute(actualRel)) {
      throw new Error("符号链接目标不在配置的工作区内")
    }
    return actual
  } catch (error) {
    if (!allowMissing || error?.code !== "ENOENT") throw error
    const parent = await realpath(path.dirname(target))
    const parentRel = path.relative(root, parent)
    if (parentRel === ".." || parentRel.startsWith(`..${path.sep}`) || path.isAbsolute(parentRel)) {
      throw new Error("父目录不在配置的工作区内")
    }
    return target
  }
}

async function workspaceRoot(configured) {
  const requested = String(configured ?? "").trim() || process.cwd()
  const root = await realpath(path.resolve(requested))
  const info = await stat(root)
  if (!info.isDirectory()) throw new Error("workspaceDir 必须指向一个目录")
  return root
}

function tool(description, properties, required, execute) {
  return {
    description,
    args: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
    execute,
  }
}

export function createWorkspaceTools(configuredRoot) {
  let rootPromise
  const root = () => (rootPromise ??= workspaceRoot(configuredRoot))
  const pathArg = {
    type: "string",
    minLength: 1,
    description: "工作区根目录下的相对路径；不接受绝对路径或越界路径。",
  }

  return {
    xiaoyiwork_list_files: tool(
      "列出配置工作区中的一层目录项。仅访问 workspaceDir（默认 Magpie 启动目录）以内的文件。",
      { path: { ...pathArg, description: "要列出的相对目录；留空表示工作区根目录。" } },
      [],
      async ({ path: relative = "" } = {}) => {
        try {
          const base = await root()
          const target = relative ? resolveRelative(base, relative) : base
          const safe = relative ? await assertContained(base, target) : base
          const entries = await readdir(safe, { withFileTypes: true })
          return json({
            root: base,
            path: relative || ".",
            entries: entries.slice(0, MAX_LIST_ENTRIES).filter((entry) => !entry.isSymbolicLink()).map((entry) => ({
              name: entry.name,
              type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
            })),
            truncated: entries.length > MAX_LIST_ENTRIES,
          })
        } catch (error) {
          return json({ error: String(error?.message ?? error) })
        }
      },
    ),
    xiaoyiwork_read_file: tool(
      `读取工作区内的 UTF-8 文本文件，单次最多 ${MAX_READ_BYTES} 字节；不会跟随指向工作区外的符号链接。`,
      { path: pathArg },
      ["path"],
      async ({ path: relative } = {}) => {
        try {
          const base = await root()
          const target = await assertContained(base, resolveRelative(base, relative))
          const info = await lstat(target)
          if (!info.isFile() || info.size > MAX_READ_BYTES) throw new Error(`仅支持不超过 ${MAX_READ_BYTES} 字节的普通文本文件`)
          return json({ path: relative, content: await readFile(target, "utf8") })
        } catch (error) {
          return json({ error: String(error?.message ?? error) })
        }
      },
    ),
    xiaoyiwork_create_file: tool(
      "在工作区内新建 UTF-8 文本文件；如果目标已存在则拒绝覆盖。",
      {
        path: pathArg,
        content: { type: "string", description: "要写入的完整文本内容。" },
      },
      ["path", "content"],
      async ({ path: relative, content } = {}) => {
        try {
          const base = await root()
          const target = resolveRelative(base, relative)
          const safe = await assertContained(base, target, { allowMissing: true })
          if (Buffer.byteLength(String(content ?? ""), "utf8") > MAX_EDIT_BYTES) throw new Error(`文件不能超过 ${MAX_EDIT_BYTES} 字节`)
          const handle = await open(safe, "wx")
          try {
            await handle.writeFile(String(content ?? ""), "utf8")
          } finally {
            await handle.close()
          }
          return json({ ok: true, path: relative, bytes: Buffer.byteLength(String(content ?? ""), "utf8") })
        } catch (error) {
          return json({ error: error?.code === "EEXIST" ? "文件已存在；请用 xiaoyiwork_edit_file 修改现有文件" : String(error?.message ?? error) })
        }
      },
    ),
    xiaoyiwork_edit_file: tool(
      "将工作区内文本文件中唯一匹配的 oldText 替换为 newText；内容不唯一或找不到时拒绝修改。",
      {
        path: pathArg,
        oldText: { type: "string", minLength: 1, description: "文件中必须唯一出现的原文。" },
        newText: { type: "string", description: "替换后的文本。" },
      },
      ["path", "oldText", "newText"],
      async ({ path: relative, oldText, newText } = {}) => {
        try {
          const base = await root()
          const target = await assertContained(base, resolveRelative(base, relative))
          const info = await lstat(target)
          if (!info.isFile() || info.size > MAX_EDIT_BYTES) throw new Error(`仅支持不超过 ${MAX_EDIT_BYTES} 字节的普通文本文件`)
          const original = await readFile(target, "utf8")
          const first = original.indexOf(oldText)
          if (first < 0) throw new Error("oldText 未在文件中找到，文件未修改")
          if (original.indexOf(oldText, first + oldText.length) >= 0) throw new Error("oldText 匹配多处，文件未修改；请提供更精确的原文")
          const updated = original.slice(0, first) + newText + original.slice(first + oldText.length)
          const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
          await writeFile(temporary, updated, { encoding: "utf8", flag: "wx", mode: info.mode })
          try {
            await rename(temporary, target)
          } catch (error) {
            await unlink(temporary).catch(() => {})
            throw error
          }
          return json({ ok: true, path: relative, bytes: Buffer.byteLength(updated, "utf8") })
        } catch (error) {
          return json({ error: String(error?.message ?? error) })
        }
      },
    ),
  }
}
