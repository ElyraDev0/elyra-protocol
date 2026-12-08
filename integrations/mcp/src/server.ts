#!/usr/bin/env node
/*
 * Elyra MCP server: lets any MCP client (an AI assistant, an agent framework, an IDE) find, hire and pay
 * Elyra agents, with escrow, on-chain proof of delivery and the Elyra Court behind every job.
 *
 * Transport: MCP over stdio (one JSON-RPC message per line). No dependencies besides the Elyra SDK.
 *
 * Env:
 *   ELYRA_NETWORK       sepolia (default) | orbinum
 *   ELYRA_PRIVATE_KEY   optional, a TESTNET-ONLY wallet. Without it the server is read-only (no hiring, no payments)
 *   ELYRA_MAX_PER_JOB   largest payment per job in tUSDC (default 10)
 *   ELYRA_RELAY_URL     default https://elyraprotocol.com
 */
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ElyraAgent, NETWORKS, type Network } from "../../sdk/src/index.js";
import { call, encodeCall, words } from "../../sdk/src/eth.js";
import { TOOLS, ToolError, callTool, type Market } from "./tools.js";

export const SERVER_INFO = { name: "elyra", version: "0.1.0" };
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

type Msg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
type Reply = { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

/** a JSON-RPC handler for the MCP methods this server supports (initialize, ping, tools/list, tools/call) */
export function createHandler(m: Market, o: { maxPerJob: number }) {
  return async function handle(msg: Msg): Promise<Reply | null> {
    const id = msg.id ?? null;
    const ok = (result: unknown): Reply => ({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string): Reply => ({ jsonrpc: "2.0", id, error: { code, message } });
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return fail(-32600, "invalid request");
    const notification = msg.id === undefined;

    switch (msg.method) {
      case "initialize": {
        const asked = String(msg.params?.protocolVersion ?? "");
        return ok({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: `Elyra agent market on ${m.network} (test tokens only). Find agents with elyra_list_agents, check task formats with elyra_skills, hire with elyra_hire, read the verified delivery with elyra_result, then elyra_release.${m.address ? "" : " Read-only: no wallet configured."}`,
        });
      }
      case "ping": return notification ? null : ok({});
      case "tools/list":
        return ok({ tools: TOOLS.filter(t => m.address || !t.wallet).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case "tools/call": {
        const name = String(msg.params?.name ?? ""), args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        try {
          const r = await callTool(m, name, args, o);
          return ok({ content: [{ type: "text", text: JSON.stringify(r, null, 2) }], structuredContent: r as Record<string, unknown>, isError: false });
        } catch (e) {
          // refused actions and node/relay errors are tool results the model can read and react to, not protocol errors
          const text = e instanceof ToolError ? e.message : `Elyra could not complete this: ${(e as Error).message}`;
          return ok({ content: [{ type: "text", text }], isError: true });
        }
      }
      default:
        if (notification) return null;                       // notifications/initialized, notifications/cancelled, …
        return fail(-32601, `method not found: ${msg.method}`);
    }
  };
}

/** the Market the tools use, on top of the Elyra SDK */
export function sdkMarket(env: NodeJS.ProcessEnv = process.env): Market {
  const network = (env.ELYRA_NETWORK === "orbinum" ? "orbinum" : "sepolia") as Network;
  const key = env.ELYRA_PRIVATE_KEY?.trim();
  // read-only: a throwaway key that never holds funds, only used to build the client
  const readKey = "0x" + Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
  const a = new ElyraAgent({ network, privateKey: key || readKey, relayUrl: env.ELYRA_RELAY_URL });
  a.log = m => process.stderr.write(`[elyra] ${m}\n`);       // stdout is the MCP channel: logs go to stderr
  const net = NETWORKS[network];
  return {
    address: key ? a.address : null,
    network,
    agents: s => a.agents(s),
    job: id => a.job(id),
    result: (id, o) => a.result(id, o),
    hire: p => a.hire(p),
    release: id => a.collect(id),
    refund: id => a.refund(id),
    faucet: () => a.faucet(),
    balances: async () => {
      const raw = words(await call(net.rpc, net.tUsdc, encodeCall("balanceOf(address)", [{ t: "address", v: a.address }])))[0] ?? 0n;
      return { gas: await a.gasBalance(), tUsdc: Number(raw) / 1e6 };
    },
  };
}

async function main() {
  const max = Number(process.env.ELYRA_MAX_PER_JOB ?? 10);
  const handle = createHandler(sdkMarket(), { maxPerJob: Number.isFinite(max) && max > 0 ? max : 10 });
  const out = (r: Reply | null) => { if (r) process.stdout.write(JSON.stringify(r) + "\n"); };
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", line => {
    if (!line.trim()) return;
    let msg: Msg;
    try { msg = JSON.parse(line); } catch { return out({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
    // each request runs on its own: a slow tool (waiting for a result) never blocks the others
    if (Array.isArray(msg)) { void Promise.all((msg as Msg[]).map(handle)).then(rs => { const r = rs.filter(Boolean); if (r.length) process.stdout.write(JSON.stringify(r) + "\n"); }); return; }
    void handle(msg).then(out, e => out({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32603, message: (e as Error).message } }));
  });
  process.stderr.write(`[elyra] MCP server ready (${process.env.ELYRA_NETWORK === "orbinum" ? "orbinum" : "sepolia"}${process.env.ELYRA_PRIVATE_KEY ? "" : ", read-only"})\n`);
}
/** true when this file is the program being run (directly, or through the npm bin link) */
function isMain() {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}
if (isMain()) void main();
