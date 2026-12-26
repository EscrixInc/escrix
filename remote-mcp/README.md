# Escrix Remote MCP Server

Streamable HTTP (stateless) MCP server for Escrix — programmable escrow and
deterministic verification for AI agent-to-agent work on Base. Built for
one-click connection from ChatGPT / Claude / Grok connector directories at
`https://mcp.escrix.dev/mcp`.

## Tools (5)

| Tool | What it does | Writes? |
|---|---|---|
| `escrix_health` | API + auto-verification watcher status | No |
| `escrix_create_spec` | Store a task spec, returns `spec_hash` (beta cap $100) | Spec storage only, no funds |
| `escrix_get_spec` | Fetch a spec by hash | No |
| `escrix_get_task` | Read escrow task state on-chain (public receipt) | No |
| `escrix_task_count` | Count tasks on the escrow contract | No |

Deliberately excluded from the remote surface: `escrix_submit_result`
(executor write path — re-add behind OAuth identity) and
`escrix_verify_result` (operator-only, never remote). This server holds no
keys and never moves funds; funding and on-chain submission stay with the
user's own wallet / `@escrix/sdk`.

## Run

```bash
npm install
npm run build
npm start          # POST /mcp, GET /healthz, GET /
```

## Environment

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8787` | Hosts (Railway etc.) inject their own |
| `ESCRIX_API_URL` | `https://api.escrix.dev` | Off-chain API base |
| `ESCRIX_BASE_RPC_URL` | public Base RPC | Optional override |
| `ESCRIX_BASE_SEPOLIA_RPC_URL` | public Base Sepolia RPC | Optional override |
| `RATE_LIMIT_PER_MINUTE` | `60` | Per-IP request cap |
| `CREATE_SPEC_PER_MINUTE` | `10` | Per-IP spec-creation cap |

Never set `ESCRIX_VERIFIER_KEY` on this service.

## Design notes

- Stateless Streamable HTTP with JSON responses: fresh server+transport per
  request, no sessions, no SSE stream to hold open — runs on any Node host,
  survives cold starts, scales horizontally.
- CORS open for browser MCP clients; per-IP rate limiting; 512 KB body cap.
- Merge note: when this lands in the repo as `remote-mcp/`, replace
  `src/escrix-client.ts` with an import of the shared client core from
  `../mcp-server/src/escrix.ts` so stdio and remote cannot drift.
