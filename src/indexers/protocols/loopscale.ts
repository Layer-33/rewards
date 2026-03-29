// src/indexers/protocols/loopscale.ts
// Loopscale lending resolver — attributes indieSOL collateral from active loans to borrower wallets

import { PublicKey } from '@solana/web3.js';
import { ProtocolResolver, ProtocolPosition, ResolverConfig } from './types';

// Loopscale program
const LOOPSCALE_PROGRAM_ID = new PublicKey('1oopBoJG58DgkUVKkEzKgyG9dvRmpgeEm1AVjoHkF78');

// Loan account size (verified against live data — includes 24 bytes beyond IDL computed size)
const LOAN_ACCOUNT_SIZE = 1658;

// Loan discriminator from IDL
const LOAN_DISCRIMINATOR = Buffer.from([20, 195, 70, 117, 165, 227, 182, 1]);

// Number of collateral slots per loan
const COLLATERAL_SLOTS = 5;

// Loan account offsets (verified against live data)
const LOAN_STATUS = 10;       // u8
const LOAN_BORROWER = 11;     // Pubkey (32 bytes)

// Collateral array starts at offset 969 (verified)
// Each CollateralData is 73 bytes: asset_mint(32) + amount(8) + asset_type(1) + asset_identifier(32)
const COLLATERAL_START = 969;
const COLLATERAL_ENTRY_SIZE = 73;
const COLLATERAL_MINT_OFFSET = 0;
const COLLATERAL_AMOUNT_OFFSET = 32;

function readPubkey(buf: Buffer, offset: number): PublicKey {
  return new PublicKey(buf.slice(offset, offset + 32));
}

export class LoopscaleResolver implements ProtocolResolver {
  readonly name = 'loopscale';
  private config: ResolverConfig;
  private indiesolMintPk: PublicKey;

  constructor(config: ResolverConfig) {
    this.config = config;
    this.indiesolMintPk = new PublicKey(config.indiesolMint);
  }

  async resolve(): Promise<ProtocolPosition[]> {
    // Find all Loan accounts with indieSOL in any collateral slot.
    // We search each of the 5 collateral slots in parallel.
    const searches = [];
    for (let slot = 0; slot < COLLATERAL_SLOTS; slot++) {
      const mintOffset = COLLATERAL_START + (slot * COLLATERAL_ENTRY_SIZE) + COLLATERAL_MINT_OFFSET;
      searches.push(
        this.config.rpc.execute(
          (conn) => conn.getProgramAccounts(LOOPSCALE_PROGRAM_ID, {
            filters: [
              { dataSize: LOAN_ACCOUNT_SIZE },
              { memcmp: { offset: mintOffset, bytes: this.indiesolMintPk.toBase58() } },
            ],
          }),
          `loopscale:findLoans:slot${slot}`
        )
      );
    }

    const searchResults = await Promise.all(searches);

    // Deduplicate across slots (a loan could have indieSOL in multiple slots)
    const seen = new Set<string>();
    const results: ProtocolPosition[] = [];

    for (const accounts of searchResults) {
      for (const acc of accounts) {
        const loanAddr = acc.pubkey.toBase58();
        if (seen.has(loanAddr)) continue;
        seen.add(loanAddr);

        const positions = this.parseLoan(acc.pubkey, acc.account.data as Buffer);
        results.push(...positions);
      }
    }

    if (results.length === 0) {
      console.log('[loopscale] No active loans with indieSOL collateral found');
    } else {
      const totalAmount = results.reduce((sum, p) => sum + p.indiesolAmount, 0n);
      console.log(
        `[loopscale] Found ${results.length} position(s) across ${seen.size} loan(s), ` +
        `total ${Number(totalAmount) / 1e9} indieSOL`
      );
    }

    return results;
  }

  /**
   * Parse a Loan account and extract indieSOL collateral attributed to the borrower.
   *
   * In a "Loop" (leveraged) position, the user deposits X indieSOL, borrows SOL,
   * buys more indieSOL, and deposits it as additional collateral — all atomically.
   * The collateral.amount reflects the TOTAL deposited (original + looped),
   * which is the user's effective holding since that full amount is in the stake pool.
   */
  private parseLoan(loanAddress: PublicKey, data: Buffer): ProtocolPosition[] {
    // Verify discriminator
    if (!data.slice(0, 8).equals(LOAN_DISCRIMINATOR)) {
      console.log(`[loopscale] WARNING: Unexpected discriminator for ${loanAddress.toBase58()}`);
      return [];
    }

    const borrower = readPubkey(data, LOAN_BORROWER).toBase58();
    const positions: ProtocolPosition[] = [];

    // Sum indieSOL across all collateral slots
    let totalIndiesol = 0n;
    for (let slot = 0; slot < COLLATERAL_SLOTS; slot++) {
      const base = COLLATERAL_START + (slot * COLLATERAL_ENTRY_SIZE);
      const mint = readPubkey(data, base + COLLATERAL_MINT_OFFSET);
      const amount = data.readBigUInt64LE(base + COLLATERAL_AMOUNT_OFFSET);

      if (mint.equals(this.indiesolMintPk) && amount > 0n) {
        totalIndiesol += amount;
      }
    }

    if (totalIndiesol > 0n) {
      positions.push({
        wallet: borrower,
        positionAddress: loanAddress.toBase58(),
        indiesolAmount: totalIndiesol,
        poolAddress: loanAddress.toBase58(), // loan is the "pool" for Loopscale
      });
    }

    return positions;
  }
}
