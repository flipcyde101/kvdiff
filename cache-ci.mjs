// A synthetic agent and provider, with the real kvdiff CLI between them. Node 24+.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const host = "127.0.0.1";
const tools = ["read_file", "write_file"].map(name => ({
  type: "function", function: {
    name, description: "Synthetic operation " + name,
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
}));

async function agent() {
  assert.ok(process.env.KVDIFF_SESSION_ID, "Run the example without --agent");
  const url = new URL(process.env.OPENAI_BASE_URL);
  assert.equal(url.origin, `http://${host}:${url.port}`);
  const messages = [{ role: "system", content: "Stable project context. ".repeat(900) }];
  for (const turn of [1, 2, 3]) {
    messages.push({ role: "user", content: `Question ${turn}` });
    const response = await fetch(`${url}/chat/completions`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o", tools: turn === 3 ? tools.toReversed() : tools, messages,
      }),
    });
    assert.equal(response.status, 200);
    messages.push((await response.json()).choices[0].message);
  }
}

async function run(cli, dir, ...args) {
  const env = { KVDIFF_HOME: dir };
  for (const key of ["PATH", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn(process.execPath, [cli, ...args], {
    env, windowsHide: true, timeout: 20000, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => { stdout += data; });
  child.stderr.on("data", data => { stderr += data; });
  const [code] = await once(child, "close");
  assert.ok(code === 0 || code === 2, `kvdiff exit ${code}. ${stderr}`);
  return { code, stdout };
}

async function check(cli, dir, heal) {
  // Simulate a hit only when the provider receives the same tool list as last turn.
  const orders = [];
  const provider = createServer(async (req, res) => {
    let body = "";
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/chat/completions");
      for await (const chunk of req) {
        assert.ok(body.length + chunk.length <= 100_000);
        body += chunk;
      }
      const received = JSON.parse(body).tools;
      // A stable list must also preserve each tool's description and schema.
      assert.deepEqual(received, orders.length === 2 && !heal ? tools.toReversed() : tools);
      orders.push(received.map(tool => tool.function.name).join(","));
    } catch {
      res.writeHead(400).end();
      return;
    }
    const cached = orders.at(-1) === orders.at(-2) ? 4096 : 0;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: `synthetic-${orders.length}`, object: "chat.completion", model: "gpt-4o",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4200, completion_tokens: 1, total_tokens: 4201,
        prompt_tokens_details: { cached_tokens: cached } },
    }));
  });
  provider.listen(0, host);
  await once(provider, "listening");
  try {
    const db = join(dir, heal ? "sorted.db" : "original.db");
    const trial = await run(cli, dir, "--db", db, "--port", "0", "--no-store-body",
      "--fail-on-break", "--upstream-openai", `http://${host}:${provider.address().port}`,
      ...(heal ? ["--heal"] : []), "--", process.execPath, import.meta.filename, "--agent");
    const report = await run(cli, dir, "report", "--db", db, "--json");
    assert.equal(report.code, 0);
    const { turns, breaksByKind } = JSON.parse(report.stdout);
    assert.equal(turns.length, 3);
    assert.deepEqual(turns.map(t => t.usage.cacheReadTokens), [0, 4096, heal ? 4096 : 0]);
    assert.deepEqual(orders, ["read_file,write_file", "read_file,write_file",
      heal ? "read_file,write_file" : "write_file,read_file"]);
    const diagnosis = turns[2].diagnosis;
    assert.equal(diagnosis.kind, heal ? "NONE" : "TOOL_REORDER");
    if (!heal) {
      assert.equal(diagnosis.jsonPath, "$.tools[0].function.name");
      assert.equal(diagnosis.byteOffset, 66);
    }
    assert.deepEqual(Object.keys(breaksByKind), heal ? [] : ["TOOL_REORDER"]);
    assert.equal(trial.code, heal ? 0 : 2);
    const where = heal ? "" : ` at ${diagnosis.jsonPath}, byte ${diagnosis.byteOffset}`;
    console.log(`${heal ? "--heal" : "Original"}   ${diagnosis.kind}${where}   gate exit ${trial.code}`);
  } finally {
    provider.close();
    provider.closeAllConnections();
  }
}

if (process.argv[2] === "--agent") {
  await agent();
} else {
  const cli = resolve(process.argv[2] ?? join(import.meta.dirname, "../dist/cli.js"));
  assert.ok(existsSync(cli), "Build kvdiff first or supply a path to its dist/cli.js");
  const root = resolve(tmpdir());
  const dir = mkdtempSync(join(root, "kvdiff-ci-"));
  try {
    console.log("Simulated cache counters. No API keys or model calls.");
    await check(cli, dir, false);
    await check(cli, dir, true);
  } finally {
    assert.equal(dirname(dir), root);
    rmSync(dir, { recursive: true, force: true });
  }
}
