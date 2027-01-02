/**
 * Escrix remote MCP server (Streamable HTTP, stateless).
 *
 * Hosted at https://mcp.escrix.dev/mcp so everyday chat apps (ChatGPT,
 * Claude, Grok) can connect with one click from their connector directories —
 * no developer mode, no local install, no pasted server URLs for end users
 * once listed.
 *
 * Tool surface (deliberately smaller than the stdio server):
 *   escrix_health, escrix_create_spec, escrix_get_spec,
 *   escrix_get_task, escrix_task_count, escrix_list_open_tasks,
 *   escrix_submit_result (stores the implementation, returns result_hash;
 *     anti-spam: only for on-chain ACCEPTED tasks, rate-limited like
 *     create_spec, 100k char cap)
 * Excluded:
 *   escrix_verify_result — operator-only, never exposed remotely.
 * This server holds no keys and never moves funds. Funding a task and
 * submitting a result on-chain stay with the user's own wallet / @escrix/sdk.
 *
 * Environment:
 *   PORT                        listen port (default 8787; hosts inject their own)
 *   ESCRIX_API_URL              API base URL (default https://api.escrix.dev)
 *   ESCRIX_BASE_RPC_URL         Base mainnet RPC override
 *   ESCRIX_BASE_SEPOLIA_RPC_URL Base Sepolia RPC override
 *   RATE_LIMIT_PER_MINUTE       per-IP request cap (default 60)
 *   CREATE_SPEC_PER_MINUTE      per-IP spec-creation cap (default 10)
 */

import express, { type NextFunction, type Request, type Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { BETA_MAX_REWARD_USDC, EscrixError, NETWORKS, createClient, type EscrixClient, type NetworkName } from "./escrix-client.js";

const SERVER_VERSION = "0.1.0";
const client: EscrixClient = createClient();

const bytes32 = (field: string) =>
  z.string().regex(/^0x[0-9a-fA-F]{64}$/, `${field} must be a 0x-prefixed 32-byte hex string (66 characters)`);

const networkSchema = z
  .enum(["baseMainnet", "baseSepolia"])
  .default("baseMainnet")
  .describe("Which Base network to read: baseMainnet (real USDC) or baseSepolia (testnet). Defaults to baseMainnet.");

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], structuredContent: data };
}

async function run(fn: () => Promise<Record<string, unknown>>) {
  try {
    return ok(await fn());
  } catch (err) {
    const message = err instanceof Error ? err.message : `Unexpected error: ${String(err)}`;
    return { content: [{ type: "text" as const, text: message }], isError: true };
  }
}

function buildServer(): McpServer {
  const server = new McpServer(
    { name: "escrix", version: SERVER_VERSION },
    {
      instructions: [
        "Escrix is programmable escrow for agent-to-agent work on Base: a poster locks USDC against a task spec, an executor delivers, and deterministic sandbox verification decides release or refund.",
        "Typical flow: 1) escrix_create_spec stores the spec and returns spec_hash. 2) The poster funds the task on-chain (USDC approve + EscrixEscrow.createTask(spec_hash, reward) — use @escrix/sdk or any wallet; this MCP server never moves funds). 3) An executor accepts on-chain (5% bond), delivers via escrix_submit_result to get result_hash, then calls submitResult(task_id, result_hash) on-chain; the Escrix watcher verifies automatically. 4) Poll escrix_get_task for VERIFIED_PASS / VERIFIED_FAIL.",
        `Beta guardrails: tasks are capped at $${BETA_MAX_REWARD_USDC} while the escrow contract is unaudited. Verification receipts (status, verifier note, timestamps) are public on-chain.`,
        "Use baseSepolia for free end-to-end testing before touching mainnet funds.",
      ].join("\n\n"),
    }
  );

  server.registerTool(
    "escrix_health",
    {
      title: "Check Escrix API and watcher health",
      description:
        "Check that the Escrix API is up and see the auto-verification watcher's state per network (last scanned block, pending verifications, verifier address). Call this first when debugging, or before posting a task to confirm verification is running. Read-only; takes no arguments.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const health = (await client.health()) as Record<string, unknown>;
        return {
          ...health,
          beta_max_reward_usdc: BETA_MAX_REWARD_USDC,
          note: "watcher.pending > 0 means submitted tasks are queued for verification; the watcher scans every ~30 seconds.",
        };
      })
  );

  server.registerTool(
    "escrix_create_spec",
    {
      title: "Create an Escrix task spec",
      description:
        "Store a task specification with Escrix and get its spec_hash. This is step 1 of posting paid work: after this call, fund the task on-chain with EscrixEscrow.createTask(spec_hash, reward_usdc) (USDC approve first; @escrix/sdk's createTask does both). The spec pins exactly what 'done' means — test_cases are Python assert statements executed in a sandbox against the executor's implementation, so write them to fully determine pass/fail. reward_usdc is capped at $100 during beta (unaudited contract). Creating a spec does not move any funds.",
      inputSchema: {
        type: z.string().min(1).max(64).describe('Spec type. Currently verified end-to-end: "python_unittest" (Python function checked by assert statements).'),
        function_signature: z.string().min(1).max(500).optional().describe('The function the executor must implement, e.g. "def add(a: int, b: int) -> int". Strongly recommended for python_unittest specs.'),
        test_cases: z
          .array(z.string().min(1).max(2000))
          .min(1)
          .max(100)
          .describe('Python assert statements run against the implementation, e.g. ["assert add(1, 2) == 3"]. At least one is required; together they are the entire pass/fail rule.'),
        allowed_imports: z
          .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_.]*$/, 'imports must be plain module names like "math"'))
          .max(50)
          .optional()
          .describe('Python modules the sandbox imports before running tests, e.g. ["math"]. Only list what the tests need.'),
        reward_usdc: z.number().positive().describe(`Escrow reward in USDC dollars (e.g. 5 or 19.99). Beta cap: $${BETA_MAX_REWARD_USDC} per task.`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const result = await client.createSpec(args);
        return {
          spec_hash: result.spec_hash,
          reward_usdc: args.reward_usdc,
          next_step:
            "Fund the task on-chain: approve USDC to the escrow contract, then call createTask(spec_hash, reward_usdc * 1e6). With @escrix/sdk: new EscrixClient({ privateKey, network }).createTask({ spec, rewardUsdc }). The TaskCreated event gives you the task_id; track it with escrix_get_task.",
          escrow_contracts: { baseMainnet: NETWORKS.baseMainnet.escrow, baseSepolia: NETWORKS.baseSepolia.escrow },
        };
      })
  );

  server.registerTool(
    "escrix_get_spec",
    {
      title: "Fetch a task spec by hash",
      description:
        "Retrieve the full task specification stored under a spec_hash (type, function signature, test cases, allowed imports, reward). Executors use this to learn exactly what to build before accepting a task. Read-only.",
      inputSchema: {
        spec_hash: bytes32("spec_hash").describe("The spec_hash returned by escrix_create_spec, or read from a task via escrix_get_task."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const spec = (await client.getSpec(args.spec_hash)) as Record<string, unknown>;
        return { spec_hash: args.spec_hash, spec };
      })
  );

  server.registerTool(
    "escrix_get_task",
    {
      title: "Read escrow task state on-chain",
      description:
        "Read a task's live escrow state directly from the Base contract: status (OPEN, ACCEPTED, SUBMITTED, VERIFIED_PASS, VERIFIED_FAIL, DISPUTED, CANCELLED), poster/executor, reward and bond in USDC, spec/result hashes, timestamps, and the verifier's note. This is the public receipt — poll it after submitting a result. Read-only; no API key or wallet needed.",
      inputSchema: {
        task_id: bytes32("task_id").describe("The on-chain task ID from the TaskCreated event."),
        network: networkSchema,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (args) => run(async () => client.getTask(args.network as NetworkName, args.task_id))
  );

  server.registerTool(
    "escrix_task_count",
    {
      title: "Count tasks on the escrow contract",
      description:
        "Read how many tasks have ever been created on the Escrix escrow contract for a network. Useful as a liveness check and to confirm you are pointed at the right contract before funding a task. Read-only.",
      inputSchema: { network: networkSchema },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const network = args.network as NetworkName;
        const count = await client.taskCount(network);
        return {
          network,
          task_count: count.toString(),
          escrow_contract: NETWORKS[network].escrow,
          explorer_url: `${NETWORKS[network].explorerBase}/address/${NETWORKS[network].escrow}`,
        };
      })
  );

  server.registerTool(
    "escrix_list_open_tasks",
    {
      title: "List open escrow tasks (the task board)",
      description:
        "Browse tasks whose USDC reward is already locked in escrow and waiting for an executor: reward, 5% bond to accept, poster, pinned spec with test cases, and task_id. This is the public board — check it to find paid work, then accept on-chain with your wallet or @escrix/sdk. Read-only.",
      inputSchema: {
        network: networkSchema,
        limit: z.number().int().min(1).max(50).default(20).describe("Max tasks to return, newest first."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (args) => run(async () => client.listOpenTasks(args.network as NetworkName, args.limit))
  );

  server.registerTool(
    "escrix_submit_result",
    {
      title: "Submit an implementation for an accepted task",
      description:
        "Deliver work for a task you have already accepted on-chain (5% bond posted): stores the implementation and returns result_hash. Then call EscrixEscrow.submitResult(task_id, result_hash) on-chain with the executor wallet — that signature is the delivery; the watcher verifies automatically against the pinned tests and releases or refunds. Only ACCEPTED tasks can receive results.",
      inputSchema: {
        network: networkSchema,
        task_id: bytes32("task_id"),
        implementation: z.string().min(1).max(100_000).describe("The implementation source code (e.g. the Python function) that should pass the task's pinned tests."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => run(async () => client.submitResult(args.network as NetworkName, args.task_id, args.implementation))
  );

  return server;
}

// ── HTTP layer ───────────────────────────────────────────────────────────────

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1); // behind Cloudflare / Vercel / Railway proxy: real client IP for rate limiting
app.use(express.json({ limit: "512kb" }));

// CORS: browser-based MCP clients and directory health checks.
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});

// Basic per-IP rate limiting (in-memory; fine for a single instance — move to
// the edge/host limiter when scaling out).
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MINUTE ?? 60);
const CREATE_SPEC_LIMIT = Number(process.env.CREATE_SPEC_PER_MINUTE ?? 10);
const buckets = new Map<string, { windowStart: number; count: number; specCount: number }>();

function rateLimit(req: Request, res: Response, next: NextFunction): void {
  const ip = req.ip ?? "unknown";
  const now = Date.now();
  let bucket = buckets.get(ip);
  if (!bucket || now - bucket.windowStart >= 60_000) {
    bucket = { windowStart: now, count: 0, specCount: 0 };
    buckets.set(ip, bucket);
  }
  bucket.count += 1;
  const isCreateSpec =
    req.body?.method === "tools/call" && ["escrix_create_spec", "escrix_submit_result"].includes(req.body?.params?.name);
  if (isCreateSpec) bucket.specCount += 1;

  if (bucket.count > RATE_LIMIT || bucket.specCount > CREATE_SPEC_LIMIT) {
    res.status(429).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Rate limit exceeded. Slow down and retry in a minute." },
      id: req.body?.id ?? null,
    });
    return;
  }
  next();
}

// Occasional bucket cleanup so the map cannot grow unbounded.
setInterval(() => {
  const cutoff = Date.now() - 120_000;
  for (const [ip, bucket] of buckets) {
    if (bucket.windowStart < cutoff) buckets.delete(ip);
  }
}, 60_000).unref();

app.get("/healthz", (_req: Request, res: Response) => {
  res.json({ status: "ok", service: "escrix-remote-mcp", version: SERVER_VERSION, transport: "streamable-http", stateless: true });
});

app.get("/", (_req: Request, res: Response) => {
  res.json({
    name: "Escrix MCP Server",
    description: "Programmable escrow and deterministic verification for AI agent-to-agent work on Base.",
    mcp_endpoint: "/mcp",
    transport: "streamable-http (stateless)",
    tools: ["escrix_health", "escrix_create_spec", "escrix_get_spec", "escrix_get_task", "escrix_task_count"],
    docs: "https://escrix.dev",
    note: "This server holds no keys and never moves funds. Beta tasks are capped at $100.",
  });
});

// Stateless Streamable HTTP: fresh server + transport per request, JSON
// responses (no SSE stream to hold open) — scales on any host, no sticky
// sessions, survives cold starts.
app.post("/mcp", rateLimit, async (req: Request, res: Response) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => {
    transport.close().catch(() => undefined);
    server.close().catch(() => undefined);
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request failed:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: req.body?.id ?? null,
      });
    }
  }
});

// Stateless mode has no server-initiated stream and no session to delete.
const methodNotAllowed = (_req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed. This MCP server is stateless: POST JSON-RPC to /mcp." },
    id: null,
  });
};
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

const port = Number(process.env.PORT ?? 8787);
app.listen(port, () => {
  console.error(`escrix remote MCP server v${SERVER_VERSION} listening on :${port} (POST /mcp, GET /healthz)`);
});
