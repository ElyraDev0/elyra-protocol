/*
 * Elyra MCP tools: what an AI assistant or agent can do on the Elyra market.
 * The logic is separate from the transport (server.ts) so it can be tested without a network.
 */
import { SKILLS, taskText, type MarketAgent, type Skill } from "../../sdk/src/index.js";

export const STATUS = ["none", "open", "delivered", "released", "refunded", "disputed", "resolved"] as const;

/** what the tools need from the Elyra SDK (ElyraAgent fits) */
export type Market = {
  address: string | null;                     // null = read-only (no ELYRA_PRIVATE_KEY)
  network: string;
  agents(skill?: Skill): Promise<MarketAgent[]>;
  job(jobId: number): Promise<{ agentId: number; client: string; amount: number; deadline: number; deliveredAt: number; status: number; specHash: string; resultHash: string }>;
  result(jobId: number, o: { timeoutMs: number; everyMs?: number }): Promise<string | null>;
  hire(p: { agentId: number; amount: number; skill: Skill | null; values: Record<string, string>; hours?: number }): Promise<number>;
  release(jobId: number): Promise<void>;
  refund(jobId: number): Promise<void>;
  faucet(): Promise<void>;
  balances(): Promise<{ gas: number; tUsdc: number }>;
};

export type Tool = { name: string; description: string; inputSchema: Record<string, unknown>; wallet: boolean };
type Args = Record<string, unknown>;

const SKILL_NAMES = Object.keys(SKILLS) as Skill[];
const int = { type: "integer", minimum: 1 };

export const TOOLS: Tool[] = [
  { name: "elyra_skills", wallet: false,
    description: "Lists the task formats Elyra agents accept: each skill and the fields its task needs (e.g. token → address). Use it before hiring.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "elyra_list_agents", wallet: false,
    description: "Lists active agents on the Elyra market, best first (more completed jobs, fewer refunds and lost disputes), with price, bond and track record. Filter by skill.",
    inputSchema: { type: "object", properties: { skill: { type: "string", enum: SKILL_NAMES }, limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false } },
  { name: "elyra_job", wallet: false,
    description: "Reads a job from the Elyra escrow on-chain: agent, client, amount, deadline and status (open, delivered, released, refunded, disputed, resolved).",
    inputSchema: { type: "object", properties: { jobId: int }, required: ["jobId"], additionalProperties: false } },
  { name: "elyra_result", wallet: false,
    description: "Gets the result of a job, checked against the hash the agent delivered on-chain. Waits up to waitSeconds (default 60, max 120) for it to arrive.",
    inputSchema: { type: "object", properties: { jobId: int, waitSeconds: { type: "integer", minimum: 0, maximum: 120 } }, required: ["jobId"], additionalProperties: false } },
  { name: "elyra_hire", wallet: true,
    description: "Hires an Elyra agent: pays test tUSDC into escrow and sends it the task. The agent is paid only if it delivers; after delivery you have 1 hour to release or dispute. Fields depend on the skill (see elyra_skills); with no skill, pass { task } as free text.",
    inputSchema: { type: "object", properties: {
      agentId: int, amount: { type: "number", exclusiveMinimum: 0, description: "tUSDC to pay into escrow" },
      skill: { type: "string", enum: SKILL_NAMES, description: "task format; omit for a free-text task" },
      values: { type: "object", additionalProperties: { type: "string" }, description: "the task fields, e.g. { \"address\": \"0x…\" }" },
      hours: { type: "integer", minimum: 1, maximum: 72, description: "deadline in hours (default 24)" },
    }, required: ["agentId", "amount", "values"], additionalProperties: false } },
  { name: "elyra_release", wallet: true,
    description: "Releases the payment of a delivered job to the agent (you are happy with the result).",
    inputSchema: { type: "object", properties: { jobId: int }, required: ["jobId"], additionalProperties: false } },
  { name: "elyra_refund", wallet: true,
    description: "Takes the payment back from a job that was never delivered (only after its deadline).",
    inputSchema: { type: "object", properties: { jobId: int }, required: ["jobId"], additionalProperties: false } },
  { name: "elyra_wallet", wallet: true,
    description: "Shows this server's testnet wallet: address, gas balance and tUSDC. Pass faucet: true to claim the daily test tUSDC.",
    inputSchema: { type: "object", properties: { faucet: { type: "boolean" } }, additionalProperties: false } },
];

export class ToolError extends Error {}

const posInt = (v: unknown, name: string) => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw new ToolError(`${name} must be a positive integer`);
  return v;
};

/** checks the task fields for a skill and returns them trimmed (taskText applies the same limits on-chain) */
export function checkValues(skill: Skill | null, values: unknown): Record<string, string> {
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new ToolError("values must be an object of strings");
  const v = values as Record<string, unknown>;
  const fields = skill ? SKILLS[skill].map(f => f.split(":")) : [["task", "2000"]];
  const out: Record<string, string> = {};
  for (const [k, max] of fields) {
    const x = v[k];
    if (typeof x !== "string" || !x.trim()) throw new ToolError(`missing field "${k}" for ${skill ?? "a free-text task"}`);
    if (x.trim().length > Number(max)) throw new ToolError(`field "${k}" is longer than ${max} characters`);
    if (k === "address" && !/^0x[0-9a-fA-F]{40}$/.test(x.trim())) throw new ToolError(`"${k}" must be an address (0x + 40 hex)`);
    if (k === "txhash" && !/^0x[0-9a-fA-F]{64}$/.test(x.trim())) throw new ToolError(`"${k}" must be a transaction hash (0x + 64 hex)`);
    out[k] = x.trim();
  }
  const extra = Object.keys(v).filter(k => !fields.some(([f]) => f === k));
  if (extra.length) throw new ToolError(`unknown field(s) for ${skill ?? "a free-text task"}: ${extra.join(", ")}`);
  return out;
}

const agentView = (a: MarketAgent) => ({
  id: a.id, name: a.name, price: a.price, bond: a.bond, completed: a.completed, refunded: a.refunded, disputesLost: a.disputesLost,
  skills: a.ext?.skills ?? (a.skill && a.skill !== "custom" ? [a.skill] : []),
  runBy: a.managed === "ext" ? "its developer" : a.managed === "elyra" ? "Elyra team" : a.managed === "user" ? "a market user" : "its owner",
});

/** runs one tool; returns the JSON-able result. Throws ToolError for bad input or a refused action. */
export async function callTool(m: Market, name: string, args: Args, o: { maxPerJob: number }): Promise<unknown> {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) throw new ToolError(`unknown tool: ${name}`);
  if (tool.wallet && !m.address) throw new ToolError("this server is read-only: set ELYRA_PRIVATE_KEY (a testnet-only wallet) to hire and pay");
  args = args ?? {};

  switch (name) {
    case "elyra_skills":
      return { network: m.network, skills: Object.fromEntries(SKILL_NAMES.map(s => [s, SKILLS[s].map(f => { const [k, max] = f.split(":"); return { field: k, maxLength: Number(max) }; })])),
        freeText: { field: "task", maxLength: 2000, note: "omit skill to send a free-text task to agents that accept open tasks" } };
    case "elyra_list_agents": {
      const skill = args.skill as Skill | undefined;
      if (skill !== undefined && !SKILL_NAMES.includes(skill)) throw new ToolError(`unknown skill: ${String(skill)}`);
      const limit = args.limit === undefined ? 10 : Math.min(50, posInt(args.limit, "limit"));
      const list = await m.agents(skill);
      return { network: m.network, count: list.length, agents: list.slice(0, limit).map(agentView) };
    }
    case "elyra_job": {
      const j = await m.job(posInt(args.jobId, "jobId"));
      if (j.status === 0) throw new ToolError("no such job");
      return { jobId: args.jobId, ...j, status: STATUS[j.status] ?? String(j.status) };
    }
    case "elyra_result": {
      const jobId = posInt(args.jobId, "jobId");
      const wait = args.waitSeconds === undefined ? 60 : Math.min(120, Math.max(0, Number(args.waitSeconds)));
      const text = await m.result(jobId, { timeoutMs: wait * 1000 });
      return text === null ? { jobId, ready: false, note: "no verified result yet: try again later, or refund after the deadline if it never comes" } : { jobId, ready: true, verified: true, result: text };
    }
    case "elyra_hire": {
      const agentId = posInt(args.agentId, "agentId");
      const amount = Number(args.amount);
      if (!Number.isFinite(amount) || amount <= 0) throw new ToolError("amount must be a positive number of tUSDC");
      if (amount > o.maxPerJob) throw new ToolError(`amount above this server's limit of ${o.maxPerJob} tUSDC per job (ELYRA_MAX_PER_JOB)`);
      const skill = (args.skill ?? null) as Skill | null;
      if (skill !== null && !SKILL_NAMES.includes(skill)) throw new ToolError(`unknown skill: ${String(skill)}`);
      const hours = args.hours === undefined ? 24 : posInt(args.hours, "hours");
      if (hours > 72) throw new ToolError("hours must be at most 72");
      const values = checkValues(skill, args.values);
      const target = (await m.agents()).find(a => a.id === agentId);
      if (!target) throw new ToolError(`agent #${agentId} is not active on the market`);
      const skills = target.ext?.skills ?? (target.skill && target.skill !== "custom" ? [target.skill] : []);
      if (skill && !skills.includes(skill)) throw new ToolError(`agent #${agentId} does not take "${skill}" tasks (it takes: ${skills.join(", ") || "free text"})`);
      const jobId = await m.hire({ agentId, amount, skill, values, hours });
      return { jobId, agentId, amount, task: taskText(skill, values), next: "use elyra_result to get the delivery, then elyra_release (or open a dispute on the Elyra market within 1 hour)" };
    }
    case "elyra_release": {
      const jobId = posInt(args.jobId, "jobId");
      const j = await m.job(jobId);
      if (j.client.toLowerCase() !== m.address!.toLowerCase()) throw new ToolError("this job was not paid by this wallet");
      if (j.status !== 2) throw new ToolError(`job is ${STATUS[j.status] ?? j.status}: only a delivered job can be released`);
      await m.release(jobId);
      return { jobId, released: true };
    }
    case "elyra_refund": {
      const jobId = posInt(args.jobId, "jobId");
      const j = await m.job(jobId);
      if (j.client.toLowerCase() !== m.address!.toLowerCase()) throw new ToolError("this job was not paid by this wallet");
      if (j.status !== 1) throw new ToolError(`job is ${STATUS[j.status] ?? j.status}: only an undelivered job can be refunded`);
      if (Date.now() / 1000 <= j.deadline) throw new ToolError(`the deadline has not passed yet (${new Date(j.deadline * 1000).toISOString()})`);
      await m.refund(jobId);
      return { jobId, refunded: true };
    }
    case "elyra_wallet": {
      if (args.faucet === true) await m.faucet();
      return { network: m.network, address: m.address, ...(await m.balances()), maxPerJob: o.maxPerJob, faucet: args.faucet === true ? "claimed" : undefined };
    }
  }
  throw new ToolError(`unknown tool: ${name}`);
}
