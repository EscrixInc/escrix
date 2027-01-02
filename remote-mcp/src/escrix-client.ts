/**
 * Thin Escrix client for the remote MCP server.
 *
 * NOTE (merge step): when this directory lands in the EscrixInc/escrix repo as
 * remote-mcp/, replace this file with an import of the shared client core from
 * ../mcp-server/src/escrix.ts so the stdio and remote servers cannot drift.
 * It is duplicated here only because this build was prepared outside the repo.
 *
 * Two planes, same as the stdio server:
 *  - Off-chain API (https://api.escrix.dev): spec storage.
 *  - On-chain reads (Base via public RPC): escrow task state.
 * Never signs transactions, never moves funds, holds no keys.
 */

import { Contract, JsonRpcProvider } from "ethers";

export const DEFAULT_API_URL = "https://api.escrix.dev";
export const BETA_MAX_REWARD_USDC = 100;

export type NetworkName = "baseMainnet" | "baseSepolia";

export const NETWORKS: Record<
  NetworkName,
  { chainId: number; escrow: string; defaultRpcUrl: string; explorerBase: string; label: string }
> = {
  baseMainnet: {
    chainId: 8453,
    escrow: "0x26031eF27DC648E18d53858197EfA03Bdd1Ba01a",
    defaultRpcUrl: "https://base-rpc.publicnode.com",
    explorerBase: "https://basescan.org",
    label: "Base mainnet",
  },
  baseSepolia: {
    chainId: 84532,
    escrow: "0x51F74f85dccD5F5048e2De44A6F4221Fc7c20574",
    defaultRpcUrl: "https://base-sepolia-rpc.publicnode.com",
    explorerBase: "https://sepolia.basescan.org",
    label: "Base Sepolia (testnet)",
  },
};

const TASK_STATUS_NAMES: Record<number, string> = {
  0: "OPEN",
  1: "ACCEPTED",
  2: "SUBMITTED",
  3: "VERIFIED_PASS",
  4: "VERIFIED_FAIL",
  5: "DISPUTED",
  6: "CANCELLED",
};

const ESCROW_READ_ABI = [
  "function getTask(bytes32 taskId) external view returns (tuple(address poster, address executor, uint256 rewardUsdc, uint256 executorBond, bytes32 specHash, bytes32 resultHash, uint8 status, uint256 createdAt, uint256 acceptedAt, uint256 verifiedAt, string verifierNote))",
  "function taskCount() external view returns (uint256)",
  "event TaskCreated(bytes32 indexed taskId, address poster, uint256 rewardUsdc, bytes32 specHash)",
];

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
export const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;

export class EscrixError extends Error {}

function assertBytes32(value: string, field: string): void {
  if (!BYTES32_RE.test(value)) {
    throw new EscrixError(
      `${field} must be a 0x-prefixed 32-byte hex string (66 characters), got "${value}".`
    );
  }
}

function formatUsdc(raw: bigint): string {
  const whole = raw / 1_000_000n;
  const frac = (raw % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

function unixToIso(seconds: bigint): string | null {
  return seconds === 0n ? null : new Date(Number(seconds) * 1000).toISOString();
}

export interface TaskSpecInput {
  type: string;
  function_signature?: string;
  test_cases: string[];
  allowed_imports?: string[];
  reward_usdc: number;
}

export function createClient(env: NodeJS.ProcessEnv = process.env) {
  const apiUrl = (env.ESCRIX_API_URL ?? DEFAULT_API_URL).replace(/\/$/, "");
  const rpcUrls: Record<NetworkName, string> = {
    baseMainnet: env.ESCRIX_BASE_RPC_URL ?? NETWORKS.baseMainnet.defaultRpcUrl,
    baseSepolia: env.ESCRIX_BASE_SEPOLIA_RPC_URL ?? NETWORKS.baseSepolia.defaultRpcUrl,
  };
  const contracts = new Map<NetworkName, Contract>();

  function contractFor(network: NetworkName): Contract {
    let c = contracts.get(network);
    if (!c) {
      c = new Contract(NETWORKS[network].escrow, ESCROW_READ_ABI, new JsonRpcProvider(rpcUrls[network]));
      contracts.set(network, c);
    }
    return c;
  }

  async function apiRequest(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
    let res: Response;
    try {
      res = await fetch(`${apiUrl}${path}`, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new EscrixError(`Could not reach the Escrix API at ${apiUrl}${path} (${err instanceof Error ? err.message : String(err)}).`);
    }
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new EscrixError(`Escrix API returned non-JSON (HTTP ${res.status}) for ${method} ${path}.`);
    }
    if (!res.ok) {
      throw new EscrixError(`Escrix API ${method} ${path} failed: ${typeof json?.error === "string" ? json.error : `HTTP ${res.status}`}`);
    }
    return json;
  }

  return {
    health: () => apiRequest("GET", "/health"),

    async createSpec(spec: TaskSpecInput): Promise<{ spec_hash: string }> {
      if (!Number.isFinite(spec.reward_usdc) || spec.reward_usdc <= 0) {
        throw new EscrixError(`reward_usdc must be a positive number of USDC, got ${spec.reward_usdc}.`);
      }
      if (spec.reward_usdc > BETA_MAX_REWARD_USDC) {
        throw new EscrixError(
          `reward_usdc ${spec.reward_usdc} exceeds the Escrix beta cap of $${BETA_MAX_REWARD_USDC} per task (unaudited contract). Split larger work into tasks of $${BETA_MAX_REWARD_USDC} or less.`
        );
      }
      const body: Record<string, unknown> = {
        type: spec.type,
        test_cases: spec.test_cases,
        reward_usdc: spec.reward_usdc,
      };
      if (spec.function_signature !== undefined) body.function_signature = spec.function_signature;
      if (spec.allowed_imports !== undefined) body.allowed_imports = spec.allowed_imports;
      const json = await apiRequest("POST", "/v1/specs", body);
      if (typeof json?.spec_hash !== "string") throw new EscrixError("Escrix API did not return a spec_hash.");
      return json;
    },

    async getSpec(specHash: string): Promise<unknown> {
      assertBytes32(specHash, "spec_hash");
      return apiRequest("GET", `/v1/specs/${specHash}`);
    },

    async getTask(network: NetworkName, taskId: string): Promise<Record<string, unknown>> {
      assertBytes32(taskId, "task_id");
      let t: any;
      try {
        t = await contractFor(network).getTask(taskId);
      } catch (err) {
        throw new EscrixError(`On-chain read failed on ${NETWORKS[network].label} (${err instanceof Error ? (err as any).shortMessage || err.message : String(err)}). Retry shortly.`);
      }
      if (String(t.poster).toLowerCase() === ZERO_ADDRESS) {
        throw new EscrixError(`No task ${taskId} exists on ${NETWORKS[network].label}. Check the ID and network (baseMainnet vs baseSepolia).`);
      }
      const status = TASK_STATUS_NAMES[Number(t.status)] ?? `UNKNOWN(${Number(t.status)})`;
      return {
        task_id: taskId,
        network,
        status,
        status_code: Number(t.status),
        poster: t.poster,
        executor: t.executor,
        reward_usdc: formatUsdc(BigInt(t.rewardUsdc)),
        executor_bond_usdc: formatUsdc(BigInt(t.executorBond)),
        spec_hash: t.specHash,
        result_hash: t.resultHash,
        created_at: unixToIso(BigInt(t.createdAt)),
        accepted_at: unixToIso(BigInt(t.acceptedAt)),
        verified_at: unixToIso(BigInt(t.verifiedAt)),
        verifier_note: t.verifierNote ?? "",
        escrow_contract: NETWORKS[network].escrow,
        explorer_url: `${NETWORKS[network].explorerBase}/address/${NETWORKS[network].escrow}`,
      };
    },


    async submitResult(network: NetworkName, taskId: string, implementation: string): Promise<Record<string, unknown>> {
      assertBytes32(taskId, "task_id");
      if (!implementation || implementation.length > 100_000) {
        throw new EscrixError("implementation must be non-empty source code, at most 100k characters.");
      }
      // Anti-spam: only store results for tasks that exist on-chain and have
      // been accepted (bond posted). Anonymous storage for arbitrary IDs is
      // rejected here, before anything is written.
      const task = await this.getTask(network, taskId);
      if (task.status !== "ACCEPTED") {
        throw new EscrixError(
          `Task ${taskId} is ${task.status}, not ACCEPTED. Accept it on-chain first (5% bond), then submit the result.`
        );
      }
      const json = await apiRequest("POST", "/v1/results", { task_id: taskId, implementation });
      if (typeof json?.result_hash !== "string") throw new EscrixError("Escrix API did not return a result_hash.");
      return {
        task_id: taskId,
        network,
        result_hash: json.result_hash,
        next_step: "Call EscrixEscrow.submitResult(task_id, result_hash) on-chain with the executor wallet; the watcher then verifies automatically.",
        escrow_contract: NETWORKS[network].escrow,
      };
    },

    async listOpenTasks(network: NetworkName, limit = 20): Promise<Record<string, unknown>> {
      const c = contractFor(network);
      let logs: any[] = [];
      try {
        const provider = c.runner as JsonRpcProvider;
        const latest = await provider.getBlockNumber();
        for (let to = latest; to > Math.max(0, latest - 200_000); to -= 10_000) {
          logs.push(...(await c.queryFilter(c.filters.TaskCreated(), Math.max(0, to - 9_999), to)));
        }
      } catch (err) {
        throw new EscrixError(`On-chain read failed on ${NETWORKS[network].label} (${err instanceof Error ? (err as any).shortMessage || err.message : String(err)}). Retry shortly.`);
      }
      const ids = [...new Set(logs.map((l: any) => l.args.taskId as string))];
      const open: Record<string, unknown>[] = [];
      for (const taskId of ids) {
        const t = await c.getTask(taskId);
        if (Number(t.status) !== 0) continue;
        let spec: unknown = null;
        try { spec = await apiRequest("GET", `/v1/specs/${t.specHash}`); } catch { /* spec may be missing */ }
        open.push({
          task_id: taskId,
          reward_usdc: formatUsdc(BigInt(t.rewardUsdc)),
          bond_usdc: formatUsdc((BigInt(t.rewardUsdc) * 500n) / 10_000n),
          poster: t.poster,
          spec_hash: t.specHash,
          spec,
          created_at: unixToIso(BigInt(t.createdAt)),
        });
      }
      open.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      return { network, open_count: open.length, tasks: open.slice(0, limit), board_url: "https://escrix.dev/tasks.html" };
    },

    async taskCount(network: NetworkName): Promise<bigint> {
      try {
        return BigInt(await contractFor(network).taskCount());
      } catch (err) {
        throw new EscrixError(`On-chain read failed on ${NETWORKS[network].label} (${err instanceof Error ? (err as any).shortMessage || err.message : String(err)}). Retry shortly.`);
      }
    },
  };
}

export type EscrixClient = ReturnType<typeof createClient>;
