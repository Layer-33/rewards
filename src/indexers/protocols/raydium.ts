// src/indexers/protocols/raydium.ts
// Raydium resolver — attributes indieSOL from CPMM and CLMM pools to user wallets

import { PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { ProtocolResolver, ProtocolPosition, ResolverConfig } from './types';

// Raydium program IDs
const CPMM_PROGRAM_ID = new PublicKey('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C');
const CLMM_PROGRAM_ID = new PublicKey('CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK');

// Token-2022
const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

// Discriminators (from IDL)
const CPMM_POOL_DISC = Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]);
const CLMM_POOL_DISC = Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]);
const CLMM_POSITION_DISC = Buffer.from([70, 111, 150, 126, 230, 15, 25, 117]);

// CPMM PoolState offsets (verified from IDL, bytemuck C-repr)
const CPMM_TOKEN_0_VAULT = 72;
const CPMM_TOKEN_1_VAULT = 104;
const CPMM_LP_MINT = 136;
const CPMM_TOKEN_0_MINT = 168;
const CPMM_TOKEN_1_MINT = 200;
const CPMM_LP_SUPPLY = 333;  // u64

// CLMM PoolState offsets (verified from IDL)
const CLMM_TOKEN_MINT_0 = 73;
const CLMM_TOKEN_MINT_1 = 105;
const CLMM_TOKEN_VAULT_0 = 137;
const CLMM_TOKEN_VAULT_1 = 169;
const CLMM_SQRT_PRICE = 253;   // u128
const CLMM_TICK_CURRENT = 269; // i32

// CLMM PersonalPositionState offsets (verified from IDL)
const CLMM_POS_NFT_MINT = 9;       // Pubkey
const CLMM_POS_POOL_ID = 41;       // Pubkey
const CLMM_POS_TICK_LOWER = 73;    // i32
const CLMM_POS_TICK_UPPER = 77;    // i32
const CLMM_POS_LIQUIDITY = 81;     // u128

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
// CLMM math (same as Orca — Uniswap v3 concentrated liquidity)
// ---------------------------

function tickToSqrtPriceQ64(tick: number): bigint {
  const sqrtPrice = Math.pow(1.0001, tick / 2);
  return BigInt(Math.round(sqrtPrice * Number(Q64)));
}

function computeClmmTokenAmounts(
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
    amountA = (liquidity * (sqrtPriceUpper - sqrtPriceLower) * Q64) / (sqrtPriceLower * sqrtPriceUpper);
  } else if (tickCurrent >= tickUpper) {
    amountB = (liquidity * (sqrtPriceUpper - sqrtPriceLower)) / Q64;
  } else {
    amountA = (liquidity * (sqrtPriceUpper - sqrtPriceCurrent) * Q64) / (sqrtPriceCurrent * sqrtPriceUpper);
    amountB = (liquidity * (sqrtPriceCurrent - sqrtPriceLower)) / Q64;
  }

  return { amountA, amountB };
}

// ---------------------------
// Types
// ---------------------------

interface CpmmPool {
  address: PublicKey;
  tokenVault0: PublicKey;
  tokenVault1: PublicKey;
  lpMint: PublicKey;
  tokenMint0: PublicKey;
  tokenMint1: PublicKey;
  lpSupply: bigint;
  indiesolIs0: boolean;
}

interface ClmmPool {
  address: PublicKey;
  tokenMint0: PublicKey;
  tokenMint1: PublicKey;
  tokenVault0: PublicKey;
  tokenVault1: PublicKey;
  sqrtPrice: bigint;
  tickCurrent: number;
  indiesolIs0: boolean;
}

// ---------------------------
// Resolver
// ---------------------------

export class RaydiumResolver implements ProtocolResolver {
  readonly name = 'raydium';
  private config: ResolverConfig;
  private indiesolMintPk: PublicKey;

  constructor(config: ResolverConfig) {
    this.config = config;
    this.indiesolMintPk = new PublicKey(config.indiesolMint);
  }

  async resolve(): Promise<ProtocolPosition[]> {
    const results: ProtocolPosition[] = [];

    // Run CPMM and CLMM discovery in parallel
    const [cpmmPositions, clmmPositions] = await Promise.all([
      this.resolveCpmm(),
      this.resolveClmm(),
    ]);

    results.push(...cpmmPositions, ...clmmPositions);

    if (results.length === 0) {
      console.log('[raydium] No positions with indieSOL found');
    } else {
      const total = results.reduce((sum, p) => sum + p.indiesolAmount, 0n);
      console.log(`[raydium] Resolved ${results.length} position(s), total ${Number(total) / 1e9} indieSOL`);
    }

    return results;
  }

  // ============================
  // CPMM (LP-token based pools)
  // ============================

  private async resolveCpmm(): Promise<ProtocolPosition[]> {
    const pools = await this.discoverCpmmPools();
    if (pools.length === 0) {
      console.log('[raydium] No CPMM pools found for indieSOL');
      return [];
    }
    console.log(`[raydium] Found ${pools.length} CPMM pool(s)`);

    const results: ProtocolPosition[] = [];

    for (const pool of pools) {
      // Get vault balance for indieSOL side
      const vault = pool.indiesolIs0 ? pool.tokenVault0 : pool.tokenVault1;
      const vaultInfo = await this.config.rpc.execute(
        (conn) => conn.getAccountInfo(vault),
        'raydium:cpmmVault'
      );
      if (!vaultInfo) continue;
      const vaultBalance = (vaultInfo.data as Buffer).readBigUInt64LE(64);
      if (vaultBalance === 0n) continue;

      if (pool.lpSupply === 0n) continue;

      // Find all LP token holders
      const lpHolders = await this.findLpHolders(pool.lpMint);

      for (const { wallet, lpBalance } of lpHolders) {
        const indiesolAmount = (lpBalance * vaultBalance) / pool.lpSupply;
        if (indiesolAmount > 0n) {
          results.push({
            wallet,
            positionAddress: pool.address.toBase58(),
            indiesolAmount,
            poolAddress: pool.address.toBase58(),
          });
        }
      }
    }

    return results;
  }

  private async discoverCpmmPools(): Promise<CpmmPool[]> {
    const mintB58 = this.indiesolMintPk.toBase58();
    const discB64 = CPMM_POOL_DISC.toString('base64');

    const [as0, as1] = await Promise.all([
      this.config.rpc.execute(
        (conn) => conn.getProgramAccounts(CPMM_PROGRAM_ID, {
          filters: [
            { memcmp: { offset: 0, bytes: discB64, encoding: 'base64' } },
            { memcmp: { offset: CPMM_TOKEN_0_MINT, bytes: mintB58 } },
          ],
        }),
        'raydium:cpmmDiscover0'
      ),
      this.config.rpc.execute(
        (conn) => conn.getProgramAccounts(CPMM_PROGRAM_ID, {
          filters: [
            { memcmp: { offset: 0, bytes: discB64, encoding: 'base64' } },
            { memcmp: { offset: CPMM_TOKEN_1_MINT, bytes: mintB58 } },
          ],
        }),
        'raydium:cpmmDiscover1'
      ),
    ]);

    const pools: CpmmPool[] = [];
    for (const acc of as0) {
      pools.push(this.parseCpmmPool(acc.pubkey, acc.account.data as Buffer, true));
    }
    for (const acc of as1) {
      pools.push(this.parseCpmmPool(acc.pubkey, acc.account.data as Buffer, false));
    }
    return pools;
  }

  private parseCpmmPool(address: PublicKey, data: Buffer, indiesolIs0: boolean): CpmmPool {
    return {
      address,
      tokenVault0: readPubkey(data, CPMM_TOKEN_0_VAULT),
      tokenVault1: readPubkey(data, CPMM_TOKEN_1_VAULT),
      lpMint: readPubkey(data, CPMM_LP_MINT),
      tokenMint0: readPubkey(data, CPMM_TOKEN_0_MINT),
      tokenMint1: readPubkey(data, CPMM_TOKEN_1_MINT),
      lpSupply: data.readBigUInt64LE(CPMM_LP_SUPPLY),
      indiesolIs0,
    };
  }

  /**
   * Find all wallets holding a given LP token mint.
   * Uses getParsedProgramAccounts on the Token Program.
   */
  private async findLpHolders(
    lpMint: PublicKey
  ): Promise<{ wallet: string; lpBalance: bigint }[]> {
    const accounts = await this.config.rpc.execute(
      (conn) => conn.getParsedProgramAccounts(TOKEN_PROGRAM_ID, {
        filters: [
          { dataSize: 165 },
          { memcmp: { offset: 0, bytes: lpMint.toBase58() } },
        ],
      }),
      'raydium:findLpHolders'
    );

    const holders: { wallet: string; lpBalance: bigint }[] = [];
    for (const acc of accounts) {
      const parsed = (acc.account.data as any).parsed?.info;
      if (!parsed) continue;
      const balance = BigInt(parsed.tokenAmount.amount);
      if (balance > 0n) {
        holders.push({ wallet: parsed.owner, lpBalance: balance });
      }
    }

    return holders;
  }

  // ============================
  // CLMM (concentrated liquidity, position-based)
  // ============================

  private async resolveClmm(): Promise<ProtocolPosition[]> {
    const pools = await this.discoverClmmPools();
    if (pools.length === 0) {
      console.log('[raydium] No CLMM pools found for indieSOL');
      return [];
    }
    console.log(`[raydium] Found ${pools.length} CLMM pool(s)`);

    const results: ProtocolPosition[] = [];

    for (const pool of pools) {
      // Find positions for this pool
      const posDiscB64 = CLMM_POSITION_DISC.toString('base64');
      const positionAccounts = await this.config.rpc.execute(
        (conn) => conn.getProgramAccounts(CLMM_PROGRAM_ID, {
          filters: [
            { memcmp: { offset: 0, bytes: posDiscB64, encoding: 'base64' } },
            { memcmp: { offset: CLMM_POS_POOL_ID, bytes: pool.address.toBase58() } },
          ],
        }),
        'raydium:clmmPositions'
      );

      if (positionAccounts.length === 0) continue;

      // Resolve NFT owners
      const positionsWithAmounts: { nftMint: PublicKey; indiesolAmount: bigint; posAddr: string }[] = [];

      for (const acc of positionAccounts) {
        const data = acc.account.data as Buffer;
        const liquidity = readU128LE(data, CLMM_POS_LIQUIDITY);
        if (liquidity === 0n) continue;

        const tickLower = data.readInt32LE(CLMM_POS_TICK_LOWER);
        const tickUpper = data.readInt32LE(CLMM_POS_TICK_UPPER);

        const { amountA, amountB } = computeClmmTokenAmounts(
          liquidity, tickLower, tickUpper, pool.tickCurrent, pool.sqrtPrice,
        );

        const indiesolAmount = pool.indiesolIs0 ? amountA : amountB;
        if (indiesolAmount > 0n) {
          positionsWithAmounts.push({
            nftMint: readPubkey(data, CLMM_POS_NFT_MINT),
            indiesolAmount,
            posAddr: acc.pubkey.toBase58(),
          });
        }
      }

      // Map NFT mints → wallet owners
      const ownerMap = await this.resolveNftOwners(positionsWithAmounts.map(p => p.nftMint));

      for (const pos of positionsWithAmounts) {
        const wallet = ownerMap.get(pos.nftMint.toBase58());
        if (!wallet) continue;
        results.push({
          wallet,
          positionAddress: pos.posAddr,
          indiesolAmount: pos.indiesolAmount,
          poolAddress: pool.address.toBase58(),
        });
      }
    }

    return results;
  }

  private async discoverClmmPools(): Promise<ClmmPool[]> {
    const mintB58 = this.indiesolMintPk.toBase58();
    const discB64 = CLMM_POOL_DISC.toString('base64');

    const [as0, as1] = await Promise.all([
      this.config.rpc.execute(
        (conn) => conn.getProgramAccounts(CLMM_PROGRAM_ID, {
          filters: [
            { memcmp: { offset: 0, bytes: discB64, encoding: 'base64' } },
            { memcmp: { offset: CLMM_TOKEN_MINT_0, bytes: mintB58 } },
          ],
        }),
        'raydium:clmmDiscover0'
      ),
      this.config.rpc.execute(
        (conn) => conn.getProgramAccounts(CLMM_PROGRAM_ID, {
          filters: [
            { memcmp: { offset: 0, bytes: discB64, encoding: 'base64' } },
            { memcmp: { offset: CLMM_TOKEN_MINT_1, bytes: mintB58 } },
          ],
        }),
        'raydium:clmmDiscover1'
      ),
    ]);

    const pools: ClmmPool[] = [];
    for (const acc of as0) {
      pools.push(this.parseClmmPool(acc.pubkey, acc.account.data as Buffer, true));
    }
    for (const acc of as1) {
      pools.push(this.parseClmmPool(acc.pubkey, acc.account.data as Buffer, false));
    }
    return pools;
  }

  private parseClmmPool(address: PublicKey, data: Buffer, indiesolIs0: boolean): ClmmPool {
    return {
      address,
      tokenMint0: readPubkey(data, CLMM_TOKEN_MINT_0),
      tokenMint1: readPubkey(data, CLMM_TOKEN_MINT_1),
      tokenVault0: readPubkey(data, CLMM_TOKEN_VAULT_0),
      tokenVault1: readPubkey(data, CLMM_TOKEN_VAULT_1),
      sqrtPrice: readU128LE(data, CLMM_SQRT_PRICE),
      tickCurrent: data.readInt32LE(CLMM_TICK_CURRENT),
      indiesolIs0,
    };
  }

  /**
   * Map position NFT mints → wallet owners.
   * Checks both standard SPL Token and Token-2022.
   */
  private async resolveNftOwners(nftMints: PublicKey[]): Promise<Map<string, string>> {
    const ownerMap = new Map<string, string>();

    for (const mint of nftMints) {
      try {
        const result = await this.config.rpc.execute(
          (conn) => conn.getTokenLargestAccounts(mint),
          'raydium:getNftHolder'
        );
        const holders = result.value.filter(h => h.uiAmount !== null && h.uiAmount > 0);
        if (holders.length === 0) continue;

        const tokenAccountInfo = await this.config.rpc.execute(
          (conn) => conn.getAccountInfo(new PublicKey(holders[0].address)),
          'raydium:getTokenAccountOwner'
        );
        if (!tokenAccountInfo) continue;

        const owner = readPubkey(tokenAccountInfo.data as Buffer, 32).toBase58();
        ownerMap.set(mint.toBase58(), owner);
      } catch {
        // Skip positions where NFT lookup fails
      }
    }

    return ownerMap;
  }
}
