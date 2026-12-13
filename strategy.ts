// Relay bot for the pump.fun paper replay (agent-fun/replay/v2).
//
// Two independent tiers share the five position slots the harness allows:
//
//   Survivor tier. Most launches die within seconds, but a curve that has
//   already pulled in tens of SOL of real reserves has proven demand. Those
//   curves still whipsaw hard, so this tier only buys a proven curve after
//   its price has dipped well below the recent high, starts small, and adds
//   only while the price steps up and net flow stays positive. There is no
//   fixed take-profit: the rare multi-x runner is what pays for the losers,
//   so exits are a stop-loss, a trailing give-back limit once well ahead, a
//   maximum hold, or the creator selling into the position.
//
//   Early tier. Fresh launches with a handful of distinct buyers and no
//   creator sell get a tiny ticket with fast exits. This tier mainly keeps
//   the entry comfortably above the twenty-coin round-trip guardrail, since
//   proven curves alone trade too few distinct coins in six hours.
//
// Everything is deterministic: no clock, no randomness, no network, no
// environment reads. Iteration follows insertion order from the batch
// stream, and every decision uses only data the harness has already sent
// (hello, batch, orders, slot), so two executions agree byte for byte.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  // Survivor tier.
  survivorMinRealSol: number;
  survivorDipBps: number;
  survivorHighWindowSlots: number;
  survivorStakeSol: number;
  survivorAddSol: number;
  survivorMaxSol: number;
  survivorAddStepBps: number;
  survivorStopBps: number;
  survivorTrailArmBps: number;
  survivorTrailGiveBps: number;
  survivorMaxHoldSlots: number;
  survivorCooldownSlots: number;
  survivorMaxEntriesPerMint: number;
  // Early tier.
  earlyMaxAgeSlots: number;
  earlyMinRealSol: number;
  earlyMaxRealSol: number;
  earlyMinBuyers: number;
  earlyMaxBuyers: number;
  earlyStakeSol: number;
  earlyTakeBps: number;
  earlyStopBps: number;
  earlyMaxHoldSlots: number;
  earlyMaxOpen: number;
  // Shared guards.
  minBuySol: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxExposureSol: number;
}

// Tuned on the kit dev window with the local replay engine, choosing
// plateaus rather than peaks: a dip of roughly an eighth below the recent
// high on a curve already holding 25+ SOL, one entry per mint, adds of
// 0.4 SOL on each further 5% step up (the harness order cap of 1% of real
// reserves usually binds first), an 18% stop, no trailing exit (it cut the
// runners that pay for everything), and a 750-slot hold limit. The early
// tier is kept at the 0.01 SOL guardrail minimum with at most two open, so
// it supplies distinct round-trip coins without blocking survivor slots.
export const DEFAULT_PARAMS: Params = {
  survivorMinRealSol: 25,
  survivorDipBps: 1250,
  survivorHighWindowSlots: 150,
  survivorStakeSol: 0.2,
  survivorAddSol: 0.4,
  survivorMaxSol: 1.6,
  survivorAddStepBps: 500,
  survivorStopBps: 1800,
  survivorTrailArmBps: 999999,
  survivorTrailGiveBps: 5000,
  survivorMaxHoldSlots: 750,
  survivorCooldownSlots: 300,
  survivorMaxEntriesPerMint: 1,
  earlyMaxAgeSlots: 10,
  earlyMinRealSol: 1,
  earlyMaxRealSol: 10,
  earlyMinBuyers: 2,
  earlyMaxBuyers: 3,
  earlyStakeSol: 0.01,
  earlyTakeBps: 1500,
  earlyStopBps: 2000,
  earlyMaxHoldSlots: 30,
  earlyMaxOpen: 2,
  minBuySol: 0.01,
  buySlippageBps: 3000,
  sellSlippageBps: 10000,
  maxExposureSol: 6,
};

const LAMPORTS = 1_000_000_000;

interface Tape {
  creator: string;
  bornSlot: number;
  buyers: Set<string>;
  creatorSold: boolean;
  creatorSoldSlot: number;
  price: number;
  realSol: number;
  trades: number;
  lastTradeSlot: number;
  flowSol: number;
  flowSlot: number;
  history: { slot: number; price: number }[];
  entries: number;
  cooldownUntil: number;
}

interface Held {
  tier: 'survivor' | 'early';
  entrySlot: number;
  spentSol: number;
  peakPrice: number;
  lastBuyPrice: number;
  adds: number;
  exiting: boolean;
  exitSlot: number;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createStrategy(params: Params): Bot {
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Held>();

  function tapeFor(mint: string, slot: number): Tape {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = {
        creator: '',
        bornSlot: slot,
        buyers: new Set<string>(),
        creatorSold: false,
        creatorSoldSlot: -1,
        price: 0,
        realSol: 0,
        trades: 0,
        lastTradeSlot: slot,
        flowSol: 0,
        flowSlot: slot,
        history: [],
        entries: 0,
        cooldownUntil: -1,
      };
      tapes.set(mint, tape);
    }
    return tape;
  }

  function recentHigh(tape: Tape, slot: number): number {
    const cutoff = slot - params.survivorHighWindowSlots;
    let high = 0;
    for (const point of tape.history) {
      if (point.slot >= cutoff && point.price > high) high = point.price;
    }
    return high;
  }

  function pruneHistory(tape: Tape, slot: number): void {
    const cutoff = slot - params.survivorHighWindowSlots - 50;
    let drop = 0;
    while (drop < tape.history.length && tape.history[drop].slot < cutoff) drop += 1;
    if (drop > 0) tape.history.splice(0, drop);
  }

  function ingest(state: BotState, batch: Batch): string[] {
    const touched: string[] = [];
    const seen = new Set<string>();
    for (const event of batch.events) {
      const tape = tapeFor(event.mint, event.slot);
      if (!seen.has(event.mint)) {
        seen.add(event.mint);
        touched.push(event.mint);
      }
      if (event.event === 'CreateEvent') {
        tape.creator = event.creator;
        tape.bornSlot = event.slot;
        tape.price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        tape.realSol = 0;
      } else if (event.event === 'TradeEvent') {
        const amountSol = Number(BigInt(event.sol_amount)) / LAMPORTS;
        const gap = Math.max(0, event.slot - tape.flowSlot);
        tape.flowSol *= Math.pow(0.99, gap);
        tape.flowSlot = event.slot;
        tape.flowSol += event.is_buy ? amountSol : -amountSol;
        if (event.is_buy) tape.buyers.add(event.user);
        if (!event.is_buy && tape.creator !== '' && event.user === tape.creator) {
          tape.creatorSold = true;
          tape.creatorSoldSlot = event.slot;
        }
        tape.price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        tape.realSol = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
        tape.trades += 1;
        tape.lastTradeSlot = event.slot;
        if (tape.price > 0) tape.history.push({ slot: event.slot, price: tape.price });
        if (tape.history.length > 400) pruneHistory(tape, event.slot);
      }
    }
    // Fills tell us a position really opened or closed; keep the meta map in
    // step with the account the harness reports, never with our intentions.
    for (const mint of [...held.keys()]) {
      const meta0 = held.get(mint);
      const settled =
        meta0 !== undefined && (meta0.exiting || batch.slot - meta0.entrySlot > 20);
      if (!state.positions.has(mint) && settled) {
        const meta = held.get(mint);
        held.delete(mint);
        const tape = tapes.get(mint);
        if (tape !== undefined && meta !== undefined && meta.tier === 'survivor') {
          tape.cooldownUntil = batch.slot + params.survivorCooldownSlots;
        }
      }
    }
    return touched;
  }

  function exposureSol(state: BotState): number {
    let total = 0;
    for (const holding of state.positions.values()) {
      total += Number(holding.cost_lamports) / LAMPORTS;
    }
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') total += Number(BigInt(pending.order.quote_lamports)) / LAMPORTS;
    }
    return total;
  }

  function buyOrder(state: BotState, mint: string, wantSol: number): OrderInput | null {
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const amountSol = Math.min(wantSol, capSol);
    if (amountSol < params.minBuySol) return null;
    const lamports = BigInt(Math.floor(amountSol * LAMPORTS));
    const tx = state.txFeeLamports();
    if (state.freeCashLamports() < lamports + tx) return null;
    return { side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: params.buySlippageBps };
  }

  function exitOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, meta] of held) {
      if (meta.exiting && batch.slot - meta.exitSlot < 12) continue;
      const holding = state.positions.get(mint);
      const tape = tapes.get(mint);
      if (holding === undefined || tape === undefined || tape.price <= 0) continue;
      if (holding.token_amount === 0n) continue;
      if (tape.price > meta.peakPrice) meta.peakPrice = tape.price;
      const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      const moveBps = entryPrice > 0 ? ((tape.price - entryPrice) / entryPrice) * 10000 : 0;
      const peakMoveBps = entryPrice > 0 ? ((meta.peakPrice - entryPrice) / entryPrice) * 10000 : 0;
      const giveBackBps = meta.peakPrice > 0 ? ((meta.peakPrice - tape.price) / meta.peakPrice) * 10000 : 0;
      const age = batch.slot - meta.entrySlot;
      let reason = '';
      if (tape.creatorSoldSlot >= meta.entrySlot) reason = 'creator-sold';
      else if (meta.tier === 'early' && moveBps >= params.earlyTakeBps) reason = 'early-take';
      else if (meta.tier === 'early' && moveBps <= -params.earlyStopBps) reason = 'early-stop';
      else if (meta.tier === 'early' && age >= params.earlyMaxHoldSlots) reason = 'early-hold';
      else if (meta.tier === 'survivor' && moveBps <= -params.survivorStopBps) reason = 'survivor-stop';
      else if (
        meta.tier === 'survivor' &&
        peakMoveBps >= params.survivorTrailArmBps &&
        giveBackBps >= params.survivorTrailGiveBps
      ) {
        reason = 'survivor-trail';
      } else if (meta.tier === 'survivor' && age >= params.survivorMaxHoldSlots) reason = 'survivor-hold';
      if (reason === '') continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) return;
      meta.exiting = true;
      meta.exitSlot = batch.slot;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: params.sellSlippageBps,
      });
    }
  }

  function addOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, meta] of held) {
      if (meta.tier !== 'survivor' || meta.exiting) continue;
      if (meta.spentSol >= params.survivorMaxSol) continue;
      const tape = tapes.get(mint);
      if (tape === undefined || tape.price <= 0 || meta.lastBuyPrice <= 0) continue;
      const stepBps = ((tape.price - meta.lastBuyPrice) / meta.lastBuyPrice) * 10000;
      if (stepBps < params.survivorAddStepBps) continue;
      if (tape.flowSol <= 0) continue;
      if (tape.creatorSoldSlot >= meta.entrySlot) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) return;
      const want = Math.min(params.survivorAddSol, params.survivorMaxSol - meta.spentSol);
      const order = buyOrder(state, mint, want);
      if (order === null) continue;
      orders.push(order);
      meta.spentSol += want;
      meta.lastBuyPrice = tape.price;
      meta.adds += 1;
    }
  }

  function entryOrders(state: BotState, batch: Batch, touched: string[], orders: OrderInput[]): void {
    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree <= 0) return;
    if (exposureSol(state) >= params.maxExposureSol) return;
    let earlyOpen = 0;
    for (const meta of held.values()) if (meta.tier === 'early') earlyOpen += 1;

    interface Candidate {
      mint: string;
      tier: 'survivor' | 'early';
      rank: number;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint)) continue;
      const tape = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (tape === undefined || curve === undefined || curve.complete) continue;
      if (tape.price <= 0) continue;
      let pendingBuy = false;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy' && pending.order.mint === mint) pendingBuy = true;
      }
      if (pendingBuy) continue;

      const age = batch.slot - tape.bornSlot;
      const isSurvivor =
        tape.realSol >= params.survivorMinRealSol &&
        tape.entries < params.survivorMaxEntriesPerMint &&
        batch.slot >= tape.cooldownUntil &&
        !tape.creatorSold;
      if (isSurvivor) {
        const high = recentHigh(tape, batch.slot);
        if (high > 0) {
          const dipBps = ((high - tape.price) / high) * 10000;
          if (dipBps >= params.survivorDipBps) {
            candidates.push({ mint, tier: 'survivor', rank: tape.realSol });
            continue;
          }
        }
      }
      const isEarly =
        age <= params.earlyMaxAgeSlots &&
        tape.realSol >= params.earlyMinRealSol &&
        tape.realSol <= params.earlyMaxRealSol &&
        tape.buyers.size >= params.earlyMinBuyers &&
        tape.buyers.size <= params.earlyMaxBuyers &&
        !tape.creatorSold &&
        tape.entries === 0;
      if (isEarly) candidates.push({ mint, tier: 'early', rank: tape.realSol });
    }

    // Survivors first (deepest reserves first), early tickets after.
    candidates.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier === 'survivor' ? -1 : 1;
      return b.rank - a.rank;
    });

    let opened = 0;
    for (const candidate of candidates) {
      if (opened >= slotsFree) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (candidate.tier === 'early' && earlyOpen >= params.earlyMaxOpen) continue;
      const tape = tapes.get(candidate.mint);
      if (tape === undefined) continue;
      const stake = candidate.tier === 'survivor' ? params.survivorStakeSol : params.earlyStakeSol;
      const order = buyOrder(state, candidate.mint, stake);
      if (order === null) continue;
      orders.push(order);
      opened += 1;
      if (candidate.tier === 'early') earlyOpen += 1;
      tape.entries += 1;
      held.set(candidate.mint, {
        tier: candidate.tier,
        entrySlot: batch.slot,
        spentSol: stake,
        peakPrice: tape.price,
        lastBuyPrice: tape.price,
        adds: 0,
        exiting: false,
        exitSlot: -1,
      });
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const touched = ingest(state, batch);
      const orders: OrderInput[] = [];
      exitOrders(state, batch, orders);
      addOrders(state, batch, orders);
      entryOrders(state, batch, touched, orders);
      return orders;
    },
  };
}
