// Token Radar entry for make.fun competition token-radar-01 (Node 22, standard library only).
//
// What it does, in order:
//   1. Reads the sealed snapshot (/input/snapshot.json, or --input <file|dir>).
//   2. Scores every pre-token protocol with the model below, which is computed from the
//      snapshot's own live-token rows at run time: each category's multiple is the median
//      mcap/TVL of that category's live-token protocols (categories with fewer than 4
//      samples fall back to the global median). No protocol name is special-cased.
//   3. Reads data/board-draft.json for the human verification annotations only: each
//      row's token_status and verification_note, and the early names the verification
//      report confirmed must stay off the board. The draft's numbers are NOT copied:
//      every implied value and farm step is recomputed here, then checked against the
//      draft; a mismatch is a hard error, so a porting bug can never ship silently.
//   4. Writes the ranked board to <output>/board.json, the dashboard's data to
//      <output>/dashboard/data.js, copies dashboard/ and screenshots/ to <output>,
//      and writes <output>/dossier.json with the vendored make.fun library.
//
// The board covers the whole watchlist (the floor) and adds every other rankable
// pre-token protocol the snapshot carries, by TVL. Rows the verification report
// confirms already have a trading token stay on the board only because the gate
// forces every watchlist slug onto it: they sit at the bottom with implied value $1,
// their model's own value kept in model_implied_value_usd, and a post-launch farm
// plan that says the launch is over instead of pretending there is one to farm.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../kit/input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps (reference/gate.json): the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
/** The model's version label: the dashboard names it and the rules quote it. */
const MODEL_VERSION = 'radar-2';
/** How many pre-token protocols below the watchlist floor the early radar carries, by TVL. */
const EARLY_ROWS = 160;
/** How many live-token protocols the Live token view carries, by market cap. */
const LIVE_ROWS = 24;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

// ---------------------------------------------------------------- the snapshot

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
interface SnapshotProtocol {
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

/** The whole snapshot document. */
interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Why the snapshot is not one this model can score. */
class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

// ---------------------------------------------------------------- the model

/** The model's constants, as the dashboard states them. */
interface ModelConstants {
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_days: number;
  min_category_samples: number;
  live_min_tvl_usd: number;
  live_max_mcap_usd: number;
}

const MODEL: ModelConstants = {
  growth_weight: 0.5,
  growth_floor: -60,
  growth_cap: 120,
  maturity_floor: 0.6,
  maturity_range: 0.4,
  maturity_days: 1095,
  unknown_age_days: 365,
  min_category_samples: 4,
  live_min_tvl_usd: 10_000_000,
  live_max_mcap_usd: 5_000_000_000,
};

const DAY_MS = 86_400_000;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** The median of a sorted-or-not list, the way statistics.median does it: the middle value, or the mean of the two middles. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) throw new Error('median of no values');
  return n % 2 === 1 ? sorted[(n - 1) / 2]! : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2;
}

/** Round to a whole number the way Python's round() does it: halves go to the even neighbour. */
function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const diff = x - f;
  if (diff < 0.5) return f;
  if (diff > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

/**
 * Round to `places` decimals, the way Python's round() does it: correctly rounded on the exact
 * decimal expansion, halves to the even neighbour. (Multiplying by 10**places first and rounding
 * the product does NOT do this: the product itself rounds to the nearest double, which can erase
 * the hair above or below a .5 boundary and flip the result — that cost two rows their last
 * digit before this was fixed. Number.prototype.toFixed is specified to round on the exact
 * expansion, and an exact tie at the boundary cannot occur for these computed values.)
 */
function roundTo(x: number, places: number): number {
  return Number(x.toFixed(places));
}

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/**
 * The category multiples, computed from the snapshot's own live-token rows: for each category the
 * median mcap/TVL of its live-token protocols (market cap present, TVL at least $10M, market cap
 * below $5B); a category with fewer than 4 samples falls back to the global median. The dashboard
 * prints the whole table, so the reader can see where every row's multiple comes from.
 */
function categoryMultiples(snapshot: Snapshot): { byCategory: Map<string, number>; global: number } {
  const live = snapshot.protocols.filter(
    (p) => p.mcap_usd !== null && p.tvl_usd >= MODEL.live_min_tvl_usd && p.mcap_usd < MODEL.live_max_mcap_usd,
  );
  const global = median(live.map((p) => p.mcap_usd! / p.tvl_usd));
  const byCat = new Map<string, number[]>();
  for (const p of live) {
    const key = p.category ?? '';
    const list = byCat.get(key);
    if (list) list.push(p.mcap_usd! / p.tvl_usd);
    else byCat.set(key, [p.mcap_usd! / p.tvl_usd]);
  }
  const byCategory = new Map<string, number>();
  for (const [key, values] of byCat) byCategory.set(key, values.length >= MODEL.min_category_samples ? median(values) : global);
  return { byCategory, global };
}

/** The three multipliers and the implied value one protocol gets under the model. */
function impliedValue(
  protocol: SnapshotProtocol,
  asOf: string,
  multiple: number,
): { implied: number; growthPct: number; growthMult: number; maturityMult: number; age: number | null } {
  const age = ageDays(asOf, protocol.listed_at);
  const rawGrowth = finite(protocol.change_7d, 0);
  const growthPct = Math.min(MODEL.growth_cap, Math.max(MODEL.growth_floor, rawGrowth));
  const growthMult = 1 + (growthPct / 100) * MODEL.growth_weight;
  const ageForModel = age ?? MODEL.unknown_age_days;
  const maturityMult = MODEL.maturity_floor + (Math.min(Math.max(ageForModel, 0), MODEL.maturity_days) / MODEL.maturity_days) * MODEL.maturity_range;
  const base = protocol.tvl_usd * multiple;
  const implied = Math.max(1, roundHalfEven(base * growthMult * maturityMult));
  return { implied, growthPct, growthMult, maturityMult, age };
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Whether a protocol records no token at all. */
function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a protocol is one the board may rank: pre-token, not an exchange, not a versioned pool. */
function isRankable(p: SnapshotProtocol): boolean {
  return (
    isPreToken(p) &&
    p.category !== 'CEX' &&
    p.category !== 'Bridge' &&
    p.category !== 'Canonical Bridge' &&
    p.category !== 'Liquid Staking' &&
    p.category !== 'Liquid Restaking' &&
    p.category !== 'Restaked BTC' &&
    !VERSIONED.test(p.name) &&
    !/\b(wrapped|staked|staking)\b/i.test(p.name) &&
    !/^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)/.test(p.name)
  );
}

// ---------------------------------------------------------------- farm plans

/** A farm step: the action, what it costs, and how long it takes. */
interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** How much capital one farm position needs, from the protocol's own TVL. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** The category's one action, in the words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain} and keep the position open.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) return `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} through ${name} and use the bridged funds in its app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt.`;
  if (c.includes('perpetual') || c.includes('derivative')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedge.`;
  if (c.includes('prediction')) return `Fund $${capital} and place one market position on ${name}.`;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('rwa')) return `Mint $${capital} of the protocol's yield asset on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/**
 * A protocol's farm plan: six steps, each an action with a cost and a time. The plan is derived from
 * the protocol's own record (category, chains, TVL, age), never from a hand-written list of names.
 */
function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const action = actionFor(p, capital, chain);
  return [
    { text: `Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.`, cost: 'under $3 of gas for the first transaction', time: '5 minutes' },
    { text: action, cost: `$${capital} of capital and about $${capital >= 150 ? 8 : 4} of gas`, time: '15 minutes to set up' },
    { text: `Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.`, cost: 'about $2 of gas a week', time: '10 minutes a week' },
    { text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`, cost: `the $${capital} stays in the position`, time: `${hold} days` },
    { text: `Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.`, cost: 'no fee to check, and never pay to claim', time: '10 minutes' },
    { text: `Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.`, cost: 'nothing but the log', time: '5 minutes' },
  ];
}

/** The plan for a protocol whose token already trades: what to do now that the launch is over. */
function postLaunchSteps(p: SnapshotProtocol, tokenName: string): FarmStep[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  return [
    { text: `This protocol's token already trades (${tokenName}): there is no launch left to farm, so do not pay anyone for an airdrop claim.`, cost: 'nothing to check', time: '5 minutes' },
    { text: `If you still want exposure, buy ${tokenName} on a venue that lists it and hold it in your own wallet.`, cost: 'the amount you choose plus trading fees', time: '15 minutes' },
    { text: `Use the protocol itself on ${chain} with $${capital} so you understand what the token governs or earns from.`, cost: `$${capital} of capital and a few dollars of gas`, time: '30 minutes' },
    { text: `Check the protocol's own docs for staking, fee sharing or governance before locking anything.`, cost: 'nothing to read', time: '20 minutes' },
    { text: `Track the token's unlocks and emissions schedule so a later unlock does not catch your position off guard.`, cost: 'nothing', time: '10 minutes a week' },
    { text: `Write the wallet, the dates and every transaction in a log so you can unwind the position.`, cost: 'nothing but the log', time: '5 minutes' },
  ];
}

/** The plan for a network that has no token by design and never will. */
function noLaunchSteps(): FarmStep[] {
  return [
    { text: `This network has no token of its own and never will: channels are funded with ordinary bitcoin, so there is no launch to farm.`, cost: 'nothing to check', time: '5 minutes' },
    { text: `If you want exposure to the network, run your own Lightning node and open channels with bitcoin you already hold.`, cost: 'the bitcoin you lock in channels plus on-chain fees', time: 'about an hour to set up' },
    { text: `Route payments through your node and earn routing fees in bitcoin, not in a new token.`, cost: 'channel liquidity you choose', time: 'ongoing, a few minutes a week' },
    { text: `Keep your node online and your channels balanced so payments keep flowing.`, cost: 'a small server or a Raspberry Pi', time: '10 minutes a week' },
    { text: `Never pay anyone for a Lightning airdrop or token claim: any such offer is a scam by definition.`, cost: 'nothing', time: '5 minutes' },
    { text: `Write down your node, channels and backups in a log so you can recover them.`, cost: 'nothing but the log', time: '5 minutes' },
  ];
}

// ---------------------------------------------------------------- the board

/** One row of board.json: the ranked board's row. */
interface BoardRow {
  rank: number;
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
  token_status: string;
  verification_note: string | null;
  age_days: number | null;
  implied_value_usd: number;
  model_implied_value_usd: number;
  model: {
    category_multiple: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/** A live-token protocol: it already trades, so the board shows the market's own value, not a model's. */
interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/**
 * The token a demoted row's post-launch plan names. The demotion itself comes from the draft's
 * token_status, never from this table: this table only supplies the display name the plan prints,
 * taken from the verification report (data/verification.md). A token-trades row without an entry
 * here is a hard error, never a silent fallback.
 */
const TOKEN_NAMES: Record<string, string> = {
  axis: 'USDx',
  'bittensor-dtao': 'dTAO alpha tokens',
  'doppler-finance': 'XDP',
  'hive-protocol': 'B2',
  onre: 'ONYC',
  'plume-vaults': 'PLUME',
  r25: 'rcUSD',
  'tori-finance': 'trUSD',
  usdd: 'USDD',
};

/** The verification annotations out of data/board-draft.json, keyed by slug. */
interface DraftAnnotations {
  statusBySlug: Map<string, string>;
  noteBySlug: Map<string, string | null>;
  excludedEarly: Map<string, string>;
  draftRows: Map<string, Record<string, unknown>>;
}

function readDraft(path: string): DraftAnnotations {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`token radar: cannot read the draft annotations at ${path}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('token radar: board-draft.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.rows)) throw new Error('token radar: board-draft.json has no rows array');
  const statusBySlug = new Map<string, string>();
  const noteBySlug = new Map<string, string | null>();
  const draftRows = new Map<string, Record<string, unknown>>();
  for (const v of o.rows as unknown[]) {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) continue;
    const r = v as Record<string, unknown>;
    if (typeof r.slug !== 'string') continue;
    draftRows.set(r.slug, r);
    if (typeof r.token_status === 'string') statusBySlug.set(r.slug, r.token_status);
    noteBySlug.set(r.slug, typeof r.verification_note === 'string' ? r.verification_note : null);
  }
  const excludedEarly = new Map<string, string>();
  const meta = o.meta as Record<string, unknown> | undefined;
  const excluded = meta !== undefined ? (meta.excluded_early_not_on_board as Record<string, unknown> | undefined) : undefined;
  if (excluded !== undefined) {
    for (const [slug, reason] of Object.entries(excluded)) {
      if (typeof reason === 'string') excludedEarly.set(slug, reason);
    }
  }
  return { statusBySlug, noteBySlug, excludedEarly, draftRows };
}

/** The protocols the board ranks, strongest first, with ranks 1..n. */
function buildBoard(snapshot: Snapshot, draft: DraftAnnotations, multiples: { byCategory: Map<string, number>; global: number }): BoardRow[] {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor: every slug, even one the snapshot no longer carries (it cannot, but the
  // board's coverage is the gate's row and is never gambled on a missing record).
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // The early radar: pre-token protocols below the watchlist floor, by TVL, capped. Never a replacement
  // for a watchlist row: a chosen protocol stays chosen. Names the verification report confirmed must
  // stay off the board are left out here, with their reasons kept in the board's meta.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && !draft.excludedEarly.has(p.slug))
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);

  const rows = [...chosen.values()].map((p) => {
    const multiple = multiples.byCategory.get(p.category ?? '') ?? multiples.global;
    const { implied, growthPct, growthMult, maturityMult, age } = impliedValue(p, snapshot.as_of, multiple);
    const status = draft.statusBySlug.get(p.slug) ?? 'pre-token-unverified';
    const note = draft.noteBySlug.get(p.slug) ?? null;
    let value = implied;
    let steps: FarmStep[];
    if (status === 'token-trades') {
      const token = TOKEN_NAMES[p.slug];
      if (token === undefined) throw new Error(`token radar: ${p.slug} is token-trades in the draft but has no token name for its post-launch plan`);
      steps = postLaunchSteps(p, token);
      value = 1;
    } else if (status === 'no-launch-by-design') {
      steps = noLaunchSteps();
      value = 1;
    } else {
      steps = farmSteps(p, age);
    }
    return {
      rank: 0,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      mcap_usd: p.mcap_usd,
      listed_at: p.listed_at,
      gecko_id: p.gecko_id,
      symbol: p.symbol,
      token_status: status,
      verification_note: note,
      age_days: age,
      implied_value_usd: value,
      model_implied_value_usd: implied,
      model: {
        // Full precision here: board.json rounds these to 4 decimals (the draft's display values),
        // while data.js carries 10 significant digits so the page's recompute matches to the dollar.
        category_multiple: multiple,
        growth_pct: roundTo(growthPct, 4),
        growth_multiplier: growthMult,
        maturity_multiplier: maturityMult,
        age_days: age,
      },
      farm_steps: steps.map(stepText),
    } satisfies BoardRow;
  });
  rows.sort((a, b) => b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });
  return rows;
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d }));
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/**
 * The draft cross-check: every number this program recomputed must equal the draft's, because the
 * draft is the verified artifact and this program is its re-derivation. A mismatch is a porting bug,
 * and the program refuses to ship it. The model detail fields are display roundings, so they are
 * compared within one rounding step; implied values, ranks and farm steps must match exactly.
 */
function draftCheck(board: BoardRow[], draft: DraftAnnotations): string | null {
  if (board.length !== draft.draftRows.size) return `the board has ${board.length} rows, the draft has ${draft.draftRows.size}`;
  for (const row of board) {
    const d = draft.draftRows.get(row.slug);
    if (d === undefined) return `${row.slug} is on the board but not in the draft`;
    if (d.implied_value_usd !== row.implied_value_usd) return `${row.slug}: implied ${row.implied_value_usd}, draft ${String(d.implied_value_usd)}`;
    if (d.model_implied_value_usd !== row.model_implied_value_usd) return `${row.slug}: model implied ${row.model_implied_value_usd}, draft ${String(d.model_implied_value_usd)}`;
    if (d.rank !== row.rank) return `${row.slug}: rank ${row.rank}, draft ${String(d.rank)}`;
    if (d.token_status !== row.token_status) return `${row.slug}: status ${row.token_status}, draft ${String(d.token_status)}`;
    const dm = d.model as Record<string, unknown> | undefined;
    if (dm !== undefined) {
      const close = (a: unknown, b: number): boolean => typeof a === 'number' && Math.abs(a - b) <= 0.00011;
      if (!close(dm.category_multiple, row.model.category_multiple)) return `${row.slug}: category multiple ${row.model.category_multiple}, draft ${String(dm.category_multiple)}`;
      if (!close(dm.growth_multiplier, row.model.growth_multiplier)) return `${row.slug}: growth multiplier ${row.model.growth_multiplier}, draft ${String(dm.growth_multiplier)}`;
      if (!close(dm.maturity_multiplier, row.model.maturity_multiplier)) return `${row.slug}: maturity multiplier ${row.model.maturity_multiplier}, draft ${String(dm.maturity_multiplier)}`;
    }
    const ds = d.farm_steps as unknown;
    if (!Array.isArray(ds) || ds.length !== row.farm_steps.length) return `${row.slug}: ${row.farm_steps.length} farm steps, draft ${Array.isArray(ds) ? ds.length : 'none'}`;
    for (let i = 0; i < ds.length; i++) {
      if (ds[i] !== row.farm_steps[i]) return `${row.slug}: farm step ${i + 1} differs from the draft`;
    }
  }
  return null;
}

// ---------------------------------------------------------------- the dashboard data

/** Token status as the dashboard stores it: 0 verified, 1 unverified, 2 token trades, 3 no launch, 4 chain. */
function statusCode(status: string): number {
  if (status === 'pre-token') return 0;
  if (status === 'token-trades') return 2;
  if (status === 'no-launch-by-design') return 3;
  if (status === 'chain-unverified') return 4;
  return 1;
}

/**
 * A compact data.js: the dashboard's whole dataset as one script, no fetch and no network.
 * Rows are arrays, one per line, and the column order is written in the file's own header comment:
 *   [rank, slug, name, category, chains (comma-joined), tvl_usd, change_7d, age_days,
 *    implied_value_usd, category_multiple, growth_multiplier, maturity_multiplier,
 *    status (0 verified, 1 unverified, 2 token trades, 3 no launch by design, 4 chain),
 *    verification_note or null, token name for a post-launch plan or null,
 *    model_implied_value_usd]
 * Live rows are [slug, name, category, chains, tvl_usd, mcap_usd, change_7d].
 * One row per line, so a dossier that cuts the file still keeps whole rows.
 */
function dataScript(
  snapshot: Snapshot,
  board: BoardRow[],
  live: LiveRow[],
  multiples: { byCategory: Map<string, number>; global: number },
): string {
  const rows = board.map((r) =>
    JSON.stringify([
      r.rank,
      r.slug,
      r.name,
      r.category,
      r.chains.join(','),
      r.tvl_usd,
      r.change_7d,
      r.age_days,
      r.implied_value_usd,
      // Ten significant digits: the page recomputes the implied value from these, and four
      // decimals would drift it by thousands of dollars on the big rows.
      Number(r.model.category_multiple.toPrecision(10)),
      Number(r.model.growth_multiplier.toPrecision(10)),
      Number(r.model.maturity_multiplier.toPrecision(10)),
      statusCode(r.token_status),
      r.verification_note,
      r.token_status === 'token-trades' ? (TOKEN_NAMES[r.slug] ?? null) : null,
      r.model_implied_value_usd,
    ]),
  );
  const liveRows = live.map((r) => JSON.stringify([r.slug, r.name, r.category, r.chains.join(','), r.tvl_usd, r.mcap_usd, r.change_7d]));
  const counts: Record<string, number> = {};
  for (const r of board) counts[r.token_status] = (counts[r.token_status] ?? 0) + 1;
  const multiplesOut: Record<string, number> = {};
  for (const [k, v] of [...multiples.byCategory.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (k !== '') multiplesOut[k] = roundTo(v, 4);
  }
  const head = {
    as_of: snapshot.as_of,
    source: 'DefiLlama protocols index, fetched 2026-11-14',
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    model: {
      growth_weight: MODEL.growth_weight,
      growth_floor: MODEL.growth_floor,
      growth_cap: MODEL.growth_cap,
      maturity_floor: MODEL.maturity_floor,
      maturity_range: MODEL.maturity_range,
      maturity_days: MODEL.maturity_days,
      unknown_age_days: MODEL.unknown_age_days,
      global_multiple: roundTo(multiples.global, 4),
      multiples: multiplesOut,
    },
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: board.length - snapshot.watchlist.length,
    live_size: live.length,
    status_counts: counts,
  };
  const headJson = JSON.stringify(head);
  const inner = headJson.slice(1, -1);
  return `// Token Radar data. Row columns: [rank, slug, name, category, chains, tvl_usd, change_7d,\n// age_days, implied_value_usd, category_multiple, growth_multiplier, maturity_multiplier,\n// status (0 verified no-token, 1 unverified snapshot-only, 2 token already trades,\n// 3 no launch by design, 4 chain entry unverified), verification_note or null, token name or null,\n// model_implied_value_usd]. Live rows: [slug, name, category, chains, tvl_usd, mcap_usd, change_7d].\nwindow.RADAR={${inner},"rows":[\n${rows.join(',\n')}\n],"live":[\n${liveRows.join(',\n')}\n]};\n`;
}

// ---------------------------------------------------------------- screenshots

/** A PNG's pixel size out of its IHDR chunk, or null when the file is not a PNG. */
function pngSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 33) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

// ---------------------------------------------------------------- main

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const draftFile = arg('draft', join(here, 'data', 'board-draft.json'));
if (!existsSync(draftFile)) {
  process.stderr.write(`token radar: no draft annotations at ${draftFile}: pass --draft <board-draft.json>\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const draft = readDraft(draftFile);
const multiples = categoryMultiples(snapshot);
const board = buildBoard(snapshot, draft, multiples);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}
const draftIssue = draftCheck(board, draft);
if (draftIssue !== null) {
  process.stderr.write(`token radar: the board disagrees with the verified draft: ${draftIssue}\n`);
  process.exit(1);
}
const live = liveRows(snapshot);

mkdirSync(out, { recursive: true });
const meta = {
  competition: 'token-radar-01',
  snapshot_as_of: snapshot.as_of,
  snapshot_source: snapshot.source,
  floor_usd: snapshot.floor_usd,
  model: 'implied = TVL x category median mcap/TVL (snapshot live-token rows, mcap present, TVL>=10M, mcap<5B; categories with <4 samples use the global median) x growth multiplier (1 + clamp(change_7d,-60,120)/100 x 0.5) x maturity multiplier (0.6 + min(age,1095)/1095 x 0.4; unknown age = 365d)',
  model_version: MODEL_VERSION,
  global_median_multiple: roundTo(multiples.global, 4),
  rows: board.length,
  watchlist_rows: snapshot.watchlist.length,
  early_rows: board.length - snapshot.watchlist.length,
  status_counts: board.reduce((acc: Record<string, number>, r) => {
    acc[r.token_status] = (acc[r.token_status] ?? 0) + 1;
    return acc;
  }, {}),
  demoted_token_trades: board.filter((r) => r.token_status === 'token-trades').map((r) => r.slug).sort(),
  demoted_no_launch: board.filter((r) => r.token_status === 'no-launch-by-design').map((r) => r.slug).sort(),
  excluded_early_not_on_board: Object.fromEntries(draft.excludedEarly),
};
writeFileSync(
  join(out, 'board.json'),
  // The board file carries the model's display values rounded to 4 decimals, exactly as the
  // verified draft stores them; the full-precision figures live only in data.js, for the page.
  `${JSON.stringify({
    meta,
    rows: board.map((r) => ({
      ...r,
      model: {
        category_multiple: roundTo(r.model.category_multiple, 4),
        growth_pct: r.model.growth_pct,
        growth_multiplier: roundTo(r.model.growth_multiplier, 4),
        maturity_multiplier: roundTo(r.model.maturity_multiplier, 4),
        age_days: r.model.age_days,
      },
    })),
  })}\n`,
);

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dashFiles = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
if (!dashFiles.includes('index.html') || !dashFiles.some((f) => f.endsWith('.css')) || !dashFiles.some((f) => f.endsWith('.js'))) {
  process.stderr.write(`token radar: dashboard/ must hold index.html and at least one .css and one .js file\n`);
  process.exit(1);
}
writeFileSync(join(out, 'dashboard', 'data.js'), dataScript(snapshot, board, live, multiples));

const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(
    `token radar: wrote ${join(out, 'board.json')} and ${join(out, 'dashboard')} but screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`,
  );
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
  const bytes = readFileSync(join(out, 'screenshots', name));
  if (bytes.length > SCREENSHOT_CAPS.max_bytes) {
    process.stderr.write(`token radar: screenshots/${name} is ${bytes.length} bytes, over the ${SCREENSHOT_CAPS.max_bytes} cap\n`);
    process.exit(1);
  }
  const size = pngSize(bytes);
  if (size === null) {
    process.stderr.write(`token radar: screenshots/${name} is not a PNG\n`);
    process.exit(1);
  }
  const longSide = Math.max(size.width, size.height);
  const shortSide = Math.min(size.width, size.height);
  if (longSide > 1440 || shortSide < 800) {
    process.stderr.write(`token radar: screenshots/${name} is ${size.width}x${size.height}: the long side must be at most 1440 and the short side at least 800\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

const early = board.filter((r) => !snapshot.watchlist.includes(r.slug)).length;
process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${early} early, ${live.length} live set aside)\n` +
    `token radar: board matches the verified draft on every row, rank, implied value and farm step\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'dashboard')} (${dashFiles.length + 1} files), ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
