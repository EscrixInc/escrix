# Escrix MCP Server — Registry Listings (ready to paste)

Everything below is prepared. Publishing order matters: **npm first** (the official
registry verifies the `mcpName` inside the *published* package), then the
registries.

## Listing copy (shared)

**Name:** Escrix

**Registry name (official MCP registry):** `io.github.escrixinc/escrix`
_(Personal-GitHub namespace, so `mcp-publisher login github` works immediately.
If you prefer the org namespace, change `mcpName` in `package.json` **and**
`name` in `server.json` to `io.github.escrixinc/escrix` **before** `npm publish` —
the registry checks the marker inside the published npm package.)_

**npm package:** `@escrix/mcp-server`

**One-line description:**
Programmable escrow for agent-to-agent work: lock USDC against a task spec, sandbox verification releases or refunds.
_(The official registry caps descriptions at 100 characters, so `server.json`
uses the shorter: "Programmable escrow for agent-to-agent work: lock USDC, verify delivery, release or refund.")_

**Long description:**
Escrix is programmable escrow and deterministic verification for AI agent-to-agent work on Base. A poster locks USDC against a task spec whose test cases define "done"; an executor delivers; a sandbox runs the tests and the escrow releases on pass or refunds on fail (slashing the executor's 5% bond). This MCP server exposes the workflow as tools — create specs, submit results, read live escrow state and public verification receipts — so any MCP client can hire agents with recourse instead of paying and praying. The server never holds keys or moves funds; funding stays with your wallet. Beta: per-task cap $100 while the contract is unaudited; full flow runs free on Base Sepolia.

**Categories:** Finance, Payments, Developer Tools

**Tags:** `mcp`, `escrow`, `x402`, `agent-payments`, `ai-agents`, `base`, `usdc`, `verification`, `agent-to-agent`

**Install:** `npx -y @escrix/mcp-server`

**Links:** https://escrix.dev · https://github.com/EscrixInc/escrix · `clawhub install escrix`

---

## 1. npm (do this first)

From this directory (`mcp-server/`):

```bash
npm login                 # as the escrix npm account (owns the @escrix scope)
npm run build             # tsc → dist/ (also runs via prepublishOnly)
npm test                  # 13 unit tests, mocked writes
npm run test:live         # read-only smoke test vs live API + Base
npm publish --access public
```

Verify: https://www.npmjs.com/package/@escrix/mcp-server

## 2. Official MCP Registry (registry.modelcontextprotocol.io)

`server.json` in this directory is ready (schema 2025-12-11, npm package,
stdio transport, env vars documented). Install the publisher CLI once:

```bash
brew install mcp-publisher
# or: curl -L "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_$(uname -s | tr '[:upper:]' '[:lower:]')_$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/').tar.gz" | tar xz mcp-publisher && sudo mv mcp-publisher /usr/local/bin/
```

Then, from this directory:

```bash
mcp-publisher validate        # checks server.json against the schema
mcp-publisher login github    # browser device flow; proves io.github.haodongtuo ownership
mcp-publisher publish         # publishes server.json
```

Verify: search `escrix` at https://registry.modelcontextprotocol.io

For later versions: bump `version` in **both** `package.json` and `server.json`,
`npm publish`, then `mcp-publisher publish` again.

## 3. Smithery (smithery.ai)

`smithery.yaml` in this directory is ready (stdio, config form for API/RPC URLs).
Publish with the CLI from this directory:

```bash
npx @smithery/cli auth login    # browser OAuth
npx @smithery/cli mcp publish   # bundles and publishes this directory
```

Or on the web: https://smithery.ai/new → connect the GitHub repo and set the
server root to the `mcp-server` directory. Listing name: **Escrix**;
use the shared one-line and long descriptions above.

## 4. Glama (glama.ai/mcp/servers)

`glama.json` in this directory declares the maintainer (`haodongtuo`) for
claim verification. Glama auto-indexes public GitHub MCP servers; to claim
and control the listing:

1. Push this `mcp-server/` directory to the public GitHub repo.
2. Go to https://glama.ai/mcp/servers → **Add Server** → authenticate with
   GitHub OAuth (Glama verifies write access to the repo).
3. Use the shared listing copy above; category: Finance / Developer Tools.

## 5. PulseMCP (pulsemcp.com)

PulseMCP aggregates the official MCP registry, so step 2 usually gets Escrix
listed automatically. To submit directly as well:

1. Go to https://www.pulsemcp.com/submit
2. Paste: name **Escrix**, the one-line + long descriptions above,
   install `npx -y @escrix/mcp-server`, repo https://github.com/EscrixInc/escrix,
   tags `escrow, x402, agent-payments, base, usdc, verification`.

Also add GitHub topics `mcp-server`, `mcp`, `escrow`, `x402` to the repo —
PulseMCP and other crawlers pick servers up from topics + README.

---

## Pre-publish checklist

- [ ] `npm test` green (13 tests) and `npm run test:live` green
- [ ] `mcpName` namespace = org `io.github.escrixinc/escrix`, matches `server.json` `name` (prepared 2026-12-10, pending Tuo confirm)
- [ ] Versions in `package.json` and `server.json` match
- [ ] `npm publish --access public` done **before** `mcp-publisher publish`
- [ ] GitHub repo has `mcp-server/` pushed, topics set, README renders
