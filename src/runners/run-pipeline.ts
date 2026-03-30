// src/runners/run-pipeline.ts
// Runs the full pipeline once and exits.
// Designed to be called from system cron.
//
// Usage: npx ts-node src/runners/run-pipeline.ts [--skip-snapshot]

import 'dotenv/config';
import { runSnapshot, computeWindowId } from '../indexers/snapshot';
import { classifyWallets } from '../jobs/classify-wallets';
import { runAllResolvers, ProtocolPosition } from '../indexers/protocols';
import { FailoverConnection, getRpcConfigFromEnv } from '../utils/rpc';
import { persistEffectiveBalances } from '../jobs/persist-effective-balances';
import { materializeWeights } from '../jobs/materialize-weights';
import { pool } from '../db';

const skipSnapshot = process.argv.includes('--skip-snapshot');

async function main() {
  const startTime = new Date();
  console.log(`[${startTime.toISOString()}] Starting full pipeline...`);

  // Step 1: Snapshot
  if (!skipSnapshot) {
    console.log('\n📸 Step 1: Taking snapshot...');
    try {
      await runSnapshot();
      console.log('✅ Snapshot complete');
    } catch (e) {
      console.error('❌ Snapshot failed:', e);
      return;
    }
  } else {
    console.log('\n📸 Step 1: Skipping snapshot (--skip-snapshot)');
  }

  // Step 2: Classify wallets
  console.log('\n👛 Step 2: Classifying wallets...');
  try {
    const result = await classifyWallets();
    console.log(`✅ Classified ${result.classified} wallets (${result.systemOwned} system-owned)`);
  } catch (e) {
    console.error('⚠️  Classification failed (non-critical):', e);
  }

  // Step 3: DeFi protocol resolvers
  console.log('\n🔍 Step 3: Resolving DeFi protocol positions...');
  let resolverResults: Map<string, ProtocolPosition[]> = new Map();
  try {
    const indiesolMint = process.env.PRIMARY_TOKEN_MINT;
    if (indiesolMint) {
      const rpc = new FailoverConnection(getRpcConfigFromEnv());
      resolverResults = await runAllResolvers(rpc, indiesolMint);
      let totalPositions = 0;
      for (const [, positions] of resolverResults) {
        totalPositions += positions.length;
      }
      console.log(`✅ Protocol resolvers complete (${totalPositions} positions found)`);
    } else {
      console.log('⚠️  Skipping resolvers (no PRIMARY_TOKEN_MINT)');
    }
  } catch (e) {
    console.error('���️  Resolvers failed (non-critical):', e);
  }

  // Step 4: Persist effective balances + indieScore
  console.log('\n💾 Step 4: Persisting effective balances...');
  try {
    const windowId = computeWindowId(new Date());
    const result = await persistEffectiveBalances(resolverResults, windowId);
    console.log(`✅ Effective balances persisted (${result.walletsProcessed} wallets, window ${windowId})`);
  } catch (e) {
    console.error('⚠️  Persistence failed (non-critical):', e);
  }

  // Step 5: Materialize weights
  console.log('\n⚖️  Step 5: Materializing weights...');
  try {
    const result = await materializeWeights();
    if (result.inserted > 0) {
      console.log(`✅ Computed ${result.inserted} weight entries for: ${result.windows.join(', ')}`);
    } else {
      console.log('✅ Weights up to date');
    }
  } catch (e) {
    console.error('⚠️  Weights failed (non-critical):', e);
  }

  const duration = (Date.now() - startTime.getTime()) / 1000;
  console.log(`\n[${new Date().toISOString()}] Pipeline complete (${duration.toFixed(1)}s)`);
}

main()
  .catch((e) => {
    console.error('Pipeline failed:', e);
    process.exit(1);
  })
  .finally(() => {
    pool.end();
  });
