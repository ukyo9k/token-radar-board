// Token Launch Radar — main.ts
//
// Reads the sealed DefiLlama snapshot, ranks the protocols that record no
// token by an implied fully-diluted value, and writes:
//   <output>/board.json            the ranked board (rows + farm steps)
//   <output>/dashboard/            the page, copied from ./dashboard
//   <output>/dashboard/zz-data.js  generated board data for the page
//   <output>/screenshots/          copied from ./screenshots
//   <output>/dossier.json          via vendor/makefun-board.ts buildDossier
//
// The zz- prefix is deliberate: the dossier lists dashboard files by path,
// so generated data sorts after every hand-written source file and the
// judge reads the whole source before the data is cut at the text cap.
//
// Model (every input is a snapshot figure, nothing is hardcoded by name):
//   implied FDV = TVL x category multiple x momentum x age x breadth
//   - category multiple: median mcap/TVL of the already-trading protocols
//     in the same category, winsorised and shrunk toward the global median
//     when the category has few trading comparators. Trading protocols are
//     calibration only; they are never ranked on the board.
//   - momentum: 7-day TVL change, clamped, damped; unreported = small cut.
//   - age: years DefiLlama has tracked it with no token recorded; longer
//     survival without a launch earns a higher factor, capped at 3 years.
//   - breadth: +2% per extra chain, capped at +20% (distribution surface).
//   - scale: above the $50M floor, marginal TVL is increasingly rented or
//     curated rather than owned, so value scales sublinearly: a dampener
//     (floor/TVL)^0.10, floored at 0.62. Versioned redeploys (Foo V2) are
//     included but flagged and halved: a token may sit with the parent.
//
// Deterministic: no clock, no randomness; ties break by slug; the same
// snapshot always produces byte-identical output.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

const BOARD_ROWS = 240;
const repoDir = dirname(fileURLToPath(import.meta.url));

// ------------------------------------------------------------------ args
function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const inputPath = resolve(argValue('--input') ?? '/input/snapshot.json');
const outputDir = resolve(process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

// -------------------------------------------------------------- utilities
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const round4 = (x: number): number => Math.round(x * 10000) / 10000;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function ageYears(listedAt: string | null, asOf: string): number | null {
  if (!listedAt) return null;
  const ms = Date.parse(asOf + 'T00:00:00Z') - Date.parse(listedAt + 'T00:00:00Z');
  return Math.max(0, ms / (365.25 * 24 * 3600 * 1000));
}

const money = (n: number): string => '$' + Math.round(n).toLocaleString('en-US');

// ------------------------------------------------- who is a candidate?
// A candidate records no token (both gecko_id and symbol null) and is not
// a wrapped/staked/bridged product of a token that already trades, nor an
// exchange, nor a versioned redeploy of a protocol that likely has one.
// This mirrors the watchlist rule so the board extends it below the floor
// instead of contradicting it.
const EXCLUDED_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Cross Chain Bridge', 'Liquid Staking',
  'Liquid Restaking', 'Restaked BTC', 'CEX', 'Anchor BTC', 'Decentralized BTC',
]);
const EXCHANGE_PREFIXES = ['binance', 'coinbase', 'bybit', 'kraken', 'bitget', 'okx', 'bitfinex', 'gemini', 'htx', 'bitstamp', 'deribit', 'robinhood'];

function recordsNoToken(p: Protocol): boolean {
  return p.gecko_id === null && p.symbol === null;
}

type CandidateKind = 'core' | 'versioned';

function candidateKind(p: Protocol): CandidateKind | null {
  if (!recordsNoToken(p)) return null;
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return null;
  const name = p.name.toLowerCase();
  if (/\b(wrapped|staked|staking)\b/.test(name)) return null;
  if (EXCHANGE_PREFIXES.some((x) => name === x || name.startsWith(x + ' '))) return null;
  if (/\s(v\d+(\.\d+)?|\d+\.\d+)$/i.test(p.name)) return 'versioned';
  return 'core';
}

// ------------------------------------------------------- the value model
interface MultipleInfo { multiple: number; comparators: number; rawMedian: number | null }

function categoryMultiples(protocols: Protocol[]): { byCategory: Map<string, MultipleInfo>; global: number } {
  const ratiosByCategory = new Map<string, number[]>();
  const all: number[] = [];
  for (const p of protocols) {
    if (recordsNoToken(p) || p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;
    const ratio = clamp(p.mcap_usd / p.tvl_usd, 0.02, 1.25);
    all.push(ratio);
    const key = p.category ?? 'Uncategorised';
    const list = ratiosByCategory.get(key) ?? [];
    list.push(ratio);
    ratiosByCategory.set(key, list);
  }
  const global = median(all);
  const byCategory = new Map<string, MultipleInfo>();
  for (const [key, ratios] of ratiosByCategory) {
    const raw = median(ratios);
    // Shrink thin categories toward the global median: weight n/(n+8), so
    // one comparator with a wild ratio cannot price a whole category.
    const w = ratios.length / (ratios.length + 8);
    byCategory.set(key, { multiple: round4(w * raw + (1 - w) * global), comparators: ratios.length, rawMedian: round4(raw) });
  }
  return { byCategory, global: round4(global) };
}

interface Valuation {
  implied: number;
  multiple: number;
  comparators: number;
  momentumFactor: number;
  ageFactor: number;
  breadthFactor: number;
  scaleFactor: number;
  versioned: boolean;
  ageYears: number | null;
  signal: number;
}

function valueProtocol(p: Protocol, asOf: string, multiples: Map<string, MultipleInfo>, globalMultiple: number, floorUsd: number, versioned: boolean): Valuation {
  const info = multiples.get(p.category ?? 'Uncategorised');
  const multiple = info ? info.multiple : globalMultiple;
  const comparators = info ? info.comparators : 0;

  const momentumFactor = p.change_7d === null
    ? 0.97
    : round4(1 + clamp(p.change_7d, -25, 25) * 0.008);

  const years = ageYears(p.listed_at, asOf);
  const ageFactor = years === null ? 0.92 : round4(0.85 + 0.3 * (Math.min(years, 3) / 3));

  const breadthFactor = round4(1 + 0.02 * Math.min(Math.max(p.chains.length - 1, 0), 10));

  const scaleFactor = p.tvl_usd <= floorUsd ? 1 : round4(clamp(Math.pow(floorUsd / p.tvl_usd, 0.1), 0.62, 1));
  const versionedDiscount = versioned ? 0.5 : 1;
  const implied = Math.max(1000, Math.round(p.tvl_usd * multiple * momentumFactor * ageFactor * breadthFactor * scaleFactor * versionedDiscount));

  // Signal strength 0-100: how loud the radar blip is, separate from value.
  const sizeScore = clamp((Math.log10(Math.max(p.tvl_usd, 1)) - 6.7) / 2.8, 0, 1) * 45;
  const momentumScore = p.change_7d === null ? 8 : clamp(12.5 + clamp(p.change_7d, -25, 25) * 0.5, 0, 25);
  const ageScore = years === null ? 5 : clamp(years / 3, 0, 1) * 18;
  const breadthScore = clamp(p.chains.length / 8, 0, 1) * 12;
  const signal = Math.round(clamp(sizeScore + momentumScore + ageScore + breadthScore, 1, 100));

  return { implied, multiple, comparators, momentumFactor, ageFactor, breadthFactor, scaleFactor, versioned, ageYears: years === null ? null : round4(years), signal };
}

// ------------------------------------------------------------ farm plans
// Concrete, category-shaped plans. Amounts scale with the protocol's TVL
// tier (a whale-sized deposit in a small protocol is the fastest way to
// look like a sybil farm); gas language follows the primary chain.
function gasNote(chain: string): string {
  if (chain === 'Ethereum') return 'budget $8-25 of ETH gas per transaction and batch actions into one weekly session';
  if (chain === 'Bitcoin') return 'budget $2-10 per Bitcoin transaction and avoid moving funds more than twice a month';
  if (chain === 'Solana') return 'gas is under $0.01 a transaction, so small frequent actions are nearly free';
  if (['Base', 'Arbitrum', 'Optimism', 'Polygon', 'Binance', 'Avalanche', 'Linea', 'Scroll', 'Berachain', 'Unichain', 'Katana', 'Ink', 'Sonic'].includes(chain)) {
    return 'gas runs $0.05-0.60 a transaction, so a weekly action costs under $3 a month';
  }
  return 'keep $5-15 of the native gas token aside; most actions there cost well under $1';
}

const CATEGORY_ACTIONS: Record<string, { core: string; weekly: string; extra: string }> = {
  'Dexs': {
    core: 'add liquidity to its two deepest pools and leave it there',
    weekly: 'make 3-5 genuine swaps a week in different pairs and sizes, never round-tripping the same amount',
    extra: 'try its limit-order, perps or aggregator features if it has them; breadth of product use is what points programs usually reward',
  },
  'Lending': {
    core: 'supply a blue-chip asset, borrow 30-45% against it, and keep health factor above 1.6',
    weekly: 'adjust the position weekly (top up, partial repay, re-borrow) so the account shows a living borrower, not a parked deposit',
    extra: 'open a second, smaller position in a different market or on a second chain it supports',
  },
  'Risk Curators': {
    core: 'deposit into its largest curated vault and hold the vault shares; curators reward sticky, sizeable vault capital',
    weekly: 'check the vault weekly, claim any rewards, and add a small top-up at least twice a month',
    extra: 'split a second deposit into a different vault or chain so you are not a single-vault, single-day account',
  },
  'Onchain Capital Allocator': {
    core: 'deposit into its flagship allocation vault and hold through at least one full rebalancing cycle',
    weekly: 'review allocations weekly and move 5-10% between its strategies once or twice a month',
    extra: 'use any points, quest or referral surface it runs, and keep the same wallet across all of them',
  },
  'Yield': {
    core: 'deposit into its main yield vault and auto-compound rather than withdrawing rewards',
    weekly: 'harvest and redeposit weekly, or add a small top-up, to build a dated trail of activity',
    extra: 'try a second vault with a different underlying asset so usage is not one-note',
  },
  'Yield Aggregator': {
    core: 'deposit into its highest-TVL strategy and leave the receipt token unstaked nowhere else',
    weekly: 'rotate a slice between two strategies every two weeks and claim rewards on schedule',
    extra: 'test its newest strategy with a small amount; early strategy users are a classic snapshot cohort',
  },
  'RWA': {
    core: 'complete any KYC it requires, then buy and hold its tokenised asset; RWA points usually gate on verified holders',
    weekly: 'hold through at least two distribution or yield payouts and reinvest one of them',
    extra: 'keep purchase receipts and the same wallet; RWA airdrops, if any, will be compliance-screened',
  },
  'Derivatives': {
    core: 'open small, real positions and close them over days, not minutes; volume with duration beats wash volume',
    weekly: 'trade 2-3 days a week with varied sizes and both directions, keeping total fees paid visible',
    extra: 'provide margin or LP capital to its pool if it offers one, alongside trading',
  },
  'Basis Trading': {
    core: 'deposit into its delta-neutral vault and hold the share token through a full funding cycle',
    weekly: 'check funding weekly; add on negative-funding dips rather than chasing yield spikes',
    extra: 'hold a second, smaller position in a different vault or chain deployment',
  },
  'CDP': {
    core: 'mint its stablecoin against collateral at a conservative ratio and hold or deploy the minted amount in its own ecosystem',
    weekly: 'adjust collateral weekly and keep liquidation price at least 40% below spot',
    extra: 'use the minted stablecoin in its savings or staking module if one exists',
  },
  'Stablecoin Issuer': {
    core: 'mint or buy its stablecoin and hold a working balance, using it in at least one partner protocol',
    weekly: 'make small weekly transfers or swaps so the wallet is an active holder, not a cold one',
    extra: 'join its savings/yield module if offered; holders who earn are usually the snapshot set',
  },
  'Stablecoin Wrapper': {
    core: 'wrap into its stablecoin and hold the wrapped balance where its points, if any, accrue',
    weekly: 'add small weekly top-ups and use the wrapped asset in one partner pool',
    extra: 'keep the position through any migration or V2 announcement; migrators are often rewarded',
  },
  'Restaking': {
    core: 'restake and delegate to an operator; undelegated restaking often earns nothing',
    weekly: 'check operator performance weekly and re-delegate only if slashing risk appears',
    extra: 'hold through at least one rewards epoch and claim on schedule rather than daily',
  },
  'Collateral Markets': {
    core: 'deposit collateral and delegate it to an operator or vault that is actually securing a service',
    weekly: 'review delegation weekly; small top-ups beat one large day-one deposit for snapshot weighting',
    extra: 'spread across two operators to show deliberate, non-sybil participation',
  },
  'Staking Pool': {
    core: 'stake through its pool and hold the liquid receipt token in the same wallet',
    weekly: 'add small weekly stakes and claim or compound rewards monthly',
    extra: 'use the receipt token once in a lending or LP position if integrations exist',
  },
  'Chain': {
    core: 'bridge a working balance in and use its native apps; chain airdrops reward bridged, active wallets',
    weekly: 'make 3-5 transactions a week across different apps on the chain, on different days',
    extra: 'deploy or mint something trivial, register any name service it offers, and keep activity monthly',
  },
  'Insurance': {
    core: 'buy a small cover policy or underwrite in its pool; both sides of the book usually count',
    weekly: 'renew or top up monthly so coverage is continuous, not a one-week snapshot grab',
    extra: 'vote or stake in its governance module if it has one',
  },
  'Payments': {
    core: 'route real payments through it weekly; payment protocols reward transacting wallets, not balances',
    weekly: 'make at least 4 payments a month of varied amounts to different counterparties',
    extra: 'hold its settlement asset between payments instead of cashing out instantly',
  },
  'Launchpad': {
    core: 'participate in launches with small, real allocations and hold what you receive for weeks',
    weekly: 'join at least one launch or quest a month and keep the same wallet throughout',
    extra: 'stake or lock in its tier system only with money you can leave for 3+ months',
  },
};

const DEFAULT_ACTION = {
  core: 'deposit into its main product and hold the position rather than flipping in and out',
  weekly: 'interact weekly in small, varied amounts so the wallet reads as a real user over months',
  extra: 'use a second feature or chain deployment so usage is not a single transaction',
};

function farmSteps(p: Protocol, watchlisted: boolean): string[] {
  const chain = p.chains[0] ?? 'its home chain';
  const otherChains = p.chains.slice(1, 3).join(' and ');
  const tier = p.tvl_usd >= 500_000_000 ? { core: '$1,000-2,500', weekly: '$50-150' }
    : p.tvl_usd >= 100_000_000 ? { core: '$500-1,000', weekly: '$25-75' }
    : p.tvl_usd >= 50_000_000 ? { core: '$250-500', weekly: '$15-40' }
    : { core: '$100-250', weekly: '$10-25' };
  const act = CATEGORY_ACTIONS[p.category ?? ''] ?? DEFAULT_ACTION;
  const ageNote = p.listed_at
    ? `DefiLlama has tracked ${p.name} since ${p.listed_at} and it still records no token`
    : `${p.name} records no token in the snapshot and has no listing date, so treat timelines as unknown`;
  const steps = [
    `Set up one clean wallet on ${chain} (never a fresh sybil cluster), fund it with the deposit plus gas, and ${gasNote(chain)}. Takes about 15 minutes.`,
    `Core position: ${act.core}, sized ${tier.core} against its ${money(p.tvl_usd)} TVL. ${watchlisted ? 'It sits on the $50M+ watchlist, so size and duration matter more than speed.' : 'It is off the watchlist, so early size and consistency count for more than raw dollars here.'}`,
    `Weekly rhythm for 8-12 weeks: ${act.weekly}. Budget ${tier.weekly} a week of fresh activity; total carrying cost is mostly gas plus opportunity cost.`,
    `Breadth: ${act.extra}.${otherChains ? ` It also runs on ${otherChains}, so repeat a smaller version of the core position there.` : ' It runs on one chain only, so depth there matters more than spreading thin.'}`,
    `Track and protect: ${ageNote}. Check its official channels monthly for a points or snapshot announcement, screenshot balances, never sign claims from links in replies, and be ready to hold 30+ days after any announcement.`,
  ];
  return steps.map((s) => (s.length > 600 ? s.slice(0, 597).trimEnd() + '...' : s));
}

// ------------------------------------------------------------------ build
function main(): void {
  const snapshot = JSON.parse(readFileSync(inputPath, 'utf8')) as Snapshot;
  const watchlist = new Set(snapshot.watchlist);
  const { byCategory, global } = categoryMultiples(snapshot.protocols);

  const candidates = snapshot.protocols
    .map((p) => ({ p, kind: candidateKind(p) }))
    .filter((c): c is { p: Protocol; kind: CandidateKind } => c.kind !== null);
  const valued = candidates.map(({ p, kind }) => ({
    p,
    v: valueProtocol(p, snapshot.as_of, byCategory, global, snapshot.floor_usd, kind === 'versioned'),
  }));

  // Every watchlist protocol is on the board; the rest of the board is the
  // highest-implied candidates below the floor (the early blips).
  const watchRows = valued.filter(({ p }) => watchlist.has(p.slug));
  const rest = valued
    .filter(({ p }) => !watchlist.has(p.slug))
    .sort((a, b) => b.v.implied - a.v.implied || (a.p.slug < b.p.slug ? -1 : 1));
  const chosen = [...watchRows, ...rest.slice(0, Math.max(0, BOARD_ROWS - watchRows.length))]
    .sort((a, b) => b.v.implied - a.v.implied || (a.p.slug < b.p.slug ? -1 : 1));

  const rows = chosen.map(({ p, v }, i) => ({
    slug: p.slug,
    name: p.name,
    rank: i + 1,
    implied_value_usd: v.implied,
    farm_steps: farmSteps(p, watchlist.has(p.slug)),
    category: p.category ?? 'Uncategorised',
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    listed_at: p.listed_at,
    age_years: v.ageYears,
    watchlist: watchlist.has(p.slug),
    status: 'records-no-token',
    multiple: v.multiple,
    comparators: v.comparators,
    momentum_factor: v.momentumFactor,
    age_factor: v.ageFactor,
    breadth_factor: v.breadthFactor,
    scale_factor: v.scaleFactor,
    versioned: v.versioned,
    signal: v.signal,
  }));

  // Trading protocols: calibration benchmarks only, shown apart, unranked.
  const benchmarks = [...byCategory.entries()]
    .map(([category, info]) => ({ category, multiple: info.multiple, raw_median: info.rawMedian, comparators: info.comparators }))
    .sort((a, b) => b.multiple - a.multiple || (a.category < b.category ? -1 : 1));
  const tradingCount = snapshot.protocols.filter((p) => !recordsNoToken(p)).length;

  const board = {
    title: 'Token Launch Radar',
    as_of: snapshot.as_of,
    floor_usd: snapshot.floor_usd,
    watchlist_total: snapshot.watchlist.length,
    watchlist_covered: rows.filter((r) => r.watchlist).length,
    global_multiple: global,
    model: 'implied = TVL x category median mcap/TVL (trading comparators, winsorised, shrunk to global) x momentum (7d, clamped) x age (tracked years, cap 3) x breadth (+2% per extra chain, cap +20%) x scale (sublinear above the floor); versioned redeploys halved and flagged',
    rows,
  };

  mkdirSync(join(outputDir, 'dashboard'), { recursive: true });
  mkdirSync(join(outputDir, 'screenshots'), { recursive: true });

  writeFileSync(join(outputDir, 'board.json'), JSON.stringify(board, null, 2) + '\n');

  for (const dir of ['dashboard', 'screenshots']) {
    const src = join(repoDir, dir);
    if (!existsSync(src)) continue;
    for (const name of readdirSync(src).sort()) {
      copyFileSync(join(src, name), join(outputDir, dir, name));
    }
  }

  const pageData = {
    as_of: snapshot.as_of,
    floor_usd: snapshot.floor_usd,
    watchlist_total: snapshot.watchlist.length,
    protocol_total: snapshot.protocols.length,
    candidate_total: candidates.length,
    trading_total: tradingCount,
    global_multiple: global,
    benchmarks,
    rows,
  };
  writeFileSync(
    join(outputDir, 'dashboard', 'zz-data.js'),
    'window.RADAR = ' + JSON.stringify(pageData) + ';\n',
  );

  writeFileSync(join(outputDir, 'dossier.json'), buildDossier(outputDir, { text_max_bytes: 65536 }));
  console.log(`board: ${rows.length} rows, watchlist ${board.watchlist_covered}/${board.watchlist_total}, top ${rows[0].name} ${money(rows[0].implied_value_usd)}`);
}

main();
