// src/api/queries/effective-balance.ts
// Query functions for effective balance and indieScore

import { pool } from '../../db';
import { getIgnoredWalletsArray } from './ignored-wallets';

const INDIESOL_DECIMALS = 9;

export interface EffectiveBalanceData {
  wallet: string;
  effectiveBalance: {
    direct: string;
    orca: string;
    raydium: string;
    meteora: string;
    loopscale: string;
    kamino: string;
    total: string;
    totalDisplay: string;
  };
  indieScore: {
    score: string;
    scoreDisplay: string;
    windowsActive: number;
    lastWindowId: string;
  } | null;
  lastUpdated: string | null;
}

export interface HoldingsLeaderboardEntry {
  rank: number;
  wallet: string;
  walletFull: string;
  effectiveBalance: string;
  effectiveBalanceDisplay: string;
  indieScore: string;
  indieScoreDisplay: string;
  windowsActive: number;
}

export interface HoldingsLeaderboardResponse {
  entries: HoldingsLeaderboardEntry[];
  totalParticipants: number;
  pagination: {
    page: number;
    limit: number;
    totalItems: number;
    totalPages: number;
  };
}

function toDisplay(raw: string): string {
  return (Number(raw) / 10 ** INDIESOL_DECIMALS).toFixed(INDIESOL_DECIMALS);
}

function truncateWallet(wallet: string): string {
  if (wallet.length <= 12) return wallet;
  return `${wallet.slice(0, 6)}...${wallet.slice(-6)}`;
}

/**
 * Get effective indieSOL balance breakdown for a wallet.
 * Reads from the latest effective_balances row and indie_scores.
 */
export async function getEffectiveBalance(walletAddress: string): Promise<EffectiveBalanceData | null> {
  const [balanceResult, scoreResult] = await Promise.all([
    pool.query<{
      direct_amount: string;
      orca_amount: string;
      raydium_amount: string;
      meteora_amount: string;
      loopscale_amount: string;
      kamino_amount: string;
      total_effective: string;
      ts: Date;
    }>(
      `SELECT direct_amount::text, orca_amount::text, raydium_amount::text,
              meteora_amount::text, loopscale_amount::text, kamino_amount::text,
              total_effective::text, ts
       FROM effective_balances
       WHERE wallet = $1
       ORDER BY ts DESC
       LIMIT 1`,
      [walletAddress]
    ),
    pool.query<{
      score: string;
      windows_active: number;
      last_window_id: string;
    }>(
      `SELECT score::text, windows_active, last_window_id
       FROM indie_scores
       WHERE wallet = $1`,
      [walletAddress]
    ),
  ]);

  const balance = balanceResult.rows[0];
  const score = scoreResult.rows[0];

  if (!balance && !score) {
    return null;
  }

  return {
    wallet: walletAddress,
    effectiveBalance: balance
      ? {
          direct: balance.direct_amount,
          orca: balance.orca_amount,
          raydium: balance.raydium_amount,
          meteora: balance.meteora_amount,
          loopscale: balance.loopscale_amount,
          kamino: balance.kamino_amount,
          total: balance.total_effective,
          totalDisplay: toDisplay(balance.total_effective),
        }
      : {
          direct: '0', orca: '0', raydium: '0', meteora: '0',
          loopscale: '0', kamino: '0', total: '0', totalDisplay: '0.000000000',
        },
    indieScore: score
      ? {
          score: score.score,
          scoreDisplay: toDisplay(score.score),
          windowsActive: score.windows_active,
          lastWindowId: score.last_window_id,
        }
      : null,
    lastUpdated: balance?.ts?.toISOString() || null,
  };
}

/**
 * Paginated leaderboard ranked by indieScore.
 * Excludes ignored wallets.
 */
export async function getHoldingsLeaderboard(
  page: number = 1,
  limit: number = 25,
): Promise<HoldingsLeaderboardResponse> {
  const offset = (page - 1) * limit;
  const ignoredWallets = getIgnoredWalletsArray();

  // Build ignore filters with separate param numbering for count vs entries queries
  const ignoredWalletCount = ignoredWallets.length;

  // Count query: params start at $1
  let countIgnoreClause = '';
  const countParams: (string | number)[] = [];
  if (ignoredWalletCount > 0) {
    const placeholders = ignoredWallets.map((_, i) => `$${1 + i}`).join(', ');
    countIgnoreClause = `WHERE s.wallet NOT IN (${placeholders})`;
    countParams.push(...ignoredWallets);
  }

  const countResult = await pool.query<{ count: string }>(
    `SELECT COUNT(*) as count FROM indie_scores s ${countIgnoreClause}`,
    countParams
  );
  const totalItems = parseInt(countResult.rows[0]?.count || '0', 10);
  const totalPages = Math.ceil(totalItems / limit);

  // Entries query: $1 = limit, $2 = offset, ignored wallets start at $3
  let entriesIgnoreClause = '';
  const entriesParams: (string | number)[] = [limit, offset];
  if (ignoredWalletCount > 0) {
    const placeholders = ignoredWallets.map((_, i) => `$${3 + i}`).join(', ');
    entriesIgnoreClause = `WHERE s.wallet NOT IN (${placeholders})`;
    entriesParams.push(...ignoredWallets);
  }

  const entriesResult = await pool.query<{
    wallet: string;
    score: string;
    windows_active: number;
    last_effective_balance: string;
    rank: string;
  }>(
    `WITH filtered AS (
      SELECT wallet, score, windows_active, last_effective_balance
      FROM indie_scores s
      ${entriesIgnoreClause}
    ),
    ranked AS (
      SELECT wallet, score, windows_active, last_effective_balance,
             RANK() OVER (ORDER BY score DESC) as rank
      FROM filtered
    )
    SELECT wallet, score::text, windows_active, last_effective_balance::text, rank::text
    FROM ranked
    ORDER BY rank::integer ASC
    LIMIT $1 OFFSET $2`,
    entriesParams
  );

  const entries: HoldingsLeaderboardEntry[] = entriesResult.rows.map((row) => ({
    rank: parseInt(row.rank, 10),
    wallet: truncateWallet(row.wallet),
    walletFull: row.wallet,
    effectiveBalance: row.last_effective_balance,
    effectiveBalanceDisplay: toDisplay(row.last_effective_balance),
    indieScore: row.score,
    indieScoreDisplay: toDisplay(row.score),
    windowsActive: row.windows_active,
  }));

  return {
    entries,
    totalParticipants: totalItems,
    pagination: { page, limit, totalItems, totalPages },
  };
}
