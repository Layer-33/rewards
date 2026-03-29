// src/indexers/protocols/orca.ts
// Orca Whirlpool CLMM resolver — attributes indieSOL from pool positions to user wallets

import { PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ProtocolResolver, ProtocolPosition, ResolverConfig } from './types';

// Orca Whirlpool program
const WHIRLPOOL_PROGRAM_ID = new PublicKey('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc');

// Token-2022 program (Orca position NFTs use this)
const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

// Account sizes
const WHIRLPOOL_ACCOUNT_SIZE = 653;
const POSITION_ACCOUNT_SIZE = 216;

// Whirlpool account offsets (verified against live data)
const WP_SQRT_PRICE = 65;
const WP_TICK_CURRENT = 81;
const WP_TOKEN_MINT_A = 101;
const WP_TOKEN_VAULT_A = 133;
const WP_TOKEN_MINT_B = 181;
const WP_TOKEN_VAULT_B = 213;

// Position account offsets (verified against live data)
const POS_WHIRLPOOL = 8;
const POS_POSITION_MINT = 40;
const POS_LIQUIDITY = 72;
const POS_TICK_LOWER = 88;
const POS_TICK_UPPER = 92;

// Q64.64 constant
const Q64 = 1n << 64n;

// ---------------------------
// Buffer helpers
// ---------------------------

function readU128LE(buf: Buffer, offset: number): bigint {
  const lo = buf.readBigUInt64LE(offset);
  const hi = buf.readBigUInt64LE(offset + 8);
  return lo + (hi << 64n);
}

function readPubkey(buf: Buffer, offset: number): PublicKey {
  return new PublicKey(buf.slice(offset, offset + 32));
}

// ---------------------------
// CLMM math
// ---------------------------

/**
 * Convert a tick index to sqrt price in Q64.64 fixed-point.
 * sqrt_price = sqrt(1.0001^tick) = 1.0001^(tick/2)
 *
 * Uses floating-point intermediate — max error is ~1 lamport,
 * acceptable for a snapshot tool.
 */
function tickToSqrtPriceQ64(tick: number): bigint {
  const sqrtPrice = Math.pow(1.0001, tick / 2);
  return BigInt(Math.round(sqrtPrice * Number(Q64)));
}

/**
 * Compute token amounts for a CLMM position.
 *
 * Given a position's liquidity and tick range plus the pool's current state,
 * returns the amount of token A and token B the position holds.
 */
function computeTokenAmounts(
  liquidity: bigint,
  tickLower: number,
  tickUpper: number,
  tickCurrent: number,
  sqrtPriceCurrent: bigint,
): { amountA: bigint; amountB: bigint } {
  const sqrtPriceLower = tickToSqrtPriceQ64(tickLower);
  const sqrtPriceUpper = tickToSqrtPriceQ64(tickUpper);

  let amountA = 0n;
  let amountB = 0n;

  if (tickCurrent < tickLower) {
    // Price below range: position holds only token A
    amountA = (liquidity * (sqrtPriceUpper - sqrtPriceLower) * Q64)
      / (sqrtPriceLower * sqrtPriceUpper);
  } else if (tickCurrent >= tickUpper) {
    // Price above range: position holds only token B
    amountB = (liquidity * (sqrtPriceUpper - sqrtPriceLower)) / Q64;
  } else {
    // In range: position holds both tokens
    amountA = (liquidity * (sqrtPriceUpper - sqrtPriceCurrent) * Q64)
      / (sqrtPriceCurrent * sqrtPriceUpper);
    amountB = (liquidity * (sqrtPriceCurrent - sqrtPriceLower)) / Q64;
  }

  return { amountA, amountB };
}

// ---------------------------
// Parsed types
// ---------------------------

interface WhirlpoolData {
  address: PublicKey;
  sqrtPrice: bigint;
  tickCurrent: number;
  tokenMintA: PublicKey;
  tokenVaultA: PublicKey;
  tokenMintB: PublicKey;
  tokenVaultB: PublicKey;
  indiesolIsA: boolean;
}

interface PositionData {
  address: PublicKey;
  positionMint: PublicKey;
  liquidity: bigint;
  tickLower: number;
  tickUpper: number;
}

// ---------------------------
// Resolver
// ---------------------------

export class OrcaResolver implements ProtocolResolver {
  readonly name = 'orca';
  private config: ResolverConfig;
  private indiesolMintPk: PublicKey;

  constructor(config: ResolverConfig) {
    this.config = config;
    this.indiesolMintPk = new PublicKey(config.indiesolMint);
  }

  async resolve(): Promise<ProtocolPosition[]> {
    // Step 1: Discover pools containing indieSOL
    const pools = await this.discoverPools();
    if (pools.length === 0) {
      console.log('[orca] No Whirlpool pools found for indieSOL');
      return [];
    }
    console.log(`[orca] Found ${pools.length} pool(s) containing indieSOL`);

    // Step 2: Fetch positions for each pool
    const allPositions: { pool: WhirlpoolData; position: PositionData }[] = [];
    for (const pool of pools) {
      const positions = await this.fetchPositions(pool);
      for (const pos of positions) {
        allPositions.push({ pool, position: pos });
      }
    }

    if (allPositions.length === 0) {
      console.log('[orca] No active positions found');
      return [];
    }
    console.log(`[orca] Found ${allPositions.length} active position(s)`);

    // Step 3: Compute indieSOL per position
    const positionsWithAmounts = allPositions.map(({ pool, position }) => {
      const { amountA, amountB } = computeTokenAmounts(
        position.liquidity,
        position.tickLower,
        position.tickUpper,
        pool.tickCurrent,
        pool.sqrtPrice,
      );
      const indiesolAmount = pool.indiesolIsA ? amountA : amountB;
      return { pool, position, indiesolAmount };
    }).filter(p => p.indiesolAmount > 0n);

    if (positionsWithAmounts.length === 0) {
      console.log('[orca] No positions with non-zero indieSOL');
      return [];
    }

    // Step 4: Map position NFTs → wallet owners
    const positionMints = positionsWithAmounts.map(p => p.position.positionMint);
    const ownerMap = await this.resolvePositionOwners(positionMints);

    // Step 5: Vault sanity check
    await this.vaultSanityCheck(pools, positionsWithAmounts);

    // Build results
    const results: ProtocolPosition[] = [];
    for (const { pool, position, indiesolAmount } of positionsWithAmounts) {
      const wallet = ownerMap.get(position.positionMint.toBase58());
      if (!wallet) {
        console.log(`[orca] WARNING: Could not resolve owner for position ${position.address.toBase58()}`);
        continue;
      }
      results.push({
        wallet,
        positionAddress: position.address.toBase58(),
        indiesolAmount,
        poolAddress: pool.address.toBase58(),
      });
    }

    console.log(`[orca] Resolved ${results.length} position(s) to wallets`);
    return results;
  }

  /**
   * Step 1: Find all Whirlpool pools where one token is indieSOL.
   * Runs two getProgramAccounts calls in parallel (mint A and mint B).
   */
  private async discoverPools(): Promise<WhirlpoolData[]> {
    const mintB58 = this.indiesolMintPk.toBase58();

    const [poolsAsA, poolsAsB] = await Promise.all([
      this.config.rpc.execute(
        (conn) => conn.getProgramAccounts(WHIRLPOOL_PROGRAM_ID, {
          filters: [
            { dataSize: WHIRLPOOL_ACCOUNT_SIZE },
            { memcmp: { offset: WP_TOKEN_MINT_A, bytes: mintB58 } },
          ],
        }),
        'orca:discoverPools:mintA'
      ),
      this.config.rpc.execute(
        (conn) => conn.getProgramAccounts(WHIRLPOOL_PROGRAM_ID, {
          filters: [
            { dataSize: WHIRLPOOL_ACCOUNT_SIZE },
            { memcmp: { offset: WP_TOKEN_MINT_B, bytes: mintB58 } },
          ],
        }),
        'orca:discoverPools:mintB'
      ),
    ]);

    const pools: WhirlpoolData[] = [];

    for (const acc of poolsAsA) {
      pools.push(this.parseWhirlpool(acc.pubkey, acc.account.data as Buffer, true));
    }
    for (const acc of poolsAsB) {
      pools.push(this.parseWhirlpool(acc.pubkey, acc.account.data as Buffer, false));
    }

    return pools;
  }

  private parseWhirlpool(address: PublicKey, data: Buffer, indiesolIsA: boolean): WhirlpoolData {
    return {
      address,
      sqrtPrice: readU128LE(data, WP_SQRT_PRICE),
      tickCurrent: data.readInt32LE(WP_TICK_CURRENT),
      tokenMintA: readPubkey(data, WP_TOKEN_MINT_A),
      tokenVaultA: readPubkey(data, WP_TOKEN_VAULT_A),
      tokenMintB: readPubkey(data, WP_TOKEN_MINT_B),
      tokenVaultB: readPubkey(data, WP_TOKEN_VAULT_B),
      indiesolIsA,
    };
  }

  /**
   * Step 2: Fetch all positions for a pool. Filters out zero-liquidity positions.
   */
  private async fetchPositions(pool: WhirlpoolData): Promise<PositionData[]> {
    const accounts = await this.config.rpc.execute(
      (conn) => conn.getProgramAccounts(WHIRLPOOL_PROGRAM_ID, {
        filters: [
          { dataSize: POSITION_ACCOUNT_SIZE },
          { memcmp: { offset: POS_WHIRLPOOL, bytes: pool.address.toBase58() } },
        ],
      }),
      'orca:fetchPositions'
    );

    const positions: PositionData[] = [];
    for (const acc of accounts) {
      const data = acc.account.data as Buffer;
      const liquidity = readU128LE(data, POS_LIQUIDITY);
      if (liquidity === 0n) continue;

      positions.push({
        address: acc.pubkey,
        positionMint: readPubkey(data, POS_POSITION_MINT),
        liquidity,
        tickLower: data.readInt32LE(POS_TICK_LOWER),
        tickUpper: data.readInt32LE(POS_TICK_UPPER),
      });
    }

    return positions;
  }

  /**
   * Step 4: Map position NFT mints → wallet owners.
   *
   * Position NFTs may use either standard SPL Token or Token-2022.
   * For each mint, getTokenLargestAccounts returns the single holder,
   * then we batch-fetch those token accounts to read the owner field.
   */
  private async resolvePositionOwners(
    positionMints: PublicKey[]
  ): Promise<Map<string, string>> {
    const ownerMap = new Map<string, string>();

    // For each position mint, find the token account holding it
    const tokenAccountAddresses: { mint: string; tokenAccount: PublicKey }[] = [];

    for (const mint of positionMints) {
      try {
        const result = await this.config.rpc.execute(
          (conn) => conn.getTokenLargestAccounts(mint),
          'orca:getPositionNftHolder'
        );

        const holders = result.value.filter(h => h.uiAmount !== null && h.uiAmount > 0);
        if (holders.length > 0) {
          tokenAccountAddresses.push({
            mint: mint.toBase58(),
            tokenAccount: new PublicKey(holders[0].address),
          });
        } else {
          console.log(`[orca] WARNING: No holder found for position NFT ${mint.toBase58()}`);
        }
      } catch (e: any) {
        console.log(`[orca] WARNING: Failed to look up NFT holder for ${mint.toBase58()}: ${e.message}`);
      }
    }

    // Batch fetch token accounts to get owners (100 per call)
    const BATCH_SIZE = 100;
    for (let i = 0; i < tokenAccountAddresses.length; i += BATCH_SIZE) {
      const batch = tokenAccountAddresses.slice(i, i + BATCH_SIZE);
      const pubkeys = batch.map(b => b.tokenAccount);

      const accountInfos = await this.config.rpc.execute(
        (conn) => conn.getMultipleAccountsInfo(pubkeys),
        'orca:resolveOwners'
      );

      for (let j = 0; j < batch.length; j++) {
        const info = accountInfos[j];
        if (!info) continue;

        const data = info.data as Buffer;
        // Owner is at bytes 32-64 in both SPL Token and Token-2022 account layouts
        const owner = readPubkey(data, 32).toBase58();
        ownerMap.set(batch[j].mint, owner);
      }
    }

    return ownerMap;
  }

  /**
   * Step 5: Verify that computed position amounts don't exceed vault balance.
   */
  private async vaultSanityCheck(
    pools: WhirlpoolData[],
    positions: { pool: WhirlpoolData; indiesolAmount: bigint }[]
  ): Promise<void> {
    for (const pool of pools) {
      const vault = pool.indiesolIsA ? pool.tokenVaultA : pool.tokenVaultB;

      const vaultInfo = await this.config.rpc.execute(
        (conn) => conn.getAccountInfo(vault),
        'orca:vaultCheck'
      );

      if (!vaultInfo) {
        console.log(`[orca] WARNING: Could not fetch vault ${vault.toBase58()}`);
        continue;
      }

      const vaultData = vaultInfo.data as Buffer;
      const vaultBalance = vaultData.readBigUInt64LE(64);

      const poolPositionSum = positions
        .filter(p => p.pool.address.equals(pool.address))
        .reduce((sum, p) => sum + p.indiesolAmount, 0n);

      if (poolPositionSum > vaultBalance) {
        console.log(
          `[orca] WARNING: Position sum (${poolPositionSum}) exceeds vault balance (${vaultBalance}) ` +
          `for pool ${pool.address.toBase58()} — delta: ${poolPositionSum - vaultBalance}`
        );
      } else {
        const delta = vaultBalance - poolPositionSum;
        console.log(
          `[orca] Vault check OK: positions=${poolPositionSum}, vault=${vaultBalance}, ` +
          `fees/unattributed=${delta}`
        );
      }
    }
  }
}
