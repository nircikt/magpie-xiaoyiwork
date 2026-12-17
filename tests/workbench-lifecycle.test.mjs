import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"

import { XiaoyiWorkPlugin } from "../index.mjs"

const ctx = {
  client: {
    auth: {},
    app: { async log() {} },
  },
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function waitForPanel(port) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/hello`)
      if (res.ok) return res
    } catch {
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("工作台未在预期时间内启动")
}

test("插件 dispose 关闭工作台，同一端口可被下一实例重新接管", async () => {
  const port = await freePort()
  const first = await XiaoyiWorkPlugin(ctx, { panelPort: port })
  assert.equal(typeof first.dispose, "function")
  await waitForPanel(port)
  await first.dispose()
  await first.dispose()
  await assert.rejects(() => fetch(`http://127.0.0.1:${port}/api/hello`))

  const second = await XiaoyiWorkPlugin(ctx, { panelPort: port })
  const res = await waitForPanel(port)
  assert.equal((await res.json()).plugin, "magpie-xiaoyiwork-unified")
  await second.dispose()
})
