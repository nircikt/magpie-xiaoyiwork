import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { createWorkspaceTools } from "../src/workspace-tools.mjs"

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "xiaoyiwork-files-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, tools: createWorkspaceTools(root) }
}

test("workspace tools list and read text files under the configured root", async (t) => {
  const { root, tools } = await fixture(t)
  await mkdir(path.join(root, "src"))
  await writeFile(path.join(root, "src", "app.mjs"), "export const answer = 42\n")

  const listing = JSON.parse(await tools.xiaoyiwork_list_files.execute({ path: "src" }))
  assert.deepEqual(listing.entries, [{ name: "app.mjs", type: "file" }])
  const file = JSON.parse(await tools.xiaoyiwork_read_file.execute({ path: "src/app.mjs" }))
  assert.equal(file.content, "export const answer = 42\n")
})

test("create refuses overwrite and edit requires a unique match", async (t) => {
  const { root, tools } = await fixture(t)
  const file = path.join(root, "notes.txt")
  await writeFile(file, "alpha\nbeta\n")

  const overwrite = JSON.parse(await tools.xiaoyiwork_create_file.execute({ path: "notes.txt", content: "replace" }))
  assert.match(overwrite.error, /已存在/)

  const edited = JSON.parse(await tools.xiaoyiwork_edit_file.execute({ path: "notes.txt", oldText: "beta", newText: "gamma" }))
  assert.equal(edited.ok, true)
  assert.equal(await readFile(file, "utf8"), "alpha\ngamma\n")

  await writeFile(file, "same same")
  const ambiguous = JSON.parse(await tools.xiaoyiwork_edit_file.execute({ path: "notes.txt", oldText: "same", newText: "other" }))
  assert.match(ambiguous.error, /匹配多处/)
  assert.equal(await readFile(file, "utf8"), "same same")
})

test("reject absolute paths and traversal outside the workspace", async (t) => {
  const { root, tools } = await fixture(t)
  const outside = path.join(path.dirname(root), "outside.txt")
  await writeFile(outside, "untouched")
  t.after(() => rm(outside, { force: true }))

  const traversal = JSON.parse(await tools.xiaoyiwork_read_file.execute({ path: "../outside.txt" }))
  const absolute = JSON.parse(await tools.xiaoyiwork_read_file.execute({ path: outside }))
  assert.match(traversal.error, /相对路径|之外/)
  assert.match(absolute.error, /相对路径/)
  assert.equal(await readFile(outside, "utf8"), "untouched")
})

test("new files must use an existing parent directory", async (t) => {
  const { tools } = await fixture(t)
  const result = JSON.parse(await tools.xiaoyiwork_create_file.execute({ path: "missing/new.txt", content: "x" }))
  assert.ok(result.error)
})
