// src/indexers/protocols/meteora.ts
// Meteora DLMM resolver — attributes indieSOL from DLMM pool positions to user wallets

import { PublicKey } from '@solana/web3.js';
import { ProtocolResolver, ProtocolPosition, ResolverConfig } from './types';

// Meteora DLMM program
const METEORA_PROGRAM_ID = new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');

// Anchor discriminators from IDL (used instead of dataSize for Helius compatibility)
const LB_PAIR_DISC = Buffer.from([33, 11, 49, 98, 181, 101, 177, 13]);
const POSITION_V1_DISC = Buffer.from([170, 188, 143, 228, 122, 64, 247, 208]);
const POSITION_V2_DISC = Buffer.from([117, 176, 212, 199, 245, 180, 133, 182]);
const BIN_ARRAY_DISC = Buffer.from([92, 142, 92, 220, 5, 148, 70, 181]);

// Account sizes (for reference / validation)
const POSITION_V1_SIZE = 7560;
const POSITION_V2_SIZE = 8120;

// LbPair offsets (verified)
const PAIR_ACTIVE_ID = 76;       // i32
const PAIR_BIN_STEP = 80;        // u16
const PAIR_TOKEN_X_MINT = 88;    // Pubkey
const PAIR_TOKEN_Y_MINT = 120;   // Pubkey
const PAIR_RESERVE_X = 152;      // Pubkey
const PAIR_RESERVE_Y = 184;      // Pubkey

// Position offsets (shared between V1 and V2 for the fields we use)
const POS_LB_PAIR = 8;           // Pubkey
const POS_OWNER = 40;            // Pubkey
const POS_SHARES_START = 72;     // u64[70] (V1) or u128[70] (V2)

// V1: lower_bin_id at 7352, upper_bin_id at 7356
// V2: lower_bin_id at 7912, upper_bin_id at 7916
const POS_V1_LOWER_BIN = 7352;
const POS_V1_UPPER_BIN = 7356;
const POS_V2_LOWER_BIN = 7912;
const POS_V2_UPPER_BIN = 7916;

// BinArray: 70 bins per array, header at offset 0-55, bins start at 56
const BIN_ARRAY_LB_PAIR = 24;    // Pubkey in BinArray header
const BIN_ARRAY_INDEX = 8;       // i64 in BinArray header
const BINS_START = 56;
const BIN_SIZE = 144;
const BINS_PER_ARRAY = 70;

// Bin layout (within each 144-byte bin)
const BIN_AMOUNT_X = 0;          // u64
const BIN_AMOUNT_Y = 8;          // u64
const BIN_LIQUIDITY_SUPPLY = 32; // u128 (after price u128 at offset 16)

function readU128LE(buf: Buffer, offset: number): bigint {
  const lo = buf.readBigUInt64LE(offset);
  const hi = buf.readBigUInt64LE(offset + 8);
  return lo + (hi << 64n);
}

function readPubkey(buf: Buffer, offset: number): PublicKey {
  return new PublicKey(buf.slice(offset, offset + 32));
}

// ---------------------------
// Types
// ---------------------------

interface PoolData {
  address: PublicKey;
  activeId: number;
  binStep: number;
  tokenXMint: PublicKey;
  tokenYMint: PublicKey;
  reserveX: PublicKey;
  reserveY: PublicKey;
  indiesolIsX: boolean;
}

interface BinData {
  amountX: bigint;
  amountY: bigint;
  liquiditySupply: bigint;
}

interface PositionData {
  address: PublicKey;
  owner: PublicKey;
  lowerBinId: number;
  upperBinId: number;
  shares: bigint[];
  version: 1 | 2;
}

// ---------------------------
// Resolver
// ---------------------------

export class MeteoraResolver implements ProtocolResolver {
  readonly name = 'meteora';
  private config: ResolverConfig;
  private indiesolMintPk: PublicKey;

  constructor(config: ResolverConfig) {
    this.config = config;
    this.indiesolMintPk = new PublicKey(config.indiesolMint);
  }

  async resolve(): Promise<ProtocolPosition[]> {
    // Step 1: Discover LbPairs containing indieSOL
    const pools = await this.discoverPools();
    if (pools.length === 0) {
      console.log('[meteora] No DLMM pools found for indieSOL');
      return [];
    }
    console.log(`[meteora] Found ${pools.length} pool(s) containing indieSOL`);

    // Step 2: Filter to pools with non-zero vault balance (skip empty/dead pools)
    const activePools = await this.filterActivePools(pools);
    if (activePools.length === 0) {
      console.log('[meteora] No pools with indieSOL vault balance');
      return [];
    }
    console.log(`[meteora] ${activePools.length} pool(s) with non-zero vault balance`);

    const results: ProtocolPosition[] = [];

    for (const pool of activePools) {
      // Step 3: Fetch BinArrays and positions for this pool
      const [bins, positions] = await Promise.all([
        this.fetchBins(pool),
        this.fetchPositions(pool),
      ]);
      if (positions.length === 0) continue;

      console.log(`[meteora] Pool ${pool.address.toBase58().substring(0, 12)}...: ${positions.length} position(s), ${bins.size} active bins`);

      // Step 4: Compute indieSOL per position
      for (const pos of positions) {
        const indiesolAmount = this.computePositionAmount(pos, bins, pool.indiesolIsX);
        if (indiesolAmount > 0n) {
          results.push({
            wallet: pos.owner.toBase58(),
            positionAddress: pos.address.toBase58(),
            indiesolAmount,
            poolAddress: pool.address.toBase58(),
          });
        }
      }
    }

    // Step 5: Vault sanity check (only active pools)
    await this.vaultSanityCheck(activePools, results);

    if (results.length === 0) {
      console.log('[meteora] No positions with non-zero indieSOL');
    } else {
      const total = results.reduce((sum, p) => sum + p.indiesolAmount, 0n);
      console.log(`[meteora] Resolved ${results.length} position(s), total ${Number(total) / 1e9} indieSOL`);
    }

    return results;
  }

  /**
   * Filter pools to those with non-zero indieSOL vault balance.
   * This avoids expensive BinArray/Position fetches for dead pools.
   */
  private async filterActivePools(pools: PoolData[]): Promise<PoolData[]> {
    const vaultPubkeys = pools.map(p => p.indiesolIsX ? p.reserveX : p.reserveY);

    const BATCH_SIZE = 100;
    const active: PoolData[] = [];

    for (let i = 0; i < vaultPubkeys.length; i += BATCH_SIZE) {
      const batch = vaultPubkeys.slice(i, i + BATCH_SIZE);
      const infos = await this.config.rpc.execute(
        (conn) => conn.getMultipleAccountsInfo(batch),
        'meteora:filterActivePools'
      );

      for (let j = 0; j < batch.length; j++) {
        const info = infos[j];
        if (!info) continue;
        const balance = (info.data as Buffer).readBigUInt64LE(64);
        // Only include pools with meaningful balance (> 1000 lamports / 0.000001 indieSOL)
        if (balance > 1000n) {
          active.push(pools[i + j]);
        }
      }
    }

    return active;
  }

  /**
   * Discover LbPair pools where indieSOL is either token X or token Y.
   */
  private async discoverPools(): Promise<PoolData[]> {
    const mintB58 = this.indiesolMintPk.toBase58();

    const discB64 = LB_PAIR_DISC.toString('base64');
    const [asX, asY] = await Promise.all([
      this.config.rpc.execute(
        (conn) => conn.getProgramAccounts(METEORA_PROGRAM_ID, {
          filters: [
            { memcmp: { offset: 0, bytes: discB64, encoding: 'base64' } },
            { memcmp: { offset: PAIR_TOKEN_X_MINT, bytes: mintB58 } },
          ],
        }),
        'meteora:discoverPools:tokenX'
      ),
      this.config.rpc.execute(
        (conn) => conn.getProgramAccounts(METEORA_PROGRAM_ID, {
          filters: [
            { memcmp: { offset: 0, bytes: discB64, encoding: 'base64' } },
            { memcmp: { offset: PAIR_TOKEN_Y_MINT, bytes: mintB58 } },
          ],
        }),
        'meteora:discoverPools:tokenY'
      ),
    ]);

    const pools: PoolData[] = [];
    for (const acc of asX) {
      pools.push(this.parsePool(acc.pubkey, acc.account.data as Buffer, true));
    }
    for (const acc of asY) {
      pools.push(this.parsePool(acc.pubkey, acc.account.data as Buffer, false));
    }
    return pools;
  }

  private parsePool(address: PublicKey, data: Buffer, indiesolIsX: boolean): PoolData {
    return {
      address,
      activeId: data.readInt32LE(PAIR_ACTIVE_ID),
      binStep: data.readUInt16LE(PAIR_BIN_STEP),
      tokenXMint: readPubkey(data, PAIR_TOKEN_X_MINT),
      tokenYMint: readPubkey(data, PAIR_TOKEN_Y_MINT),
      reserveX: readPubkey(data, PAIR_RESERVE_X),
      reserveY: readPubkey(data, PAIR_RESERVE_Y),
      indiesolIsX,
    };
  }

  /**
   * Fetch all BinArrays for a pool and build a map of bin_id → bin data.
   */
  private async fetchBins(pool: PoolData): Promise<Map<number, BinData>> {
    const binArrayAccounts = await this.config.rpc.execute(
      (conn) => conn.getProgramAccounts(METEORA_PROGRAM_ID, {
        filters: [
          { memcmp: { offset: 0, bytes: BIN_ARRAY_DISC.toString('base64'), encoding: 'base64' } },
          { memcmp: { offset: BIN_ARRAY_LB_PAIR, bytes: pool.address.toBase58() } },
        ],
      }),
      'meteora:fetchBins'
    );

    const bins = new Map<number, BinData>();

    for (const acc of binArrayAccounts) {
      const data = acc.account.data as Buffer;
      const arrIndex = Number(data.readBigInt64LE(BIN_ARRAY_INDEX));

      for (let i = 0; i < BINS_PER_ARRAY; i++) {
        const off = BINS_START + i * BIN_SIZE;
        const liquiditySupply = readU128LE(data, off + BIN_LIQUIDITY_SUPPLY);
        if (liquiditySupply === 0n) continue;

        const binId = arrIndex * BINS_PER_ARRAY + i;
        bins.set(binId, {
          amountX: data.readBigUInt64LE(off + BIN_AMOUNT_X),
          amountY: data.readBigUInt64LE(off + BIN_AMOUNT_Y),
          liquiditySupply,
        });
      }
    }

    return bins;
  }

  /**
   * Fetch both V1 and V2 positions for a pool.
   */
  private async fetchPositions(pool: PoolData): Promise<PositionData[]> {
    const poolB58 = pool.address.toBase58();
    const [v2Accounts, v1Accounts] = await Promise.all([
      this.config.rpc.execute(
        (conn) => conn.getProgramAccounts(METEORA_PROGRAM_ID, {
          filters: [
            { memcmp: { offset: 0, bytes: POSITION_V2_DISC.toString('base64'), encoding: 'base64' } },
            { memcmp: { offset: POS_LB_PAIR, bytes: poolB58 } },
          ],
        }),
        'meteora:fetchPositionsV2'
      ),
      this.config.rpc.execute(
        (conn) => conn.getProgramAccounts(METEORA_PROGRAM_ID, {
          filters: [
            { memcmp: { offset: 0, bytes: POSITION_V1_DISC.toString('base64'), encoding: 'base64' } },
            { memcmp: { offset: POS_LB_PAIR, bytes: poolB58 } },
          ],
        }),
        'meteora:fetchPositionsV1'
      ),
    ]);

    const positions: PositionData[] = [];

    for (const acc of v2Accounts) {
      positions.push(this.parsePosition(acc.pubkey, acc.account.data as Buffer, 2));
    }
    for (const acc of v1Accounts) {
      positions.push(this.parsePosition(acc.pubkey, acc.account.data as Buffer, 1));
    }

    return positions;
  }

  private parsePosition(address: PublicKey, data: Buffer, version: 1 | 2): PositionData {
    const lowerBinOffset = version === 2 ? POS_V2_LOWER_BIN : POS_V1_LOWER_BIN;
    const upperBinOffset = version === 2 ? POS_V2_UPPER_BIN : POS_V1_UPPER_BIN;
    const shareSize = version === 2 ? 16 : 8; // u128 for V2, u64 for V1

    const lowerBinId = data.readInt32LE(lowerBinOffset);
    const upperBinId = data.readInt32LE(upperBinOffset);
    const numBins = Math.min(upperBinId - lowerBinId + 1, 70);

    const shares: bigint[] = [];
    for (let i = 0; i < numBins; i++) {
      const share = version === 2
        ? readU128LE(data, POS_SHARES_START + i * shareSize)
        : data.readBigUInt64LE(POS_SHARES_START + i * shareSize);
      shares.push(share);
    }

    return { address, owner: readPubkey(data, POS_OWNER), lowerBinId, upperBinId, shares, version };
  }

  /**
   * Compute the indieSOL amount for a position based on its shares in each bin.
   *
   * For each bin: user_amount = (user_share / bin.liquiditySupply) * bin.amount
   * indieSOL is either amountX or amountY depending on which side it is.
   */
  private computePositionAmount(
    position: PositionData,
    bins: Map<number, BinData>,
    indiesolIsX: boolean,
  ): bigint {
    let total = 0n;

    for (let i = 0; i < position.shares.length; i++) {
      const userShare = position.shares[i];
      if (userShare === 0n) continue;

      const binId = position.lowerBinId + i;
      const bin = bins.get(binId);
      if (!bin || bin.liquiditySupply === 0n) continue;

      const binAmount = indiesolIsX ? bin.amountX : bin.amountY;
      total += (userShare * binAmount) / bin.liquiditySupply;
    }

    return total;
  }

  /**
   * Verify computed amounts don't exceed vault balance.
   */
  private async vaultSanityCheck(
    pools: PoolData[],
    positions: ProtocolPosition[],
  ): Promise<void> {
    for (const pool of pools) {
      const vault = pool.indiesolIsX ? pool.reserveX : pool.reserveY;

      const vaultInfo = await this.config.rpc.execute(
        (conn) => conn.getAccountInfo(vault),
        'meteora:vaultCheck'
      );

      if (!vaultInfo) {
        console.log(`[meteora] WARNING: Could not fetch vault ${vault.toBase58()}`);
        continue;
      }

      const vaultBalance = (vaultInfo.data as Buffer).readBigUInt64LE(64);
      const positionSum = positions
        .filter(p => p.poolAddress === pool.address.toBase58())
        .reduce((sum, p) => sum + p.indiesolAmount, 0n);

      if (positionSum > vaultBalance) {
        console.log(
          `[meteora] WARNING: Position sum (${positionSum}) exceeds vault (${vaultBalance}) ` +
          `for pool ${pool.address.toBase58().substring(0, 12)}...`
        );
      } else {
        const delta = vaultBalance - positionSum;
        console.log(
          `[meteora] Vault check OK: positions=${positionSum}, vault=${vaultBalance}, ` +
          `fees/unattributed=${delta}`
        );
      }
    }
  }
}
