/**
 * Vercel Serverless Function Router: /api/intel
 *
 * Consolidates 4 lightweight intelligence endpoints under one serverless function
 * to keep Vercel Hobby function count comfortably below the 12-function limit:
 * - /api/batch-rationales  -> /api/intel?__action=batch-rationales
 * - /api/fixture-analysis  -> /api/intel?__action=fixture-analysis
 * - /api/match-intelligence -> /api/intel?__action=match-intelligence
 * - /api/event-markets     -> /api/intel?__action=event-markets
 */

import {
  handleBatchRationales,
  handleFixtureAnalysis,
  handleMatchIntelligence,
  handleEventMarkets,
  handleParseScreenshot,
} from './_lib/intel-handlers.js'

export const config = { maxDuration: 30 }

function resolveAction(req) {
  const qAction = String(req?.query?.__action || req?.query?.action || '').trim().toLowerCase()
  if (qAction) return qAction
  const urlPath = String(req?.url || '').split('?')[0].toLowerCase()
  if (urlPath.endsWith('/batch-rationales')) return 'batch-rationales'
  if (urlPath.endsWith('/fixture-analysis')) return 'fixture-analysis'
  if (urlPath.endsWith('/match-intelligence')) return 'match-intelligence'
  if (urlPath.endsWith('/event-markets')) return 'event-markets'
  if (urlPath.endsWith('/parse-screenshot')) return 'parse-screenshot'
  return ''
}

export default async function handler(req, res) {
  const action = resolveAction(req)
  if (action === 'batch-rationales') return handleBatchRationales(req, res)
  if (action === 'fixture-analysis') return handleFixtureAnalysis(req, res)
  if (action === 'match-intelligence') return handleMatchIntelligence(req, res)
  if (action === 'event-markets') return handleEventMarkets(req, res)
  if (action === 'parse-screenshot') return handleParseScreenshot(req, res)

  return res.status(400).json({
    success: false,
    error: 'Missing or unsupported intel action. Use batch-rationales, fixture-analysis, match-intelligence, event-markets, or parse-screenshot.',
  })
}
