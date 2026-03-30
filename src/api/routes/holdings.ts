// src/api/routes/holdings.ts
// Effective indieSOL balance and indieScore leaderboard endpoints

import { Router, Request, Response } from 'express';
import { asyncHandler, createError } from '../middleware/error-handler';
import { getEffectiveBalance, getHoldingsLeaderboard } from '../queries/effective-balance';

export const holdingsRouter = Router();

function isValidWalletAddress(address: string): boolean {
  if (!address || typeof address !== 'string') return false;
  if (address.length < 32 || address.length > 44) return false;
  return /^[1-9A-HJ-NP-Za-km-z]+$/.test(address);
}

/**
 * GET /api/holdings/leaderboard
 * Paginated leaderboard ranked by indieScore
 */
holdingsRouter.get(
  '/leaderboard',
  asyncHandler(async (req: Request, res: Response) => {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 25));

    const leaderboard = await getHoldingsLeaderboard(page, limit);

    res.set('Cache-Control', 'public, max-age=60');
    res.json(leaderboard);
  })
);

/**
 * GET /api/holdings/:address
 * Returns effective indieSOL balance breakdown and indieScore for a wallet
 */
holdingsRouter.get(
  '/:address',
  asyncHandler(async (req: Request, res: Response) => {
    const address = req.params.address as string;

    if (!isValidWalletAddress(address)) {
      throw createError('Invalid wallet address', 400, 'INVALID_ADDRESS');
    }

    const data = await getEffectiveBalance(address);

    if (!data) {
      throw createError('Wallet not found', 404, 'WALLET_NOT_FOUND');
    }

    res.set('Cache-Control', 'public, max-age=30');
    res.json(data);
  })
);
