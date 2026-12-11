// Unit tests for the Escrix MCP server core.
// Write paths (createSpec / submitResult / verify) run against a mocked fetch —
// no production API writes, no on-chain transactions.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BETA_MAX_REWARD_USDC,
  EscrixError,
  createApiClient,
  createChainReader,
  formatTask,
  formatUsdc,
} from "../dist/escrix.js";

const TASK_ID = "0xa109ecde2a7f7af70baca4c8137c96223d3da1a92915c884cdafc8bd4a072350";
const SPEC_HASH = "0x" + "ab".repeat(32);

function mockFetch(handler) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return { fetchFn, calls };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

test("createSpec posts the spec itself (no 'spec' wrapper) and returns spec_hash", async () => {
  const { fetchFn, calls } = mockFetch(async () =>
    jsonResponse(200, { spec_hash: SPEC_HASH, message: "ok", next_step: "createTask" })
  );
  const api = createApiClient({ fetchFn });
  const spec = {
    type: "python_unittest",
    function_signature: "def add(a: int, b: int) -> int",
    test_cases: ["assert add(1, 2) == 3"],
    allowed_imports: ["math"],
    reward_usdc: 20,
  };
  const result = await api.createSpec(spec);
  assert.equal(result.spec_hash, SPEC_HASH);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.escrix.dev/v1/specs");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.spec, undefined, "body must not wrap the spec in a 'spec' key");
  assert.deepEqual(body, spec);
});

test("createSpec enforces the beta $100 cap before any network call", async () => {
  const { fetchFn, calls } = mockFetch(async () => jsonResponse(200, { spec_hash: SPEC_HASH }));
  const api = createApiClient({ fetchFn });
  await assert.rejects(
    api.createSpec({ type: "python_unittest", test_cases: ["assert True"], reward_usdc: BETA_MAX_REWARD_USDC + 1 }),
    (err) => err instanceof EscrixError && err.code === "BETA_CAP_EXCEEDED" && /cap/.test(err.message)
  );
  assert.equal(calls.length, 0, "over-cap spec must never reach the API");
});

test("createSpec rejects non-positive rewards", async () => {
  const api = createApiClient({ fetchFn: async () => jsonResponse(200, {}) });
  await assert.rejects(
    api.createSpec({ type: "python_unittest", test_cases: ["assert True"], reward_usdc: 0 }),
    (err) => err instanceof EscrixError && err.code === "INVALID_REWARD"
  );
});

test("getSpec returns the stored spec and maps 404 to a helpful error", async () => {
  const spec = { type: "python_unittest", test_cases: ["assert add(1,2)==3"], reward_usdc: 5 };
  const ok = createApiClient({ fetchFn: async () => jsonResponse(200, spec) });
  assert.deepEqual(await ok.getSpec(SPEC_HASH), spec);

  const missing = createApiClient({ fetchFn: async () => jsonResponse(404, { error: "Spec not found" }) });
  await assert.rejects(
    missing.getSpec(SPEC_HASH),
    (err) => err instanceof EscrixError && err.code === "SPEC_NOT_FOUND" && /content-addressed/.test(err.message)
  );
});

test("getSpec validates the hash format locally", async () => {
  const api = createApiClient({ fetchFn: async () => jsonResponse(200, {}) });
  await assert.rejects(
    api.getSpec("not-a-hash"),
    (err) => err instanceof EscrixError && err.code === "INVALID_BYTES32"
  );
});

test("submitResult posts {task_id, implementation} and returns result_hash", async () => {
  const resultHash = "0x" + "cd".repeat(32);
  const { fetchFn, calls } = mockFetch(async () => jsonResponse(200, { result_hash: resultHash }));
  const api = createApiClient({ fetchFn });
  const result = await api.submitResult(TASK_ID, "def add(a, b):\n    return a + b\n");
  assert.equal(result.result_hash, resultHash);
  assert.equal(calls[0].url, "https://api.escrix.dev/v1/results");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    task_id: TASK_ID,
    implementation: "def add(a, b):\n    return a + b\n",
  });
});

test("verify sends the operator key from the caller, never from tool input shape", async () => {
  const { fetchFn, calls } = mockFetch(async () =>
    jsonResponse(200, { task_id: TASK_ID, network: "baseSepolia", passed: true, note: "All test cases passed", result_hash: SPEC_HASH, onchain_tx: null })
  );
  const api = createApiClient({ fetchFn });
  const out = await api.verify(TASK_ID, SPEC_HASH, "baseSepolia", "test-operator-key");
  assert.equal(out.passed, true);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    task_id: TASK_ID,
    spec_hash: SPEC_HASH,
    verifier_key: "test-operator-key",
    network: "baseSepolia",
  });
});

test("API network failure surfaces as API_UNREACHABLE with guidance", async () => {
  const api = createApiClient({
    fetchFn: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(
    api.health(),
    (err) => err instanceof EscrixError && err.code === "API_UNREACHABLE" && /ESCRIX_API_URL/.test(err.message)
  );
});

test("formatUsdc renders 6-decimal amounts without float rounding", () => {
  assert.equal(formatUsdc(0n), "0");
  assert.equal(formatUsdc(1n), "0.000001");
  assert.equal(formatUsdc(500_000n), "0.5");
  assert.equal(formatUsdc(1_000_000n), "1");
  assert.equal(formatUsdc(19_990_000n), "19.99");
  assert.equal(formatUsdc(100_000_000n), "100");
});

const RAW_TASK = {
  poster: "0x1111111111111111111111111111111111111111",
  executor: "0x2222222222222222222222222222222222222222",
  rewardUsdc: 20_000_000n,
  executorBond: 1_000_000n,
  specHash: SPEC_HASH,
  resultHash: "0x" + "ef".repeat(32),
  status: 3,
  createdAt: 1_796_000_000n,
  acceptedAt: 1_796_000_100n,
  verifiedAt: 1_796_000_200n,
  verifierNote: "All test cases passed",
};

test("formatTask maps status, amounts, timestamps and next step", () => {
  const formatted = formatTask(TASK_ID, "baseSepolia", RAW_TASK);
  assert.equal(formatted.status, "VERIFIED_PASS");
  assert.equal(formatted.status_code, 3);
  assert.equal(formatted.reward_usdc, "20");
  assert.equal(formatted.executor_bond_usdc, "1");
  assert.equal(formatted.created_at, new Date(1_796_000_000 * 1000).toISOString());
  assert.match(formatted.explorer_url, /sepolia\.basescan\.org/);
  assert.match(formatted.next_step, /dispute/i);
});

test("chain reader returns tasks and counts through the injected contract", async () => {
  const chain = createChainReader({
    contractFactory: () => ({
      getTask: async () => RAW_TASK,
      taskCount: async () => 21n,
    }),
  });
  const task = await chain.getTask("baseMainnet", TASK_ID);
  assert.equal(task.status, 3);
  assert.equal(await chain.taskCount("baseMainnet"), 21n);
});

test("chain reader maps a zero-poster task to TASK_NOT_FOUND", async () => {
  const chain = createChainReader({
    contractFactory: () => ({
      getTask: async () => ({ ...RAW_TASK, poster: "0x0000000000000000000000000000000000000000" }),
      taskCount: async () => 0n,
    }),
  });
  await assert.rejects(
    chain.getTask("baseMainnet", TASK_ID),
    (err) => err instanceof EscrixError && err.code === "TASK_NOT_FOUND" && /right network/.test(err.message)
  );
});

test("chain reader wraps RPC failures with retry guidance", async () => {
  const chain = createChainReader({
    contractFactory: () => ({
      getTask: async () => {
        throw new Error("429 Too Many Requests");
      },
      taskCount: async () => 0n,
    }),
  });
  await assert.rejects(
    chain.getTask("baseMainnet", TASK_ID),
    (err) => err instanceof EscrixError && err.code === "CHAIN_READ_FAILED" && /ESCRIX_BASE_RPC_URL/.test(err.message)
  );
});
