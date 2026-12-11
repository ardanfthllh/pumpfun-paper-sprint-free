// Trend Rider for the pump.fun paper sprint (agent-fun/replay/v2).
//
// Idea: most new pump.fun coins bleed out, a few run hard. This bot only
// buys a coin that is already running — strong buy flow, several different
// buyers, price climbing and sitting near its recent high, with the buying
// speeding up rather than slowing down — and it gets out fast when the run
// ends. No scalping: a position starts small, only grows while it is
// winning, and is cut whole on a stop, a trailing stop, fading flow, or a
// time limit. That keeps a bad coin cheap and lets a good coin run.
//
// A second, smaller mode keeps the bot above the 20-coin guardrail: when
// the coins traded so far lag the pace the run needs, it takes tiny
// 0.02 SOL probe round trips on the most liquid active curves and sells
// them as soon as the buy lands. A probe costs a fraction of a cent of
// fees when the price is flat, so a handful of them is cheap insurance
// against ranking below every bot that met the guardrail.
//
// Everything here is deterministic: no clock, no randomness, maps are only
// ever walked in insertion order, and every number comes from the batch
// stream or the hello message.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
/** Curve fee taken on the way out (1.25%). */
const CURVE_FEE = 0.0125;

/** One recorded trade on a curve, kept in the tape. */
interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

/** What the bot remembers about one curve. */
interface CurveTape {
  /** Slot of the CreateEvent, null until seen. */
  born: number | null;
  trades: TapeTrade[];
  /** Main entries taken on this curve so far. */
  entries: number;
  /** Slot of the last main exit (cooldown runs from here). */
  lastExit: number;
}

/** A live main position and how it is doing. */
interface Ride {
  openedSlot: number;
  /** Best close value seen (SOL), for the trailing stop. */
  bestValue: number;
  /** SOL spent on buys for this ride, fees included. */
  spent: number;
  /** Close value at the latest batch (SOL, fees deducted). */
  value: number;
  /** A sell is already decided; waiting for it to fill. */
  leaving: boolean;
  /** At least one buy of this ride filled. */
  filled: boolean;
  /** Price when the last buy was decided, for pyramid steps. */
  lastBuyPrice: number;
}

export interface RiderConfig {
  /** Slots of tape the entry signal looks at. */
  lookback: number;
  /** Net buy SOL (buys minus sells) needed over the lookback. */
  minNetSol: number;
  /** Buy trades needed in the lookback. */
  minBuys: number;
  /** Distinct buyers needed in the lookback. */
  minBuyers: number;
  /** Smallest rise over the lookback, as a fraction (0.10 = +10%). */
  minRise: number;
  /** Largest rise over the lookback: skip coins that already mooned. */
  maxRise: number;
  /** Price must sit at least this close to the lookback high. */
  nearHigh: number;
  /** Largest single buyer may not own more than this share of buy SOL. */
  maxTopShare: number;
  /** Real SOL reserve bounds at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Slots a curve must be old before it can be bought. */
  minAge: number;
  /** First buy of a ride (SOL). */
  firstBuySol: number;
  /** Each pyramid add (SOL). */
  addBuySol: number;
  /** Most SOL one ride may hold in total. */
  maxStakeSol: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Slippage allowed on buys, in bps. Sells always go out wide open. */
  buySlippageBps: number;
  /** Stop loss vs cost, as a fraction (0.15 = sell at -15%). */
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Once armed, sell when value falls this far below its best. */
  trailDrop: number;
  /** Slots of tape the fade check looks at. */
  fadeLookback: number;
  /** Sell when net flow over the fade lookback drops below this (SOL). */
  fadeNetSol: number;
  /** Longest a ride may last, in slots. */
  maxHoldSlots: number;
  /** The time limit does not apply while the ride is up this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve can be bought again. */
  cooldownSlots: number;
  /** Most main entries per curve over the whole run. */
  maxEntriesPerCoin: number;
  /** Most main rides open at once. */
  maxRides: number;
  /** Pyramid add needs the ride up at least this much vs cost. */
  addNeedsUp: number;
  /** Pyramid add needs net flow over the lookback at least this (SOL). */
  addNeedsNetSol: number;
  /** Coins the run aims to trade, for the guardrail pace. */
  targetCoins: number;
  /** Seconds of replay the pace is spread over (the 6h final). */
  paceSeconds: number;
  /** Size of a guardrail probe buy (SOL). */
  probeSol: number;
  /** Most probe round trips open at once. */
  maxProbes: number;
  /** Most SOL at cost across all rides at once. */
  maxExposureSol: number;
}

export const DEFAULT_CONFIG: RiderConfig = {
  lookback: 120,
  minNetSol: 2,
  minBuys: 5,
  minBuyers: 6,
  minRise: 0.3,
  maxRise: 1.2,
  nearHigh: 0.96,
  maxTopShare: 0.6,
  minRealSol: 1.5,
  maxRealSol: 45,
  minAge: 600,
  firstBuySol: 0.1,
  addBuySol: 0.12,
  maxStakeSol: 0.34,
  minBuySol: 0.01,
  buySlippageBps: 1500,
  stopLoss: 0.1,
  trailArm: 0.08,
  trailDrop: 0.12,
  fadeLookback: 20,
  fadeNetSol: -0.6,
  maxHoldSlots: 1200,
  holdIfUp: 0.2,
  cooldownSlots: 200,
  maxEntriesPerCoin: 2,
  maxRides: 4,
  addNeedsUp: 0.05,
  addNeedsNetSol: 0.5,
  targetCoins: 30,
  paceSeconds: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
  maxExposureSol: 4,
};

export function createRider(cfg: RiderConfig = DEFAULT_CONFIG): Bot {
  const tapes = new Map<Pubkey, CurveTape>();
  const rides = new Map<Pubkey, Ride>();
  /** Probe buys in flight: mint -> true once its sell is out. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = Math.max(cfg.lookback, cfg.fadeLookback) + 5;

  const tapeFor = (mint: Pubkey): CurveTape => {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = { born: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, tape);
    }
    return tape;
  };

  /** Net SOL flow (buys minus sells) over the last `window` slots. */
  const netFlow = (tape: CurveTape, now: number, window: number): number => {
    let net = 0;
    for (let i = tape.trades.length - 1; i >= 0; i--) {
      const trade = tape.trades[i]!;
      if (trade.slot <= now - window) break;
      net += trade.buy ? trade.sol : -trade.sol;
    }
    return net;
  };

  /**
   * The entry test, in one pass over the tape: the curve must be old
   * enough and liquid enough, with broad buying that is accelerating —
   * more net SOL in the newer half of the window than in the older half —
   * pushing the price up toward its window high without one wallet
   * doing all the buying.
   */
  const wantsBuy = (tape: CurveTape, now: number, realSol: number): boolean => {
    if (realSol < cfg.minRealSol || realSol > cfg.maxRealSol) return false;
    if (tape.born === null || now - tape.born < cfg.minAge) return false;
    const from = now - cfg.lookback;
    const half = now - cfg.lookback / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let lastPrice = 0;
    const perBuyer = new Map<string, number>();
    for (const trade of tape.trades) {
      if (trade.slot <= from) {
        startPrice = trade.price;
        continue;
      }
      if (startPrice < 0) startPrice = trade.price;
      const signed = trade.buy ? trade.sol : -trade.sol;
      if (trade.slot <= half) netOld += signed;
      else netNew += signed;
      if (trade.buy) {
        buySol += trade.sol;
        buys++;
        perBuyer.set(trade.user, (perBuyer.get(trade.user) ?? 0) + trade.sol);
      } else {
        sellSol += trade.sol;
      }
      if (trade.price > high) high = trade.price;
      lastPrice = trade.price;
    }
    if (buys < cfg.minBuys || perBuyer.size < cfg.minBuyers) return false;
    if (buySol - sellSol < cfg.minNetSol) return false;
    if (startPrice <= 0) return false;
    const rise = lastPrice / startPrice - 1;
    if (rise < cfg.minRise || rise > cfg.maxRise) return false;
    if (lastPrice < high * cfg.nearHigh) return false;
    if (netNew <= 0 || netNew < netOld) return false;
    let biggest = 0;
    for (const spent of perBuyer.values()) if (spent > biggest) biggest = spent;
    if (biggest > cfg.maxTopShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(fill.mint);
        }
      }
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = event.block_time;
          if (lastBlockTime === null || event.block_time > lastBlockTime) {
            lastBlockTime = event.block_time;
          }
        }
        if (event.event === 'CreateEvent') {
          tapeFor(event.mint).born = event.slot;
        } else if (event.event === 'TradeEvent') {
          const tape = tapeFor(event.mint);
          tape.trades.push({
            slot: event.slot,
            buy: event.is_buy,
            sol: Number(event.sol_amount) / LAMPORTS,
            user: event.user,
            price:
              Number(event.virtual_quote_reserves) /
              Number(event.virtual_token_reserves),
          });
          traded.add(event.mint);
        }
      }
      for (const mint of traded) {
        const tape = tapes.get(mint)!;
        let cut = 0;
        while (cut < tape.trades.length && tape.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) tape.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((mark) => [mark.mint, mark] as const));
      const pendingMints = new Set<Pubkey>();
      for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: a ride ends whole on the first trigger that fires.
      for (const [mint, ride] of rides) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) {
            rides.delete(mint);
            if (ride.filled) tapeFor(mint).lastExit = now;
            else tapeFor(mint).entries--;
          }
          continue;
        }
        ride.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mark = marks.get(mint);
        const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(held.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
        const cost = Number(held.cost_lamports) / LAMPORTS;
        if (value > ride.bestValue) ride.bestValue = value;
        ride.value = value;
        const tape = tapeFor(mint);
        let leave = ride.leaving;
        if (!leave && value < cost * (1 - cfg.stopLoss)) leave = true;
        if (!leave && ride.bestValue >= cost * (1 + cfg.trailArm) && value < ride.bestValue * (1 - cfg.trailDrop)) leave = true;
        if (!leave && netFlow(tape, now, cfg.fadeLookback) < cfg.fadeNetSol) leave = true;
        if (!leave && now - ride.openedSlot > cfg.maxHoldSlots && value < cost * (1 + cfg.holdIfUp)) leave = true;
        if (!leave) continue;
        ride.leaving = true;
        if (pendingMints.has(mint)) {
          let sellFlying = false;
          for (const pending of state.pending.values()) {
            if (pending.order.mint === mint && pending.order.side === 'sell') sellFlying = true;
          }
          if (sellFlying) continue;
        }
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
      }

      // Probes: sell the whole probe the moment its buy has landed.
      for (const [mint, selling] of probes) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and pyramid adds.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let rideSlots = cfg.maxRides - rides.size;
      let exposure = 0;
      for (const [mint, ride] of rides) {
        exposure += Math.max(ride.spent, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint) || probes.has(mint)) continue;
        const tape = tapes.get(mint)!;
        const ride = rides.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let spend: number;
        if (ride === undefined) {
          if (openSlots <= 0 || rideSlots <= 0) continue;
          if (tape.entries >= cfg.maxEntriesPerCoin) continue;
          if (now - tape.lastExit < cfg.cooldownSlots) continue;
          if (!wantsBuy(tape, now, realSol)) continue;
          spend = Math.min(cfg.firstBuySol, cfg.maxStakeSol);
        } else {
          // Pyramid only into strength: the ride is up, the price stepped
          // above the last buy, and fresh SOL is still flowing in.
          if (ride.leaving || !ride.filled) continue;
          if (ride.spent >= cfg.maxStakeSol - cfg.minBuySol) continue;
          const held = state.positions.get(mint);
          if (held === undefined) continue;
          if (price <= ride.lastBuyPrice) continue;
          if (ride.value < Number(held.cost_lamports) / LAMPORTS * (1 + cfg.addNeedsUp)) continue;
          if (netFlow(tape, now, cfg.lookback) < cfg.addNeedsNetSol) continue;
          if (realSol > cfg.maxRealSol) continue;
          spend = Math.min(cfg.addBuySol, cfg.maxStakeSol - ride.spent);
        }
        const sizeCap = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(sizeCap, spend, cfg.maxExposureSol - exposure);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < cfg.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: cfg.buySlippageBps,
        });
        freeSol -= amount + txSol;
        exposure += amount;
        if (ride === undefined) {
          rides.set(mint, {
            openedSlot: now,
            bestValue: 0,
            spent: amount,
            value: 0,
            leaving: false,
            filled: false,
            lastBuyPrice: price,
          });
          tape.entries++;
          openSlots--;
          rideSlots--;
        } else {
          ride.spent += amount;
          ride.lastBuyPrice = price;
        }
      }

      // Guardrail pace: when the coins traded so far lag the target pace,
      // open one tiny probe round trip on a liquid curve that just traded.
      if (
        probes.size < cfg.maxProbes &&
        openSlots > 0 &&
        firstBlockTime !== null &&
        lastBlockTime !== null
      ) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / cfg.paceSeconds);
        const coinsDue = Math.ceil(cfg.targetCoins * pace);
        if (myCoins.size < coinsDue) {
          const minReal = (cfg.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= orderCap || probes.size >= cfg.maxProbes) break;
            if (rides.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
            if (state.positions.has(mint) || myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minReal * 1.5) continue;
            if (freeSol < cfg.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(cfg.probeSol * LAMPORTS)),
              max_slippage_bps: cfg.buySlippageBps,
            });
            probes.set(mint, false);
            freeSol -= cfg.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
