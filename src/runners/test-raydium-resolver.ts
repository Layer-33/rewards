// src/runners/test-raydium-resolver.ts
// Test runner for the Raydium resolver

import 'dotenv/config';
import { FailoverConnection, getRpcConfigFromEnv } from '../utils/rpc';
import { RaydiumResolver } from '../indexers/protocols/raydium';
import { KNOWN_TOKENS } from '../config/tokens';

async function main() {
  const rpc = new FailoverConnection(getRpcConfigFromEnv());
  const indiesolMint = KNOWN_TOKENS.INDIESOL.mint;

  console.log('=== Raydium Resolver Test ===');
  console.log(`indieSOL mint: ${indiesolMint}`);
  console.log(`RPC: ${rpc.getCurrentUrl()}\n`);

  const resolver = new RaydiumResolver({ rpc, indiesolMint });
  const positions = await resolver.resolve();

  console.log('\n=== Results ===');
  if (positions.length === 0) {
    console.log('No positions found (expected — no indieSOL pools on Raydium yet)');
  } else {
    for (const pos of positions) {
      console.log(`  Wallet:   ${pos.wallet}`);
      console.log(`  Pool:     ${pos.poolAddress}`);
      console.log(`  Position: ${pos.positionAddress}`);
      console.log(`  indieSOL: ${pos.indiesolAmount} (${Number(pos.indiesolAmount) / 1e9})`);
      console.log();
    }

    const total = positions.reduce((sum, p) => sum + p.indiesolAmount, 0n);
    console.log(`Total indieSOL in Raydium: ${total} (${Number(total) / 1e9})`);
    console.log(`Unique wallets: ${new Set(positions.map(p => p.wallet)).size}`);
  }
}

main().catch((e) => {
  console.error('Failed:', e);
  process.exit(1);
});
