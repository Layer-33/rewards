# ARCHITECTURE.md

## Directory Structure

```
rewards/
  src/
    indexers/
      snapshot.ts           # Core snapshot engine — fetches all PRIMARY_TOKEN holders via getParsedProgramAccounts
      protocols/
        types.ts            # ProtocolResolver interface, ProtocolPosition type, ResolverConfig
        orca.ts             # Orca Whirlpool CLMM resolver — pool discovery, position parsing, CLMM math, NFT→wallet mapping
        loopscale.ts        # Loopscale lending resolver — finds Loan accounts with indieSOL collateral, attributes to borrower
        meteora.ts          # Meteora DLMM resolver — bin-level liquidity share math, V1+V2 positions, disc-based filtering
        raydium.ts          # Raydium resolver — CPMM (LP-token share) + CLMM (concentrated liquidity)
        index.ts            # Barrel export + runAllResolvers() orchestrator with error isolation
    jobs/
      classify-wallets.ts   # Marks wallets as system-owned vs program-owned (PDA)
      materialize-weights.ts # Computes time-weighted stake per wallet per window
      normalize-reward-shares.ts # Converts weights to normalized 0-1 shares
      create-reward.ts      # Interactive CLI for reward config creation
      compute-reward-payouts.ts # Calculates payouts with dust carry-forward
      export-reward-csv.ts  # CSV export for payout data
      squads-create-payout-proposals.ts # Squads multisig batch transfers
      build-merkle-distribution.ts # Builds Merkle tree artifact from CSV
      init-merkle-distribution.ts  # Creates multisig proposal for on-chain init + fund
      run-merkle-relayer.ts # Executes relayer to process claims
      test-merkle-devnet.ts # End-to-end devnet test
    runners/
      scheduler.ts          # Cron scheduler: snapshot + classify + weights every 6h
      process-pipeline.ts   # Manual pipeline runner (snapshot → classify → weights)
      snapshot-runner.ts    # One-shot snapshot execution
      api-server.ts         # Express API server launcher
      test-snapshot-flow.ts # Test harness for snapshot flow
    api/
      index.ts              # Express app setup, middleware, route mounting
      routes/
        health.ts           # GET /api/health
        stats.ts            # GET /api/stats
        wallet.ts           # GET /api/wallet/:address, /api/wallet/:address/history
        leaderboard.ts      # GET /api/leaderboard
        window-payouts.ts   # GET /api/rewards/windows, /window/:id, /total/:address
      queries/
        index.ts            # Query barrel export
        stats.ts            # Global stats (eligible holders, total weight, reward pool)
        wallet.ts           # Per-wallet data (weight, rank, projected reward, snapshot)
        leaderboard.ts      # Paginated leaderboard by weight
        window-payouts.ts   # Per-window payout breakdown
        ignored-wallets.ts  # Wallet blacklist from IGNORE_WALLETS env var
      middleware/
        rate-limit.ts       # Application-level rate limiting
        error-handler.ts    # Global error handler
    config/
      tokens.ts             # Token registry (INDIESOL, ORE, SOL, USDC, USDT) with mint/decimals
    utils/
      rpc.ts                # FailoverConnection class — primary/backup RPC with auto-failover
      test-rpc-failover.ts  # RPC failover test utility
    merkle/
      tree.ts               # Merkle tree construction (keccak256, domain-separated leaves)
      builder.ts            # CSV → Merkle artifact pipeline
      relayer.ts            # Batched claim submission with retry
      types.ts              # Shared types (DistributionArtifact, PayoutEntry, etc.)
      index.ts              # Barrel export
    db.ts                   # PostgreSQL connection pool (pg)
  db/
    schema.sql              # Core schema: wallets, snapshots, weights, reward_shares, reward_configs, reward_payouts_preview, reward_dust_ledger
    defi-positions-schema.sql # DeFi tracking: defi_positions, effective_balances
    merkle-schema.sql       # Merkle extensions: merkle_distributions, merkle_claims, merkle_relayer_batches + views
    drop-all-tables.sql     # Nuclear reset
  programs/
    merkle-distributor/
      src/lib.rs            # Anchor program: initialize, claim, pause, clawback
      Cargo.toml
  deploy/
    nginx-rewards-api.conf  # Nginx reverse proxy config
    rewards-api.service     # Systemd service file
```

## System Design

### Data Flow

```
[Solana RPC]
     |
     v
 Snapshot Engine ──> snapshots table (append-only)
     |
     v
 Classify Wallets ──> wallets.is_system_owned
     |
     v
 Materialize Weights ──> weights table (window_id, wallet, weight)
     |
     v
 Create Reward Config ──> reward_configs table
     |
     v
 Compute Payouts ──> reward_payouts_preview + reward_dust_ledger
     |
     v
 Export CSV ──> Merkle Builder ──> On-chain Distribution ──> Relayer Claims
```

### Snapshot Logic (Current)

The snapshot engine (`src/indexers/snapshot.ts`) does one thing:

1. Calls `getParsedProgramAccounts` with TOKEN_PROGRAM_ID filtered to `PRIMARY_TOKEN_MINT`
2. Returns all token accounts holding > 0 of that mint
3. Extracts `owner` (wallet) and `tokenAmount.amount` (balance)
4. Persists to `snapshots` table with a weekly `window_id`

**Limitation:** This only captures direct wallet holdings. indieSOL deposited into any DeFi protocol (pools, vaults, lending positions) is attributed to the protocol's PDA, not the user's wallet. These PDAs are then classified as "program-owned" and excluded from rewards.

### DeFi Protocol Resolvers (`src/indexers/protocols/`)

Protocol resolvers run after the core snapshot to find indieSOL held in DeFi positions and attribute it back to user wallets. Each resolver implements the `ProtocolResolver` interface:

```
ProtocolResolver.resolve() → ProtocolPosition[]
  where ProtocolPosition = { wallet, positionAddress, indiesolAmount, poolAddress }
```

**Orca Whirlpool resolver** (`protocols/orca.ts`):
1. `getProgramAccounts` filtered by Whirlpool program + indieSOL mint at offset 101 or 181 → discover pools
2. `getProgramAccounts` filtered by pool address at offset 8 → fetch positions per pool
3. CLMM math (Uniswap v3 concentrated liquidity) → compute indieSOL per position
4. `getTokenLargestAccounts` + `getMultipleAccountsInfo` → map position NFTs to wallet owners
5. Vault balance sanity check

**Meteora DLMM resolver** (`protocols/meteora.ts`):
1. `getProgramAccounts` filtered by LbPair discriminator + indieSOL mint at offset 88 or 120 → discover pools
2. Filter to pools with non-zero vault balance (skip dead pools)
3. For each active pool, fetch BinArrays (bin reserves + liquidity supply) and Position/PositionV2 accounts
4. For each position: `user_amount = (user_share / bin.liquiditySupply) * bin.amount` summed across all bins
5. Position `owner` field directly gives the wallet (no NFT mapping needed)
6. Uses Anchor discriminator-based filtering instead of `dataSize` for Helius RPC compatibility

**Loopscale resolver** (`protocols/loopscale.ts`):
1. `getProgramAccounts` filtered by Loopscale program (`1oopBoJG58DgkUVKkEzKgyG9dvRmpgeEm1AVjoHkF78`) + indieSOL mint at collateral offsets → find Loan accounts
2. Parse borrower (offset 11) and collateral array (offset 969, 5 slots of 73 bytes each)
3. Sum indieSOL across collateral slots — includes leveraged/looped amounts (the full collateral is the user's effective holding)

Resolvers are error-isolated: one failing resolver does not block others or the rest of the scheduler pipeline.

### Window System

- Windows are ISO weeks shifted by 2 days (start Wednesday 00:00 UTC)
- Format: `YYYY-WNN` (e.g., `2026-W13`)
- Snapshots taken every 6 hours (4 per day, 28 per window)
- Weights are time-weighted: `SUM(balance * seconds_held_at_that_balance)`

### Weight Computation

```sql
-- Simplified: for each snapshot, compute duration until next snapshot (or +6h if last)
weight = SUM(primary_token_amount * EXTRACT(EPOCH FROM (next_ts - ts)))
```

Only system-owned wallets participate in weight computation.

### API Architecture

Read-only Express API. All queries hit PostgreSQL directly. No caching layer. Deployed behind nginx with systemd.

Key data served:
- `/api/wallet/:address` — Current weight, rank, projected reward, latest snapshot
- `/api/leaderboard` — Paginated top holders by weight
- `/api/stats` — Global stats (eligible holders, total weight, reward pool)
- `/api/rewards/windows` — Historical payout windows
- `/api/holdings/:address` — Effective indieSOL balance breakdown (direct + per-protocol DeFi) + indieScore
- `/api/holdings/leaderboard` — Paginated leaderboard ranked by indieScore (accumulated effective balance per window)

### Database

PostgreSQL with the following key tables:

| Table | Type | Purpose |
|-------|------|---------|
| `wallets` | Mutable | Wallet registry with classification |
| `snapshots` | Append-only | Balance observations per wallet per timestamp |
| `weights` | Computed | Time-weighted stake per wallet per window |
| `reward_configs` | Config | Reward pool definitions |
| `reward_payouts_preview` | Computed | Per-wallet payout amounts |
| `reward_dust_ledger` | Append-only | Authoritative dust accounting |
| `merkle_distributions` | Stateful | On-chain distribution tracking |
| `merkle_claims` | Stateful | Per-claim status tracking |
| `defi_positions` | Append-only | IndieSOL in DeFi protocol positions per snapshot |
| `effective_balances` | Computed | Per-wallet totals: direct + protocol breakdown |
| `indie_scores` | Stateful | Accumulated indieScore across windows |

### On-chain Program

Anchor-based Merkle distributor at `8LMVzwtrcVCLJPFfUFviqWv49WoyN1PKNLd9EDj4X4H4`. Authority initializes with Merkle root, relayer submits claims with proofs, tokens transfer from vault to recipient ATAs. Claim PDAs prevent double-claiming.

### Key Dependencies

| Package | Purpose |
|---------|---------|
| `@solana/web3.js` (v1.x) | Solana RPC interaction |
| `@solana/spl-token` | Token account utilities, ATA derivation |
| `pg` | PostgreSQL client |
| `express` | REST API |
| `node-cron` | Scheduled snapshot execution |
| `@sqds/multisig` | Squads multisig integration |
