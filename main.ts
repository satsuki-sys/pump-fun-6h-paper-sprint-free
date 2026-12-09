// Pump.fun 6H Paper Sprint bot — early-breadth launch sniper.
//
// Strategy, in one paragraph: watch every CreateEvent, and in the same slot (or the
// next one) buy the launches whose opening tape looks like real crowd demand — at
// least six distinct non-creator buyers already in, the creator's own buy small
// (<= 2.5 SOL), no creator sell, no single large dump — then get out fast: take
// profit at +10%, cut at -6%, trail 4% once up 6%, never hold past 12 slots, and
// leave at once on a creator sell or on negative 10-slot net flow. One small add
// two slots after entry if the tape is still healthy. The bot is a pure function
// of the batches it is fed: no clock, no randomness, no I/O, so the two grading
// runs produce byte-identical action logs.
//
// Sizing: 10 SOL paper capital, at most 5 open positions, first buy 0.08 SOL
// (capped at 1% of the mint's real SOL reserve — the harness's max order size),
// add 0.04 SOL. Every buy and sell pays the curve fees (95 + 30 bps) plus the
// 105,000 lamport transaction fee, so a round trip needs roughly +3% just to
// break even; the +10% / -6% exits are set with that in mind.
//
// The hello message hands the bot its capital, caps, fees and latency; the batch
// carries the slot, the events, the fills and the marks for that slot, and the
// orders returned are the bot's reply for that batch. Determinism comes from
// deciding only on slot numbers and tape contents, never on wall time.

import { BPS, LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

// ---- Tunables (all in lamports / bps / slots) --------------------------------

const STAKE = 80_000_000; // 0.08 SOL first buy
const ADD_STAKE = 40_000_000; // 0.04 SOL add
const MIN_BUY = 5_000_000; // 0.005 SOL smallest buy worth the tx fee
const MAX_AGE = 1; // buy within 1 slot of creation
const MIN_BUYERS = 8; // distinct non-creator buyers seen before entry
const MAX_DEV_BUY = 1_000_000_000; // creator buy at most 1 SOL
const MIN_REAL_SOL = 500_000_000; // curve must hold at least 0.5 SOL
const ADD_DELAY = 2; // add two slots after the first buy
const TP_BPS = 1_000; // take profit +10%
const SL_BPS = 600; // stop loss -6%
const TRAIL_ARM_BPS = 600; // trailing stop arms at +6%
const TRAIL_BPS = 400; // then exits on a 4% fall from the best value
const MAX_HOLD = 12; // never hold past 12 slots
const FLOW_WINDOW = 10; // slots of recent tape for the flow exits
const BUY_SLIPPAGE_BPS = 10_000; // never refuse a buy for latency price moves

const FEE_BPS = 125n; // protocol 95 + creator 30 bps charged on curve trades

// ---- Per-coin tape ------------------------------------------------------------

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: { slot: number; isBuy: boolean; sol: bigint; user: Pubkey }[];
  buysSent: number;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const selling = new Set<Pubkey>();

/** What selling `tokens` against (vq, vt) pays after the 125 bps curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Net flow (buys minus sells) and distinct buyers over the last FLOW_WINDOW slots. */
function flow(c: Coin, slot: number): { net: bigint; buyers: number } {
  const from = slot - FLOW_WINDOW;
  let drop = 0;
  while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
  if (drop > 0) c.recent.splice(0, drop);
  let net = 0n;
  const buyers = new Set<Pubkey>();
  for (const t of c.recent) {
    if (t.isBuy) {
      net += t.sol;
      if (t.user !== c.creator) buyers.add(t.user);
    } else {
      net -= t.sol;
    }
  }
  return { net, buyers: buyers.size };
}

function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'buy') return true;
  }
  return false;
}

function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'sell') return true;
  }
  return false;
}

function readEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        vq0: BigInt(e.virtual_quote_reserves),
        vt0: BigInt(e.virtual_token_reserves),
        devBuy: 0n,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        bigSellBps: 0n,
        devSold: false,
        lastTradeSlot: e.slot,
        recent: [],
        buysSent: 0,
        lastBuySlot: 0,
        done: false,
        complete: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      const sol = BigInt(e.sol_amount);
      c.lastTradeSlot = e.slot;
      c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
      const isDev = e.user === c.creator;
      if (e.is_buy) {
        c.bought += sol;
        if (isDev && e.slot === c.createSlot) c.devBuy += sol;
        else if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      } else {
        c.soldByOthers += sol;
        const rqBefore = BigInt(e.real_quote_reserves) + sol;
        if (rqBefore > 0n) {
          const bps = (sol * BPS) / rqBefore;
          if (bps > c.bigSellBps) c.bigSellBps = bps;
        }
      }
    } else {
      const c = coins.get(e.mint);
      if (c !== undefined) {
        c.complete = true;
        c.done = true;
      }
    }
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  readEvents(batch);
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
  for (const m of batch.marks) {
    marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
  }

  // Track fills: a filled buy opens a held position; the harness's own closes
  // (client ids starting with '_') clear it.
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      held.delete(f.mint);
      selling.delete(f.mint);
      continue;
    }
    const h = held.get(f.mint);
    if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
    if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
      held.set(f.mint, {
        openedSlot: f.slot,
        txPaid: BigInt(f.tx_fee_lamports),
        best: 0n,
        devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
      });
    }
  }
  for (const mint of [...selling]) {
    if (!hasPendingSell(state, mint)) selling.delete(mint);
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) {
      held.delete(mint);
    }
  }

  // Exits first: every held position is re-priced against the batch's marks.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (selling.has(mint)) continue;
    const c = coins.get(mint);
    let h = held.get(mint);
    if (h === undefined) {
      h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
      held.set(mint, h);
    }
    let mk = marks.get(mint);
    if (mk === undefined) {
      const cv = state.curves.get(mint);
      if (cv === undefined) continue;
      mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
    }
    const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
    const basis = pos.cost_lamports + h.txPaid;
    if (value > h.best) h.best = value;
    let exit = false;
    if (basis > 0n) {
      if (value * BPS >= basis * (BPS + BigInt(TP_BPS))) exit = true;
      if (value * BPS <= basis * (BPS - BigInt(SL_BPS))) exit = true;
      if (h.best * BPS >= basis * (BPS + BigInt(TRAIL_ARM_BPS)) && value * BPS <= h.best * (BPS - BigInt(TRAIL_BPS))) {
        exit = true;
      }
    }
    if (state.slot - h.openedSlot >= MAX_HOLD) exit = true;
    if (c !== undefined) {
      if (c.devSold && !h.devSoldAtOpen) exit = true;
      // A negative 10-slot net flow ends a hold early: on a fresh curve the
      // tape turns fast, and riding it down costs more than the winners it saves.
      if (flow(c, state.slot).net < 0n) exit = true;
    }
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    selling.add(mint);
    if (c !== undefined) c.done = true;
  }

  // Entries and the single add, in first-seen coin order.
  let free = state.freeCashLamports() - tx * BigInt(orders.length);
  let open = state.committedPositionCount();
  for (const c of coins.values()) {
    if (orders.length >= cap) break;
    if (c.done || c.complete) continue;
    const age = state.slot - c.createSlot;
    const isAdd = c.buysSent > 0;
    if (!isAdd && age > MAX_AGE) {
      c.done = true;
      continue;
    }
    if (isAdd) {
      // One small add, two slots after the first buy, only while the tape is
      // still healthy: no creator sell, no big dump, positive recent flow.
      if (c.buysSent > 1) continue;
      if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
      if (state.slot - c.lastBuySlot < ADD_DELAY) continue;
      if (c.devSold || c.bigSellBps > 2_000n) continue;
      if (flow(c, state.slot).net <= 0n) continue;
      const maxAdd = state.maxBuyLamports(c.mint);
      const amount = BigInt(ADD_STAKE) < maxAdd ? BigInt(ADD_STAKE) : maxAdd;
      if (amount < BigInt(MIN_BUY) || free < amount + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      c.buysSent += 1;
      c.lastBuySlot = state.slot;
      continue;
    }
    if (open >= state.hello.caps.max_open_positions) continue;
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) continue;
    // Rug filter on the opening tape.
    if (curve.real_quote_reserves < BigInt(MIN_REAL_SOL)) continue;
    if (c.devBuy > BigInt(MAX_DEV_BUY)) continue;
    if (c.devSold) continue;
    if (c.buyers.size < MIN_BUYERS) continue;
    if (c.bigSellBps > 2_000n) continue;
    if (c.bought > 0n && c.soldByOthers * BPS > c.bought * 5_000n) continue;
    // Momentum confirmation: the price must already be up at least 2% from
    // create — a launch already fading in its first slot rarely recovers.
    const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
    if (runup < BPS + 200n) continue;
    // No sells by anyone else yet: early profit-taking in the first slot is a
    // bad sign for a launch this young.
    if (c.soldByOthers > 0n) continue;
    const maxBuy = state.maxBuyLamports(c.mint);
    const amount = BigInt(STAKE) < maxBuy ? BigInt(STAKE) : maxBuy;
    if (amount < BigInt(MIN_BUY)) continue;
    if (free < amount + tx) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= amount + tx;
    c.buysSent += 1;
    c.lastBuySlot = state.slot;
    open += 1;
  }
  return orders;
}

await runBot({ onBatch });
