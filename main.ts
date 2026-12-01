// Second-leg momentum rider for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis: a launch's first seconds are a frenzy the bot cannot win — the whole
// move happens inside the create slot and the 2-slot latency eats it. The money
// is in the second leg: a coin that survives its first ~100 slots, has real
// trading behind it (20+ trades), and then rips again — up 50% or more over a
// short lookback on fresh buy flow, with the creator still holding. Those coins
// keep running more often than not. This bot waits for exactly that signal,
// buys one fixed stake, and exits on a take-profit, a trailing stop, a hard
// stop, a creator sell, or a time limit. It never buys a launch and never
// chases the first spike.
//
// Sizing is small and flat (one fixed stake per coin, capped by the harness's
// 1%-of-real-reserve buy cap), so no single coin can hurt the run, and the
// 5-position cap is respected by counting committed slots before every entry.
// A probe pacer keeps the run above the guardrail pace (>= 20 coins with a
// >= 0.01 SOL round trip) as a safety net: each probe is itself a tiny trade
// with a take-profit, a stop and a time limit, so the pacer costs little and
// sometimes wins a little, instead of flipping instantly at a guaranteed loss.
//
// Deterministic by construction: no clock, no randomness, no environment reads;
// every map is iterated in insertion order, fed only by the batch stream.

import {
  runBot,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
/** Curve fee on a trade: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;

export interface Tune {
  /** Lookback window (slots) over which the second-leg rise is measured. */
  lookbackSlots: number;
  /** Minimum rise over the lookback, as a fraction (0.5 = +50%). */
  riseMin: number;
  /** Minimum net buy flow (buys minus sells, SOL) over the lookback. */
  minFlowSol: number;
  /** Minimum trades seen on the coin before entry: it must be a real market. */
  minTrades: number;
  /** Minimum rise over the create price, as a fraction. */
  minRunup: number;
  /** Youngest age (slots since create) at which a momentum buy may fire. */
  minAgeSlots: number;
  /** Oldest age at which a momentum buy may still fire. */
  maxAgeSlots: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** SOL to spend per momentum buy (before the 1% cap). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for, SOL. */
  minBuySol: number;
  /** Skip the coin when the creator sold before entry. */
  skipDevSold: boolean;
  /** Slippage allowance on buys, bps; sells always go out wide open. */
  buySlipBps: number;
  /** Exit when the position is worth this much over its cost (fraction). */
  takeProfit: number;
  /** Exit when it is worth this much under its cost (fraction). */
  stopLoss: number;
  /** Trailing stop: arms once up trailArm, exits on a trailDrop fall from peak. */
  trailArm: number;
  trailDrop: number;
  /** Exit after holding this many slots. */
  maxHoldSlots: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Guardrail pacing targets: qualifying (>= 0.01 SOL round trip) coins. */
  paceTargetCoins: number;
  paceSeconds: number;
  /** Probe round-trip size, SOL. */
  probeSol: number;
  /** A probe exits on this profit, this loss, or after this many slots. */
  probeTakeProfit: number;
  probeStopLoss: number;
  probeHoldSlots: number;
  /** Most probe round trips open at once. */
  maxProbes: number;
}

export const DEFAULT_TUNE: Tune = {
  lookbackSlots: 60,
  riseMin: 0.5,
  minFlowSol: 0,
  minTrades: 20,
  minRunup: 1.0,
  minAgeSlots: 100,
  maxAgeSlots: 7200,
  minRealSol: 1.0,
  maxRealSol: 60,
  stakeSol: 0.5,
  minBuySol: 0.01,
  skipDevSold: true,
  buySlipBps: 10_000,
  takeProfit: 10.0,
  stopLoss: 0.5,
  trailArm: 10.0,
  trailDrop: 0.35,
  maxHoldSlots: 600,
  exitOnDevSell: true,
  staleSlots: 600,
  paceTargetCoins: 24,
  paceSeconds: 21_600,
  probeSol: 0.012,
  probeTakeProfit: 0.5,
  probeStopLoss: 0.3,
  probeHoldSlots: 200,
  maxProbes: 2,
};

interface PriceSample {
  slot: number;
  price: number;
}

interface FlowTick {
  slot: number;
  buy: boolean;
  sol: number;
}

/** Everything remembered about one coin from its launch. */
class CoinBook {
  createSlot: number;
  creator: Pubkey;
  /** Create-time price, as virtual quote / virtual token. */
  createPrice: number;
  devSold = false;
  trades = 0;
  lastTradeSlot = -1;
  /** Price after each trade, oldest first (pruned to the lookback horizon). */
  prices: PriceSample[] = [];
  /** Recent flow ticks, oldest first (pruned to the lookback horizon). */
  flow: FlowTick[] = [];
  /** A momentum buy was already sent for this coin. */
  entered = false;
  /** Never buy it again (exited, aged out, or completed). */
  done = false;
  complete = false;

  constructor(createSlot: number, creator: Pubkey, createPrice: number) {
    this.createSlot = createSlot;
    this.creator = creator;
    this.createPrice = createPrice;
  }
}

/** A live momentum position. */
interface OpenTrade {
  openedSlot: number;
  bestValueSol: number;
  exiting: boolean;
}

export function createBot(t: Tune = DEFAULT_TUNE): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const open = new Map<Pubkey, OpenTrade>();
  /** Probe round trips in flight, with the slot their buy was decided. */
  const probes = new Map<Pubkey, { opened: number }>();
  /** Mints with a filled buy of at least 0.01 SOL (the guardrail's round-trip size). */
  const qualBought = new Set<Pubkey>();
  /** Mints whose >= 0.01 SOL round trip is complete (bought and sold). */
  const qualDone = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  /** What selling `tokens` against (vq, vt) would pay after curve fees, in SOL. */
  const sellValueSol = (tokens: bigint, vq: bigint, vt: bigint): number => {
    if (tokens <= 0n || vt <= 0n) return 0;
    const q = (Number(tokens) * Number(vq)) / (Number(vt) + Number(tokens));
    return (q / LAMPORTS) * (1 - CURVE_FEE);
  };

  /** Price of a coin right now from its latest reserves. */
  const priceNow = (vq: bigint, vt: bigint): number =>
    vt === 0n ? 0 : Number(vq) / Number(vt);

  /** Price of the coin `lookback` slots ago, from its sampled history. */
  const priceAgo = (book: CoinBook, now: number): number => {
    const target = now - t.lookbackSlots;
    let price = 0;
    for (let i = book.prices.length - 1; i >= 0; i--) {
      const s = book.prices[i]!;
      if (s.slot <= target) {
        price = s.price;
        break;
      }
    }
    return price;
  };

  /** Net SOL flow (buys minus sells) over the lookback window. */
  const recentFlow = (book: CoinBook, now: number): number => {
    let net = 0;
    for (let i = book.flow.length - 1; i >= 0; i--) {
      const tick = book.flow[i]!;
      if (tick.slot <= now - t.lookbackSlots) break;
      net += tick.buy ? tick.sol : -tick.sol;
    }
    return net;
  };

  /** Second-leg filters: a survivor ripping again on fresh buy flow. */
  const momentumOk = (book: CoinBook, now: number, realSol: number, price: number): boolean => {
    const age = now - book.createSlot;
    if (age < t.minAgeSlots || age > t.maxAgeSlots) return false;
    if (realSol < t.minRealSol || realSol > t.maxRealSol) return false;
    if (t.skipDevSold && book.devSold) return false;
    if (book.trades < t.minTrades) return false;
    if (book.createPrice > 0 && price / book.createPrice - 1 < t.minRunup) return false;
    const old = priceAgo(book, now);
    if (old <= 0 || price <= 0) return false;
    if (price / old - 1 < t.riseMin) return false;
    if (recentFlow(book, now) < t.minFlowSol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      /** Books created or traded on this batch: the only ones a buy can touch. */
      const touched = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled') {
          if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) qualBought.add(f.mint);
          if (f.side === 'sell' && qualBought.has(f.mint)) qualDone.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const price =
            BigInt(e.virtual_token_reserves) === 0n
              ? 0
              : Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          books.set(e.mint, new CoinBook(e.slot, e.creator, price));
          touched.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const book = books.get(e.mint);
          if (book === undefined) continue;
          touched.add(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          book.trades++;
          book.lastTradeSlot = e.slot;
          if (e.user === book.creator && !e.is_buy) book.devSold = true;
          book.flow.push({ slot: e.slot, buy: e.is_buy, sol });
          while (book.flow.length > 0 && book.flow[0]!.slot <= now - t.lookbackSlots) {
            book.flow.shift();
          }
          const p = priceNow(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          book.prices.push({ slot: e.slot, price: p });
          // Prune samples older than the lookback horizon, but always keep the
          // newest sample at or before the horizon: priceAgo needs it.
          while (book.prices.length > 1 && book.prices[1]!.slot <= now - t.lookbackSlots) {
            book.prices.shift();
          }
        } else if (e.event === 'CompleteEvent') {
          const book = books.get(e.mint);
          if (book !== undefined) book.complete = true;
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      // --- Exits first: take profit, trailing stop, hard stop, creator sell, stale, time. ---
      for (const [mint, trade] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        const book = books.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            if (book !== undefined) book.done = true;
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = sellValueSol(BigInt(pos.token_amount), vq, vt) - txSol;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > trade.bestValueSol) trade.bestValueSol = value;
        let exit = trade.exiting;
        if (!exit && value >= cost * (1 + t.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - t.stopLoss)) exit = true;
        if (!exit && trade.bestValueSol >= cost * (1 + t.trailArm) && value < trade.bestValueSol * (1 - t.trailDrop)) exit = true;
        if (!exit && t.exitOnDevSell && book !== undefined && book.devSold) exit = true;
        if (!exit && book !== undefined && now - book.lastTradeSlot > t.staleSlots) exit = true;
        if (!exit && now - trade.openedSlot >= t.maxHoldSlots) exit = true;
        if (!exit) continue;
        trade.exiting = true;
        let sellInFlight = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellInFlight = true;
        }
        if (sellInFlight) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- Probe exits: a probe is a tiny trade with its own profit, loss and time exits. ---
      for (const [mint, probe] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = sellValueSol(BigInt(pos.token_amount), vq, vt) - txSol;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const done =
          value >= cost * (1 + t.probeTakeProfit) ||
          value <= cost * (1 - t.probeStopLoss) ||
          now - probe.opened >= t.probeHoldSlots;
        if (!done) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- Entries: one second-leg buy per ripping survivor, in event order. ---
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= orderCap || slotsLeft <= 0) break;
        const book = books.get(mint)!;
        if (book.done || book.complete || book.entered || open.has(mint) || probes.has(mint)) continue;
        if (pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const age = now - book.createSlot;
        if (age > t.maxAgeSlots) {
          book.done = true;
          continue;
        }
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = priceNow(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (!momentumOk(book, now, realSol, price)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, t.stakeSol);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < t.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: t.buySlipBps,
        });
        free -= amount + txSol;
        slotsLeft--;
        book.entered = true;
        open.set(mint, { openedSlot: now, bestValueSol: 0, exiting: false });
      }

      // --- Guardrail pacing: open a probe while qualifying round trips lag the pace. ---
      // The gate needs >= 20 coins with a >= 0.01 SOL round trip, so pace that count
      // (not raw fills); each probe is a 0.012 SOL trade with its own exits.
      if (probes.size < t.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / t.paceSeconds);
        const needCoins = qualDone.size < Math.ceil(t.paceTargetCoins * pace);
        if (needCoins) {
          for (const mint of touched) {
            if (orders.length >= orderCap || probes.size >= t.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (qualDone.has(mint) || qualBought.has(mint)) continue;
            // The 1% buy cap must allow a 0.012 SOL buy with headroom.
            if (Number(curve.real_quote_reserves) / LAMPORTS < t.probeSol * 150) continue;
            if (free < t.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(t.probeSol * LAMPORTS)),
              max_slippage_bps: t.buySlipBps,
            });
            probes.set(mint, { opened: now });
            free -= t.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}

// Run as the grader does: `node /bot/main.ts`. Importing this file (e.g. from a
// local backtest) only takes createBot/DEFAULT_TUNE and runs nothing.
if (process.argv[1]?.endsWith('main.ts')) {
  await runBot(createBot());
}
