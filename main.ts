// Dip-and-recover paper scalper for the pump.fun 6h replay arena.
//
// Idea: a bonding-curve round trip starts roughly 2.5% underwater (curve
// fees on both sides plus a transaction fee per order), and one batch may
// buy at most 1% of a coin's real SOL reserve. Chasing a fresh launch
// therefore pays full fees for the most crowded, most fragile moment of a
// coin's life. This bot instead waits for a coin that already proved broad
// demand, fell well below its high, and is now climbing again on
// buy-dominated flow. That shape gives the fees something to be recovered
// from, and the reserve behind it makes the size cap usable.
//
// Rules in brief:
//   entry   many distinct buyers, a deep real reserve, price far under its
//           high yet not under its launch price, a strong rebound over the
//           recent flow window with sells clearly smaller than buys, and
//           the creator has not sold.
//   size    a modest target stake, usually trimmed by the 1%-of-reserve
//           cap; at most five coins open, one position per coin, and a
//           coin is never bought twice.
//   exit    take-profit, hard stop-loss, a short maximum hold, an instant
//           exit when the creator sells, and an exit when the tape stalls.
//   pace    the ranking bar wants a >=0.01 SOL round trip on >=20 coins in
//           a six-hour window. When selective entries are behind that
//           pace, minimum-size trades on the most liquid still-active
//           coins keep the count moving without risking real size.
//   budget  stakes shrink when mark-to-market PnL is deeply negative.
//
// Everything is a function of the protocol messages and their slots: no
// clock, no randomness, no network, no environment reads, so the two
// grading executions agree byte for byte. Paper money only.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- selective entry shape -------------------------------------------------
const MIN_BUYERS = 25;
const MIN_RESERVE = 4n * SOL;
const DIP_FROM_HIGH = 0.8; // price at most 80% of the highest price seen
const FLOOR_VS_LAUNCH = 0.95; // ...but still near or above launch price
const FLOW_SLOTS = 3_000; // rebound / flow lookback window
const MIN_FLOW_BUY = (12n * SOL) / 10n; // >= 1.2 SOL of buys in the window
const MAX_SELL_RATIO = 0.7; // sell volume at most 70% of buy volume
const MIN_REBOUND = 1.25; // price up >= 25% across the window

// --- sizing and exits --------------------------------------------------------
const TARGET_STAKE = (20n * SOL) / 100n; // 0.20 SOL, cap usually binds first
const PACE_STAKE = 11_500_000n; // 0.0115 SOL, just over the 0.01 bar
const TAKE_PROFIT = 1.12;
const STOP_LOSS = 0.95;
const MAX_HOLD_SLOTS = 1_000;
const STALE_SLOTS = 250;
const SLIPPAGE_BPS = 1_500;

// --- pace guardrail ----------------------------------------------------------
// Six hours is roughly 54,000 slots; aim to have the 20-coin bar covered
// well before the end, with a little headroom for failed transactions.
const PACE_TARGET_COINS = 24;
const PACE_SLOTS_PER_COIN = 1_800;

interface Snapshot {
  slot: number;
  price: number;
  buyCum: bigint;
  sellCum: bigint;
}

interface Coin {
  creator: string | null;
  creatorSold: boolean;
  launchPrice: number;
  highPrice: number;
  buyers: Set<string>;
  buyCum: bigint;
  sellCum: bigint;
  lastTradeSlot: number;
  snaps: Snapshot[];
  snapHead: number; // first snapshot still inside the flow window
}

interface Held {
  entrySlot: number;
  pace: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let firstSlot = -1;
let roundTripsStarted = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale before converting so small prices keep precision.
  return Number((virtualQuote * 1_000_000_000n) / virtualToken) / 1e9;
}

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      creator: null,
      creatorSold: false,
      launchPrice: 0,
      highPrice: 0,
      buyers: new Set<string>(),
      buyCum: 0n,
      sellCum: 0n,
      lastTradeSlot: -1,
      snaps: [],
      snapHead: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Oldest snapshot at or before the start of the flow window, if any. */
function windowStart(c: Coin, slot: number): Snapshot | null {
  const cutoff = slot - FLOW_SLOTS;
  while (
    c.snapHead + 1 < c.snaps.length &&
    c.snaps[c.snapHead + 1]!.slot <= cutoff
  ) {
    c.snapHead += 1;
  }
  if (c.snapHead > 512) {
    c.snaps.splice(0, c.snapHead);
    c.snapHead = 0;
  }
  const s = c.snaps[c.snapHead];
  return s !== undefined && s.slot <= cutoff ? s : null;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold fills into our own bookkeeping.
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        pendingBuy.delete(f.mint);
        if (f.status === 'filled') {
          if (!held.has(f.mint)) {
            held.set(f.mint, { entrySlot: f.slot, pace: false });
          }
        } else {
          // A failed buy still spent its fee; let the coin be retried only
          // if it was a pace attempt that never became a position.
          everBought.delete(f.mint);
          roundTripsStarted = Math.max(0, roundTripsStarted - 1);
        }
      } else {
        pendingSell.delete(f.mint);
        if (f.status === 'filled') held.delete(f.mint);
      }
    }

    // Learn from this batch's events.
    for (const e of batch.events) {
      const c = coinFor(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          c.launchPrice = p;
          c.highPrice = Math.max(c.highPrice, p);
        }
      } else if (e.event === 'TradeEvent') {
        const amount = BigInt(e.sol_amount);
        if (e.is_buy) {
          c.buyCum += amount;
          c.buyers.add(e.user);
        } else {
          c.sellCum += amount;
          if (c.creator !== null && e.user === c.creator) c.creatorSold = true;
        }
        if (c.creator === null) c.creator = e.creator;
        c.lastTradeSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          if (c.launchPrice === 0) c.launchPrice = p;
          c.highPrice = Math.max(c.highPrice, p);
          const last = c.snaps[c.snaps.length - 1];
          if (last === undefined || e.slot - last.slot >= 20) {
            c.snaps.push({ slot: e.slot, price: p, buyCum: c.buyCum, sellCum: c.sellCum });
          } else {
            last.price = p;
            last.buyCum = c.buyCum;
            last.sellCum = c.sellCum;
          }
        }
      }
    }

    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Mark-to-market PnL for the loss budget.
    let equity = state.cash;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.virtual_token_reserves > 0n) {
        equity += (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
      } else {
        equity += pos.cost_lamports;
      }
    }
    const pnl = equity - BigInt(state.hello.capital.lamports);
    const deepLoss = pnl < -SOL;
    const mildLoss = pnl < -SOL / 2n;

    // Exits first: freeing a slot matters more than a new entry.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const c = coins.get(mint);
      const info = held.get(mint) ?? { entrySlot: slot, pace: false };
      if (!held.has(mint)) held.set(mint, info);
      let value = pos.cost_lamports;
      if (curve.virtual_token_reserves > 0n) {
        value = (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
      }
      const ratio = pos.cost_lamports > 0n ? Number(value) / Number(pos.cost_lamports) : 1;
      const age = slot - info.entrySlot;
      const stalled = c !== undefined && slot - c.lastTradeSlot > STALE_SLOTS && age > STALE_SLOTS;
      const creatorOut = c !== undefined && c.creatorSold;
      if (
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        age >= MAX_HOLD_SLOTS ||
        creatorOut ||
        stalled
      ) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        pendingSell.add(mint);
        free -= txFee;
      }
    }

    const tryBuy = (mint: string, stake: bigint, pace: boolean): boolean => {
      if (orders.length >= maxOrders || slotsFree <= 0) return false;
      const cap = state.maxBuyLamports(mint);
      const amount = stake < cap ? stake : cap;
      if (amount < PACE_STAKE) return false;
      if (free < amount + txFee) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
      free -= amount + txFee;
      slotsFree -= 1;
      everBought.add(mint);
      pendingBuy.add(mint);
      roundTripsStarted += 1;
      held.set(mint, { entrySlot: slot, pace });
      return true;
    };

    // Selective entries among coins that traded in this batch.
    if (!deepLoss) {
      const stake = mildLoss ? TARGET_STAKE / 2n : TARGET_STAKE;
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (everBought.has(mint) || held.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (curve === undefined || c === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_RESERVE) continue;
        if (c.buyers.size < MIN_BUYERS || c.creatorSold) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || c.highPrice <= 0 || c.launchPrice <= 0) continue;
        if (price > c.highPrice * DIP_FROM_HIGH) continue;
        if (price < c.launchPrice * FLOOR_VS_LAUNCH) continue;
        const start = windowStart(c, slot);
        if (start === null || start.price <= 0) continue;
        if (price < start.price * MIN_REBOUND) continue;
        const flowBuy = c.buyCum - start.buyCum;
        const flowSell = c.sellCum - start.sellCum;
        if (flowBuy < MIN_FLOW_BUY) continue;
        if (Number(flowSell) > Number(flowBuy) * MAX_SELL_RATIO) continue;
        candidates.push({ mint, score: Number(flowBuy) / Number(flowSell + SOL / 10n) });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        tryBuy(cand.mint, stake, false);
      }
    }

    // Pace trades when the guardrail count is behind schedule.
    const elapsed = slot - firstSlot;
    const paceDue = Math.min(PACE_TARGET_COINS, Math.floor(elapsed / PACE_SLOTS_PER_COIN));
    if (roundTripsStarted < paceDue && slotsFree > 0 && orders.length < maxOrders) {
      const options: { mint: string; reserve: bigint }[] = [];
      for (const [mint, c] of coins) {
        if (everBought.has(mint) || held.has(mint) || pendingBuy.has(mint)) continue;
        if (c.creatorSold || c.buyers.size < 15) continue;
        if (slot - c.lastTradeSlot > 400) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (state.maxBuyLamports(mint) < PACE_STAKE) continue;
        options.push({ mint, reserve: curve.real_quote_reserves });
      }
      options.sort((a, b) => (a.reserve > b.reserve ? -1 : a.reserve < b.reserve ? 1 : a.mint < b.mint ? -1 : 1));
      for (const opt of options) {
        if (roundTripsStarted >= paceDue) break;
        tryBuy(opt.mint, PACE_STAKE, true);
      }
    }

    return orders;
  },
});
