// Live read-only smoke test: spawns the built MCP server over stdio and calls
// only read tools against the production API / Base RPCs.
// No writes: escrix_create_spec, escrix_submit_result and escrix_verify_result
// are never invoked here (covered by mocked unit tests instead).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "..", "dist", "index.js");

// Sepolia task settled VERIFIED_PASS during the 2026-12-04 watcher test.
const SEPOLIA_TASK_ID = "0xa109ecde2a7f7af70baca4c8137c96223d3da1a92915c884cdafc8bd4a072350";
const NONEXISTENT_TASK_ID = "0x" + "00".repeat(31) + "01";

function parseToolJson(result) {
  const text = result.content?.find((c) => c.type === "text")?.text ?? "";
  return JSON.parse(text);
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  env: { ...process.env },
  stderr: "inherit",
});
const client = new Client({ name: "escrix-live-test", version: "0.1.0" });

try {
  await client.connect(transport);

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  console.log("tools/list:", names.join(", "));
  assert.deepEqual(names, [
    "escrix_create_spec",
    "escrix_get_spec",
    "escrix_get_task",
    "escrix_health",
    "escrix_submit_result",
    "escrix_task_count",
  ]);
  assert.ok(!names.includes("escrix_verify_result"), "verifier tool must stay hidden without ESCRIX_VERIFIER_KEY");
  console.log("PASS tools/list (6 public tools, verifier tool gated off)");

  const health = parseToolJson(await client.callTool({ name: "escrix_health", arguments: {} }));
  assert.equal(health.status, "ok");
  assert.equal(health.contract, "0x26031eF27DC648E18d53858197EfA03Bdd1Ba01a");
  console.log(
    `PASS escrix_health live: status=${health.status} chain=${health.chain} ` +
      `mainnet watcher block=${health.watcher.baseMainnet.lastScannedBlock} pending=${health.watcher.baseMainnet.pending}`
  );

  const mainnetCount = parseToolJson(
    await client.callTool({ name: "escrix_task_count", arguments: { network: "baseMainnet" } })
  );
  assert.match(mainnetCount.task_count, /^\d+$/);
  console.log(`PASS escrix_task_count baseMainnet live: ${mainnetCount.task_count} tasks`);

  const sepoliaCount = parseToolJson(
    await client.callTool({ name: "escrix_task_count", arguments: { network: "baseSepolia" } })
  );
  assert.match(sepoliaCount.task_count, /^\d+$/);
  console.log(`PASS escrix_task_count baseSepolia live: ${sepoliaCount.task_count} tasks`);

  const task = parseToolJson(
    await client.callTool({
      name: "escrix_get_task",
      arguments: { task_id: SEPOLIA_TASK_ID, network: "baseSepolia" },
    })
  );
  assert.equal(task.status, "VERIFIED_PASS");
  assert.equal(task.reward_usdc, "1");
  console.log(
    `PASS escrix_get_task baseSepolia live: status=${task.status} reward=${task.reward_usdc} USDC ` +
      `poster=${task.poster} verified_at=${task.verified_at}`
  );

  const specResult = parseToolJson(
    await client.callTool({ name: "escrix_get_spec", arguments: { spec_hash: task.spec_hash } })
  );
  assert.equal(specResult.spec_hash, task.spec_hash);
  assert.ok(Array.isArray(specResult.spec.test_cases) && specResult.spec.test_cases.length > 0);
  console.log(
    `PASS escrix_get_spec live: type=${specResult.spec.type} test_cases=${specResult.spec.test_cases.length} ` +
      `function_signature=${JSON.stringify(specResult.spec.function_signature)}`
  );

  const missing = await client.callTool({
    name: "escrix_get_task",
    arguments: { task_id: NONEXISTENT_TASK_ID, network: "baseMainnet" },
  });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /No task .* exists on Base mainnet/);
  console.log("PASS escrix_get_task not-found live: helpful TASK_NOT_FOUND error");

  const invalid = await client.callTool({
    name: "escrix_get_task",
    arguments: { task_id: "0x1234", network: "baseMainnet" },
  });
  assert.equal(invalid.isError, true);
  console.log("PASS input validation live: malformed task_id rejected by schema");

  console.log("\nAll live read-only checks passed. No production writes were made.");
} finally {
  await client.close();
}
