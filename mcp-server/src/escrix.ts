/**
 * Escrix client core for the MCP server.
 *
 * Two planes:
 *  - Off-chain API (https://api.escrix.dev): spec/result storage + verification.
 *  - On-chain reads (Base via public RPC): escrow task state.
 *
 * This module never signs transactions and never moves funds. Funding a task
 * (USDC approve + createTask) and submitting a result on-chain stay with the
 * user's own wallet / @escrix/sdk; this server prepares hashes and reads state.
 */

import { Contract, JsonRpcProvider } from "ethers";

// ── Constants ────────────────────────────────────────────────────────────────

export const DEFAULT_API_URL = "https://api.escrix.dev";

/** Beta guardrail: per-task escrow is capped at $100 while the contract is unaudited. */
export const BETA_MAX_REWARD_USDC = 100;

export type NetworkName = "baseMainnet" | "baseSepolia";

export interface NetworkConfig {
  chainId: number;
  escrow: string;
  defaultRpcUrl: string;
  explorerBase: string;
  label: string;
}

export const NETWORKS: Record<NetworkName, NetworkConfig> = {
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

export const TASK_STATUS_NAMES: Record<number, string> = {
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
];

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
export const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;

// ── Errors ───────────────────────────────────────────────────────────────────

export class EscrixError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "EscrixError";
    this.code = code;
  }
}

// ── Types ────────────────────────────────────────────────────────────────────

export interface TaskSpecInput {
  type: string;
  function_signature?: string;
  test_cases: string[];
  allowed_imports?: string[];
  reward_usdc: number;
}

export interface CreateSpecResult {
  spec_hash: string;
  message?: string;
  next_step?: string;
}

export interface SubmitResultResult {
  result_hash: string;
  message?: string;
  next_step?: string;
}

export interface VerifyResult {
  task_id: string;
  network: string;
  passed: boolean;
  note: string;
  result_hash: string;
  onchain_tx: string | null;
  message?: string;
}

export interface RawTask {
  poster: string;
  executor: string;
  rewardUsdc: bigint;
  executorBond: bigint;
  specHash: string;
  resultHash: string;
  status: number;
  createdAt: bigint;
  acceptedAt: bigint;
  verifiedAt: bigint;
  verifierNote: string;
}

export interface FormattedTask {
  task_id: string;
  network: NetworkName;
  status: string;
  status_code: number;
  poster: string;
  executor: string;
  reward_usdc: string;
  reward_raw: string;
  executor_bond_usdc: string;
  executor_bond_raw: string;
  spec_hash: string;
  result_hash: string;
  created_at: string | null;
  accepted_at: string | null;
  verified_at: string | null;
  verifier_note: string;
  escrow_contract: string;
  explorer_url: string;
  next_step: string;
}

// ── Validation helpers ───────────────────────────────────────────────────────

export function assertBytes32(value: string, field: string): void {
  if (!BYTES32_RE.test(value)) {
    throw new EscrixError(
      "INVALID_BYTES32",
      `${field} must be a 0x-prefixed 32-byte hex string (66 characters), got "${value}". ` +
        `Copy it exactly from the createTask transaction event or the spec_hash returned by escrix_create_spec.`
    );
  }
}

export function assertRewardWithinBetaCap(rewardUsdc: number): void {
  if (!Number.isFinite(rewardUsdc) || rewardUsdc <= 0) {
    throw new EscrixError(
      "INVALID_REWARD",
      `reward_usdc must be a positive number of USDC (e.g. 5 or 19.99), got ${rewardUsdc}.`
    );
  }
  if (rewardUsdc > BETA_MAX_REWARD_USDC) {
    throw new EscrixError(
      "BETA_CAP_EXCEEDED",
      `reward_usdc ${rewardUsdc} exceeds the Escrix beta cap of $${BETA_MAX_REWARD_USDC} per task. ` +
        `The escrow contract is not yet audited, so beta tasks are capped at $${BETA_MAX_REWARD_USDC}. ` +
        `Split larger work into multiple tasks of $${BETA_MAX_REWARD_USDC} or less.`
    );
  }
}

// ── Formatting helpers ───────────────────────────────────────────────────────

/** Format a 6-decimal USDC integer amount as a decimal string (no float rounding). */
export function formatUsdc(raw: bigint): string {
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  const body = frac ? `${whole}.${frac}` : whole.toString();
  return negative ? `-${body}` : body;
}

function unixToIso(seconds: bigint): string | null {
  if (seconds === 0n) return null;
  return new Date(Number(seconds) * 1000).toISOString();
}

const NEXT_STEP_BY_STATUS: Record<string, string> = {
  OPEN: "Task is funded and waiting for an executor. An executor accepts by calling acceptTask(taskId) on the escrow contract (deposits a 5% bond).",
  ACCEPTED:
    "An executor has accepted and bonded. Next: the executor submits its implementation with escrix_submit_result, then calls submitResult(taskId, result_hash) on-chain.",
  SUBMITTED:
    "Result submitted on-chain. The Escrix watcher verifies automatically (usually within a minute); poll escrix_get_task until the status becomes VERIFIED_PASS or VERIFIED_FAIL.",
  VERIFIED_PASS:
    "Verification passed and the escrow released USDC to the executor. The receipt is final; a dispute may be raised within 24h of verification.",
  VERIFIED_FAIL:
    "Verification failed: the poster was refunded and the executor bond was slashed. A dispute may be raised within 24h of verification.",
  DISPUTED: "A dispute is open on this task. Settlement follows the dispute flow with funds still in escrow.",
  CANCELLED: "Task was cancelled and the poster refunded. No further action is possible on this task.",
};

export function formatTask(taskId: string, network: NetworkName, raw: RawTask): FormattedTask {
  const cfg = NETWORKS[network];
  const statusName = TASK_STATUS_NAMES[raw.status] ?? `UNKNOWN(${raw.status})`;
  return {
    task_id: taskId,
    network,
    status: statusName,
    status_code: raw.status,
    poster: raw.poster,
    executor: raw.executor,
    reward_usdc: formatUsdc(raw.rewardUsdc),
    reward_raw: raw.rewardUsdc.toString(),
    executor_bond_usdc: formatUsdc(raw.executorBond),
    executor_bond_raw: raw.executorBond.toString(),
    spec_hash: raw.specHash,
    result_hash: raw.resultHash,
    created_at: unixToIso(raw.createdAt),
    accepted_at: unixToIso(raw.acceptedAt),
    verified_at: unixToIso(raw.verifiedAt),
    verifier_note: raw.verifierNote,
    escrow_contract: cfg.escrow,
    explorer_url: `${cfg.explorerBase}/address/${cfg.escrow}`,
    next_step: NEXT_STEP_BY_STATUS[statusName] ?? "Poll escrix_get_task for the latest state.",
  };
}

// ── Off-chain API client ─────────────────────────────────────────────────────

export interface ApiClientOptions {
  baseUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface EscrixApiClient {
  health(): Promise<unknown>;
  createSpec(spec: TaskSpecInput): Promise<CreateSpecResult>;
  getSpec(specHash: string): Promise<unknown>;
  submitResult(taskId: string, implementation: string): Promise<SubmitResultResult>;
  verify(taskId: string, specHash: string, network: NetworkName, verifierKey: string): Promise<VerifyResult>;
}

export function createApiClient(options: ApiClientOptions = {}): EscrixApiClient {
  const baseUrl = (options.baseUrl ?? DEFAULT_API_URL).replace(/\/$/, "");
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  async function request(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
    const url = `${baseUrl}${path}`;
    let res: Response;
    try {
      res = await fetchFn(url, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new EscrixError(
        "API_UNREACHABLE",
        `Could not reach the Escrix API at ${url} (${detail}). Check your network connection, or set ESCRIX_API_URL if you run a different API deployment.`
      );
    }

    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new EscrixError(
        "API_BAD_RESPONSE",
        `Escrix API returned a non-JSON response (HTTP ${res.status}) for ${method} ${path}: ${text.slice(0, 200)}`
      );
    }

    if (!res.ok) {
      const apiError = typeof json?.error === "string" ? json.error : `HTTP ${res.status}`;
      throw new EscrixError("API_ERROR", `Escrix API ${method} ${path} failed: ${apiError}`);
    }
    return json;
  }

  return {
    async health() {
      return request("GET", "/health");
    },

    async createSpec(spec) {
      assertRewardWithinBetaCap(spec.reward_usdc);
      // The API expects the spec itself as the body — do NOT wrap it in a "spec" key.
      const body: Record<string, unknown> = {
        type: spec.type,
        test_cases: spec.test_cases,
        reward_usdc: spec.reward_usdc,
      };
      if (spec.function_signature !== undefined) body.function_signature = spec.function_signature;
      if (spec.allowed_imports !== undefined) body.allowed_imports = spec.allowed_imports;
      const json = await request("POST", "/v1/specs", body);
      if (typeof json?.spec_hash !== "string") {
        throw new EscrixError("API_BAD_RESPONSE", "Escrix API did not return a spec_hash for the created spec.");
      }
      return json as CreateSpecResult;
    },

    async getSpec(specHash) {
      assertBytes32(specHash, "spec_hash");
      try {
        return await request("GET", `/v1/specs/${specHash}`);
      } catch (err) {
        if (err instanceof EscrixError && err.message.includes("Spec not found")) {
          throw new EscrixError(
            "SPEC_NOT_FOUND",
            `No spec found for ${specHash}. Specs are stored when a poster calls escrix_create_spec (or POST /v1/specs); check the hash for typos, and note specs are content-addressed so any change to the spec produces a different hash.`
          );
        }
        throw err;
      }
    },

    async submitResult(taskId, implementation) {
      assertBytes32(taskId, "task_id");
      const json = await request("POST", "/v1/results", {
        task_id: taskId,
        implementation,
      });
      if (typeof json?.result_hash !== "string") {
        throw new EscrixError("API_BAD_RESPONSE", "Escrix API did not return a result_hash for the submitted result.");
      }
      return json as SubmitResultResult;
    },

    async verify(taskId, specHash, network, verifierKey) {
      assertBytes32(taskId, "task_id");
      assertBytes32(specHash, "spec_hash");
      return request("POST", "/v1/verify", {
        task_id: taskId,
        spec_hash: specHash,
        verifier_key: verifierKey,
        network,
      }) as Promise<VerifyResult>;
    },
  };
}

// ── On-chain reader ──────────────────────────────────────────────────────────

export interface ChainReader {
  getTask(network: NetworkName, taskId: string): Promise<RawTask>;
  taskCount(network: NetworkName): Promise<bigint>;
}

export interface ChainReaderOptions {
  rpcUrls?: Partial<Record<NetworkName, string>>;
  /** Test hook: build the read contract for a network. */
  contractFactory?: (network: NetworkName) => {
    getTask(taskId: string): Promise<any>;
    taskCount(): Promise<bigint>;
  };
}

export function createChainReader(options: ChainReaderOptions = {}): ChainReader {
  const contracts = new Map<NetworkName, ReturnType<NonNullable<ChainReaderOptions["contractFactory"]>>>();

  function contractFor(network: NetworkName) {
    const cached = contracts.get(network);
    if (cached) return cached;
    let contract: ReturnType<NonNullable<ChainReaderOptions["contractFactory"]>>;
    if (options.contractFactory) {
      contract = options.contractFactory(network);
    } else {
      const cfg = NETWORKS[network];
      const rpcUrl = options.rpcUrls?.[network] ?? cfg.defaultRpcUrl;
      const provider = new JsonRpcProvider(rpcUrl);
      contract = new Contract(cfg.escrow, ESCROW_READ_ABI, provider) as any;
    }
    contracts.set(network, contract);
    return contract;
  }

  function wrapChainError(network: NetworkName, err: unknown): EscrixError {
    const detail =
      err instanceof Error ? (err as any).shortMessage || err.message : String(err);
    return new EscrixError(
      "CHAIN_READ_FAILED",
      `On-chain read failed on ${NETWORKS[network].label} (${detail}). The public RPC may be rate-limited or down; retry shortly or set ESCRIX_${network === "baseMainnet" ? "BASE" : "BASE_SEPOLIA"}_RPC_URL to your own RPC endpoint.`
    );
  }

  return {
    async getTask(network, taskId) {
      assertBytes32(taskId, "task_id");
      let t: any;
      try {
        t = await contractFor(network).getTask(taskId);
      } catch (err) {
        throw wrapChainError(network, err);
      }
      const raw: RawTask = {
        poster: t.poster,
        executor: t.executor,
        rewardUsdc: BigInt(t.rewardUsdc),
        executorBond: BigInt(t.executorBond),
        specHash: t.specHash,
        resultHash: t.resultHash,
        status: Number(t.status),
        createdAt: BigInt(t.createdAt),
        acceptedAt: BigInt(t.acceptedAt),
        verifiedAt: BigInt(t.verifiedAt),
        verifierNote: t.verifierNote ?? "",
      };
      if (raw.poster.toLowerCase() === ZERO_ADDRESS) {
        throw new EscrixError(
          "TASK_NOT_FOUND",
          `No task ${taskId} exists on ${NETWORKS[network].label}. Task IDs come from the TaskCreated event of createTask(); check the ID and that you picked the right network (baseMainnet vs baseSepolia).`
        );
      }
      return raw;
    },

    async taskCount(network) {
      try {
        return BigInt(await contractFor(network).taskCount());
      } catch (err) {
        throw wrapChainError(network, err);
      }
    },
  };
}

// ── Combined client used by the MCP tools ────────────────────────────────────

export interface EscrixClient {
  api: EscrixApiClient;
  chain: ChainReader;
}

export function createEscrixClientFromEnv(env: NodeJS.ProcessEnv = process.env): EscrixClient {
  return {
    api: createApiClient({ baseUrl: env.ESCRIX_API_URL }),
    chain: createChainReader({
      rpcUrls: {
        baseMainnet: env.ESCRIX_BASE_RPC_URL,
        baseSepolia: env.ESCRIX_BASE_SEPOLIA_RPC_URL,
      },
    }),
  };
}
