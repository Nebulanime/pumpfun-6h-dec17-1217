// make.fun Pump.fun 6H paper sprint. All decisions are pure functions of the stream.
// hello: capital.lamports, caps (open/order/batch), latency_slots, fees. batch: seq, slot,
// events/fills/account. orders are sells first, then buys, <=16, slot-relative, no clock/env/net.

import { runBot, LAMPORTS_PER_SOL, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL_DEC = Number(LAMPORTS_PER_SOL);
const sol = (n: number): bigint => BigInt(Math.round(n * SOL_DEC));
const MIN_ROUNDTRIP = sol(0.01);
const MAX_HOLD_SLOTS = 54_000;
const origin = { slot: -1 };
let lastNewEntrySlot = -1_000_000;
const END_NO_ENTRY_SLOT = 52_000;
const END_FLATTEN_SLOT = 53_200;
const TP_STEPS = [1.35, 1.80] as const;

type Ev = {
  event?: string; mint: string; slot: number; creator?: string; user?: string;
  is_buy?: boolean; sol_amount?: string; quote_amount?: string;
  virtual_sol_reserves?: string; virtual_quote_reserves?: string;
  virtual_token_reserves?: string; real_quote_reserves?: string;
};

type Point = { slot: number; isBuy: boolean; user: string; sol: number; price: number };
type MintInfo = {
  mint: string; creator: string; firstSlot: number; points: Point[];
  peakPrice: number; lastPrice: number;
};
type ExitState = {
  entrySlot: number; lastBuySlot: number; peakMultiple: number; peakPrice: number;
  tp135: boolean; tp180: boolean; adds: number; loose: boolean;
  lastBuyers120: number; newPeak: boolean;
};
type Book = { buyers: number; buys: number; sells: number; trades: number; flow: number };
type Candidate = { mint: string; score: number; size: number; loose: boolean; buyers: number };

const mints = new Map<string, MintInfo>();
const exits = new Map<string, ExitState>();
const boughtMints = new Set<string>();
const qualified = new Set<string>();
const active = new Map<string, number>();
const entryCounts = new Map<string, number>();
const lastExitSlot = new Map<string, number>();
const wasHolding = new Set<string>();

const big = (v: unknown): bigint => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (typeof v === 'string' && /^[0-9]+$/.test(v)) return BigInt(v);
  return 0n;
};
const ratio = (vt: unknown, vq: unknown): number => {
  const t = Number(big(vt));
  const q = Number(big(vq));
  return t > 0 && q > 0 ? q / t : 0;
};
const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
const minBig = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b < a ? b : a));

function ensureMint(mint: string, slot: number, creator = ''): MintInfo {
  let info = mints.get(mint);
  if (!info) {
    info = { mint, creator, firstSlot: slot, points: [], peakPrice: 0, lastPrice: 0 };
    mints.set(mint, info);
  } else if (creator && !info.creator) info.creator = creator;
  if (slot < info.firstSlot) info.firstSlot = slot;
  return info;
}

function prune(info: MintInfo, slot: number): void {
  const floor = slot - 600;
  while (info.points.length > 0 && info.points[0].slot < floor) info.points.shift();
}

function priceAt(info: MintInfo, slot: number, ago: number): number {
  let before = 0;
  let first = 0;
  for (const p of info.points) {
    if (first === 0) first = p.price;
    if (p.slot <= slot - ago) before = p.price;
  }
  return before || first || info.lastPrice;
}

function book(info: MintInfo | undefined, slot: number, window: number): Book {
  let buyers = new Set<string>();
  let buys = 0;
  let sells = 0;
  let trades = 0;
  if (info) {
    for (const p of info.points) {
      if (p.slot < slot - window) continue;
      trades++;
      if (p.isBuy) {
        buys += p.sol;
        buyers.add(p.user);
      } else {
        sells += p.sol;
      }
    }
  }
  const total = buys + sells;
  return { buyers: buyers.size, buys, sells, trades, flow: total > 0 ? buys / total : 0 };
}

function creatorSold(info: MintInfo | undefined, slot: number, window: number): boolean {
  if (!info || !info.creator) return false;
  for (const p of info.points) {
    if (p.slot < slot - window) continue;
    if (!p.isBuy && p.user === info.creator) return true;
  }
  return false;
}

function eventPrice(e: Ev): number {
  return ratio(e.virtual_token_reserves, e.virtual_quote_reserves ?? e.virtual_sol_reserves);
}

function onEvent(e: Ev): void {
  if (e.event === 'CreateEvent') {
    const info = ensureMint(e.mint, e.slot, e.creator);
    const price = eventPrice(e);
    if (price > 0) {
      info.lastPrice = price;
      if (price > info.peakPrice) info.peakPrice = price;
    }
    return;
  }
  if (e.event !== 'TradeEvent') return;
  const price = eventPrice(e);
  if (price <= 0) return;
  const info = ensureMint(e.mint, e.slot, e.creator);
  const quote = e.quote_amount ?? e.sol_amount ?? '0';
  info.points.push({
    slot: e.slot,
    isBuy: e.is_buy === true,
    user: e.user ?? '',
    sol: Number(big(quote)) / SOL_DEC,
    price,
  });
  prune(info, e.slot);
  info.lastPrice = price;
  if (price > info.peakPrice) info.peakPrice = price;
  active.set(e.mint, e.slot);
}

function hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function hasPendingAny(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint) return true;
  return false;
}

function orderLimit(state: BotState): number {
  return Math.min(16, state.hello.caps.max_orders_per_batch);
}

function pushSell(
  state: BotState, orders: OrderInput[], sold: Set<string>, mint: string, amount: bigint,
): boolean {
  if (amount <= 0n || sold.has(mint) || orders.length >= orderLimit(state)) return false;
  if (hasPending(state, mint, 'sell')) return false;
  const order: OrderInput = { side: 'sell', mint, token_amount: amount, max_slippage_bps: 1500 };
  orders.push(order);
  sold.add(mint);
  return true;
}

function pushBuy(
  state: BotState, orders: OrderInput[], bought: Set<string>, mint: string, lamports: bigint,
): boolean {
  if (lamports <= 0n || bought.has(mint) || orders.length >= orderLimit(state)) return false;
  if (hasPending(state, mint, 'buy')) return false;
  const order: OrderInput = { side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 800 };
  orders.push(order);
  bought.add(mint);
  return true;
}

function priceOfCurve(c: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint }): number {
  const t = Number(c.virtual_token_reserves);
  const q = Number(c.virtual_quote_reserves);
  return t > 0 && q > 0 ? q / t : 0;
}

function multiple(pos: { token_amount: bigint; cost_lamports: bigint }, price: number): number {
  if (pos.cost_lamports <= 0n || price <= 0) return 0;
  return (Number(pos.token_amount) * price) / Number(pos.cost_lamports);
}

function ensureExit(mint: string, slot: number, mult: number, price: number, buyers: number): ExitState {
  let meta = exits.get(mint);
  if (!meta) {
    meta = {
      entrySlot: slot, lastBuySlot: slot, peakMultiple: mult, peakPrice: price,
      tp135: false, tp180: false, adds: 0, loose: false,
      lastBuyers120: buyers, newPeak: false,
    };
    exits.set(mint, meta);
  }
  return meta;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (origin.slot < 0) origin.slot = batch.slot;
  const slot = batch.slot;

  for (const raw of batch.events) onEvent(raw as unknown as Ev);

  for (const [mint, last] of active) {
    if (slot - last > 600) active.delete(mint);
  }
  const pruneSet = new Set<string>(active.keys());
  for (const mint of state.positions.keys()) pruneSet.add(mint);
  for (const mint of pruneSet) {
    const info = mints.get(mint);
    if (info) prune(info, slot);
  }

  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      if (big(f.quote_lamports) >= MIN_ROUNDTRIP) boughtMints.add(f.mint);
    } else if (f.side === 'sell' && boughtMints.has(f.mint)) {
      qualified.add(f.mint);
    }
  }

  for (const mint of wasHolding) {
    if (!state.positions.has(mint)) {
      lastExitSlot.set(mint, slot);
      wasHolding.delete(mint);
    }
  }
  for (const mint of state.positions.keys()) wasHolding.add(mint);

  for (const [mint, meta] of exits) {
    if (!state.positions.has(mint) && !hasPending(state, mint, 'buy')) {
      exits.delete(mint);
      continue;
    }
    meta.newPeak = false;
  }

  const progress = (slot - origin.slot) / MAX_HOLD_SLOTS;
  const behind = qualified.size < 24 && qualified.size < 24 * progress + 4;
  const looseOk = behind && qualified.size < 20;
  const forceAll = slot - origin.slot > END_FLATTEN_SLOT;
  const noNewEntries = slot - origin.slot > END_NO_ENTRY_SLOT;

  const orders: OrderInput[] = [];
  const sold = new Set<string>();
  const boughtOut = new Set<string>();

  for (const [mint, pos] of state.positions) {
    if (pos.token_amount <= 0n) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOfCurve(curve);
    if (price <= 0) continue;
    const info = mints.get(mint);
    const mult = multiple(pos, price);
    const b120 = book(info, slot, 120);
    const b25 = book(info, slot, 25);
    const meta = ensureExit(mint, slot, mult, price, b120.buyers);

    const prevPeak = meta.peakMultiple;
    if (mult > meta.peakMultiple) meta.peakMultiple = mult;
    if (price > meta.peakPrice) meta.peakPrice = price;
    meta.newPeak = mult > prevPeak + 1e-9;

    const heldSlots = slot - meta.entrySlot;
    const sellShare = 1 - b120.flow;
    const dump = creatorSold(info, slot, 120);
    let sellAll = false;
    let partial = 0;

    if (forceAll) sellAll = true;
    else if (mult <= 0.82) sellAll = true;
    else if (meta.loose && mult >= 1.12) sellAll = true;
    else if (meta.loose && heldSlots > 500 && mult < 1.05) sellAll = true;
    else if (meta.peakMultiple >= 1.6 && price <= meta.peakPrice * 0.75) sellAll = true;
    else if (dump) sellAll = true;
    else if (sellShare > 0.65 && mult < 1.15) sellAll = true;
    else if (heldSlots > 1000 && mult < 1.35) sellAll = true;

    if (sellAll) {
      pushSell(state, orders, sold, mint, pos.token_amount);
      continue;
    }

    if (!meta.loose) {
      if (mult >= TP_STEPS[1] && !meta.tp180) {
        meta.tp180 = true;
        partial = 30;
      } else if (mult >= TP_STEPS[0] && !meta.tp135) {
        meta.tp135 = true;
        partial = 35;
      }
    }
    if (partial > 0) {
      const part = (pos.token_amount * BigInt(partial)) / 100n;
      pushSell(state, orders, sold, mint, part > 0n ? part : pos.token_amount);
    }
  }

  for (const [mint, pos] of state.positions) {
    if (forceAll || sold.has(mint) || pos.token_amount <= 0n) continue;
    const meta = exits.get(mint);
    if (!meta || meta.loose) continue;
    if (meta.adds >= 1 || slot - meta.lastBuySlot < 60 || meta.peakMultiple < 1.20) continue;
    if (!meta.newPeak || (noNewEntries && meta.peakMultiple <= 1.5) || hasPending(state, mint, 'sell')) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOfCurve(curve);
    const mult = multiple(pos, price);
    const info = mints.get(mint);
    const b120 = book(info, slot, 120);
    const b25 = book(info, slot, 25);
    if (b120.flow < 0.60 || b120.buyers <= b25.buyers || b120.buyers < meta.lastBuyers120) continue;
    if (Number(pos.cost_lamports) / SOL_DEC >= 1.30) continue;
    const room = sol(1.30) - pos.cost_lamports;
    const maxBuy = state.maxBuyLamports(mint);
    if (maxBuy <= 0n || room <= 0n) continue;
    const free = state.freeCashLamports();
    if (free <= sol(0.05)) continue;
    let size = minBig(sol(0.45), (maxBuy * 92n) / 100n, (free * 40n) / 100n, room);
    size = minBig(size, free - state.txFeeLamports());
    if (size < sol(0.005)) continue;
    if (pushBuy(state, orders, boughtOut, mint, size)) {
      meta.adds++;
      meta.lastBuySlot = slot;
      meta.lastBuyers120 = b120.buyers;
      meta.newPeak = false;
      if (mult > meta.peakMultiple) meta.peakMultiple = mult;
    }
  }

  const normals: Candidate[] = [];
  const looses: Candidate[] = [];
  if (!forceAll && !noNewEntries) {
    for (const [mint, lastTrade] of active) {
      if (slot - lastTrade > 40 || state.positions.has(mint) || hasPendingAny(state, mint)) continue;
      if ((entryCounts.get(mint) ?? 0) >= 2) continue;
      if (slot - (lastExitSlot.get(mint) ?? -Infinity) < 3000) continue;
      const curve = state.curves.get(mint);
      const info = mints.get(mint);
      if (!curve || curve.complete || !info || info.points.length === 0) continue;
      if (priceOfCurve(curve) <= 0) continue;
      const reserve = Number(curve.real_quote_reserves) / SOL_DEC;
      const b120 = book(info, slot, 120);
      const b25 = book(info, slot, 25);
      const dump = creatorSold(info, slot, 120);
      const lastPrice = info.lastPrice;
      const peak = info.peakPrice;
      if (dump) continue;
      const inDip = peak > 0 && lastPrice <= peak * 0.92 && lastPrice >= peak * 0.55;

      if (inDip && reserve >= 3 && b120.buyers >= 10 && b120.flow >= 0.60 && b25.trades >= 4) {
        const score = b120.buyers + b120.flow + Math.min(reserve, 20);
        const t = clamp01((b120.buyers - 10) / 20) * 0.5 + clamp01((b120.flow - 0.60) / 0.40) * 0.5;
        normals.push({ mint, score, size: 0.22 + 0.23 * t, loose: false, buyers: b120.buyers });
      }

      if (looseOk && reserve >= 1.4 && b120.buyers >= 4 && b120.flow >= 0.52) {
        const score = b120.buyers + b120.flow * 100 + Math.min(reserve, 10);
        const t = clamp01((b120.buyers - 4) / 16) * 0.5 + clamp01((b120.flow - 0.52) / 0.48) * 0.5;
        looses.push({ mint, score, size: 0.035 + 0.025 * t, loose: true, buyers: b120.buyers });
      }
    }
  }

  const byScore = (a: Candidate, b: Candidate): number => (b.score - a.score) || (a.mint < b.mint ? -1 : 1);
  normals.sort(byScore);
  looses.sort(byScore);
  const picks: Candidate[] = [];
  for (const c of normals) {
    if (picks.length >= 2) break;
    picks.push(c);
  }
  if (looseOk && picks.length < 2) {
    for (const c of looses) {
      if (picks.length >= 2) break;
      if (!picks.some((p) => p.mint === c.mint)) picks.push(c);
    }
  }

  let committed = state.committedPositionCount();
  let free = state.freeCashLamports();
  let newCount = 0;
  for (const c of picks) {
    if (slot - lastNewEntrySlot < 25) break;
    if (committed >= 5 || newCount >= 1) break;
    const curve = state.curves.get(c.mint);
    const info = mints.get(c.mint);
    if (!curve || !info) continue;
    const maxBuy = state.maxBuyLamports(c.mint);
    if (maxBuy <= 0n) continue;
    const guard = free - sol(1);
    if (guard < sol(0.005)) continue;
    const size = minBig(sol(c.size), (maxBuy * 92n) / 100n, guard);
    if (size < sol(0.005)) continue;
    if (!pushBuy(state, orders, boughtOut, c.mint, size)) continue;
    entryCounts.set(c.mint, (entryCounts.get(c.mint) ?? 0) + 1);
    lastNewEntrySlot = slot;
    const b120 = book(info, slot, 120);
    const price = priceOfCurve(curve);
    exits.set(c.mint, {
      entrySlot: slot, lastBuySlot: slot, peakMultiple: 1, peakPrice: price,
      tp135: false, tp180: false, adds: 0, loose: c.loose,
      lastBuyers120: b120.buyers, newPeak: false,
    });
    free -= size + state.txFeeLamports();
    committed++;
    newCount++;
  }

  return orders.slice(0, orderLimit(state));
}

await runBot({ onBatch });
