// src/jobs/persist-effective-balances.ts
// Persists protocol resolver results and computes effective balances + indieScore

import { pool } from '../db';
import { ProtocolPosition } from '../indexers/protocols/types';

interface WalletBalances {
  direct: bigint;
  orca: bigint;
  raydium: bigint;
  meteora: bigint;
  loopscale: bigint;
  kamino: bigint;
}

/**
 * Persist protocol resolver results and compute effective balances.
 *
 * Called by the scheduler after runAllResolvers(). Writes to:
 * - defi_positions (raw position data)
 * - effective_balances (aggregated per-wallet totals)
 * - indie_scores (accumulated score across windows, once per window)
 */
export async function persistEffectiveBalances(
  resolverResults: Map<string, ProtocolPosition[]>,
  windowId: string,
): Promise<{ walletsProcessed: number }> {
  // Step 1: Get direct holdings from latest snapshots in this window
  const directHoldings = await getDirectHoldings(windowId);

  // Step 2: Aggregate resolver results by wallet
  const walletMap = new Map<string, WalletBalances>();

  // Initialize from direct holdings
  for (const [wallet, amount] of directHoldings) {
    walletMap.set(wallet, {
      direct: amount, orca: 0n, raydium: 0n, meteora: 0n, loopscale: 0n, kamino: 0n,
    });
  }

  // Add protocol positions
  for (const [protocol, positions] of resolverResults) {
    for (const pos of positions) {
      let balances = walletMap.get(pos.wallet);
      if (!balances) {
        balances = { direct: 0n, orca: 0n, raydium: 0n, meteora: 0n, loopscale: 0n, kamino: 0n };
        walletMap.set(pos.wallet, balances);
      }

      switch (protocol) {
        case 'orca': balances.orca += pos.indiesolAmount; break;
        case 'raydium': balances.raydium += pos.indiesolAmount; break;
        case 'meteora': balances.meteora += pos.indiesolAmount; break;
        case 'loopscale': balances.loopscale += pos.indiesolAmount; break;
        case 'kamino': balances.kamino += pos.indiesolAmount; break;
      }
    }
  }

  // Step 3: Persist everything in a transaction
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Insert defi_positions
    for (const [protocol, positions] of resolverResults) {
      for (const pos of positions) {
        await client.query(
          `INSERT INTO defi_positions (wallet, protocol, position_address, indiesol_amount, pool_address, window_id)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [pos.wallet, protocol, pos.positionAddress, pos.indiesolAmount.toString(), pos.poolAddress, windowId]
        );
      }
    }

    // Insert effective_balances
    for (const [wallet, bal] of walletMap) {
      const total = bal.direct + bal.orca + bal.raydium + bal.meteora + bal.loopscale + bal.kamino;
      if (total === 0n) continue;

      await client.query(
        `INSERT INTO effective_balances
           (wallet, window_id, direct_amount, orca_amount, raydium_amount, meteora_amount, loopscale_amount, kamino_amount, total_effective)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          wallet, windowId,
          bal.direct.toString(), bal.orca.toString(), bal.raydium.toString(),
          bal.meteora.toString(), bal.loopscale.toString(), bal.kamino.toString(),
          total.toString(),
        ]
      );
    }

    // Upsert indie_scores (only increment once per window)
    for (const [wallet, bal] of walletMap) {
      const total = bal.direct + bal.orca + bal.raydium + bal.meteora + bal.loopscale + bal.kamino;
      if (total === 0n) continue;

      await client.query(
        `INSERT INTO indie_scores (wallet, score, windows_active, last_window_id, last_effective_balance, updated_at)
         VALUES ($1, $2, 1, $3, $2, NOW())
         ON CONFLICT (wallet) DO UPDATE SET
           score = CASE
             WHEN indie_scores.last_window_id = $3 THEN indie_scores.score
             ELSE indie_scores.score + $2
           END,
           windows_active = CASE
             WHEN indie_scores.last_window_id = $3 THEN indie_scores.windows_active
             ELSE indie_scores.windows_active + 1
           END,
           last_window_id = $3,
           last_effective_balance = $2,
           updated_at = NOW()`,
        [wallet, total.toString(), windowId]
      );
    }

    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }

  const walletsProcessed = [...walletMap.values()].filter(
    b => (b.direct + b.orca + b.raydium + b.meteora + b.loopscale + b.kamino) > 0n
  ).length;

  return { walletsProcessed };
}

/**
 * Get latest direct holdings per wallet from the snapshots table for the given window.
 */
async function getDirectHoldings(windowId: string): Promise<Map<string, bigint>> {
  const result = await pool.query<{ wallet: string; primary_token_amount: string }>(
    `SELECT DISTINCT ON (wallet) wallet, primary_token_amount::text
     FROM snapshots
     WHERE window_id = $1
     ORDER BY wallet, ts DESC`,
    [windowId]
  );

  const holdings = new Map<string, bigint>();
  for (const row of result.rows) {
    const amount = BigInt(row.primary_token_amount);
    if (amount > 0n) {
      holdings.set(row.wallet, amount);
    }
  }
  return holdings;
}
