# STATE.md

## Project Overview

**LST Rewards Indexer** — A Solana-based system that snapshots indieSOL (LST) token holder balances, computes time-weighted stakes, and distributes rewards proportionally. Currently deployed on a VM running scheduled snapshots every 6 hours.

## Current Scope

The system tracks **wallet-held indieSOL balances only**. It does not account for indieSOL deposited into DeFi protocols (liquidity pools, lending platforms, etc.), meaning users who provide liquidity or lend their indieSOL are underrepresented in snapshots.

## What's Built and Working

### Core Indexer
- **Snapshot engine** (`src/indexers/snapshot.ts`) — Fetches all SPL token accounts for `PRIMARY_TOKEN_MINT` via `getParsedProgramAccounts`, records balances per wallet per window
- **Wallet classification** (`src/jobs/classify-wallets.ts`) — Distinguishes system-owned wallets (real users) from program-owned wallets (PDAs, vaults) using `getMultipleAccountsInfo`
- **Weight materialization** (`src/jobs/materialize-weights.ts`) — Computes `SUM(balance * seconds_held)` per wallet per weekly window
- **Reward share normalization** (`src/jobs/normalize-reward-shares.ts`) — Converts weights to 0-1 shares

### Reward Distribution Pipeline
- **Reward configuration** (`src/jobs/create-reward.ts`) — Interactive/CLI tool for defining reward pools with window ranges, eligibility modes, dust carry-forward
- **Payout computation** (`src/jobs/compute-reward-payouts.ts`) — Computes `FLOOR(share * total)` per wallet, manages dust ledger
- **CSV export** (`src/jobs/export-reward-csv.ts`) — Exports payouts for external processing
- **Squads multisig integration** (`src/jobs/squads-create-payout-proposals.ts`) — Batched transfer proposals for small recipient sets

### Merkle Distribution (On-chain Program)
- **Anchor program** (`programs/merkle-distributor/`) — Deployed to mainnet at `8LMVzwtrcVCLJPFfUFviqWv49WoyN1PKNLd9EDj4X4H4`
- **Merkle builder** (`src/merkle/`) — Tree construction, proof generation, artifact management
- **Relayer** (`src/merkle/relayer.ts`) — Batched claim submission with retry logic
- **Init + fund flow** (`src/jobs/init-merkle-distribution.ts`) — Single multisig proposal for distribution setup

### API
- **Express server** (`src/api/`) — Read-only REST API with endpoints for wallet data, leaderboard, stats, reward history, window payouts
- **Deployed behind nginx** with rate limiting, CORS, security headers

### Infrastructure
- **Scheduler** (`src/runners/scheduler.ts`) — Cron-based: snapshot + classify + materialize every 6 hours
- **Pipeline runner** (`src/runners/process-pipeline.ts`) — Manual full pipeline execution
- **RPC failover** (`src/utils/rpc.ts`) — Primary/backup RPC with automatic failover and recovery

### DeFi Protocol Resolvers
- **Orca Whirlpool resolver** (`src/indexers/protocols/orca.ts`) — Discovers indieSOL Whirlpool pools, parses CLMM positions, computes indieSOL attribution per position via concentrated liquidity math, maps position NFTs to wallet owners (supports Token-2022)
- **Loopscale resolver** (`src/indexers/protocols/loopscale.ts`) — Finds active Loan accounts with indieSOL collateral, attributes the full collateral amount (including looped/leveraged) to the borrower wallet. Verified: 11 active loans, 3,345 indieSOL across 10 wallets.
- **Meteora DLMM resolver** (`src/indexers/protocols/meteora.ts`) — Discovers indieSOL DLMM pools, fetches BinArrays, computes per-position indieSOL from liquidity shares. Supports both Position V1 and V2 accounts. Uses discriminator-based filtering for Helius RPC compatibility.
- **Raydium resolver** (`src/indexers/protocols/raydium.ts`) — Covers CPMM (LP-token share) and CLMM (concentrated liquidity, same math as Orca). No indieSOL pools exist on Raydium yet; resolver handles this gracefully and will activate when pools are created.
- **Protocol orchestrator** (`src/indexers/protocols/index.ts`) — Runs all resolvers with error isolation, integrated into scheduler pipeline
- **Database schema** (`db/defi-positions-schema.sql`) — `defi_positions` and `effective_balances` tables for tracking DeFi holdings

### Persistence & API
- **Effective balance persistence** (`src/jobs/persist-effective-balances.ts`) — Scheduler step that writes resolver results + direct holdings to `defi_positions`, `effective_balances`, and `indie_scores` tables. Runs after protocol resolvers, idempotent per window.
- **Holdings API** (`src/api/routes/holdings.ts`) — `GET /api/holdings/:address` returns effective balance breakdown per protocol + indieScore. `GET /api/holdings/leaderboard` returns paginated leaderboard ranked by indieScore.
- **indieScore** (`db/defi-positions-schema.sql → indie_scores`) — Accumulated effective balance per weekly window. Score only increments once per window (idempotent).

## What's NOT Built

- Kamino resolver
- Feeding effective balances into weight computation for rewards (product decision pending)

## Active Work

- **Enhanced indexer** — Building protocol resolvers to track indieSOL across DeFi protocols. Orca, Loopscale, Meteora, and Raydium resolvers complete. Full suite: 3,355 indieSOL tracked across 15 positions. Persistence layer and API endpoints built. Next: Kamino (when ready), deploy to VM.
