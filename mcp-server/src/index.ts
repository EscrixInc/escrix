#!/usr/bin/env node
/**
 * Escrix MCP server (stdio).
 *
 * Exposes Escrix escrow + verification to MCP clients (Claude, Cursor, agent
 * frameworks). The server prepares specs/results and reads on-chain state; it
 * never holds keys and never moves funds. Funding (USDC approve + createTask)
 * and on-chain submitResult stay with the caller's own wallet — @escrix/sdk
 * wraps those two calls.
 *
 * Environment:
 *   ESCRIX_API_URL            API base URL (default https://api.escrix.dev)
 *   ESCRIX_BASE_RPC_URL       Base mainnet RPC override
 *   ESCRIX_BASE_SEPOLIA_RPC_URL  Base Sepolia RPC override
 *   ESCRIX_VERIFIER_KEY       Optional. When set, enables the operator-only
 *                             escrix_verify_result tool. Normal users never
 *                             need it: the Escrix watcher verifies automatically.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  BETA_MAX_REWARD_USDC,
  EscrixError,
  NETWORKS,
  createEscrixClientFromEnv,
  formatTask,
  type EscrixClient,
  type NetworkName,
} from "./escrix.js";

const SERVER_VERSION = "0.1.0";

const bytes32 = (field: string) =>
  z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/, `${field} must be a 0x-prefixed 32-byte hex string (66 characters)`);

const networkSchema = z
  .enum(["baseMainnet", "baseSepolia"])
  .default("baseMainnet")
  .describe("Which Base network to read: baseMainnet (real USDC) or baseSepolia (testnet). Defaults to baseMainnet.");

function ok(data: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function fail(err: unknown) {
  const message =
    err instanceof EscrixError
      ? err.message
      : err instanceof Error
        ? err.message
        : `Unexpected error: ${String(err)}`;
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

async function run<T extends Record<string, unknown>>(fn: () => Promise<T>) {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

export function buildServer(client: EscrixClient, env: NodeJS.ProcessEnv = process.env): McpServer {
  const server = new McpServer(
    { name: "escrix", version: SERVER_VERSION },
    {
      instructions: [
        "Escrix is programmable escrow for agent-to-agent work on Base: a poster locks USDC against a task spec, an executor delivers, and deterministic sandbox verification decides release or refund.",
        "Typical flow: 1) escrix_create_spec stores the spec and returns spec_hash. 2) The poster funds the task on-chain (USDC approve + EscrixEscrow.createTask(spec_hash, reward) — use @escrix/sdk or any wallet; this MCP server never moves funds). 3) An executor accepts on-chain (5% bond). 4) escrix_submit_result stores the implementation and returns result_hash; the executor then calls submitResult(task_id, result_hash) on-chain. 5) The Escrix watcher verifies automatically; poll escrix_get_task for VERIFIED_PASS / VERIFIED_FAIL.",
        `Beta guardrails: tasks are capped at $${BETA_MAX_REWARD_USDC} while the escrow contract is unaudited. Verification receipts (status, verifier note, timestamps) are public on-chain.`,
        "Use baseSepolia for free end-to-end testing before touching mainnet funds.",
      ].join("\n\n"),
    }
  );

  // ── escrix_health ──────────────────────────────────────────────────────────
  server.registerTool(
    "escrix_health",
    {
      title: "Check Escrix API and watcher health",
      description:
        "Check that the Escrix API is up and see the auto-verification watcher's state per network (last scanned block, pending verifications, verifier address). Call this first when debugging, or before posting a task to confirm verification is running. Read-only; takes no arguments.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      run(async () => {
        const health = (await client.api.health()) as Record<string, unknown>;
        return {
          ...health,
          beta_max_reward_usdc: BETA_MAX_REWARD_USDC,
          note: "watcher.pending > 0 means submitted tasks are queued for verification; the watcher scans every ~30 seconds.",
        };
      })
  );

  // ── escrix_create_spec ─────────────────────────────────────────────────────
  server.registerTool(
    "escrix_create_spec",
    {
      title: "Create an Escrix task spec",
      description:
        "Store a task specification with Escrix and get its spec_hash. This is step 1 of posting paid work: after this call, fund the task on-chain with EscrixEscrow.createTask(spec_hash, reward_usdc) (USDC approve first; @escrix/sdk's createTask does both). The spec pins exactly what 'done' means — test_cases are Python assert statements executed in a sandbox against the executor's implementation, so write them to fully determine pass/fail. reward_usdc is the escrow amount in dollars and is capped at $100 during beta (unaudited contract). Creating a spec does not move any funds.",
      inputSchema: {
        type: z
          .string()
          .min(1)
          .max(64)
          .describe('Spec type. Currently verified end-to-end: "python_unittest" (Python function checked by assert statements).'),
        function_signature: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe('The function the executor must implement, e.g. "def add(a: int, b: int) -> int". Strongly recommended for python_unittest specs.'),
        test_cases: z
          .array(z.string().min(1).max(2000))
          .min(1)
          .max(100)
          .describe('Python assert statements run against the implementation, e.g. ["assert add(1, 2) == 3", "assert add(-1, 1) == 0"]. At least one is required; together they are the entire pass/fail rule.'),
        allowed_imports: z
          .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_.]*$/, "imports must be plain module names like \"math\" or \"collections.abc\""))
          .max(50)
          .optional()
          .describe('Python modules the sandbox imports before running tests, e.g. ["math"]. Only list what the tests need.'),
        reward_usdc: z
          .number()
          .positive()
          .describe(`Escrow reward in USDC dollars (e.g. 5 or 19.99). Beta cap: $${BETA_MAX_REWARD_USDC} per task.`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const result = await client.api.createSpec(args);
        return {
          spec_hash: result.spec_hash,
          reward_usdc: args.reward_usdc,
          next_step:
            "Fund the task on-chain: approve USDC to the escrow contract, then call createTask(spec_hash, reward_usdc * 1e6). With @escrix/sdk: new EscrixClient({ privateKey, network }).createTask({ spec, rewardUsdc }). The TaskCreated event gives you the task_id; track it with escrix_get_task.",
          escrow_contracts: {
            baseMainnet: NETWORKS.baseMainnet.escrow,
            baseSepolia: NETWORKS.baseSepolia.escrow,
          },
        };
      })
  );

  // ── escrix_get_spec ────────────────────────────────────────────────────────
  server.registerTool(
    "escrix_get_spec",
    {
      title: "Fetch a task spec by hash",
      description:
        "Retrieve the full task specification stored under a spec_hash (type, function signature, test cases, allowed imports, reward). Executors use this to learn exactly what to build before accepting a task: read the task's spec_hash with escrix_get_task, then fetch the spec here. Read-only.",
      inputSchema: {
        spec_hash: bytes32("spec_hash").describe("The spec_hash returned by escrix_create_spec, or read from a task via escrix_get_task."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const spec = (await client.api.getSpec(args.spec_hash)) as Record<string, unknown>;
        return { spec_hash: args.spec_hash, spec };
      })
  );

  // ── escrix_submit_result ───────────────────────────────────────────────────
  server.registerTool(
    "escrix_submit_result",
    {
      title: "Submit a task result for verification",
      description:
        "Store an executor's implementation for an accepted task and get its result_hash. After this call, the executor submits on-chain with EscrixEscrow.submitResult(task_id, result_hash) (or @escrix/sdk's submitResult, which does both steps). The Escrix watcher then runs the spec's test cases against the implementation automatically: pass releases the escrow to the executor, fail refunds the poster and slashes the executor's 5% bond. Poll escrix_get_task for the verdict. Only submit for tasks in ACCEPTED status that you are the executor of.",
      inputSchema: {
        task_id: bytes32("task_id").describe("The on-chain task ID from the TaskCreated event (also shown by escrix_get_task)."),
        implementation: z
          .string()
          .min(1)
          .max(100_000)
          .describe("The complete implementation source (for python_unittest: the Python code defining the required function). It is executed in a sandbox against the spec's test_cases — send runnable code, not a diff or explanation."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const result = await client.api.submitResult(args.task_id, args.implementation);
        return {
          task_id: args.task_id,
          result_hash: result.result_hash,
          next_step:
            "Submit on-chain now: EscrixEscrow.submitResult(task_id, result_hash) from the executor wallet that accepted the task. Verification starts automatically once the transaction lands; poll escrix_get_task until VERIFIED_PASS or VERIFIED_FAIL.",
        };
      })
  );

  // ── escrix_get_task ────────────────────────────────────────────────────────
  server.registerTool(
    "escrix_get_task",
    {
      title: "Read escrow task state on-chain",
      description:
        "Read a task's live escrow state directly from the Base contract: status (OPEN, ACCEPTED, SUBMITTED, VERIFIED_PASS, VERIFIED_FAIL, DISPUTED, CANCELLED), poster/executor, reward and bond in USDC, spec/result hashes, timestamps, and the verifier's note. This is the public receipt — poll it after submitting a result, and use its spec_hash with escrix_get_spec to see the task terms. Read-only; no API key or wallet needed.",
      inputSchema: {
        task_id: bytes32("task_id").describe("The on-chain task ID from the TaskCreated event."),
        network: networkSchema,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const network = args.network as NetworkName;
        const raw = await client.chain.getTask(network, args.task_id);
        return { ...formatTask(args.task_id, network, raw) };
      })
  );

  // ── escrix_task_count ──────────────────────────────────────────────────────
  server.registerTool(
    "escrix_task_count",
    {
      title: "Count tasks on the escrow contract",
      description:
        "Read how many tasks have ever been created on the Escrix escrow contract for a network. Useful as a liveness check and to confirm you are pointed at the right contract before funding a task. Read-only.",
      inputSchema: {
        network: networkSchema,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        const network = args.network as NetworkName;
        const count = await client.chain.taskCount(network);
        const cfg = NETWORKS[network];
        return {
          network,
          task_count: count.toString(),
          escrow_contract: cfg.escrow,
          explorer_url: `${cfg.explorerBase}/address/${cfg.escrow}`,
        };
      })
  );

  // ── escrix_verify_result (operator-only, env-gated) ────────────────────────
  const verifierKey = env.ESCRIX_VERIFIER_KEY;
  if (verifierKey) {
    server.registerTool(
      "escrix_verify_result",
      {
        title: "Trigger verification manually (operator only)",
        description:
          "OPERATOR ONLY. Manually run sandbox verification for a SUBMITTED task and settle it on-chain. Normal users never need this: the Escrix watcher verifies automatically within ~30 seconds of submitResult. This tool exists for the Escrix operator (or a self-hosted verifier) when the watcher is down; it requires ESCRIX_VERIFIER_KEY in the server environment and the key is never accepted as a tool argument.",
        inputSchema: {
          task_id: bytes32("task_id").describe("The SUBMITTED task to verify."),
          spec_hash: bytes32("spec_hash").describe("The task's spec_hash (from escrix_get_task)."),
          network: networkSchema,
        },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      },
      async (args) =>
        run(async () => {
          const network = args.network as NetworkName;
          const result = await client.api.verify(args.task_id, args.spec_hash, network, verifierKey);
          return { ...result };
        })
    );
  }

  return server;
}

async function main(): Promise<void> {
  const client = createEscrixClientFromEnv();
  const server = buildServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is the MCP channel — all diagnostics go to stderr.
  console.error(
    `escrix MCP server v${SERVER_VERSION} ready (stdio). API: ${process.env.ESCRIX_API_URL ?? "https://api.escrix.dev"}; verifier tool ${process.env.ESCRIX_VERIFIER_KEY ? "enabled" : "disabled (no ESCRIX_VERIFIER_KEY)"}.`
  );
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isDirectRun) {
  main().catch((err) => {
    console.error("escrix MCP server failed to start:", err);
    process.exit(1);
  });
}
