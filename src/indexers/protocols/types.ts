// src/indexers/protocols/types.ts
// Shared types for DeFi protocol resolvers

import { FailoverConnection } from '../../utils/rpc';

export interface ProtocolPosition {
  wallet: string;
  positionAddress: string;
  indiesolAmount: bigint;
  poolAddress: string;
}

export interface ProtocolResolver {
  name: string;
  resolve(): Promise<ProtocolPosition[]>;
}

export interface ResolverConfig {
  rpc: FailoverConnection;
  indiesolMint: string;
}
