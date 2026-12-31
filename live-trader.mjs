import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dirname, 'live-config.json');
const STATE_PATH = join(__dirname, 'live-state.json');
const DATA_JS_PATH = join(__dirname, 'live-data.js');
const REPORT_MD_PATH = join(__dirname, 'report.md');

const EXCLUDED_SYMBOLS = new Set([
  'SOL', 'WSOL', 'ETH', 'WETH', 'BNB', 'WBNB', 'BTC', 'WBTC', 'BTCB', 'CBBTC',
  'USDC', 'USDT', 'DAI', 'FDUSD', 'USDE', 'BUSD', 'PYUSD', 'JLP', 'JUP', 'RAY', 'CAKE', 'AERO'
]);

const IGNORED_SOL_MINTS = new Set([
  'So11111111111111111111111111111111111111112',
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  'USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB'
]);

const GMGN_CHAIN_MAP = { solana: 'sol', base: 'base', bsc: 'bsc' };
const DEXSCREENER_CHAIN_MAP = { solana: 'solana', base: 'base', bsc: 'bsc' };
const rugCheckCache = new Map();
const FETCH_TIMEOUT_MS = 10_000;

// Every outbound request gets a hard deadline so one stalled endpoint cannot freeze the whole loop.
function fetchT(url, opts = {}) {
  return fetch(url, { ...opts, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}

// If RugCheck cannot be reached we cannot vouch for the token, so the default is to not buy.
function securityCheckUnavailable(sc, why) {
  const block = sc.blockOnCheckFailure ?? true;
  return {
    pass: !block,
    summary: block ? `安檢服務無回應 (${why})，保守不買` : `安檢服務無回應 (${why})，依設定放行`,
    insiderPct: null,
    top10Pct: null,
  };
}

// Write to a temp file then rename, so a crash mid-write never leaves a half-written file behind.
function writeFileAtomic(path, data) {
  const tmpPath = `${path}.tmp`;
  writeFileSync(tmpPath, data, 'utf8');
  try {
    renameSync(tmpPath, path);
  } catch {
    // Windows refuses to replace a file another process holds open; fall back to a direct write.
    writeFileSync(path, data, 'utf8');
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

const MIN_ALLOC_USD = 5;

const EXIT_LABELS = {
  stopLoss: '停損',
  takeProfit: '停利',
  trailing: '移動停利',
  stagnant: '死水換倉',
  timeout: '超時出場',
  rug: '撤池風控',
  copySell: '跟隨賣出',
  missingPrice: '查無報價歸零',
};

// Older records have no exitCategory; recover it from the reason text so history still gets classified.
function inferExitCategory(trade) {
  if (trade.exitCategory) return trade.exitCategory;
  const r = trade.exitReason || '';
  if (r.includes('硬停損')) return 'stopLoss';
  if (r.includes('停利目標')) return 'takeProfit';
  if (r.includes('移動停利')) return 'trailing';
  if (r.includes('死水')) return 'stagnant';
  if (r.includes('超時')) return 'timeout';
  if (r.includes('撤池')) return 'rug';
  if (r.includes('跟隨平倉')) return 'copySell';
  if (r.includes('查無報價')) return 'missingPrice';
  return 'other';
}

function inferEntrySource(trade) {
  if (trade.entrySource) return trade.entrySource;
  return (trade.entryReason || '').startsWith('聰明錢跟單') ? '聰明錢跟單' : '掃描';
}

function inferWalletLabel(trade) {
  if (trade.copiedFromLabel) return trade.copiedFromLabel;
  if (inferEntrySource(trade) !== '聰明錢跟單') return null;
  const hit = /\[(.+?)\]/.exec(trade.entryReason || '');
  return hit ? hit[1] : null;
}

function summarizeTrades(trades) {
  const r2 = (n) => Number(n.toFixed(2));
  const wins = trades.filter((t) => t.pnlUsd > 0);
  const losses = trades.filter((t) => t.pnlUsd <= 0);
  const sum = (arr) => arr.reduce((s, t) => s + Number(t.pnlUsd || 0), 0);
  const grossWin = sum(wins);
  const grossLoss = Math.abs(sum(losses));
  const avgWin = wins.length ? grossWin / wins.length : 0;
  const avgLoss = losses.length ? -grossLoss / losses.length : 0;
  return {
    trades: trades.length,
    winRatePct: trades.length ? r2((wins.length / trades.length) * 100) : 0,
    totalPnlUsd: r2(grossWin - grossLoss),
    avgWinUsd: r2(avgWin),
    avgLossUsd: r2(avgLoss),
    // Average win divided by average loss; with the win rate this tells whether the rules can break even.
    payoffRatio: avgLoss < 0 ? r2(avgWin / -avgLoss) : null,
    profitFactor: grossLoss > 0 ? r2(grossWin / grossLoss) : null,
    expectancyUsd: trades.length ? r2((grossWin - grossLoss) / trades.length) : 0,
  };
}

// Win rate alone cannot tell which rules work, so break results down by where a trade came from and how it ended.
function computeStats(closedTrades) {
  const groupBy = (keyOf) => {
    const groups = new Map();
    for (const t of closedTrades) {
      const key = keyOf(t);
      if (key == null) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(t);
    }
    return [...groups.entries()]
      .map(([key, trades]) => ({ key, ...summarizeTrades(trades) }))
      .sort((a, b) => b.trades - a.trades);
  };
  return {
    overall: summarizeTrades(closedTrades),
    bySource: groupBy(inferEntrySource),
    byExit: groupBy((t) => EXIT_LABELS[inferExitCategory(t)] || '其他'),
    byWallet: groupBy(inferWalletLabel),
  };
}

// Short fingerprint of the strategy settings, stamped on every trade so results from different settings can be told apart.
function strategyVersion(cfg) {
  const { smartMoney = {}, ...rest } = cfg;
  const { wallets, rpcUrl, ...smRest } = smartMoney;
  return createHash('sha1').update(JSON.stringify({ ...rest, smartMoney: smRest })).digest('hex').slice(0, 8);
}

function isInCooldown(state, network, tokenAddress) {
  const until = state.tokenCooldowns?.[`${network}:${tokenAddress}`];
  return Boolean(until) && new Date(until).getTime() > Date.now();
}

function pruneCooldowns(state) {
  if (!state.tokenCooldowns) state.tokenCooldowns = {};
  for (const [key, until] of Object.entries(state.tokenCooldowns)) {
    if (new Date(until).getTime() <= Date.now()) delete state.tokenCooldowns[key];
  }
}

// Keep a single order small relative to the pool so our own trade does not move the price much.
function capAllocByLiquidity(allocUsd, liquidityUsd, cfg) {
  const pct = cfg.risk?.maxPctOfPoolLiquidity;
  if (!pct || !(liquidityUsd > 0)) return allocUsd;
  return Math.min(allocUsd, liquidityUsd * pct);
}

function entriesPaused(state) {
  const until = state.risk?.pausedUntil;
  return Boolean(until) && new Date(until).getTime() > Date.now();
}

function pauseEntries(state, untilMs, reason) {
  state.risk.pausedUntil = new Date(untilMs).toISOString();
  state.risk.pauseReason = reason;
  console.log(`[風控暫停進場] ${reason}（至 ${state.risk.pausedUntil}）`);
}

// Portfolio-level brake: stops NEW entries after a bad day. Open positions keep being managed and exited.
function updateRiskState(state, cfg, equity) {
  if (!state.risk) state.risk = { consecutiveLosses: 0 };
  const risk = state.risk;
  if (risk.pausedUntil && new Date(risk.pausedUntil).getTime() <= Date.now()) {
    risk.pausedUntil = null;
    risk.pauseReason = null;
  }
  const dayKey = new Date().toISOString().slice(0, 10); // UTC day
  if (risk.dayKey !== dayKey) {
    risk.dayKey = dayKey;
    risk.dayStartEquity = equity;
  }
  const maxDailyLossPct = cfg.risk?.maxDailyLossPct;
  if (maxDailyLossPct > 0 && risk.dayStartEquity > 0 && !entriesPaused(state)) {
    const dayLossPct = (risk.dayStartEquity - equity) / risk.dayStartEquity;
    if (dayLossPct >= maxDailyLossPct) {
      const nextUtcMidnight = Date.parse(`${dayKey}T00:00:00Z`) + 24 * 60 * 60 * 1000;
      pauseEntries(state, nextUtcMidnight, `單日虧損 ${(dayLossPct * 100).toFixed(1)}% 達上限 ${(maxDailyLossPct * 100).toFixed(0)}%`);
    }
  }
}

// Single place that books an entry, so scanner buys and copy buys pay the same fee and slippage.
function openPosition(state, cfg, pool, allocUsd, extra = {}) {
  const entryFeeUsd = allocUsd * cfg.dexFeePct;
  const netSpendUsd = allocUsd - entryFeeUsd;
  const slipPct = calcDynamicSlippagePct(netSpendUsd, pool.liquidityUsd, cfg);
  const effectiveEntryPrice = pool.priceUsd * (1 + slipPct);
  const qty = netSpendUsd / effectiveEntryPrice;

  state.cash = Number((state.cash - allocUsd).toFixed(4));
  state.totalFeesPaid = Number((state.totalFeesPaid + entryFeeUsd).toFixed(4));
  state.totalSlippagePaid = Number(((state.totalSlippagePaid || 0) + netSpendUsd * slipPct).toFixed(4));

  const estInitNet = qty * pool.priceUsd * (1 - slipPct) * (1 - cfg.dexFeePct);
  const pos = {
    network: pool.network,
    symbol: pool.symbol,
    pairName: pool.pairName,
    dexId: pool.dexId,
    tokenAddress: pool.tokenAddress,
    poolAddress: pool.poolAddress,
    gmgnUrl: pool.gmgnUrl,
    dexScreenerUrl: pool.dexScreenerUrl,
    entryTime: new Date().toISOString(),
    heldMinutes: 0,
    investedUsd: Number(allocUsd.toFixed(2)),
    entryFeeUsd: Number(entryFeeUsd.toFixed(4)),
    entryPriceUsd: effectiveEntryPrice,
    currentPriceUsd: pool.priceUsd,
    peakPriceUsd: pool.priceUsd,
    lowPriceUsd: pool.priceUsd,
    entryLiquidityUsd: pool.liquidityUsd,
    currentLiquidityUsd: pool.liquidityUsd,
    qty,
    buySellRatio5m: pool.buySellRatio5m,
    m5Change: pool.m5Change,
    vol5m: pool.vol5m,
    unrealizedPnlUsd: Number((estInitNet - allocUsd).toFixed(2)),
    unrealizedPnlPct: Number((((estInitNet - allocUsd) / allocUsd) * 100).toFixed(2)),
    strategyVersion: state.strategyVersion,
    ...extra,
  };
  state.openPositions.push(pos);
  return pos;
}

// Single place that books an exit. The caller removes the position from state.openPositions.
function closePosition(state, cfg, pos, { netUsd, exitFeeUsd = 0, exitSlipUsd = 0, exitPriceUsd, exitReason, exitCategory }) {
  const realized = netUsd - pos.investedUsd;
  const heldMinutes = (Date.now() - new Date(pos.entryTime).getTime()) / 60000;
  state.cash = Number((state.cash + netUsd).toFixed(4));
  state.totalFeesPaid = Number((state.totalFeesPaid + exitFeeUsd).toFixed(4));
  state.totalSlippagePaid = Number(((state.totalSlippagePaid || 0) + Math.max(0, exitSlipUsd)).toFixed(4));
  state.realizedPnl = Number((state.realizedPnl + realized).toFixed(4));

  state.closedTrades.unshift({
    network: pos.network,
    symbol: pos.symbol,
    pairName: pos.pairName,
    tokenAddress: pos.tokenAddress,
    poolAddress: pos.poolAddress,
    gmgnUrl: pos.gmgnUrl,
    dexScreenerUrl: pos.dexScreenerUrl,
    entryTime: pos.entryTime,
    exitTime: new Date().toISOString(),
    heldMinutes: Number(heldMinutes.toFixed(1)),
    investedUsd: pos.investedUsd,
    entryPriceUsd: pos.entryPriceUsd,
    exitPriceUsd,
    pnlUsd: Number(realized.toFixed(2)),
    pnlPct: Number(((realized / pos.investedUsd) * 100).toFixed(2)),
    totalFeesUsd: Number((Number(pos.entryFeeUsd || 0) + exitFeeUsd).toFixed(3)),
    entryReason: pos.entryReason,
    exitReason,
    exitCategory,
    entrySource: pos.entrySource,
    copiedFromWallet: pos.copiedFromWallet,
    copiedFromLabel: pos.copiedFromLabel,
    strategyVersion: pos.strategyVersion,
  });

  // Do not jump straight back into a token we just left.
  const cooldownMinutes = cfg.risk?.reentryCooldownMinutes;
  if (cooldownMinutes > 0 && pos.tokenAddress) {
    if (!state.tokenCooldowns) state.tokenCooldowns = {};
    state.tokenCooldowns[`${pos.network}:${pos.tokenAddress}`] = new Date(Date.now() + cooldownMinutes * 60000).toISOString();
  }

  // A run of losses pauses new entries for a while.
  if (!state.risk) state.risk = { consecutiveLosses: 0 };
  state.risk.consecutiveLosses = realized < 0 ? (state.risk.consecutiveLosses || 0) + 1 : 0;
  const maxLosses = cfg.risk?.maxConsecutiveLosses;
  if (maxLosses > 0 && state.risk.consecutiveLosses >= maxLosses && !entriesPaused(state)) {
    const pauseMinutes = cfg.risk?.pauseMinutesAfterLosses ?? 60;
    pauseEntries(state, Date.now() + pauseMinutes * 60000, `連續虧損 ${state.risk.consecutiveLosses} 筆`);
    state.risk.consecutiveLosses = 0;
  }
  return realized;
}

// What a tracked wallet actually did in one transaction. A token balance going up is not proof of a buy:
// anyone can airdrop a token into a wallet to bait copy traders, so we also look at who signed and what was paid.
function analyzeWalletTx(tx, walletAddress) {
  const meta = tx?.meta || {};
  const sumByMint = (balances) => {
    const out = new Map();
    for (const b of balances || []) {
      if (b.owner === walletAddress) out.set(b.mint, (out.get(b.mint) || 0) + (b.uiTokenAmount?.uiAmount || 0));
    }
    return out;
  };
  const preMap = sumByMint(meta.preTokenBalances);
  const postMap = sumByMint(meta.postTokenBalances);
  const tokenDeltas = new Map();
  let spentQuote = false;
  let receivedQuote = false;
  for (const mint of new Set([...preMap.keys(), ...postMap.keys()])) {
    const pre = preMap.get(mint) || 0;
    const diff = (postMap.get(mint) || 0) - pre;
    tokenDeltas.set(mint, { diff, pre });
    if (IGNORED_SOL_MINTS.has(mint)) {
      if (diff < -1e-9) spentQuote = true;
      if (diff > 1e-9) receivedQuote = true;
    }
  }
  const keys = tx?.transaction?.message?.accountKeys || [];
  const idx = keys.findIndex((k) => (typeof k === 'string' ? k : k?.pubkey) === walletAddress);
  const isSigner = idx !== -1 && (typeof keys[idx] === 'string' ? idx === 0 : keys[idx].signer === true);
  const solDelta = idx !== -1 ? (Number(meta.postBalances?.[idx] ?? 0) - Number(meta.preBalances?.[idx] ?? 0)) / 1e9 : 0;
  return { tokenDeltas, isSigner, solDelta, spentQuote, receivedQuote };
}

async function checkSolTokenSecurity(mint, cfg) {
  const sc = cfg.securityCheck;
  if (!sc || !sc.enabled || !mint) {
    return { pass: true, summary: '未啟用安檢', insiderPct: 0, top10Pct: 0 };
  }
  const cached = rugCheckCache.get(mint);
  if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
    return cached.res;
  }
  try {
    const res = await fetchT(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report`);
    if (!res.ok) {
      return securityCheckUnavailable(sc, `HTTP ${res.status}`);
    }
    const d = await res.json();
    const lpAccounts = new Set();
    for (const m of d.markets || []) {
      if (m.pubkey) lpAccounts.add(m.pubkey);
      if (m.lp?.lpMint) lpAccounts.add(m.lp.lpMint);
      if (m.mintAAccount) lpAccounts.add(m.mintAAccount);
      if (m.mintBAccount) lpAccounts.add(m.mintBAccount);
    }
    for (const [k, v] of Object.entries(d.knownAccounts || {})) {
      if (v && (v.type === 'AMM' || /raydium|pump|meteora|orca|pool|vault|burn/i.test(v.name || ''))) {
        lpAccounts.add(k);
      }
    }

    const holders = (d.topHolders || []).filter((h) => !lpAccounts.has(h.address) && !lpAccounts.has(h.owner));
    const insiderFromHolders = holders.filter((h) => h.insider).reduce((sum, h) => sum + Number(h.pct || 0), 0);
    const totalSupply = Number(d.token?.supply || 0);
    const insiderFromNetworks = totalSupply > 0
      ? ((d.insiderNetworks || []).reduce((sum, n) => sum + Number(n.tokenAmount || 0), 0) / totalSupply) * 100
      : 0;
    const insiderPct = Number(Math.max(insiderFromHolders, insiderFromNetworks).toFixed(2));
    const top1Pct = holders.length ? Number(Number(holders[0].pct || 0).toFixed(2)) : 0;
    const top10Pct = Number(holders.slice(0, 10).reduce((sum, h) => sum + Number(h.pct || 0), 0).toFixed(2));

    let failReason = null;
    if (sc.blockRugged && d.rugged) {
      failReason = 'RugCheck 已標記撤池跑路';
    } else if (sc.blockMintAuthority && d.token?.mintAuthority) {
      failReason = '未放棄增發權限 (Mint)';
    } else if (sc.blockFreezeAuthority && d.token?.freezeAuthority) {
      failReason = '未放棄凍結權限 (Freeze)';
    } else if (insiderPct > (sc.maxInsiderPct ?? 5)) {
      failReason = `老鼠倉/關聯倉過高 (${insiderPct}% > ${sc.maxInsiderPct ?? 5}%)`;
    } else if (top1Pct > (sc.maxSingleHolderPct ?? 12)) {
      failReason = `單一大戶過集中 (${top1Pct}% > ${sc.maxSingleHolderPct ?? 12}%)`;
    } else if (top10Pct > (sc.maxTop10NonLpPct ?? 40)) {
      failReason = `前10大持倉過集中 (${top10Pct}% > ${sc.maxTop10NonLpPct ?? 40}%)`;
    }

    const out = {
      pass: !failReason,
      summary: failReason || `安檢通過 (老鼠倉 ${insiderPct}%｜Top10 ${top10Pct}%)`,
      insiderPct,
      top10Pct,
      top1Pct,
    };
    rugCheckCache.set(mint, { ts: Date.now(), res: out });
    return out;
  } catch (err) {
    return securityCheckUnavailable(sc, err?.name === 'TimeoutError' ? '逾時' : '連線失敗');
  }
}

function loadConfig() {
  return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
}

function loadOrInitState(cfg) {
  if (existsSync(STATE_PATH)) {
    const raw = readFileSync(STATE_PATH, 'utf8');
    try {
      return JSON.parse(raw);
    } catch (err) {
      // Keep the unreadable file instead of silently overwriting the whole trading history.
      const backupPath = join(__dirname, `live-state.corrupt-${Date.now()}.json`);
      renameSync(STATE_PATH, backupPath);
      console.error(`[存檔損毀] live-state.json 無法解析 (${err.message})，已備份為 ${backupPath}，改以全新狀態起跑。`);
    }
  }
  const nowIso = new Date().toISOString();
  return {
    startedAt: nowIso,
    lastScanAt: null,
    scanCount: 0,
    startingCapital: cfg.startingCapital,
    cash: cfg.startingCapital,
    realizedPnl: 0,
    totalFeesPaid: 0,
    totalSlippagePaid: 0,
    openPositions: [],
    closedTrades: [],
    latestCandidates: [],
    walletLastSig: {},
    smartMoneyEvents: [],
    equityHistory: [{ time: nowIso, equity: cfg.startingCapital }],
    lastError: null,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url) {
  const res = await fetchT(url, {
    headers: { Accept: 'application/json;version=20230302' },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} (${url})`);
  }
  return res.json();
}

function parseDexScreenerPair(pair, sourceTag = 'DexScreener') {
  const network = pair.chainId === 'solana' ? 'solana' : pair.chainId;
  const tokenAddress = pair.baseToken?.address || '';
  const baseSymbol = (pair.baseToken?.symbol || 'UNKNOWN').trim();
  const quoteSymbol = (pair.quoteToken?.symbol || 'SOL').trim();
  const priceUsd = Number(pair.priceUsd || 0);
  const liquidityUsd = Number(pair.liquidity?.usd || 0);
  const fdvUsd = Number(pair.fdv || pair.marketCap || 0);
  const ageMinutes = pair.pairCreatedAt ? Math.max(0, (Date.now() - Number(pair.pairCreatedAt)) / 60000) : null;

  const m5Change = Number(pair.priceChange?.m5 || 0);
  const h1Change = Number(pair.priceChange?.h1 || 0);
  const m15Change = m5Change;

  const vol5m = Number(pair.volume?.m5 || 0);
  const vol1h = Number(pair.volume?.h1 || 0);
  const vol15m = Math.max(vol5m, vol1h / 4);

  const buys5m = Number(pair.txns?.m5?.buys || 0);
  const sells5m = Number(pair.txns?.m5?.sells || 0);
  const buys1h = Number(pair.txns?.h1?.buys || 0);
  const sells1h = Number(pair.txns?.h1?.sells || 0);
  const buys15m = Math.max(buys5m, Math.round(buys1h / 4));
  const sells15m = Math.max(sells5m, Math.round(sells1h / 4));
  const buyers5m = Math.round(buys5m * 0.7);
  const unique15m = Math.round((buys15m + sells15m) * 0.6);

  const buySellRatio5m = buys5m / Math.max(1, sells5m);
  const gmgnChain = GMGN_CHAIN_MAP[network] || network;
  const dsChain = DEXSCREENER_CHAIN_MAP[network] || network;

  return {
    network,
    sourceTag,
    poolAddress: pair.pairAddress,
    tokenAddress,
    symbol: baseSymbol,
    pairName: `${baseSymbol} / ${quoteSymbol}`,
    dexId: pair.dexId || 'dex',
    priceUsd,
    liquidityUsd,
    fdvUsd,
    ageMinutes: ageMinutes !== null ? Number(ageMinutes.toFixed(1)) : null,
    m5Change,
    m15Change,
    h1Change,
    vol5m,
    vol15m,
    vol1h,
    buys5m,
    sells5m,
    buyers5m,
    buys15m,
    sells15m,
    unique15m,
    buySellRatio5m: Number(buySellRatio5m.toFixed(2)),
    gmgnUrl: tokenAddress ? `https://gmgn.ai/${gmgnChain}/token/${tokenAddress}` : 'https://gmgn.ai/',
    dexScreenerUrl: pair.url || `https://dexscreener.com/${dsChain}/${pair.pairAddress}`,
  };
}

async function fetchDexScreenerPoolsForNetwork(network) {
  const results = [];
  try {
    const [profiles, boosts, topBoosts] = await Promise.all([
      fetchT('https://api.dexscreener.com/token-profiles/latest/v1').then((r) => (r.ok ? r.json() : [])).catch(() => []),
      fetchT('https://api.dexscreener.com/token-boosts/latest/v1').then((r) => (r.ok ? r.json() : [])).catch(() => []),
      fetchT('https://api.dexscreener.com/token-boosts/top/v1').then((r) => (r.ok ? r.json() : [])).catch(() => []),
    ]);
    const addrs = [
      ...new Set(
        [...(profiles || []), ...(boosts || []), ...(topBoosts || [])]
          .filter((x) => x && x.chainId === network && x.tokenAddress)
          .map((x) => x.tokenAddress)
      ),
    ].slice(0, 30);

    if (addrs.length > 0) {
      const res = await fetchT(`https://api.dexscreener.com/tokens/v1/${network}/${addrs.join(',')}`);
      if (res.ok) {
        const pairs = await res.json();
        if (Array.isArray(pairs)) {
          // Pick highest-liquidity pair per token
          const bestByToken = new Map();
          for (const pair of pairs) {
            const parsed = parseDexScreenerPair(pair, 'DexScreener');
            if (!parsed.tokenAddress || !parsed.priceUsd) continue;
            const prev = bestByToken.get(parsed.tokenAddress);
            if (!prev || parsed.liquidityUsd > prev.liquidityUsd) {
              bestByToken.set(parsed.tokenAddress, parsed);
            }
          }
          results.push(...bestByToken.values());
        }
      }
    }
  } catch {
    // Non-fatal; GeckoTerminal still runs
  }
  return results;
}

async function fetchPumpFunPools() {
  const results = [];
  // 1. Official Pump.fun v3 currently-live coins -> batch enrich with DexScreener live pair metrics
  try {
    const res = await fetchT('https://frontend-api-v3.pump.fun/coins/currently-live?offset=0&limit=20&includeNsfw=false');
    if (res.ok) {
      const coins = await res.json();
      const mints = [...new Set((coins || []).map((c) => c && c.mint).filter(Boolean))].slice(0, 25);
      if (mints.length > 0) {
        const dsRes = await fetchT(`https://api.dexscreener.com/tokens/v1/solana/${mints.join(',')}`);
        if (dsRes.ok) {
          const pairs = await dsRes.json();
          if (Array.isArray(pairs)) {
            const bestByToken = new Map();
            for (const pair of pairs) {
              const parsed = parseDexScreenerPair(pair, 'Pump.fun');
              if (!parsed.tokenAddress || !parsed.priceUsd) continue;
              const prev = bestByToken.get(parsed.tokenAddress);
              if (!prev || parsed.liquidityUsd > prev.liquidityUsd) {
                bestByToken.set(parsed.tokenAddress, parsed);
              }
            }
            results.push(...bestByToken.values());
          }
        }
      }
    }
  } catch {
    // Non-fatal
  }

  // 2. Dedicated Pump.fun & PumpSwap DEX pools via GeckoTerminal
  for (const [dexSlug, tag] of [['pump-fun', 'Pump.fun內盤'], ['pumpswap', 'PumpSwap']]) {
    try {
      const json = await fetchJson(`https://api.geckoterminal.com/api/v2/networks/solana/dexes/${dexSlug}/pools`);
      for (const item of json.data || []) {
        results.push(parsePool(item, 'solana', tag));
      }
      await sleep(400);
    } catch {
      // Non-fatal
    }
  }
  return results;
}

function parsePool(raw, network, sourceTag) {
  const attr = raw.attributes || {};
  const rel = raw.relationships || {};
  const baseTokenId = rel.base_token?.data?.id || '';
  const tokenAddress = baseTokenId.includes('_') ? baseTokenId.split('_').slice(1).join('_') : baseTokenId;
  const dexId = rel.dex?.data?.id || 'dex';
  const rawName = attr.name || 'UNKNOWN / ?';
  const baseSymbol = rawName.split('/')[0].trim();

  const priceUsd = Number(attr.base_token_price_usd || 0);
  const liquidityUsd = Number(attr.reserve_in_usd || 0);
  const fdvUsd = Number(attr.fdv_usd || attr.market_cap_usd || 0);
  const createdAt = attr.pool_created_at ? new Date(attr.pool_created_at).getTime() : null;
  const ageMinutes = createdAt ? Math.max(0, (Date.now() - createdAt) / 60000) : null;

  const m5Change = Number(attr.price_change_percentage?.m5 || 0);
  const m15Change = Number(attr.price_change_percentage?.m15 || 0);
  const h1Change = Number(attr.price_change_percentage?.h1 || 0);

  const vol5m = Number(attr.volume_usd?.m5 || 0);
  const vol15m = Number(attr.volume_usd?.m15 || 0);
  const vol1h = Number(attr.volume_usd?.h1 || 0);

  const tx5m = attr.transactions?.m5 || {};
  const tx15m = attr.transactions?.m15 || {};
  const buys5m = Number(tx5m.buys || 0);
  const sells5m = Number(tx5m.sells || 0);
  const buyers5m = Number(tx5m.buyers || 0);
  const buys15m = Number(tx15m.buys || 0);
  const sells15m = Number(tx15m.sells || 0);
  const unique15m = Number(tx15m.unique_traders || 0);

  const buySellRatio5m = buys5m / Math.max(1, sells5m);
  const gmgnChain = GMGN_CHAIN_MAP[network] || network;
  const dsChain = DEXSCREENER_CHAIN_MAP[network] || network;

  return {
    network,
    sourceTag,
    poolAddress: attr.address,
    tokenAddress,
    symbol: baseSymbol,
    pairName: rawName,
    dexId,
    priceUsd,
    liquidityUsd,
    fdvUsd,
    ageMinutes: ageMinutes !== null ? Number(ageMinutes.toFixed(1)) : null,
    m5Change,
    m15Change,
    h1Change,
    vol5m,
    vol15m,
    vol1h,
    buys5m,
    sells5m,
    buyers5m,
    buys15m,
    sells15m,
    unique15m,
    buySellRatio5m: Number(buySellRatio5m.toFixed(2)),
    gmgnUrl: tokenAddress ? `https://gmgn.ai/${gmgnChain}/token/${tokenAddress}` : `https://gmgn.ai/`,
    dexScreenerUrl: `https://dexscreener.com/${dsChain}/${attr.address}`,
  };
}

function evaluateCandidate(p, cfg, heldTokens, cooldowns = {}) {
  const f = cfg.filters;
  const symUpper = p.symbol.toUpperCase();

  if (!p.priceUsd || p.priceUsd <= 0) return { eligible: false, score: 0, note: '無有效報價' };
  if (EXCLUDED_SYMBOLS.has(symUpper)) return { eligible: false, score: 0, note: '略過主流幣／穩定幣' };
  if (heldTokens.has(`${p.network}:${p.tokenAddress}`)) return { eligible: false, score: 0, note: '已在持倉中' };
  const cooldownUntil = cooldowns?.[`${p.network}:${p.tokenAddress}`];
  if (cooldownUntil && new Date(cooldownUntil).getTime() > Date.now()) {
    return { eligible: false, score: 0, note: '剛出場冷卻中，暫不重複進場' };
  }
  if (p.liquidityUsd < f.minLiquidityUsd) {
    return { eligible: false, score: 10, note: `流動性過低 ($${Math.round(p.liquidityUsd)} < $${f.minLiquidityUsd})` };
  }
  if (p.fdvUsd > 0 && p.fdvUsd > f.maxFdvUsd) {
    return { eligible: false, score: 15, note: `市值過大 ($${(p.fdvUsd / 1e6).toFixed(1)}M)` };
  }
  if (f.minPoolAgeMinutes > 0 && p.ageMinutes != null && p.ageMinutes < f.minPoolAgeMinutes) {
    return { eligible: false, score: 12, note: `池子太新 (${p.ageMinutes} 分 < ${f.minPoolAgeMinutes} 分)` };
  }
  if (p.buys15m >= 12 && p.sells15m < f.minSells15mForHoneypotCheck) {
    return { eligible: false, score: 0, note: `疑似貔貅盤風控 (15m 買${p.buys15m}/賣${p.sells15m})` };
  }
  if (p.vol5m < f.minVolume5mUsd) {
    return { eligible: false, score: 20, note: `5m 成交量不足 ($${Math.round(p.vol5m)}，死水過濾)` };
  }
  const txns5m = p.buys5m + p.sells5m;
  if (f.minTxns5m && txns5m < f.minTxns5m) {
    return { eligible: false, score: 22, note: `5m 成交筆數太少 (${txns5m} 筆，盤面不動)` };
  }
  if (p.unique15m < f.minUniqueTraders15m) {
    return { eligible: false, score: 25, note: `獨立交易人數不足 (${p.unique15m} 人)` };
  }
  if (p.buySellRatio5m < f.minBuySellRatio5m) {
    return { eligible: false, score: 30, note: `5m 買賣比偏弱 (${p.buySellRatio5m})` };
  }
  if (p.m5Change < f.minM5ChangePct) {
    return { eligible: false, score: 35, note: `5m 動能未轉強 (${p.m5Change.toFixed(1)}%)` };
  }
  if (p.m5Change > f.maxM5ChangePct) {
    return { eligible: false, score: 40, note: `5m 漲幅過陡防追高 (+${p.m5Change.toFixed(1)}%)` };
  }
  if (f.maxH1ChangePct != null && p.h1Change > f.maxH1ChangePct) {
    return { eligible: false, score: 38, note: `1h 已漲過多防接盤 (+${p.h1Change.toFixed(0)}%)` };
  }
  if (f.minH1ChangePct != null && p.h1Change < f.minH1ChangePct) {
    return { eligible: false, score: 38, note: `1h 跌幅過深 (${p.h1Change.toFixed(0)}%)` };
  }

  // Multi-factor scoring (0 - 100)
  let score = 40;
  // 1. Buy/Sell pressure (up to +20)
  score += Math.min(20, (p.buySellRatio5m - 1) * 12);
  // 2. Unique trader organic participation (up to +15)
  const organicRatio = p.buys5m > 0 ? p.buyers5m / p.buys5m : 0.5;
  score += Math.min(15, organicRatio * 15);
  // 3. Volume / Liquidity turnover in 5m (up to +15)
  const turnover5m = p.vol5m / Math.max(1, p.liquidityUsd);
  score += Math.min(15, turnover5m * 30);
  // 4. Healthy 5m & 15m momentum alignment (up to +10)
  if (p.m15Change > 0) score += Math.min(10, p.m5Change * 0.5);

  score = Math.round(Math.min(100, score));
  const eligible = score >= cfg.minScoreToBuy;
  const note = eligible
    ? `符合進場 (${score}分)：買賣比 ${p.buySellRatio5m}｜5m +${p.m5Change.toFixed(1)}%｜15m ${p.unique15m} 獨立錢包`
    : `評分未達門檻 (${score} < ${cfg.minScoreToBuy})`;

  return { eligible, score, note };
}

async function updateOpenPositions(state, cfg) {
  if (state.openPositions.length === 0) return;

  const byNet = new Map();
  for (const pos of state.openPositions) {
    if (!byNet.has(pos.network)) byNet.set(pos.network, []);
    byNet.get(pos.network).push(pos.poolAddress);
  }

  const freshPools = new Map();
  // Networks whose quote lookup actually answered this cycle (so "no quote" is not just an API outage).
  const geckoAnswered = new Set();
  const dexScreenerAnswered = new Set();
  for (const [net, addrs] of byNet.entries()) {
    try {
      const url = `https://api.geckoterminal.com/api/v2/networks/${net}/pools/multi/${addrs.join(',')}`;
      const json = await fetchJson(url);
      geckoAnswered.add(net);
      for (const item of json.data || []) {
        const parsed = parsePool(item, net, 'holding');
        freshPools.set(`${net}:${parsed.poolAddress}`, parsed);
      }
      await sleep(400);
    } catch (err) {
      state.lastError = `更新持倉報價失敗 (${net}): ${err.message}`;
    }

    // Fallback to DexScreener for any open position missing from GeckoTerminal (e.g. brand-new PumpSwap pairs)
    const missingPositions = state.openPositions.filter(
      (p) => p.network === net && !freshPools.has(`${net}:${p.poolAddress}`) && p.tokenAddress
    );
    if (missingPositions.length > 0) {
      try {
        const mints = [...new Set(missingPositions.map((p) => p.tokenAddress))].slice(0, 30);
        const res = await fetchT(`https://api.dexscreener.com/tokens/v1/${net}/${mints.join(',')}`);
        if (res.ok) {
          const pairs = await res.json();
          if (Array.isArray(pairs)) {
            dexScreenerAnswered.add(net);
            for (const pair of pairs) {
              const parsed = parseDexScreenerPair(pair, 'DexScreener');
              const byPoolKey = `${net}:${parsed.poolAddress}`;
              if (!freshPools.has(byPoolKey)) freshPools.set(byPoolKey, parsed);
              const byTokenKey = `${net}:token:${parsed.tokenAddress}`;
              const prev = freshPools.get(byTokenKey);
              if (!prev || parsed.liquidityUsd > prev.liquidityUsd) {
                freshPools.set(byTokenKey, parsed);
              }
            }
          }
        }
      } catch {
        // Ignore fallback errors
      }
    }
  }

  const remaining = [];
  for (const pos of state.openPositions) {
    const live =
      freshPools.get(`${pos.network}:${pos.poolAddress}`) ||
      freshPools.get(`${pos.network}:token:${pos.tokenAddress}`);
    if (!live || !live.priceUsd) {
      // A position whose pool has vanished must not sit in equity at its last known price forever.
      const lookupAnswered = pos.tokenAddress ? dexScreenerAnswered.has(pos.network) : geckoAnswered.has(pos.network);
      const timeoutMinutes = cfg.exit.missingPriceTimeoutMinutes ?? 10;
      if (lookupAnswered && timeoutMinutes > 0) {
        if (!pos.missingPriceSince) pos.missingPriceSince = new Date().toISOString();
        const missingMinutes = (Date.now() - new Date(pos.missingPriceSince).getTime()) / 60000;
        if (missingMinutes >= timeoutMinutes) {
          const exitReason = `查無報價超過 ${timeoutMinutes} 分鐘，視為歸零結算`;
          closePosition(state, cfg, pos, { netUsd: 0, exitPriceUsd: 0, exitReason, exitCategory: 'missingPrice' });
          console.log(`[平倉] ${pos.network.toUpperCase()} ${pos.symbol} | 損益 -${pos.investedUsd.toFixed(2)} USD | ${exitReason}`);
          continue;
        }
      }
      remaining.push(pos);
      continue;
    }
    delete pos.missingPriceSince;

    pos.currentPriceUsd = live.priceUsd;
    pos.currentLiquidityUsd = live.liquidityUsd;
    pos.buySellRatio5m = live.buySellRatio5m;
    pos.m5Change = live.m5Change;
    pos.vol5m = live.vol5m;
    if (live.priceUsd > pos.peakPriceUsd) {
      pos.peakPriceUsd = live.priceUsd;
    }
    if (!pos.lowPriceUsd || live.priceUsd < pos.lowPriceUsd) {
      pos.lowPriceUsd = live.priceUsd;
    }

    const grossChangePct = (live.priceUsd - pos.entryPriceUsd) / pos.entryPriceUsd;
    const peakChangePct = (pos.peakPriceUsd - pos.entryPriceUsd) / pos.entryPriceUsd;
    const dropFromPeakPct = (pos.peakPriceUsd - live.priceUsd) / pos.peakPriceUsd;
    const liqChangePct = pos.entryLiquidityUsd > 0 ? (pos.entryLiquidityUsd - live.liquidityUsd) / pos.entryLiquidityUsd : 0;
    const heldMinutes = (Date.now() - new Date(pos.entryTime).getTime()) / 60000;
    const maxAbsMovePct = Math.max(Math.abs(grossChangePct), Math.abs(peakChangePct));

    // Estimate current net value after REAL-TIME dynamic AMM slippage & DEX fee (with rug / thin-pool sanity cap)
    const isRuggedPool = liqChangePct >= cfg.exit.liquidityDropRugPct || live.liquidityUsd < 500;
    const rawExitGross = pos.qty * live.priceUsd;
    const exitSlipPct = calcDynamicSlippagePct(rawExitGross, live.liquidityUsd, cfg);
    const estExitPrice = live.priceUsd * (1 - exitSlipPct);
    const estGrossUsd = pos.qty * estExitPrice;
    const estExitSlipUsd = Math.max(0, rawExitGross - estGrossUsd);
    let estExitFee = estGrossUsd * cfg.dexFeePct;
    let estNetUsd = estGrossUsd - estExitFee;

    if (isRuggedPool) {
      const remainingRatio = Math.max(0.02, 1 - liqChangePct);
      const maxRecoverable = Math.min(pos.investedUsd * remainingRatio, Math.max(0, live.liquidityUsd * 0.25));
      if (estNetUsd > maxRecoverable) {
        estNetUsd = maxRecoverable;
        estExitFee = estNetUsd * cfg.dexFeePct;
      }
    } else if (live.liquidityUsd < 2000 && estNetUsd > pos.investedUsd * 3) {
      // Prevent thin-pool dust price glitches from inflating valuation
      estNetUsd = pos.investedUsd;
      estExitFee = estNetUsd * cfg.dexFeePct;
    }

    pos.unrealizedPnlUsd = Number((estNetUsd - pos.investedUsd).toFixed(2));
    pos.unrealizedPnlPct = Number((((estNetUsd - pos.investedUsd) / pos.investedUsd) * 100).toFixed(2));
    pos.heldMinutes = Number(heldMinutes.toFixed(1));

    let exitReason = null;
    let exitCategory = null;
    if (isRuggedPool) {
      exitCategory = 'rug';
      exitReason = `流動性驟降撤池風控 (-${(liqChangePct * 100).toFixed(0)}%，依真實殘值結算)`;
    } else if (grossChangePct <= -cfg.exit.stopLossPct) {
      exitCategory = 'stopLoss';
      exitReason = `觸發硬停損 (${(grossChangePct * 100).toFixed(1)}%)`;
    } else if (grossChangePct >= cfg.exit.takeProfitPct) {
      exitCategory = 'takeProfit';
      exitReason = `觸發停利目標 (+${(grossChangePct * 100).toFixed(1)}%)`;
    } else if (peakChangePct >= cfg.exit.trailingActivatePct && dropFromPeakPct >= cfg.exit.trailingDistancePct) {
      exitCategory = 'trailing';
      exitReason = `移動停利出場 (最高 +${(peakChangePct * 100).toFixed(1)}%，回落 ${(dropFromPeakPct * 100).toFixed(1)}%)`;
    } else if (
      cfg.exit.stagnantMinutes &&
      heldMinutes >= cfg.exit.stagnantMinutes &&
      (
        (maxAbsMovePct <= (cfg.exit.stagnantMaxMovePct ?? 0.04) && Math.abs(live.m5Change) < 1.2) ||
        (live.vol5m < (cfg.exit.stagnantMinVolume5mUsd ?? 800) && Math.abs(live.m5Change) < 1.5 && grossChangePct < 0.05)
      )
    ) {
      exitCategory = 'stagnant';
      exitReason = `死水不動強制換倉 (持有 ${heldMinutes.toFixed(0)} 分，5m量 $${Math.round(live.vol5m)}，波動過低)`;
    } else if (heldMinutes >= cfg.exit.maxHoldMinutes && live.buySellRatio5m < cfg.exit.weakMomentumBuySellRatio5m && live.m5Change < 0) {
      exitCategory = 'timeout';
      exitReason = `超時且買盤動能衰退 (${heldMinutes.toFixed(0)} 分鐘，買賣比 ${live.buySellRatio5m})`;
    }

    if (exitReason) {
      const realized = closePosition(state, cfg, pos, {
        netUsd: estNetUsd,
        exitFeeUsd: estExitFee,
        exitSlipUsd: estExitSlipUsd,
        exitPriceUsd: estExitPrice,
        exitReason,
        exitCategory,
      });
      console.log(`[平倉] ${pos.network.toUpperCase()} ${pos.symbol} | 損益 ${realized >= 0 ? '+' : ''}${realized.toFixed(2)} USD | ${exitReason}`);
    } else {
      remaining.push(pos);
    }
  }

  state.openPositions = remaining;
}

async function scanAndTrade(state, cfg) {
  const poolMap = new Map();

  for (const net of cfg.networks) {
    for (const kind of ['trending_pools', 'new_pools']) {
      try {
        const url = `https://api.geckoterminal.com/api/v2/networks/${net}/${kind}`;
        const json = await fetchJson(url);
        for (const item of json.data || []) {
          const parsed = parsePool(item, net, kind === 'new_pools' ? 'GT新池' : 'GT熱門');
          const key = `${net}:${parsed.tokenAddress || parsed.poolAddress}`;
          if (!poolMap.has(key)) {
            poolMap.set(key, parsed);
          }
        }
        await sleep(500);
      } catch (err) {
        state.lastError = `掃描 ${net} ${kind} 失敗: ${err.message}`;
      }
    }

    // Dual data source: DexScreener latest profiles & boosted tokens
    const dsPools = await fetchDexScreenerPoolsForNetwork(net);
    for (const parsed of dsPools) {
      const key = `${net}:${parsed.tokenAddress || parsed.poolAddress}`;
      const existing = poolMap.get(key);
      if (!existing || parsed.liquidityUsd > existing.liquidityUsd) {
        poolMap.set(key, parsed);
      }
    }

    // Third data source: Pump.fun official live feed + Pump.fun / PumpSwap dedicated pools
    if (net === 'solana') {
      const pfPools = await fetchPumpFunPools();
      for (const parsed of pfPools) {
        const key = `${net}:${parsed.tokenAddress || parsed.poolAddress}`;
        const existing = poolMap.get(key);
        if (!existing || parsed.liquidityUsd > existing.liquidityUsd) {
          poolMap.set(key, parsed);
        }
      }
    }
  }

  const heldTokens = new Set(state.openPositions.map((p) => `${p.network}:${p.tokenAddress}`));
  const evaluated = [];

  for (const pool of poolMap.values()) {
    const res = evaluateCandidate(pool, cfg, heldTokens, state.tokenCooldowns);
    evaluated.push({ ...pool, ...res });
  }

  evaluated.sort((a, b) => b.score - a.score || b.vol5m - a.vol5m);
  state.latestCandidates = evaluated.slice(0, 24);

  const plan = state.dynamicPlan || computeDynamicPlan(state, cfg);
  if (entriesPaused(state)) return; // candidates are still listed; only new entries are held back
  const eligibleList = evaluated.filter((c) => c.eligible);
  for (const cand of eligibleList) {
    if (state.openPositions.length >= plan.maxOpenPositions) break;
    const wantUsd = Math.min(plan.tradeSizeUsd, state.cash);
    if (wantUsd < MIN_ALLOC_USD) break;
    if (heldTokens.has(`${cand.network}:${cand.tokenAddress}`)) continue;
    const alloc = capAllocByLiquidity(wantUsd, cand.liquidityUsd, cfg);
    if (alloc < MIN_ALLOC_USD) {
      cand.eligible = false;
      cand.note = `池子太淺，依流動性上限可下金額不足 ($${alloc.toFixed(2)})`;
      continue;
    }

    // Pre-buy on-chain security & insider check (RugCheck)
    if (cand.network === 'solana' && cand.tokenAddress) {
      const sec = await checkSolTokenSecurity(cand.tokenAddress, cfg);
      cand.securitySummary = sec.summary;
      if (!sec.pass) {
        cand.eligible = false;
        cand.note = `安檢攔截：${sec.summary}`;
        console.log(`[安檢攔截] ${cand.symbol} | ${sec.summary}`);
        continue;
      }
      cand.note = `${cand.note}｜${sec.summary}`;
    }

    heldTokens.add(`${cand.network}:${cand.tokenAddress}`);
    const pos = openPosition(state, cfg, cand, alloc, {
      score: cand.score,
      entryReason: cand.note,
      entrySource: `掃描｜${cand.sourceTag}`,
    });
    console.log(`[買進] ${pos.network.toUpperCase()} ${pos.symbol} ($${alloc.toFixed(2)}) | ${pos.entryReason}`);
  }
}

function calcDynamicSlippagePct(orderUsd, liquidityUsd, cfg) {
  const base = cfg.slippagePct || 0.01;
  // Constant-product AMM price impact approximation: orderUsd / (poolLiquidity / 2)
  const impact = liquidityUsd > 0 ? Math.min(0.15, orderUsd / Math.max(500, liquidityUsd * 0.5)) : 0.05;
  return base + impact;
}

function calcTotalEquity(state, cfg) {
  let openValue = 0;
  for (const pos of state.openPositions) {
    const rawGross = pos.qty * pos.currentPriceUsd;
    const dynSlip = calcDynamicSlippagePct(rawGross, pos.currentLiquidityUsd || pos.entryLiquidityUsd || 10000, cfg);
    const estExitPrice = pos.currentPriceUsd * (1 - dynSlip);
    const estGross = pos.qty * estExitPrice;
    openValue += estGross * (1 - cfg.dexFeePct);
  }
  return Number((state.cash + openValue).toFixed(2));
}

function saveOutputs(state, cfg) {
  const nowIso = new Date().toISOString();
  state.lastScanAt = nowIso;
  state.scanCount += 1;
  const totalEquity = calcTotalEquity(state, cfg);
  state.totalEquity = totalEquity;
  state.totalReturnPct = Number((((totalEquity - state.startingCapital) / state.startingCapital) * 100).toFixed(2));

  state.peakEquity = Math.max(state.peakEquity ?? state.startingCapital, totalEquity);
  const drawdownPct = state.peakEquity > 0 ? ((state.peakEquity - totalEquity) / state.peakEquity) * 100 : 0;
  state.maxDrawdownPct = Number(Math.max(state.maxDrawdownPct ?? 0, drawdownPct).toFixed(2));
  state.stats = computeStats(state.closedTrades);

  state.equityHistory.push({ time: nowIso, equity: totalEquity });
  if (state.equityHistory.length > 500) {
    state.equityHistory = state.equityHistory.slice(-500);
  }

  writeFileAtomic(STATE_PATH, JSON.stringify(state, null, 2));
  writeFileAtomic(
    DATA_JS_PATH,
    `window.LIVE_TRADER_DATA = ${JSON.stringify({ config: cfg, state }).replace(/</g, '\\u003c')};\n`
  );

  const wins = state.closedTrades.filter((t) => t.pnlUsd > 0).length;
  const winRate = state.closedTrades.length ? ((wins / state.closedTrades.length) * 100).toFixed(1) : '0.0';
  const md = [
    '# 鏈上新項目／熱門幣 即時模擬盤戰報（100 美元本金）',
    '',
    `- **最後更新時間**：${new Date(nowIso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })}`,
    `- **已掃描輪數**：${state.scanCount} 輪（每 ${cfg.scanIntervalSec} 秒自動掃描 ${cfg.networks.join(' / ').toUpperCase()} 新池與熱門池）`,
    `- **目前總淨值**：**${totalEquity.toFixed(2)} USD**（${state.totalReturnPct >= 0 ? '+' : ''}${state.totalReturnPct.toFixed(2)}%）`,
    `- **可用現金**：${state.cash.toFixed(2)} USD｜**目前持倉**：${state.openPositions.length} 筆｜**已平倉**：${state.closedTrades.length} 筆（勝率 ${winRate}%）`,
    `- **累計鏈上手續費估算**：${state.totalFeesPaid.toFixed(2)} USD`,
    '',
    '## 目前持倉',
    '',
  ];

  if (state.openPositions.length === 0) {
    md.push('目前空手等待符合條件的鏈上標的。');
  } else {
    md.push('| 鏈 | 代幣 | 投入 (USD) | 未實現損益 | 5m 買賣比 | 進場理由 | GMGN |', '| :--- | :--- | ---: | ---: | ---: | :--- | :--- |');
    for (const p of state.openPositions) {
      md.push(
        `| ${p.network.toUpperCase()} | ${p.symbol} | ${p.investedUsd.toFixed(2)} | ${p.unrealizedPnlUsd >= 0 ? '+' : ''}${p.unrealizedPnlUsd.toFixed(2)} (${p.unrealizedPnlPct >= 0 ? '+' : ''}${p.unrealizedPnlPct.toFixed(2)}%) | ${p.buySellRatio5m} | ${p.entryReason} | [查看](${p.gmgnUrl}) |`
      );
    }
  }

  md.push('', '## 已平倉交易紀錄', '');
  if (state.closedTrades.length === 0) {
    md.push('尚無已平倉交易。');
  } else {
    md.push('| 鏈 | 代幣 | 持有時間 | 損益 (USD) | 報酬率 | 出場原因 |', '| :--- | :--- | ---: | ---: | ---: | :--- |');
    for (const t of state.closedTrades.slice(0, 30)) {
      md.push(
        `| ${t.network.toUpperCase()} | ${t.symbol} | ${t.heldMinutes} 分 | ${t.pnlUsd >= 0 ? '+' : ''}${t.pnlUsd.toFixed(2)} | ${t.pnlPct >= 0 ? '+' : ''}${t.pnlPct.toFixed(2)}% | ${t.exitReason} |`
      );
    }
  }

  const fmtUsd = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
  const statRow = (label, s) =>
    `| ${label} | ${s.trades} | ${s.winRatePct}% | ${fmtUsd(s.totalPnlUsd)} | ${fmtUsd(s.avgWinUsd)} | ${fmtUsd(s.avgLossUsd)} | ${s.payoffRatio ?? '-'} | ${fmtUsd(s.expectancyUsd)} |`;
  md.push('', '## 績效統計', '', `- **最大回撤**：${state.maxDrawdownPct}%｜**策略設定版本**：${state.strategyVersion || '-'}`);
  if (entriesPaused(state)) md.push(`- **風控暫停進場中**：${state.risk.pauseReason}（至 ${state.risk.pausedUntil}）`);
  if (state.stats.overall.trades > 0) {
    md.push('', '| 項目 | 筆數 | 勝率 | 總損益 | 平均賺 | 平均賠 | 賺賠比 | 每筆期望值 |', '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    md.push(statRow('**整體**', state.stats.overall));
    for (const s of state.stats.bySource) md.push(statRow(`進場：${s.key}`, s));
    for (const s of state.stats.byExit) md.push(statRow(`出場：${s.key}`, s));
    for (const s of state.stats.byWallet) md.push(statRow(`錢包：${s.key}`, s));
  }

  writeFileAtomic(REPORT_MD_PATH, md.join('\n') + '\n');
}

async function solanaRpc(rpcUrl, method, params) {
  const res = await fetchT(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || 'RPC error');
  return json.result;
}

async function fetchTopSolPoolByMint(mint) {
  // Try DexScreener first (indexes newly graduated PumpSwap/Pump.fun pools faster)
  try {
    const res = await fetchT(`https://api.dexscreener.com/tokens/v1/solana/${encodeURIComponent(mint)}`);
    if (res.ok) {
      const pairs = await res.json();
      if (Array.isArray(pairs) && pairs.length > 0) {
        const parsed = pairs.map((p) => parseDexScreenerPair(p, 'DexScreener')).filter((p) => p.priceUsd > 0);
        parsed.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
        if (parsed[0]) return parsed[0];
      }
    }
  } catch {
    // Fallback to GeckoTerminal
  }
  const url = `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(mint)}/pools`;
  const json = await fetchJson(url);
  const pools = (json.data || []).map((item) => parsePool(item, 'solana', '聰明錢'));
  pools.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  return pools[0] || null;
}

async function trackSmartMoney(state, cfg) {
  const sm = cfg.smartMoney;
  if (!sm || !sm.enabled || !Array.isArray(sm.wallets) || sm.wallets.length === 0) return;

  if (!state.walletLastSig) state.walletLastSig = {};
  if (!state.smartMoneyEvents) state.smartMoneyEvents = [];
  if (typeof state.walletCursor !== 'number') state.walletCursor = 0;

  const heldTokens = new Set(state.openPositions.map((p) => `${p.network}:${p.tokenAddress}`));
  const batchSize = Math.min(sm.wallets.length, sm.walletsPerCycle || 8);
  const batch = [];
  for (let i = 0; i < batchSize; i++) {
    batch.push(sm.wallets[(state.walletCursor + i) % sm.wallets.length]);
  }
  state.walletCursor = (state.walletCursor + batchSize) % sm.wallets.length;

  for (const w of batch) {
    try {
      const isInit = !state.walletLastSig[w.address];
      const opts = isInit ? { limit: 3 } : { limit: 5, until: state.walletLastSig[w.address] };
      const sigs = (await solanaRpc(sm.rpcUrl, 'getSignaturesForAddress', [w.address, opts])) || [];
      if (sigs.length > 0) {
        state.walletLastSig[w.address] = sigs[0].signature;
      }

      // Process oldest-to-newest. The cursor above has already moved past every fetched signature,
      // so inspect all of them; anything skipped here would never be looked at again.
      const okSigs = sigs.filter((s) => !s.err);
      const toInspect = (isInit ? okSigs.slice(0, 2) : okSigs).reverse();
      for (const s of toInspect) {
        const tx = await solanaRpc(sm.rpcUrl, 'getTransaction', [
          s.signature,
          { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 },
        ]);
        if (!tx || !tx.meta) continue;

        const flow = analyzeWalletTx(tx, w.address);
        const minSolFlow = sm.minSolFlowForCopy ?? 0.01;
        const paidForIt = flow.isSigner && (flow.solDelta <= -minSolFlow || flow.spentQuote);
        const gotPaid = flow.isSigner && (flow.solDelta >= minSolFlow || flow.receivedQuote);
        const txTimeIso = s.blockTime ? new Date(s.blockTime * 1000).toISOString() : new Date().toISOString();
        const ageMinutes = s.blockTime ? (Date.now() - s.blockTime * 1000) / 60000 : 0;

        for (const [mint, { diff, pre }] of flow.tokenDeltas) {
          if (IGNORED_SOL_MINTS.has(mint)) continue;
          if (Math.abs(diff) < 1e-6) continue;

          const action = diff > 0 ? 'BUY' : 'SELL';
          let statusNote = isInit ? '初始歷史紀錄' : '僅記錄';
          let symbol = mint.slice(0, 6);
          let pool = null;

          if (!isInit && action === 'BUY' && sm.copyBuyEnabled) {
            if (!paidForIt) {
              statusNote = '非主動買進（疑似空投／轉入），不跟單';
            } else if (ageMinutes > (sm.maxSignalAgeMinutes || 15)) {
              statusNote = `訊號過舊 (${ageMinutes.toFixed(0)}分)`;
            } else if (heldTokens.has(`solana:${mint}`)) {
              statusNote = '已在持倉中';
            } else if (entriesPaused(state)) {
              statusNote = '風控暫停進場中';
            } else if (isInCooldown(state, 'solana', mint)) {
              statusNote = '剛出場冷卻中';
            } else if (state.openPositions.length >= (state.dynamicPlan?.maxOpenPositions || cfg.maxOpenPositions)) {
              statusNote = '倉位已滿略過';
            } else {
              try {
                pool = await fetchTopSolPoolByMint(mint);
                if (pool) symbol = pool.symbol;
              } catch {
                pool = null;
              }
              if (!pool || !pool.priceUsd) {
                statusNote = '查無流動池';
              } else if (pool.liquidityUsd < (sm.minLiquidityUsdForCopy || 5000)) {
                statusNote = `流動性過低 ($${Math.round(pool.liquidityUsd)})`;
              } else {
                const sec = await checkSolTokenSecurity(mint, cfg);
                if (!sec.pass) {
                  statusNote = `安檢攔截：${sec.summary}`;
                  console.log(`[聰明錢安檢攔截] ${w.label} -> ${pool.symbol} | ${sec.summary}`);
                } else {
                  const wantUsd = Math.min(state.dynamicPlan?.copyTradeSizeUsd || sm.copyTradeSizeUsd || cfg.tradeSizeUsd, state.cash);
                  const alloc = capAllocByLiquidity(wantUsd, pool.liquidityUsd, cfg);
                  if (alloc >= MIN_ALLOC_USD) {
                    heldTokens.add(`solana:${mint}`);
                    openPosition(state, cfg, pool, alloc, {
                      network: 'solana',
                      tokenAddress: mint,
                      gmgnUrl: `https://gmgn.ai/sol/token/${mint}`,
                      score: 95,
                      copiedFromWallet: w.address,
                      copiedFromLabel: w.label,
                      entryReason: `聰明錢跟單 [${w.label}] 買進`,
                      entrySource: '聰明錢跟單',
                    });
                    statusNote = `已跟單買進 $${alloc.toFixed(0)}`;
                    console.log(`[聰明錢跟單買進] ${w.label} -> ${pool.symbol} ($${alloc.toFixed(2)})`);
                  } else {
                    statusNote = '可用現金不足';
                  }
                }
              }
            }
          } else if (!isInit && action === 'SELL' && sm.copySellEnabled) {
            const idx = state.openPositions.findIndex((p) => p.network === 'solana' && p.tokenAddress === mint);
            if (idx !== -1) {
              const pos = state.openPositions[idx];
              symbol = pos.symbol;
              const soldFraction = pre > 0 ? Math.min(1, -diff / pre) : 1;
              const minFraction = sm.copySellMinFraction ?? 0.5;
              if (!gotPaid) {
                statusNote = '轉出而非賣出，不跟賣';
              } else if (soldFraction < minFraction) {
                statusNote = `僅減碼 ${(soldFraction * 100).toFixed(0)}%，未達跟賣門檻`;
              } else {
                const rawGrossUsd = pos.qty * pos.currentPriceUsd;
                const slipPct = calcDynamicSlippagePct(rawGrossUsd, pos.currentLiquidityUsd || pos.entryLiquidityUsd, cfg);
                const estExitPrice = pos.currentPriceUsd * (1 - slipPct);
                const estGrossUsd = pos.qty * estExitPrice;
                const estExitFee = estGrossUsd * cfg.dexFeePct;
                const realized = closePosition(state, cfg, pos, {
                  netUsd: estGrossUsd - estExitFee,
                  exitFeeUsd: estExitFee,
                  exitSlipUsd: rawGrossUsd - estGrossUsd,
                  exitPriceUsd: estExitPrice,
                  exitReason: `聰明錢 [${w.label}] 賣出跟隨平倉`,
                  exitCategory: 'copySell',
                });
                state.openPositions.splice(idx, 1);
                statusNote = `已跟隨賣出 (${realized >= 0 ? '+' : ''}$${realized.toFixed(2)})`;
                console.log(`[聰明錢跟單賣出] ${w.label} -> ${pos.symbol} (${realized >= 0 ? '+' : ''}$${realized.toFixed(2)})`);
              }
            }
          }

          state.smartMoneyEvents.unshift({
            time: txTimeIso,
            walletLabel: w.label,
            walletAddress: w.address,
            action,
            mint,
            symbol,
            amountDelta: Number(diff.toFixed(2)),
            signature: s.signature,
            statusNote,
            gmgnTokenUrl: `https://gmgn.ai/sol/token/${mint}`,
            gmgnWalletUrl: `https://gmgn.ai/sol/address/${w.address}`,
          });
        }
        await sleep(120);
      }
      await sleep(150);
    } catch (err) {
      state.lastError = `聰明錢監聽異常 (${w.label}): ${err.message}`;
    }
  }

  state.smartMoneyEvents = state.smartMoneyEvents.slice(0, 40);
}

function computeDynamicPlan(state, cfg) {
  const equity = calcTotalEquity(state, cfg);
  const ds = cfg.dynamicSizing;
  if (!ds || !ds.enabled) {
    return {
      enabled: false,
      equity,
      tradeSizeUsd: cfg.tradeSizeUsd,
      copyTradeSizeUsd: cfg.smartMoney?.copyTradeSizeUsd || cfg.tradeSizeUsd,
      maxOpenPositions: cfg.maxOpenPositions,
    };
  }
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const rawTrade = equity * (ds.tradeSizePctOfEquity || 0.12);
  const rawCopy = equity * (ds.copyTradeSizePctOfEquity || 0.16);
  const tradeSizeUsd = Number(clamp(rawTrade, ds.minTradeSizeUsd || 10, ds.maxTradeSizeUsd || 250).toFixed(2));
  const copyTradeSizeUsd = Number(clamp(rawCopy, ds.minTradeSizeUsd || 10, ds.maxTradeSizeUsd || 300).toFixed(2));
  const extraSlots = Math.floor(equity / Math.max(50, ds.extraPositionPerUsd || 150));
  const maxOpenPositions = Math.min(ds.hardMaxPositions || 15, (ds.baseMaxPositions || 6) + extraSlots);
  return {
    enabled: true,
    equity,
    tradeSizeUsd,
    copyTradeSizeUsd,
    maxOpenPositions,
    tradePct: Math.round((ds.tradeSizePctOfEquity || 0.12) * 100),
    copyPct: Math.round((ds.copyTradeSizePctOfEquity || 0.16) * 100),
  };
}

async function runCycle() {
  const cfg = loadConfig();
  const state = loadOrInitState(cfg);
  state.lastError = null;
  state.strategyVersion = strategyVersion(cfg);
  pruneCooldowns(state);

  await updateOpenPositions(state, cfg);
  state.dynamicPlan = computeDynamicPlan(state, cfg);
  updateRiskState(state, cfg, state.dynamicPlan.equity);
  await trackSmartMoney(state, cfg);
  await scanAndTrade(state, cfg);
  state.dynamicPlan = computeDynamicPlan(state, cfg);
  saveOutputs(state, cfg);

  console.log(
    `[第 ${state.scanCount} 輪完成] 總淨值: $${state.totalEquity.toFixed(2)} (${state.totalReturnPct >= 0 ? '+' : ''}${state.totalReturnPct.toFixed(2)}%) | 持倉: ${state.openPositions.length}/${state.dynamicPlan.maxOpenPositions} | 動態單筆: $${state.dynamicPlan.tradeSizeUsd} | 已平倉: ${state.closedTrades.length} | 現金: $${state.cash.toFixed(2)}`
  );
  return cfg.scanIntervalSec;
}

async function main() {
  const once = process.argv.includes('--once');
  console.log('=== 鏈上新項目即時模擬盤啟動 (Solana / Base / BSC) ===');
  do {
    let waitSec = 45;
    try {
      waitSec = await runCycle();
    } catch (err) {
      console.error('[循環錯誤]', err.message);
    }
    if (once) break;
    await sleep(waitSec * 1000);
  } while (true);
}

// Only start trading when run directly (node live-trader.mjs); importing the file, e.g. from tests, does nothing.
const isDirectRun = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isDirectRun) main();

export {
  analyzeWalletTx,
  calcDynamicSlippagePct,
  capAllocByLiquidity,
  closePosition,
  computeStats,
  entriesPaused,
  evaluateCandidate,
  openPosition,
  strategyVersion,
  trackSmartMoney,
  updateRiskState,
};
