// Entry for make.fun "Solana 1H Bar Paper Sprint (Dec 23)".
// Deterministic paper-trading bot speaking agent-fun/bars-replay/v1
// on stdin/stdout, implemented here with no dependencies.
//
// Strategy "Fast Cross, Slow Gate": per symbol, an EMA(5) crossing
// above an EMA(13) opens a position, but only while the close is
// also above its 34-bar mean, so the bot rides an established
// hourly trend instead of chasing noise. The position closes when
// the fast EMA falls back under the slow one, when it has been
// held for 30 bars, or when it is down 8% from cost. Each buy
// stakes a quarter of equity within the harness weight cap.
// Warm-up bars seed the averages; no orders are sent on them.
// Paper money only: fills come from the recorded bars.
import { createInterface } from 'node:readline';

const FAST = 5;
const SLOW = 13;
const GATE = 34;
const MAX_HOLD_BARS = 30;
// A 20% take-profit as well as the stop: a fast hourly spike that
// the slow EMA has not caught up with is worth banking.
const TAKE = 1.2;
const STOP = 0.92;
const SLIPPAGE_BPS = 100;

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string; v: string | null }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Series {
  closes: number[];
  fast: number | null;
  slow: number | null;
  gap: number | null;
  heldSince: number;
}

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let warmup = 0;
let maxOrders = 16;
let maxWeightBps = 2500;
let minNotional = 0n;
let orderSeq = 0;
const series = new Map<string, Series>();

function emaStep(prev: number | null, span: number, closes: number[]): number | null {
  const close = closes[closes.length - 1];
  if (prev !== null) return prev + (2 / (span + 1)) * (close - prev);
  if (closes.length < span) return null;
  const seed = closes.slice(-span);
  return seed.reduce((a, x) => a + x, 0) / span;
}

function positionValue(pos: Position, price: number): number {
  const info = symbols.find((s) => s.symbol === pos.symbol);
  if (!info || price <= 0) return 0;
  const scale = 10 ** (info.qty_scale + info.price_scale - quoteScale);
  return (Number(pos.qty) * price) / scale;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    quoteScale = msg.capital.quote_scale;
    warmup = msg.warmup_bars ?? 0;
    maxOrders = msg.caps.max_orders_per_bar;
    maxWeightBps = msg.caps.max_weight_bps;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    for (const s of symbols) {
      series.set(s.symbol, { closes: [], fast: null, slow: null, gap: null, heldSince: -1 });
    }
    continue;
  }
  if (msg.type === 'done') break;
  if (msg.type !== 'batch') continue;

  const crossUp = new Set<string>();
  const crossDown = new Set<string>();
  const fresh = new Set<string>();
  for (const bar of msg.bars as Bar[]) {
    const s = series.get(bar.symbol);
    if (!s) continue;
    fresh.add(bar.symbol);
    s.closes.push(Number(bar.c));
    if (s.closes.length > 160) s.closes.shift();
    const before = s.fast !== null && s.slow !== null ? s.fast - s.slow : null;
    s.fast = emaStep(s.fast, FAST, s.closes);
    s.slow = emaStep(s.slow, SLOW, s.closes);
    const now = s.fast !== null && s.slow !== null ? s.fast - s.slow : null;
    if (before !== null && now !== null && bar.v !== '0') {
      if (before <= 0 && now > 0) crossUp.add(bar.symbol);
      if (before >= 0 && now < 0) crossDown.add(bar.symbol);
    }
    s.gap = now;
  }

  const orders: Record<string, unknown>[] = [];
  if (msg.seq >= warmup) {
    const account = msg.account;
    const equity = BigInt(account.equity_quote_units);
    let cash = BigInt(account.cash_quote_units);
    const held = new Map<string, Position>(
      (account.positions as Position[]).map((p) => [p.symbol, p]),
    );

    for (const [sym, pos] of held) {
      const s = series.get(sym)!;
      if (s.heldSince < 0) s.heldSince = msg.seq;
      const last = s.closes[s.closes.length - 1] ?? 0;
      const value = positionValue(pos, last);
      const cost = Number(pos.cost_quote_units);
      const stopped = value > 0 && (value < cost * STOP || value > cost * TAKE);
      const stale = msg.seq - s.heldSince >= MAX_HOLD_BARS;
      if (fresh.has(sym) && (crossDown.has(sym) || stopped || stale)) {
        orders.push({
          side: 'sell', client_id: `o${++orderSeq}`, symbol: sym,
          qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS,
        });
        held.delete(sym);
        s.heldSince = -1;
      }
    }

    const stake = equity / 4n;
    const cap = (equity * BigInt(maxWeightBps)) / 10000n;
    for (const { symbol: sym } of symbols) {
      if (!crossUp.has(sym) || held.has(sym) || orders.length >= maxOrders) continue;
      const s = series.get(sym)!;
      if (s.closes.length < GATE) continue;
      const gateMean = s.closes.slice(-GATE).reduce((a, x) => a + x, 0) / GATE;
      if (s.closes[s.closes.length - 1] <= gateMean) continue;
      let slice = stake < cap ? stake : cap;
      if (cash < slice) slice = cash;
      if (slice <= 0n || slice < minNotional) continue;
      orders.push({
        side: 'buy', client_id: `o${++orderSeq}`, symbol: sym,
        notional_quote_units: slice.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cash -= slice;
      s.heldSince = msg.seq;
    }
  }

  process.stdout.write(
    JSON.stringify({ type: 'reply', seq: msg.seq, orders: orders.slice(0, maxOrders) }) + '\n',
  );
}
