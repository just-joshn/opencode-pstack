import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"

const npm = process.platform === "win32" ? "npm.cmd" : "npm"
const adapterName = "pstack-opencode-adaptor"

test("OpenCode loads the packed skills and limits the reviewer's tools", { timeout: 90_000 }, async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "pstack-test-")))
  const project = join(scratch, "project")
  const home = join(scratch, "home")
  const password = randomUUID()
  const reviewPrompt = "Review the fixture for redundant comments."

  let server
  let modelServer
  t.after(async () => {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit")
      server.kill()
      await exited
    }
    if (modelServer?.listening) await new Promise((resolve) => modelServer.close(resolve))
    await rm(scratch, { recursive: true, force: true })
  })

  const [tarball] = JSON.parse(execFileSync(npm, ["pack", "--json", "--pack-destination", scratch], { encoding: "utf8" }))
  assert.equal(tarball.name, adapterName)
  execFileSync(npm, [
    "install", "--prefix", scratch, "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund",
    join(scratch, tarball.filename),
  ], { stdio: "pipe" })
  const plugin = join(scratch, "node_modules", tarball.name)
  await Promise.all([mkdir(project), mkdir(home)])
  const userSkills = join(project, ".opencode", "skills")
  await mkdir(userSkills, { recursive: true })
  await writeFile(join(userSkills, "bro.md"), "---\nname: bro\ndescription: Project skill\n---\n\nProject instructions.")
  const requests = []
  modelServer = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
    response.writeHead(200, { "content-type": "text/event-stream" })
    const chunk = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "mock-model" }
    response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "Reviewed." }, finish_reason: null }] })}\n\n`)
    response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`)
    response.end("data: [DONE]\n\n")
  })
  modelServer.listen(0, "127.0.0.1")
  await once(modelServer, "listening")
  await writeFile(join(project, "opencode.jsonc"), JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    plugins: ["-opencode.provider.*", plugin],
    commands: { "poteto-help": { template: "Keep my project's command", description: "Project command" } },
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
    providers: {
      mock: {
        package: "@opencode/ai/providers/openai-compatible",
        activation: "enabled",
        settings: { baseURL: `http://127.0.0.1:${modelServer.address().port}/v1`, apiKey: "fixture" },
        models: { "mock-model": { capabilities: { tools: true } } },
      },
    },
    model: "mock/mock-model",
  }))

  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    OPENCODE_PASSWORD: password,
    OPENCODE_DISABLE_FREE_MODELS: "1",
  }
  server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], { cwd: project, env })
  const base = await new Promise((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    server.stdout.on("data", (chunk) => {
      stdout += chunk
      const url = stdout.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
      if (url) resolve(url)
    })
    server.stderr.on("data", (chunk) => { stderr += chunk })
    server.once("error", reject)
    server.once("exit", (code) => reject(new Error(`OpenCode exited with ${code}: ${stderr}`)))
    t.signal.addEventListener("abort", () => reject(t.signal.reason), { once: true })
  })

  const location = new URLSearchParams({ "location[directory]": project })
  async function api(path, { method = "GET", body, expected = 200 } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    const text = await response.text()
    assert.equal(response.status, expected, `${method} ${path}: ${text}`)
    return text ? JSON.parse(text) : undefined
  }

  let commands
  let registeredPlugin
  for (let attempt = 0; attempt < 100; attempt++) {
    const [commandList, pluginList] = await Promise.all([
      api(`/api/command?${location}`),
      api(`/api/plugin?${location}`),
    ])
    commands = commandList.data
    registeredPlugin = pluginList.data.find(({ id }) => id === adapterName)
    if (registeredPlugin && commands.some(({ name }) => name === "pstack:poteto-mode")) break
    await delay(100)
  }
  assert.ok(registeredPlugin, `missing plugin: ${adapterName}`)
  const skillIDs = (await readdir(join(plugin, "skills"), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map(({ name }) => name).sort()
  assert.ok(skillIDs.includes("poteto-mode"))
  for (const id of skillIDs) {
    assert.ok(commands.some(({ name }) => name === `pstack:${id}`), `missing command: pstack:${id}`)
  }
  assert.ok(commands.some(({ name }) => name === "poteto-mode"))
  assert.equal(commands.find(({ name }) => name === "poteto-help").description, "Project command")

  const { data: skills } = await api(`/api/skill?${location}`)
  const packagedSkills = skills.filter(({ path }) => path.startsWith(plugin))
  assert.deepEqual(packagedSkills.map(({ id }) => id).sort(), skillIDs.filter((id) => id !== "bro"))
  assert.equal(skills.find(({ id }) => id === "bro").content.trim(), "Project instructions.")
  const mode = packagedSkills.find(({ id }) => id === "poteto-mode")
  assert.equal(mode.autoinvoke, false)
  assert.match(mode.content, /docs\/harness\/opencode\.md/)
  await access(join(plugin, "docs", "guide", "README.md"))
  await access(join(plugin, "skills", "poteto-mode", "worker.md"))
  assert.match(await readFile(join(plugin, "LICENSES", "cursor-team-kit.txt"), "utf8"), /Copyright .* Cursor/)

  const { data: agents } = await api(`/api/agent?${location}`)
  const worker = agents.find(({ id }) => id === "pstack/poteto-agent")
  assert.equal(worker.mode, "subagent")
  assert.equal(worker.model, undefined)
  assert.ok(worker.system.includes(join(plugin, "skills", "poteto-mode", "worker.md")))
  const reviewer = agents.find(({ id }) => id === "pstack/comment-sicko")
  assert.equal(reviewer.mode, "subagent")
  const restricted = reviewer.permissions.findIndex(({ action, effect }) => action === "*" && effect === "deny")
  assert.ok(restricted >= 0)
  assert.deepEqual(reviewer.permissions.slice(restricted, restricted + 4), [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
  ])

  const { data: session } = await api("/api/session", {
    method: "POST",
    body: { title: "Adapter smoke test", location: { directory: project } },
  })
  const text = "Keep these exact arguments"
  await api(`/api/session/${session.id}/command`, {
    method: "POST",
    expected: 204,
    body: {
      name: "pstack:poteto-mode",
      text,
      files: [{ uri: "data:text/plain;base64,c3VwcG9ydGluZyB0ZXh0", name: "notes.txt" }],
    },
  })
  const records = [
    ...(await api(`/api/session/${session.id}/context`)).data,
    ...(await api(`/api/session/${session.id}/inbox`)).data,
  ]
  const submitted = JSON.stringify(records)
  assert.ok(submitted.includes(text), "command arguments reached the session")
  assert.ok(submitted.includes("notes.txt"), "command file attachment reached the session")
  assert.ok(submitted.includes('"id":"poteto-mode"'), "command activated the explicit skill")

  const { data: review } = await api("/api/session", {
    method: "POST",
    body: { parentID: session.id, agent: reviewer.id, model: { providerID: "mock", id: "mock-model" } },
  })
  await api(`/api/session/${review.id}/prompt`, { method: "POST", body: { text: reviewPrompt } })

  let reviewRequest
  for (let attempt = 0; attempt < 100; attempt++) {
    reviewRequest = requests.find((request) => request.tools?.length && JSON.stringify(request.messages).includes(reviewPrompt))
    if (reviewRequest) break
    await delay(100)
  }
  assert.ok(reviewRequest, "the reviewer reached the mock model")
  assert.deepEqual(reviewRequest.tools.map(({ function: tool }) => tool.name).sort(), ["glob", "grep", "read"])
})
