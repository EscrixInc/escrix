/**
 * Escrix API Server
 * -----------------
 * REST API for task posting, acceptance, result submission, and verification.
 * Bridges off-chain task specs / results with the on-chain EscrixEscrow contract.
 *
 * Base URL: https://api.escrix.dev/v1
 *
 * Verification runs automatically: a watcher polls both Base Sepolia and
 * Base mainnet for ResultSubmitted events, runs the sandbox checks, and
 * calls verify() on-chain with the verifier wallet. POST /v1/verify remains
 * available for manual triggering (requires VERIFIER_KEY).
 */

const express  = require('express')
const crypto   = require('crypto')
const { ethers } = require('ethers')
const { execSync, spawn } = require('child_process')
const { Pool } = require('pg')

// ── PostgreSQL connection ─────────────────────────────────────────────────────
const pool = new Pool({ connectionString: process.env.DATABASE_URL })

async function dbGetSpec(specHash) {
  const r = await pool.query('SELECT spec FROM task_specs WHERE spec_hash=$1', [specHash])
  return r.rows[0]?.spec || null
}
async function dbSetSpec(specHash, spec) {
  await pool.query(
    'INSERT INTO task_specs(spec_hash,spec) VALUES($1,$2) ON CONFLICT(spec_hash) DO NOTHING',
    [specHash, JSON.stringify(spec)]
  )
}
async function dbGetResult(taskId) {
  const r = await pool.query('SELECT result FROM task_results WHERE task_id=$1', [taskId])
  return r.rows[0]?.result || null
}
async function dbSetResult(taskId, result) {
  await pool.query(
    'INSERT INTO task_results(task_id,result) VALUES($1,$2) ON CONFLICT(task_id) DO UPDATE SET result=$2',
    [taskId, JSON.stringify(result)]
  )
}

const app  = express()
app.use(express.json({ limit: '1mb' }))

// CORS for the escrix.dev web start page (spec store / read only surfaces)
app.use((req, res, next) => {
  const origin = req.headers.origin
  if (origin === 'https://escrix.dev' || origin === 'https://www.escrix.dev') {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204)
  next()
})

// ── Deployed contract addresses ───────────────────────────────────────────────
const CONTRACTS = {
  baseSepolia: {
    escrow: '0x51F74f85dccD5F5048e2De44A6F4221Fc7c20574',
    usdc:   '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    deployedAt: '2026-09-16',
    chainId: 84532,
    rpcUrl: process.env.SEPOLIA_RPC_URL || 'https://base-sepolia.blockpi.network/v1/rpc/public',
  },
  baseMainnet: {
    escrow: '0x26031eF27DC648E18d53858197EfA03Bdd1Ba01a',
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    chainId: 8453,
    rpcUrl: process.env.MAINNET_RPC_URL || 'https://mainnet.base.org',
  },
}

const ACTIVE_NETWORK = process.env.NETWORK || 'baseSepolia'
const CONTRACT_ADDRESS = CONTRACTS[ACTIVE_NETWORK].escrow

// ── Verifier node on-chain signers (optional — set VERIFIER_PRIVATE_KEY env var) ──
// Without this, the API only does off-chain verification and returns the verdict.
// With it, the watcher automatically calls verify() on both chains. The same
// verifier wallet address must be authorized (setVerifier) on each chain's
// escrow contract and hold a little ETH on each chain for gas.
const ESCROW_ABI = [
  'function verify(bytes32 taskId, bool passed, string calldata note) external',
  'function getTask(bytes32 taskId) external view returns (tuple(address poster, address executor, uint256 rewardUsdc, uint256 executorBond, bytes32 specHash, bytes32 resultHash, uint8 status, uint256 createdAt, uint256 acceptedAt, uint256 verifiedAt, string verifierNote))',
  'event ResultSubmitted(bytes32 indexed taskId, bytes32 resultHash)',
]

const STATUS_SUBMITTED = 2 // EscrixEscrow.Status.SUBMITTED

const chains = {}
for (const [name, cfg] of Object.entries(CONTRACTS)) {
  const provider = new ethers.JsonRpcProvider(cfg.rpcUrl)
  const readContract = new ethers.Contract(cfg.escrow, ESCROW_ABI, provider)
  let signerContract = null
  let signerAddress = null
  if (process.env.VERIFIER_PRIVATE_KEY) {
    try {
      const signer = new ethers.Wallet(process.env.VERIFIER_PRIVATE_KEY, provider)
      signerContract = new ethers.Contract(cfg.escrow, ESCROW_ABI, signer)
      signerAddress = signer.address
      console.log(`Verifier node active on ${name}: ${signerAddress}`)
    } catch (e) {
      console.warn(`VERIFIER_PRIVATE_KEY set but wallet init failed on ${name}:`, e.message)
    }
  }
  chains[name] = {
    provider,
    readContract,
    signerContract,
    signerAddress,
    lastScannedBlock: null,
    lastScanAt: null,
    lastVerified: null,
  }
}

// ── Health ────────────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  const watcher = {}
  for (const [name, c] of Object.entries(chains)) {
    watcher[name] = {
      enabled: !!c.signerContract,
      verifier: c.signerAddress,
      lastScannedBlock: c.lastScannedBlock,
      lastScanAt: c.lastScanAt,
      lastVerified: c.lastVerified,
      pending: [...pendingTasks.values()].filter(p => p.name === name).length,
    }
  }
  res.json({
    status: 'ok',
    version: '0.1.0',
    chain: ACTIVE_NETWORK,
    contract: CONTRACT_ADDRESS,
    watcher,
  })
})

// ── POST /v1/specs — Store task specification off-chain ───────────────────────
/**
 * Called by task poster before createTask() on-chain.
 * Returns specHash to pass into the smart contract.
 *
 * Body: { type, function_signature, test_cases, allowed_imports?, reward_usdc }
 */
app.post('/v1/specs', async (req, res) => {
  const spec = req.body
  if (!spec.type || !spec.test_cases) {
    return res.status(400).json({ error: 'type and test_cases are required' })
  }

  // Deterministic canonical JSON → hash (matches on-chain specHash)
  const canonical = JSON.stringify(spec, Object.keys(spec).sort())
  const specHash  = '0x' + crypto.createHash('sha3-256').update(canonical).digest('hex')

  await dbSetSpec(specHash, spec)

  res.json({
    spec_hash:  specHash,
    message:    'Use this spec_hash in createTask() on-chain',
    next_step:  'Call EscrixEscrow.createTask(spec_hash, reward_usdc) with your USDC approval',
  })
})

// ── GET /v1/specs/:specHash — Retrieve task spec ──────────────────────────────
app.get('/v1/specs/:specHash', async (req, res) => {
  const spec = await dbGetSpec(req.params.specHash)
  if (!spec) return res.status(404).json({ error: 'Spec not found' })
  res.json(spec)
})

// ── POST /v1/results — Executor submits result ────────────────────────────────
/**
 * Called by executor after completing the task.
 * Returns resultHash to pass into submitResult() on-chain.
 *
 * Body: { task_id, implementation }
 */
app.post('/v1/results', async (req, res) => {
  const { task_id, implementation } = req.body
  if (!task_id || !implementation) {
    return res.status(400).json({ error: 'task_id and implementation are required' })
  }

  const result    = { task_id, implementation, submitted_at: Date.now() }
  const canonical = JSON.stringify(result, Object.keys(result).sort())
  const resultHash = '0x' + crypto.createHash('sha3-256').update(canonical).digest('hex')

  await dbSetResult(task_id, result)

  res.json({
    result_hash: resultHash,
    message:     'Use this result_hash in submitResult() on-chain',
    next_step:   'Call EscrixEscrow.submitResult(task_id, result_hash)',
  })
})

// ── Verification core (shared by POST /v1/verify and the watcher) ─────────────
async function runVerification(taskId, specHash, networkName) {
  const spec   = await dbGetSpec(specHash)
  const result = await dbGetResult(taskId)

  if (!spec)   return { error: 'Spec not found',   httpStatus: 404 }
  if (!result) return { error: 'Result not found', httpStatus: 404 }

  // Run Python verifier sandbox (inline, no external file dependency)
  const verifyInput = JSON.stringify({ spec, result })
  const pyScript = `
import json, sys, hashlib, subprocess, tempfile, textwrap
from pathlib import Path

data   = json.loads(sys.stdin.read())
spec   = data['spec']
result = data['result']

implementation = result.get('implementation', '').strip()
test_cases     = spec.get('test_cases', [])
allowed_imports = spec.get('allowed_imports', [])

if not implementation:
    print(json.dumps({'passed': False, 'note': 'No implementation provided'}))
    sys.exit(0)

if not test_cases:
    print(json.dumps({'passed': False, 'note': 'No test cases in spec'}))
    sys.exit(0)

import_lines = '\\n'.join(f'import {m}' for m in allowed_imports)
test_lines   = '\\n'.join(f'    {t}' for t in test_cases)

test_script = f"""
{import_lines}
{implementation}
def run_tests():
{test_lines if test_lines else '    pass'}
run_tests()
print('__ESCRIX_PASS__')
"""

canonical    = json.dumps(result, sort_keys=True)
result_hash  = '0x' + hashlib.sha3_256(canonical.encode()).hexdigest()

try:
    proc = subprocess.run(['python3', '-c', test_script],
        capture_output=True, text=True, timeout=10)
    if '__ESCRIX_PASS__' in proc.stdout:
        print(json.dumps({'passed': True, 'note': 'All test cases passed', 'result_hash': result_hash}))
    else:
        detail = (proc.stderr or proc.stdout)[:400]
        print(json.dumps({'passed': False, 'note': f'Tests failed: {detail}', 'result_hash': result_hash}))
except Exception as e:
    print(json.dumps({'passed': False, 'note': str(e), 'result_hash': result_hash}))
`

  const proc = require('child_process').spawnSync(
    'python3', ['-c', pyScript],
    { input: verifyInput, encoding: 'utf-8', timeout: 30000 }
  )

  if (proc.error) throw proc.error
  if (!proc.stdout || !proc.stdout.trim()) {
    throw new Error(proc.stderr || 'Python verifier produced no output')
  }

  const outcome = JSON.parse(proc.stdout.trim())

  // Auto-call verify() on-chain if the verifier signer is configured
  let onchainTx = null
  const signerContract = chains[networkName]?.signerContract
  if (signerContract) {
    try {
      const tx = await signerContract.verify(taskId, outcome.passed, outcome.note)
      await tx.wait()
      onchainTx = tx.hash
    } catch (err) {
      console.error(`on-chain verify() failed on ${networkName}:`, err.shortMessage || err.message)
    }
  }

  return {
    task_id: taskId,
    network: networkName,
    passed: outcome.passed,
    note: outcome.note,
    result_hash: outcome.result_hash,
    onchain_tx: onchainTx,
  }
}

// ── POST /v1/verify — Trigger verification (Verifier Node only) ───────────────
/**
 * Called by authorized Escrix Verifier Node after on-chain submitResult().
 * Runs the sandbox and calls verify() on the smart contract.
 * The watcher normally does this automatically; this endpoint is the manual path.
 *
 * Body: { task_id, spec_hash, verifier_key, network? }
 */
app.post('/v1/verify', async (req, res) => {
  const { task_id, spec_hash, verifier_key, network } = req.body

  // Simple API key auth (replace with on-chain verifier node signature in prod)
  if (verifier_key !== process.env.VERIFIER_KEY) {
    return res.status(401).json({ error: 'Unauthorized verifier' })
  }

  const networkName = CONTRACTS[network] ? network : ACTIVE_NETWORK

  try {
    const out = await runVerification(task_id, spec_hash, networkName)
    if (out.error) return res.status(out.httpStatus || 404).json({ error: out.error })

    res.json({
      task_id: out.task_id,
      network: out.network,
      passed: out.passed,
      note: out.note,
      result_hash: out.result_hash,
      onchain_tx: out.onchain_tx,
      message: out.onchain_tx
        ? (out.passed ? '✅ Verified on-chain — USDC released to executor' : '❌ Verified on-chain — USDC refunded, bond slashed')
        : (out.passed ? '✅ Passed — call verify(task_id, true, note) on-chain' : '❌ Failed — call verify(task_id, false, note) on-chain'),
    })
  } catch (err) {
    res.status(500).json({ error: 'Verification error', detail: err.message })
  }
})

// ── Auto-verification watcher ─────────────────────────────────────────────────
// Polls both chains for ResultSubmitted events. For each task still in
// SUBMITTED status, runs the sandbox and settles on-chain. Tasks whose spec
// or result is not yet in the DB are kept in pendingTasks and retried each
// cycle. Safe across restarts: on boot it rescans the last WATCHER_SCAN_BACK
// blocks, and already-settled tasks are skipped by the status check.
const WATCHER_INTERVAL_MS = Number(process.env.WATCHER_INTERVAL_MS || 30000)
const WATCHER_SCAN_BACK   = Number(process.env.WATCHER_SCAN_BACK   || 20000)
const LOG_CHUNK_BLOCKS    = 2000

const pendingTasks = new Map() // "network:taskId" -> { name, taskId }
const inFlight     = new Set()

async function maybeVerify(name, taskId) {
  const key = `${name}:${taskId}`
  if (inFlight.has(key)) return
  inFlight.add(key)
  try {
    const task = await chains[name].readContract.getTask(taskId)
    if (Number(task.status) !== STATUS_SUBMITTED) {
      pendingTasks.delete(key)
      return
    }
    console.log(`[watcher:${name}] verifying task ${taskId}`)
    const out = await runVerification(taskId, task.specHash, name)
    if (out.error) {
      console.warn(`[watcher:${name}] task ${taskId}: ${out.error} — will retry`)
      pendingTasks.set(key, { name, taskId })
      return
    }
    if (!out.onchain_tx) {
      console.warn(`[watcher:${name}] task ${taskId}: sandbox verdict recorded but on-chain verify() did not land — will retry`)
      pendingTasks.set(key, { name, taskId })
      return
    }
    pendingTasks.delete(key)
    chains[name].lastVerified = { taskId, passed: out.passed, tx: out.onchain_tx, at: Date.now() }
    console.log(`[watcher:${name}] task ${taskId} passed=${out.passed} tx=${out.onchain_tx}`)
  } catch (e) {
    console.error(`[watcher:${name}] task ${taskId} failed:`, e.shortMessage || e.message)
    pendingTasks.set(key, { name, taskId })
  } finally {
    inFlight.delete(key)
  }
}

async function scanNetwork(name) {
  const c = chains[name]
  if (!c.signerContract) return
  const latest = await c.provider.getBlockNumber()
  if (c.lastScannedBlock == null) {
    c.lastScannedBlock = Math.max(0, latest - WATCHER_SCAN_BACK)
  }
  let from = c.lastScannedBlock + 1
  while (from <= latest) {
    const to = Math.min(from + LOG_CHUNK_BLOCKS - 1, latest)
    const logs = await c.readContract.queryFilter(
      c.readContract.filters.ResultSubmitted(), from, to
    )
    for (const log of logs) {
      await maybeVerify(name, log.args.taskId)
    }
    c.lastScannedBlock = to
    from = to + 1
  }
  // Retry tasks that were SUBMITTED but could not be settled yet
  for (const p of [...pendingTasks.values()]) {
    if (p.name === name) await maybeVerify(name, p.taskId)
  }
  c.lastScanAt = Date.now()
}

async function watcherCycle() {
  for (const name of Object.keys(chains)) {
    try {
      await scanNetwork(name)
    } catch (e) {
      console.error(`[watcher:${name}] scan failed:`, e.shortMessage || e.message)
    }
  }
}

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000
app.listen(PORT, () => {
  console.log(`Escrix API running on port ${PORT}`)
  for (const [name, c] of Object.entries(chains)) {
    console.log(`Chain ${name}: escrow ${CONTRACTS[name].escrow}, watcher ${c.signerContract ? 'ON' : 'OFF (no VERIFIER_PRIVATE_KEY)'}`)
  }
  watcherCycle()
  setInterval(watcherCycle, WATCHER_INTERVAL_MS)
})

module.exports = app
