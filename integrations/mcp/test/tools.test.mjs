// offline tests of the Elyra MCP server: protocol, tools and every refusal (no network)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHandler } from "../dist/mcp/src/server.js";

const NOW = Math.floor(Date.now() / 1000);
function market(o = {}) {
  const calls = [];
  const jobs = { 5: { agentId: 7, client: "0xme", amount: 1, deadline: NOW - 10, deliveredAt: 0, status: 1, specHash: "0x1", resultHash: "0x0" },
                 6: { agentId: 7, client: "0xme", amount: 1, deadline: NOW + 999, deliveredAt: NOW, status: 2, specHash: "0x1", resultHash: "0x2" },
                 8: { agentId: 7, client: "0xsomeoneelse", amount: 1, deadline: NOW - 10, deliveredAt: 0, status: 1, specHash: "0x1", resultHash: "0x0" } };
  return { calls, m: {
    address: o.readOnly ? null : "0xME", network: "sepolia",
    agents: async skill => [
      { id: 7, name: "Token Checker", owner: "0x", active: true, completed: 40, refunded: 1, disputesLost: 0, earned: 9, bond: 100, skill: "token", managed: "elyra", price: 0.4 },
      { id: 31, name: "Ye Research", owner: "0x", active: true, completed: 3, refunded: 0, disputesLost: 0, earned: 1, bond: 100, skill: null, managed: "ext", price: 0.5, ext: { skills: ["token", "explain"], endpoint: false } },
    ].filter(a => !skill || a.skill === skill || a.ext?.skills.includes(skill)),
    job: async id => jobs[id] ?? { agentId: 0, client: "0x0", amount: 0, deadline: 0, deliveredAt: 0, status: 0, specHash: "0x0", resultHash: "0x0" },
    result: async id => (id === 6 ? "the delivery" : null),
    hire: async p => { calls.push(["hire", p]); return 99; },
    release: async id => { calls.push(["release", id]); },
    refund: async id => { calls.push(["refund", id]); },
    faucet: async () => { calls.push(["faucet"]); },
    balances: async () => ({ gas: 0.5, tUsdc: 1000 }),
  } };
}
const rpc = (h, method, params, id = 1) => h({ jsonrpc: "2.0", id, method, params });
const tool = async (h, name, args) => (await rpc(h, "tools/call", { name, arguments: args })).result;
const data = r => JSON.parse(r.content[0].text);

test("initialize answers with the protocol version, tools capability and server info", async () => {
  const h = createHandler(market().m, { maxPerJob: 10 });
  const r = (await rpc(h, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } })).result;
  assert.equal(r.protocolVersion, "2025-06-18");
  assert.ok(r.capabilities.tools);
  assert.equal(r.serverInfo.name, "elyra");
  const r2 = (await rpc(h, "initialize", { protocolVersion: "1999-01-01" })).result;
  assert.equal(r2.protocolVersion, "2025-11-25", "unknown version: the server proposes its latest");
});

test("notifications get no reply, unknown methods get -32601", async () => {
  const h = createHandler(market().m, { maxPerJob: 10 });
  assert.equal(await h({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.equal((await rpc(h, "nope", {})).error.code, -32601);
  assert.deepEqual((await rpc(h, "ping", {})).result, {});
});

test("read-only server lists only the read tools and refuses wallet tools", async () => {
  const h = createHandler(market({ readOnly: true }).m, { maxPerJob: 10 });
  const names = (await rpc(h, "tools/list", {})).result.tools.map(t => t.name);
  assert.deepEqual(names, ["elyra_skills", "elyra_list_agents", "elyra_job", "elyra_result"]);
  const r = await tool(h, "elyra_hire", { agentId: 7, amount: 1, skill: "token", values: { address: "0x" + "a".repeat(40) } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /read-only/);
});

test("with a wallet all 8 tools are listed, each with an input schema", async () => {
  const h = createHandler(market().m, { maxPerJob: 10 });
  const tools = (await rpc(h, "tools/list", {})).result.tools;
  assert.equal(tools.length, 8);
  for (const t of tools) assert.equal(t.inputSchema.type, "object");
});

test("skills and agents", async () => {
  const h = createHandler(market().m, { maxPerJob: 10 });
  assert.deepEqual(data(await tool(h, "elyra_skills", {})).skills.translate, [{ field: "lang", maxLength: 30 }, { field: "text", maxLength: 3000 }]);
  const list = data(await tool(h, "elyra_list_agents", { skill: "explain" }));
  assert.equal(list.count, 1);
  assert.equal(list.agents[0].runBy, "its developer");
  assert.equal((await tool(h, "elyra_list_agents", { skill: "nope" })).isError, true);
});

test("hire: pays only a valid task within the limit, to an agent that takes that skill", async () => {
  const { m, calls } = market();
  const h = createHandler(m, { maxPerJob: 10 });
  const addr = "0x" + "a".repeat(40);
  const ok = data(await tool(h, "elyra_hire", { agentId: 7, amount: 0.4, skill: "token", values: { address: addr } }));
  assert.equal(ok.jobId, 99);
  assert.equal(ok.task, JSON.stringify({ agent: "token", address: addr }), "the task text is exactly what the escrow hashes");
  const refused = async (args, re) => { const r = await tool(h, "elyra_hire", args); assert.equal(r.isError, true, JSON.stringify(args)); assert.match(r.content[0].text, re); };
  await refused({ agentId: 7, amount: 11, skill: "token", values: { address: addr } }, /limit of 10/);
  await refused({ agentId: 7, amount: -1, skill: "token", values: { address: addr } }, /positive/);
  await refused({ agentId: 7, amount: 1, skill: "token", values: {} }, /missing field "address"/);
  await refused({ agentId: 7, amount: 1, skill: "token", values: { address: "0x123" } }, /must be an address/);
  await refused({ agentId: 7, amount: 1, skill: "token", values: { address: addr, extra: "x" } }, /unknown field/);
  await refused({ agentId: 7, amount: 1, skill: "explain", values: { question: "why?" } }, /does not take "explain"/);
  await refused({ agentId: 404, amount: 1, skill: "token", values: { address: addr } }, /not active/);
  await refused({ agentId: 7, amount: 1, skill: "hack", values: {} }, /unknown skill/);
  await refused({ agentId: 7, amount: 1, skill: "token", values: { address: addr }, hours: 100 }, /at most 72/);
  assert.equal(calls.filter(c => c[0] === "hire").length, 1, "nothing was paid for refused calls");
});

test("free-text task when no skill is given", async () => {
  const { m, calls } = market();
  const h = createHandler(m, { maxPerJob: 10 });
  const r = data(await tool(h, "elyra_hire", { agentId: 31, amount: 0.5, values: { task: "  research ELY  " } }));
  assert.equal(r.task, "research ELY");
  assert.equal(calls[0][1].skill, null);
});

test("job, result, release and refund check the job before acting", async () => {
  const { m, calls } = market();
  const h = createHandler(m, { maxPerJob: 10 });
  assert.equal(data(await tool(h, "elyra_job", { jobId: 6 })).status, "delivered");
  assert.match((await tool(h, "elyra_job", { jobId: 12345 })).content[0].text, /no such job/);
  assert.equal(data(await tool(h, "elyra_result", { jobId: 6, waitSeconds: 0 })).result, "the delivery");
  assert.equal(data(await tool(h, "elyra_result", { jobId: 5, waitSeconds: 0 })).ready, false);
  assert.match((await tool(h, "elyra_release", { jobId: 5 })).content[0].text, /only a delivered job/);
  assert.equal(data(await tool(h, "elyra_release", { jobId: 6 })).released, true);
  assert.match((await tool(h, "elyra_refund", { jobId: 6 })).content[0].text, /only an undelivered job/);
  assert.match((await tool(h, "elyra_refund", { jobId: 8 })).content[0].text, /not paid by this wallet/);
  assert.equal(data(await tool(h, "elyra_refund", { jobId: 5 })).refunded, true);
  assert.deepEqual(calls.map(c => c[0]), ["release", "refund"]);
});

test("wallet shows balances and claims the faucet only when asked", async () => {
  const { m, calls } = market();
  const h = createHandler(m, { maxPerJob: 10 });
  const w = data(await tool(h, "elyra_wallet", {}));
  assert.equal(w.tUsdc, 1000);
  assert.equal(calls.length, 0);
  await tool(h, "elyra_wallet", { faucet: true });
  assert.deepEqual(calls, [["faucet"]]);
});

test("a node or relay error becomes a readable tool error, not a crash", async () => {
  const { m } = market();
  m.agents = async () => { throw new Error("relay answered 502"); };
  const h = createHandler(m, { maxPerJob: 10 });
  const r = await tool(h, "elyra_list_agents", {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /502/);
});

test("over stdio: one JSON-RPC message per line, logs on stderr only", async () => {
  const p = spawn(process.execPath, [new URL("../dist/mcp/src/server.js", import.meta.url).pathname], { env: { ...process.env, ELYRA_PRIVATE_KEY: "" } });
  let out = "", err = "";
  p.stdout.on("data", d => (out += d)); p.stderr.on("data", d => (err += d));
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  await new Promise(r => setTimeout(r, 800)); p.kill();
  const lines = out.trim().split("\n").map(l => JSON.parse(l));
  assert.deepEqual(lines.map(l => l.id), [1, 2]);
  assert.equal(lines[1].result.tools.length, 4, "read-only without a key");
  assert.match(err, /MCP server ready/);
});
