// Run with: node --test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import {
  analyzeWalletTx,
  capAllocByLiquidity,
  closePosition,
  computeStats,
  entriesPaused,
  evaluateCandidate,
  openPosition,
  strategyVersion,
  trackSmartMoney,
  updateRiskState,
} from '../live-trader.mjs';

const cfg = JSON.parse(readFileSync(new URL('../live-config.json', import.meta.url), 'utf8'));
const WALLET = cfg.smartMoney.wallets[0];
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const goodPool = (over = {}) => ({
  network: 'solana', sourceTag: 'GT熱門', symbol: 'GOOD', pairName: 'GOOD / SOL', dexId: 'raydium',
  tokenAddress: 'TokGood', poolAddress: 'PoolGood', priceUsd: 0.001, liquidityUsd: 40000, fdvUsd: 500000,
  ageMinutes: 120, m5Change: 8, m15Change: 12, h1Change: 30, vol5m: 20000, vol15m: 50000, vol1h: 150000,
  buys5m: 60, sells5m: 30, buyers5m: 50, buys15m: 150, sells15m: 80, unique15m: 120, buySellRatio5m: 2,
  gmgnUrl: 'https://gmgn.ai/sol/token/TokGood', dexScreenerUrl: 'https://dexscreener.com/solana/PoolGood', ...over,
});
const freshState = () => ({ cash: 500, realizedPnl: 0, totalFeesPaid: 0, totalSlippagePaid: 0, openPositions: [], closedTrades: [], strategyVersion: 'test' });

test('a healthy candidate is still eligible', () => {
  assert.equal(evaluateCandidate(goodPool(), cfg, new Set()).eligible, true);
});

test('new filters reject very new pools, over-extended 1h moves and tokens in cooldown', () => {
  assert.match(evaluateCandidate(goodPool({ ageMinutes: 3 }), cfg, new Set()).note, /池子太新/);
  assert.equal(evaluateCandidate(goodPool({ ageMinutes: null }), cfg, new Set()).eligible, true); // unknown age is not punished
  assert.match(evaluateCandidate(goodPool({ h1Change: 450 }), cfg, new Set()).note, /1h 已漲過多/);
  assert.match(evaluateCandidate(goodPool({ h1Change: -70 }), cfg, new Set()).note, /1h 跌幅過深/);
  const future = new Date(Date.now() + 60000).toISOString();
  const past = new Date(Date.now() - 60000).toISOString();
  assert.match(evaluateCandidate(goodPool(), cfg, new Set(), { 'solana:TokGood': future }).note, /冷卻中/);
  assert.equal(evaluateCandidate(goodPool(), cfg, new Set(), { 'solana:TokGood': past }).eligible, true);
});

test('filters stay off when the config does not set them', () => {
  const { minPoolAgeMinutes, minH1ChangePct, maxH1ChangePct, ...oldFilters } = cfg.filters;
  const oldCfg = { ...cfg, filters: oldFilters };
  assert.equal(evaluateCandidate(goodPool({ ageMinutes: 1, h1Change: 900 }), oldCfg, new Set()).eligible, true);
});

test('order size is capped by pool liquidity', () => {
  assert.equal(capAllocByLiquidity(300, 20000, cfg), 100); // 0.5% of 20k
  assert.equal(capAllocByLiquidity(50, 40000, cfg), 50);
  assert.equal(capAllocByLiquidity(300, 20000, { ...cfg, risk: {} }), 300);
});

test('copy buys and scanner buys are booked with the same costs', () => {
  const a = freshState();
  const b = freshState();
  const scan = openPosition(a, cfg, goodPool(), 50, { entrySource: '掃描｜GT熱門' });
  const copy = openPosition(b, cfg, goodPool(), 50, { entrySource: '聰明錢跟單', copiedFromLabel: 'SM-01' });
  assert.equal(scan.qty, copy.qty);
  assert.equal(a.totalSlippagePaid, b.totalSlippagePaid);
  assert.ok(b.totalSlippagePaid > 0);
  assert.equal(a.cash, 450);
});

test('closing a trade records its source, starts a cooldown and counts losing streaks', () => {
  const state = freshState();
  for (let i = 0; i < cfg.risk.maxConsecutiveLosses; i++) {
    const pos = openPosition(state, cfg, goodPool({ tokenAddress: `Tok${i}` }), 50, { entrySource: '掃描｜GT熱門' });
    state.openPositions = [];
    assert.equal(entriesPaused(state), false);
    closePosition(state, cfg, pos, { netUsd: 40, exitPriceUsd: 0.0008, exitReason: '觸發硬停損 (-18.0%)', exitCategory: 'stopLoss' });
  }
  assert.equal(state.closedTrades[0].entrySource, '掃描｜GT熱門');
  assert.equal(state.closedTrades[0].exitCategory, 'stopLoss');
  assert.equal(state.closedTrades[0].strategyVersion, 'test');
  assert.ok(new Date(state.tokenCooldowns['solana:Tok0']).getTime() > Date.now());
  assert.equal(entriesPaused(state), true);
  assert.match(state.risk.pauseReason, /連續虧損/);
});

test('a winning trade resets the losing streak', () => {
  const state = freshState();
  state.risk = { consecutiveLosses: 3 };
  const pos = openPosition(state, cfg, goodPool(), 50);
  closePosition(state, cfg, pos, { netUsd: 60, exitPriceUsd: 0.0013, exitReason: '觸發停利目標', exitCategory: 'takeProfit' });
  assert.equal(state.risk.consecutiveLosses, 0);
  assert.equal(entriesPaused(state), false);
});

test('daily loss limit pauses new entries until the next UTC day', () => {
  const state = freshState();
  updateRiskState(state, cfg, 500);
  assert.equal(entriesPaused(state), false);
  updateRiskState(state, cfg, 460); // -8%
  assert.equal(entriesPaused(state), false);
  updateRiskState(state, cfg, 449); // -10.2%
  assert.equal(entriesPaused(state), true);
  assert.match(state.risk.pauseReason, /單日虧損/);
  const off = freshState();
  updateRiskState(off, { ...cfg, risk: {} }, 500);
  updateRiskState(off, { ...cfg, risk: {} }, 100);
  assert.equal(entriesPaused(off), false);
});

// --- smart money: what counts as a real buy / sell ---
const bal = (mint, amount, owner = WALLET.address) => ({ mint, owner, uiTokenAmount: { uiAmount: amount } });
const mkTx = ({ signer = true, solBefore = 10, solAfter = 10, pre = [], post = [] }) => ({
  meta: { preBalances: [solBefore * 1e9, 0], postBalances: [solAfter * 1e9, 0], preTokenBalances: pre, postTokenBalances: post },
  transaction: { message: { accountKeys: signer
    ? [{ pubkey: WALLET.address, signer: true }, { pubkey: 'Other', signer: false }]
    : [{ pubkey: 'Stranger', signer: true }, { pubkey: WALLET.address, signer: false }] } },
});

test('analyzeWalletTx tells a paid swap from an airdrop', () => {
  const buy = analyzeWalletTx(mkTx({ solAfter: 9, post: [bal('TokX', 1000)] }), WALLET.address);
  assert.equal(buy.isSigner, true);
  assert.ok(buy.solDelta < -0.9);
  assert.deepEqual(buy.tokenDeltas.get('TokX'), { diff: 1000, pre: 0 });
  const airdrop = analyzeWalletTx(mkTx({ signer: false, post: [bal('Scam', 5000)] }), WALLET.address);
  assert.equal(airdrop.isSigner, false);
  assert.equal(airdrop.solDelta, 0);
  const paidInUsdc = analyzeWalletTx(mkTx({ pre: [bal('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 100)], post: [bal('TokX', 1000)] }), WALLET.address);
  assert.equal(paidInUsdc.spentQuote, true);
});

function mockChain(tx, { pool = goodPool({ tokenAddress: 'TokX', symbol: 'XXX' }) } = {}) {
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (opts?.body) {
      const { method } = JSON.parse(opts.body);
      if (method === 'getSignaturesForAddress') return ok({ result: [{ signature: 'sigNew', blockTime: Math.floor(Date.now() / 1000) }] });
      return ok({ result: tx });
    }
    if (u.includes('dexscreener.com/tokens')) {
      return ok([{ chainId: 'solana', pairAddress: pool.poolAddress, baseToken: { address: pool.tokenAddress, symbol: pool.symbol }, quoteToken: { symbol: 'SOL' }, priceUsd: String(pool.priceUsd), liquidity: { usd: pool.liquidityUsd } }]);
    }
    if (u.includes('rugcheck')) return ok({ token: { supply: 1000 }, topHolders: [] });
    throw new Error(`unexpected request ${u}`);
  };
}
const smCfg = { ...cfg, smartMoney: { ...cfg.smartMoney, walletsPerCycle: 1, wallets: [WALLET] } };
const smState = () => ({ ...freshState(), walletLastSig: { [WALLET.address]: 'sigOld' }, smartMoneyEvents: [], dynamicPlan: { maxOpenPositions: 5, copyTradeSizeUsd: 70 } });

test('an airdropped token is not copied, a paid buy is', async () => {
  let state = smState();
  mockChain(mkTx({ signer: false, post: [bal('TokX', 5000)] }));
  await trackSmartMoney(state, smCfg);
  assert.equal(state.openPositions.length, 0);
  assert.match(state.smartMoneyEvents[0].statusNote, /非主動買進/);

  state = smState();
  mockChain(mkTx({ solAfter: 9, post: [bal('TokX', 5000)] }));
  await trackSmartMoney(state, smCfg);
  assert.equal(state.openPositions.length, 1);
  assert.equal(state.openPositions[0].entrySource, '聰明錢跟單');
  assert.equal(state.openPositions[0].copiedFromLabel, WALLET.label);
  assert.ok(state.totalSlippagePaid > 0);
});

test('copy-sell ignores transfers and small trims, follows a real exit', async () => {
  const held = () => {
    const state = smState();
    openPosition(state, cfg, goodPool({ tokenAddress: 'TokX', symbol: 'XXX' }), 50, { entrySource: '聰明錢跟單' });
    return state;
  };
  let state = held();
  mockChain(mkTx({ pre: [bal('TokX', 1000)], post: [bal('TokX', 0)] })); // moved out, nothing received
  await trackSmartMoney(state, smCfg);
  assert.equal(state.openPositions.length, 1);
  assert.match(state.smartMoneyEvents[0].statusNote, /轉出而非賣出/);

  state = held();
  mockChain(mkTx({ solAfter: 10.5, pre: [bal('TokX', 1000)], post: [bal('TokX', 800)] })); // sold 20%
  await trackSmartMoney(state, smCfg);
  assert.equal(state.openPositions.length, 1);
  assert.match(state.smartMoneyEvents[0].statusNote, /僅減碼 20%/);

  state = held();
  mockChain(mkTx({ solAfter: 12, pre: [bal('TokX', 1000)], post: [bal('TokX', 100)] })); // sold 90%
  await trackSmartMoney(state, smCfg);
  assert.equal(state.openPositions.length, 0);
  assert.equal(state.closedTrades[0].exitCategory, 'copySell');
});

test('stats break results down by source, exit reason and wallet (including legacy records)', () => {
  const stats = computeStats([
    { pnlUsd: 10, entrySource: '掃描｜GT熱門', exitCategory: 'trailing' },
    { pnlUsd: -6, entrySource: '掃描｜GT熱門', exitCategory: 'stopLoss' },
    { pnlUsd: -4, entrySource: '聰明錢跟單', copiedFromLabel: 'SM-01', exitCategory: 'copySell' },
    { pnlUsd: 20, entryReason: '聰明錢跟單 [SM-02 (733N2b)] 買進', exitReason: '移動停利出場 (最高 +30%)' }, // legacy record
  ]);
  assert.equal(stats.overall.trades, 4);
  assert.equal(stats.overall.winRatePct, 50);
  assert.equal(stats.overall.totalPnlUsd, 20);
  assert.equal(stats.overall.avgWinUsd, 15);
  assert.equal(stats.overall.avgLossUsd, -5);
  assert.equal(stats.overall.payoffRatio, 3);
  assert.equal(stats.overall.expectancyUsd, 5);
  assert.equal(stats.bySource.find((s) => s.key === '聰明錢跟單').trades, 2);
  assert.equal(stats.byExit.find((s) => s.key === '移動停利').trades, 2);
  assert.deepEqual(stats.byWallet.map((s) => s.key).sort(), ['SM-01', 'SM-02 (733N2b)']);
  assert.equal(computeStats([]).overall.trades, 0);
});

test('strategy version changes with strategy settings but not with the wallet list', () => {
  const v = strategyVersion(cfg);
  assert.equal(strategyVersion({ ...cfg, smartMoney: { ...cfg.smartMoney, wallets: [] } }), v);
  assert.notEqual(strategyVersion({ ...cfg, minScoreToBuy: cfg.minScoreToBuy + 1 }), v);
});
