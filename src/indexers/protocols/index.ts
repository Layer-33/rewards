// src/indexers/protocols/index.ts
// Protocol resolver orchestrator

import { FailoverConnection } from '../../utils/rpc';
import { ProtocolPosition, ProtocolResolver, ResolverConfig } from './types';
import { OrcaResolver } from './orca';
import { LoopscaleResolver } from './loopscale';
import { MeteoraResolver } from './meteora';
import { RaydiumResolver } from './raydium';

export { ProtocolPosition, ProtocolResolver, ResolverConfig } from './types';
export { OrcaResolver } from './orca';
export { LoopscaleResolver } from './loopscale';
export { MeteoraResolver } from './meteora';
export { RaydiumResolver } from './raydium';

/**
 * Run all enabled protocol resolvers with error isolation.
 * Each resolver runs independently — one failing does not block others.
 */
export async function runAllResolvers(
  rpc: FailoverConnection,
  indiesolMint: string,
): Promise<Map<string, ProtocolPosition[]>> {
  const config: ResolverConfig = { rpc, indiesolMint };

  const resolvers: ProtocolResolver[] = [
    new OrcaResolver(config),
    new LoopscaleResolver(config),
    new MeteoraResolver(config),
    new RaydiumResolver(config),
    // Future: new KaminoResolver(config),
  ];

  const results = new Map<string, ProtocolPosition[]>();

  for (const resolver of resolvers) {
    try {
      console.log(`[protocols] Running ${resolver.name} resolver...`);
      const positions = await resolver.resolve();
      results.set(resolver.name, positions);

      const totalIndiesol = positions.reduce((sum, p) => sum + p.indiesolAmount, 0n);
      console.log(
        `[protocols] ${resolver.name}: ${positions.length} position(s), ` +
        `${totalIndiesol} lamports (${Number(totalIndiesol) / 1e9} indieSOL)`
      );
    } catch (e: any) {
      console.error(`[protocols] ${resolver.name} resolver failed (non-fatal): ${e.message}`);
      results.set(resolver.name, []);
    }
  }

  return results;
}
