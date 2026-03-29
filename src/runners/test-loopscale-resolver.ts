// src/runners/test-loopscale-resolver.ts
// Test runner for the Loopscale lending resolver

import 'dotenv/config';
import { FailoverConnection, getRpcConfigFromEnv } from '../utils/rpc';
import { LoopscaleResolver } from '../indexers/protocols/loopscale';
import { KNOWN_TOKENS } from '../config/tokens';

async function main() {
  const rpc = new FailoverConnection(getRpcConfigFromEnv());
  const indiesolMint = KNOWN_TOKENS.INDIESOL.mint;

  console.log('=== Loopscale Resolver Test ===');
  console.log(`indieSOL mint: ${indiesolMint}`);
  console.log(`RPC: ${rpc.getCurrentUrl()}\n`);

  const resolver = new LoopscaleResolver({ rpc, indiesolMint });
  const positions = await resolver.resolve();

  console.log('\n=== Results ===');
  if (positions.length === 0) {
    console.log('No positions found');
  } else {
    for (const pos of positions) {
      console.log(`  Wallet:   ${pos.wallet}`);
      console.log(`  Loan:     ${pos.positionAddress}`);
      console.log(`  indieSOL: ${pos.indiesolAmount} (${Number(pos.indiesolAmount) / 1e9})`);
      console.log();
    }

    const total = positions.reduce((sum, p) => sum + p.indiesolAmount, 0n);
    console.log(`Total indieSOL in Loopscale: ${total} (${Number(total) / 1e9})`);
    console.log(`Unique wallets: ${new Set(positions.map(p => p.wallet)).size}`);
  }
}

main().catch((e) => {
  console.error('Failed:', e);
  process.exit(1);
});
