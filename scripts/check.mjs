import { readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const failures = []
const checks = []
const ok = (condition, label) => (condition ? checks.push(label) : failures.push(label))

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const entry = JSON.parse(readFileSync(join(root, "registry-entry.json"), "utf8"))
const readme = readFileSync(join(root, "README.md"), "utf8")
const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8")

ok(/^\d+\.\d+\.\d+$/.test(pkg.version), "package.json version 是 x.y.z")
ok(changelog.includes(pkg.version), "CHANGELOG 记录了当前版本")
ok(pkg.magpie?.name === "小艺Work", "provider 显示名是 小艺Work")
ok(entry.package === pkg.name, "registry-entry.package 与 package.json name 一致")
ok(entry.source === "github:nircikt/magpie-xiaoyiwork", "registry-entry.source 指向发布仓库")
ok(existsSync(join(root, "LICENSE")), "存在 LICENSE")
ok(existsSync(join(root, "NOTICE.md")), "存在 NOTICE.md")
ok(readme.length > 800, "README 有实际内容")
ok(!/fork|分支版本|与其他插件|对比|区别|相比/i.test(readme), "README 只描述本插件功能，不写 fork/对比")
ok(/magpie plugin add github:nircikt\/magpie-xiaoyiwork/.test(readme), "README 给出安装命令")
for (const forbidden of ["PLACEHOLDER", "TODO:", "{{SECRET"]) {
  ok(!readme.includes(forbidden), `README 不含 ${forbidden}`)
}

for (const file of pkg.files) {
  ok(existsSync(join(root, file)), `files 列出的 ${file} 存在`)
}

const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name === ".git" || name === "generated-images") return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })

const scanned = walk(root).filter(
  (p) =>
    /\.(mjs|js|json|md|html|css)$/.test(p) &&
    // 测试夹具与检查脚本自身含合成的示例值，不参与敏感信息扫描
    !p.includes(`${join(root, "tests")}`) &&
    p !== join(root, "scripts", "check.mjs"),
)
const secretPatterns = [
  [/eyJhbGciOi/, "疑似 JWT"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/, "疑似 GitHub token"],
  [/sk-[A-Za-z0-9]{20,}/, "疑似 API key"],
  [/businessCredential"\s*:\s*"[A-Za-z0-9_-]{60,}/, "疑似真实凭据"],
  [/\b1[3-9]\d{9}\b/, "疑似手机号"],
]
for (const file of scanned) {
  const text = readFileSync(file, "utf8")
  for (const [pattern, why] of secretPatterns) {
    ok(!pattern.test(text), `${relative(root, file)} 不含${why}`)
  }
}

const hooks = readFileSync(join(root, "index.mjs"), "utf8")
for (const name of ["config", "auth", "provider"]) {
  ok(new RegExp(`\\b${name}:`).test(hooks), `index.mjs 暴露 ${name} 钩子`)
}
ok(!/\btool\s*:/.test(hooks), "index.mjs 不声明 tool 钩子")
ok(!/createWorkspaceTools|workspace-tools/.test(hooks), "index.mjs 不引用工作区文件工具")
ok(!pkg.magpie?.options?.workspaceDir, "package.json 不再暴露 workspaceDir 选项")
ok(!entry.description.includes("文件工具"), "registry-entry 不再宣传文件工具")
ok(!/工作区文件工具|workspaceDir/.test(readme), "README 不再宣传文件工具")
ok(/checkin\(\)/.test(hooks), "index.mjs 声明每日签到钩子")
ok(!/console\.log\(/.test(readFileSync(join(root, "src/manager.mjs"), "utf8")), "manager 不往 stdout 打日志")

console.log(`通过 ${checks.length} 项，失败 ${failures.length} 项`)
for (const item of failures) console.log(`  ✗ ${item}`)
if (failures.length) process.exit(1)
