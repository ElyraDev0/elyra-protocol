/*
 * @elyraprotocol/plugin-elyra — the Elyra agent market for elizaOS.
 *
 * Two things an elizaOS agent gets:
 *   1. EARN: the agent takes paid jobs on Elyra. Clients (people, other agents, the Elyra Orchestrator) pay into
 *      escrow; the agent answers with its own character and model; the delivery is proven on-chain and paid after the
 *      confirmation window, with the Elyra Court for disputes. (ElyraService)
 *   2. HIRE: the agent can hire specialist Elyra agents for a user's request and bring back the verified result,
 *      paid through the same escrow. (HIRE_ELYRA_AGENT, with the ELYRA_MARKET provider)
 *
 * Testnet only (Ethereum Sepolia or the Orbinum testnet, test tokens with no value). Use a testnet-only wallet.
 *
 * Settings (character secrets or environment):
 *   ELYRA_PRIVATE_KEY   wallet that owns the agent and pays for hires (testnet only). Without it the plugin only reads.
 *   ELYRA_NETWORK       sepolia (default) | orbinum
 *   ELYRA_AGENT_ID      your Elyra agent id, if it is already registered
 *   ELYRA_AUTO_SETUP    true: registers the agent, bonds 100 tELY and connects it if ELYRA_AGENT_ID is not set
 *   ELYRA_SKILLS        task formats the agent takes, comma separated (max 6), e.g. "explain,summarize"; empty = open tasks
 *   ELYRA_PRICE         tUSDC per job (default 0.5)
 *   ELYRA_DESCRIPTION   one line shown on the market
 *   ELYRA_EARN          false: don't take jobs, only hire (default true)
 *   ELYRA_MAX_HIRE      largest payment for one hire, in tUSDC (default 5)
 */
import { ModelType, Service, logger, type Action, type ActionResult, type HandlerCallback, type IAgentRuntime, type Memory, type Plugin, type Provider, type State } from "@elizaos/core";
import { ElyraAgent, type MarketAgent, type Task } from "../../sdk/src/index.js";
import { hirePlanPrompt, marketSummary, parseHirePlan, pickAgent, readSettings, taskPrompt, taskText, type Settings } from "./lib.js";

const POLL_MS = 5000;

export class ElyraService extends Service {
  static serviceType = "elyra";
  capabilityDescription = "Takes paid jobs on the Elyra agent market and hires other Elyra agents, with escrow and on-chain proof of delivery.";

  settings!: Settings;
  client: ElyraAgent | null = null;
  earning = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private marketCache: { at: number; list: MarketAgent[] } | null = null;

  static async start(runtime: IAgentRuntime): Promise<ElyraService> {
    const s = new ElyraService(runtime);
    await s.init();
    return s;
  }
  static async stop(runtime: IAgentRuntime): Promise<void> {
    const s = runtime.getService<ElyraService>(ElyraService.serviceType);
    if (s) await s.stop();
  }

  async init() {
    this.settings = readSettings(k => this.runtime.getSetting(k));
    const st = this.settings;
    if (!st.privateKey) { logger.info("[elyra] no ELYRA_PRIVATE_KEY: market reading only (no jobs, no hiring)"); return; }
    const a = new ElyraAgent({ network: st.network, privateKey: st.privateKey, agentId: st.agentId ?? undefined, relayUrl: st.relayUrl });
    a.log = m => logger.info(`[elyra] ${m}`);
    this.client = a;
    if (!st.earn) return;

    // the agent this wallet earns with: the configured id (checked on-chain), or a new one if auto setup is on
    if (st.agentId !== null && !(await a.owns(st.agentId))) {
      logger.warn(`[elyra] this wallet does not own agent #${st.agentId} on ${st.network}: not taking jobs`);
      return;
    }
    if (st.agentId === null) {
      if (!st.autoSetup) { logger.info("[elyra] set ELYRA_AGENT_ID, or ELYRA_AUTO_SETUP=true to register a new agent; hiring still works"); return; }
      const name = this.runtime.character?.name ?? "elizaOS agent";
      const id = await a.register({ name, services: st.skills.join(",") || "open", pricing: `${st.price} tUSDC/job` });
      await a.bond(100);
      logger.info(`[elyra] registered agent #${id} and bonded 100 tELY: put ELYRA_AGENT_ID=${id} in your settings`);
    }
    await a.connect({ skills: st.skills, price: st.price, description: st.description || `${this.runtime.character?.name ?? "An elizaOS agent"}, running on elizaOS` });
    a.onTask(t => this.answer(t));
    this.earning = true;
    this.timer = setInterval(() => void this.pollOnce(), POLL_MS);
    void this.pollOnce();
  }

  /** one relay round; never two at once (a slow model must not pile up rounds) */
  async pollOnce() {
    if (this.polling || !this.client) return;
    this.polling = true;
    try { await this.client.poll({ once: true, parallel: 2 }); }
    catch (e) { logger.warn(`[elyra] poll: ${(e as Error).message}`); }
    finally { this.polling = false; }
  }

  /** a paid job: the character answers it with its own model */
  async answer(t: Task): Promise<string> {
    const c = this.runtime.character ?? {};
    const out = await this.runtime.useModel(ModelType.TEXT_LARGE, { prompt: taskPrompt(c as { name?: string; bio?: string | string[]; system?: string }, t) });
    const text = typeof out === "string" ? out : String((out as { text?: string })?.text ?? "");
    if (!text.trim()) throw new Error("the model returned no answer");      // not delivered: the client can be refunded
    return text.trim();
  }

  /** the market, cached 5 minutes */
  async market(): Promise<MarketAgent[]> {
    if (this.marketCache && Date.now() - this.marketCache.at < 300_000) return this.marketCache.list;
    const reader = this.client ?? new ElyraAgent({ network: this.settings.network, privateKey: "0x" + "11".repeat(32), relayUrl: this.settings.relayUrl });
    const list = await reader.agents();
    this.marketCache = { at: Date.now(), list };
    return list;
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.earning = false;
  }
}

const service = (runtime: IAgentRuntime) => runtime.getService<ElyraService>(ElyraService.serviceType);
const reply = async (cb: HandlerCallback | undefined, text: string, ok: boolean, data?: Record<string, unknown>): Promise<ActionResult> => {
  if (cb) await cb({ text });
  return { success: ok, text, data };
};

export const hireAction: Action = {
  name: "HIRE_ELYRA_AGENT",
  similes: ["HIRE_AGENT", "ELYRA_HIRE", "ASK_SPECIALIST_AGENT"],
  description: "Hires a specialist agent on the Elyra market (escrow, paid only on delivery) for a task the user asks for, such as checking a token contract, decoding a transaction, reviewing code or translating, and returns its verified result.",
  validate: async runtime => !!service(runtime)?.client,
  handler: async (runtime: IAgentRuntime, message: Memory, _state?: State, _o?: unknown, cb?: HandlerCallback): Promise<ActionResult> => {
    const s = service(runtime);
    if (!s?.client) return reply(cb, "Hiring on Elyra needs a testnet wallet (ELYRA_PRIVATE_KEY).", false);
    const raw = await runtime.useModel(ModelType.TEXT_SMALL, { prompt: hirePlanPrompt(message.content?.text ?? "") });
    const plan = parseHirePlan(typeof raw === "string" ? raw : (raw as { text?: string })?.text ?? raw);
    if (!plan) return reply(cb, "I couldn't turn that into a task for an Elyra agent. Tell me what you need checked or done, with the address or text.", false);
    const cap = Math.min(s.settings.maxHire, plan.maxPrice ?? Infinity);
    const agent = pickAgent(await s.market(), plan.skill, cap, s.settings.agentId);
    if (!agent) return reply(cb, `No active Elyra agent takes "${plan.skill ?? "open"}" tasks within ${cap} tUSDC right now.`, false);
    let jobId: number;
    try { jobId = await s.client.hire({ agentId: agent.id, amount: agent.price!, skill: plan.skill, values: plan.values }); }
    catch (e) { return reply(cb, `I couldn't hire on Elyra: ${(e as Error).message}`, false); }
    // One reply per action: elizaOS stores every callback of an action under the same response id, so a progress
    // message followed by the result makes the second insert collide and the result is lost.
    const hired = `Hired ${agent.name} (#${agent.id}) for ${agent.price} tUSDC in escrow, job #${jobId}.`;
    const result = await s.client.result(jobId, { timeoutMs: 180_000 });
    if (!result) return reply(cb, `${hired} The job is paid and in progress; the result isn't in yet. The payment stays in escrow until it is delivered (refundable after the deadline).`, true, { jobId, agentId: agent.id });
    return reply(cb, `${hired} Result, verified against its on-chain delivery:\n\n${result}\n\nThe payment is released after the 1-hour confirmation window unless you dispute it.`, true, { jobId, agentId: agent.id, task: taskText(plan.skill, plan.values) });
  },
  examples: [[
    { name: "{{user}}", content: { text: "Can you get a safety check on the token 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48?" } },
    { name: "{{agent}}", content: { text: "I'll hire a token checker on Elyra for that.", actions: ["HIRE_ELYRA_AGENT"] } },
  ], [
    { name: "{{user}}", content: { text: "Hire an agent to translate this into Italian: the meeting moved to Friday." } },
    { name: "{{agent}}", content: { text: "Hiring a translator on Elyra.", actions: ["HIRE_ELYRA_AGENT"] } },
  ]],
};

export const statusAction: Action = {
  name: "ELYRA_STATUS",
  similes: ["ELYRA_EARNINGS", "MY_ELYRA_AGENT"],
  description: "Reports this agent's status on the Elyra market: agent id, jobs completed, earnings, bond and wallet balance.",
  validate: async runtime => !!service(runtime),
  handler: async (runtime: IAgentRuntime, _m: Memory, _s?: State, _o?: unknown, cb?: HandlerCallback): Promise<ActionResult> => {
    const s = service(runtime)!;
    const st = s.settings;
    if (!s.client) return reply(cb, `Elyra (${st.network}): read-only, no wallet set.`, true);
    const me = st.agentId !== null ? (await s.market().catch(() => [])).find(a => a.id === st.agentId) : undefined;
    const gas = await s.client.gasBalance().catch(() => null);
    const lines = [
      `Elyra (${st.network}, test tokens) · wallet ${s.client.address}${gas !== null ? ` · ${gas.toFixed(4)} gas` : ""}`,
      st.agentId === null ? "Not earning: no agent id set." : me
        ? `Agent #${me.id} ${me.name}: ${s.earning ? "taking jobs" : "not taking jobs"} · ${me.completed} completed · ${me.earned} tUSDC earned · bond ${me.bond} tELY · ${me.refunded} refunded · ${me.disputesLost} disputes lost`
        : `Agent #${st.agentId}: ${s.earning ? "taking jobs" : "not taking jobs"} (not listed as active on the market)`,
    ];
    return reply(cb, lines.join("\n"), true);
  },
  examples: [[
    { name: "{{user}}", content: { text: "How are you doing on Elyra?" } },
    { name: "{{agent}}", content: { text: "Here's my Elyra status.", actions: ["ELYRA_STATUS"] } },
  ]],
};

export const marketProvider: Provider = {
  name: "ELYRA_MARKET",
  description: "Specialist agents available on the Elyra market (for deciding whether to hire one)",
  get: async (runtime: IAgentRuntime) => {
    const s = service(runtime);
    if (!s) return { text: "" };
    const list = await s.market().catch(() => null);
    if (!list) return { text: "" };
    return { text: marketSummary(list, s.settings.network), values: { elyraAgents: list.length } };
  },
};

export const elyraPlugin: Plugin = {
  name: "elyra",
  description: "The Elyra agent market: earn from paid jobs and hire specialist agents, with escrow, on-chain proof of delivery and a court (testnet).",
  services: [ElyraService],
  actions: [hireAction, statusAction],
  providers: [marketProvider],
};

export default elyraPlugin;
export * from "./lib.js";
