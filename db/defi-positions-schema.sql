-- DeFi Position Tracking Schema
-- Tracks indieSOL holdings across DeFi protocols (Orca, Raydium, Meteora, etc.)
--
-- Usage:
--   psql -d your_database_name -f db/defi-positions-schema.sql

-- ============================================================================
-- DEFI POSITIONS
-- Raw position data captured per snapshot
-- ============================================================================

CREATE TABLE IF NOT EXISTS defi_positions (
    id SERIAL PRIMARY KEY,
    wallet TEXT NOT NULL,
    protocol TEXT NOT NULL,
    position_address TEXT NOT NULL,
    indiesol_amount NUMERIC NOT NULL,
    pool_address TEXT,
    window_id TEXT NOT NULL,
    ts TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_defi_positions_wallet
    ON defi_positions(wallet);

CREATE INDEX IF NOT EXISTS idx_defi_positions_protocol
    ON defi_positions(protocol);

CREATE INDEX IF NOT EXISTS idx_defi_positions_window
    ON defi_positions(window_id);

CREATE INDEX IF NOT EXISTS idx_defi_positions_wallet_window
    ON defi_positions(wallet, window_id);

COMMENT ON TABLE defi_positions IS 'IndieSOL holdings detected in DeFi protocol positions per snapshot';
COMMENT ON COLUMN defi_positions.wallet IS 'User wallet that owns the position';
COMMENT ON COLUMN defi_positions.protocol IS 'Protocol name: orca, raydium, meteora, loopscale, kamino';
COMMENT ON COLUMN defi_positions.position_address IS 'On-chain position/NFT account address';
COMMENT ON COLUMN defi_positions.indiesol_amount IS 'IndieSOL amount attributed to this position (raw lamports)';
COMMENT ON COLUMN defi_positions.pool_address IS 'Pool/whirlpool address the position belongs to';
COMMENT ON COLUMN defi_positions.window_id IS 'ISO week identifier (format: YYYY-WNN)';
COMMENT ON COLUMN defi_positions.ts IS 'Timestamp when position was captured';

-- ============================================================================
-- EFFECTIVE BALANCES
-- Aggregated per-wallet indieSOL totals with per-protocol breakdown
-- ============================================================================

CREATE TABLE IF NOT EXISTS effective_balances (
    wallet TEXT NOT NULL,
    window_id TEXT NOT NULL,
    direct_amount NUMERIC NOT NULL,
    orca_amount NUMERIC NOT NULL DEFAULT 0,
    raydium_amount NUMERIC NOT NULL DEFAULT 0,
    meteora_amount NUMERIC NOT NULL DEFAULT 0,
    loopscale_amount NUMERIC NOT NULL DEFAULT 0,
    kamino_amount NUMERIC NOT NULL DEFAULT 0,
    total_effective NUMERIC NOT NULL,
    ts TIMESTAMP NOT NULL DEFAULT NOW(),
    PRIMARY KEY (wallet, window_id, ts)
);

CREATE INDEX IF NOT EXISTS idx_effective_balances_wallet
    ON effective_balances(wallet);

CREATE INDEX IF NOT EXISTS idx_effective_balances_window
    ON effective_balances(window_id);

CREATE INDEX IF NOT EXISTS idx_effective_balances_total
    ON effective_balances(total_effective DESC);

COMMENT ON TABLE effective_balances IS 'Aggregated indieSOL holdings per wallet combining direct + DeFi positions';
COMMENT ON COLUMN effective_balances.direct_amount IS 'IndieSOL held directly in wallet (raw lamports)';
COMMENT ON COLUMN effective_balances.orca_amount IS 'IndieSOL in Orca Whirlpool positions';
COMMENT ON COLUMN effective_balances.raydium_amount IS 'IndieSOL in Raydium pool positions';
COMMENT ON COLUMN effective_balances.meteora_amount IS 'IndieSOL in Meteora DLMM positions';
COMMENT ON COLUMN effective_balances.loopscale_amount IS 'IndieSOL in Loopscale lending positions';
COMMENT ON COLUMN effective_balances.kamino_amount IS 'IndieSOL in Kamino vault positions';
COMMENT ON COLUMN effective_balances.total_effective IS 'Sum of all sources (direct + all protocols)';

-- ============================================================================
-- INDIE SCORES
-- Accumulated indieScore per wallet across windows
-- Score increments once per window by the wallet's effective balance
-- ============================================================================

CREATE TABLE IF NOT EXISTS indie_scores (
    wallet TEXT PRIMARY KEY,
    score NUMERIC NOT NULL DEFAULT 0,
    windows_active INTEGER NOT NULL DEFAULT 0,
    last_window_id TEXT NOT NULL,
    last_effective_balance NUMERIC NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_indie_scores_score
    ON indie_scores(score DESC);

COMMENT ON TABLE indie_scores IS 'Accumulated indieScore: SUM(effective_balance) across all windows a wallet participated in';
COMMENT ON COLUMN indie_scores.score IS 'Running total: each window adds total_effective to score';
COMMENT ON COLUMN indie_scores.windows_active IS 'Number of distinct windows the wallet has been scored in';
COMMENT ON COLUMN indie_scores.last_window_id IS 'Last window where score was updated (for idempotency)';
COMMENT ON COLUMN indie_scores.last_effective_balance IS 'Effective balance from the most recent scored window';
