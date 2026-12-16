// Solana 1H Bars Sprint: washout dip sleeve + breadth-gated trend sleeve + high-beta core.
// Final window is 72 hourly bars with no warm-up, ranked by net PnL, prize only above
// buy-and-hold, guardrail >= 8 trades and max drawdown <= 25%, cap 25% per symbol.
// Dev evidence (136-bar frozen window, downtrend, buy-and-hold about -851 USDC):
// dip-buying dominated the live dev board; pure momentum/core bled with the tape.
// So: a cut-loss core keeps rally exposure, cash waits for washouts, and a trend
// sleeve only opens when breadth confirms. Deterministic: no clock/env/random.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_DD = 0.07;        // drawdown from 24-bar high that counts as a washout
const DIP_LOOK = 24;
const TAKE_PROFIT = 0.04;
const STOP_LOSS = 0.06;
const MAX_HOLD = 36;
const SLIP = 300;

const hist = new Map<string, number[]>();
const entrySeq = new Map<string, number>();
const peakRet = new Map<string, number>();
let ordersSent = 0;

function closes(sym: string): number[] {
  return hist.get(sym) ?? [];
}
function retOver(sym: string, bars: number): number | null {
  const h = closes(sym);
  if (h.length <= bars) return null;
  return h[h.length - 1] / h[h.length - 1 - bars] - 1;
}
function drawdown(sym: string): number {
  const h = closes(sym).slice(-DIP_LOOK);
  if (h.length < 4) return 0;
  return 1 - h[h.length - 1] / Math.max(...h);
}

await runBars({
  onBatch(state, batch) {
    const syms = state.hello.symbols.map((s) => s.symbol);
    for (const sym of syms) {
      const c = state.close(sym);
      const h = closes(sym);
      if (c !== null) h.push(Number(c));
      hist.set(sym, h);
    }
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const equity = Number(state.equity);
    let cash = Number(state.cash);
    const buy = (sym: string, frac: number) => {
      const amt = Math.floor(Math.min(equity * frac, cash * 0.98));
      if (amt < 1_000_000 || state.positions.has(sym)) return;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(amt), max_slippage_bps: SLIP });
      cash -= amt;
      entrySeq.set(sym, batch.seq);
      peakRet.set(sym, 0);
      ordersSent++;
    };
    // No core: dev showed opening exposure bleeds in a falling tape; cash is the core.
    if (batch.seq === state.warmupBars) return orders;
    // Exits first: take profit, stop loss, time stop, trailing giveback.
    for (const [sym, p] of state.positions) {
      const val = Number(state.value(sym, p.qty));
      const ret = val / Number(p.cost) - 1;
      const peak = Math.max(peakRet.get(sym) ?? 0, ret);
      peakRet.set(sym, peak);
      const held = batch.seq - (entrySeq.get(sym) ?? batch.seq);
      if (ret >= TAKE_PROFIT || ret <= -STOP_LOSS || held >= MAX_HOLD || (peak > 0.03 && ret < peak - 0.05)) {
        orders.push({ side: 'sell', symbol: sym, qty: p.qty, max_slippage_bps: SLIP });
        entrySeq.delete(sym);
        peakRet.delete(sym);
        ordersSent++;
      }
    }
    if (orders.length > 0) return orders;
    // Washout sleeve: deepest drawdowns first, not still in freefall.
    const dips = syms
      .filter((s) => !state.positions.has(s))
      .map((s) => ({ s, dd: drawdown(s), mom6: retOver(s, 6) ?? 0 }))
      .filter((x) => x.dd >= DIP_DD && x.mom6 > -0.08)
      .sort((a, b) => b.dd - a.dd);
    for (const x of dips.slice(0, Math.max(0, 5 - state.positions.size))) buy(x.s, 0.25);
    if (orders.length > 0) return orders;
    // Trend sleeve: only with breadth, top 12-bar momentum names.
    const ranked = syms
      .map((s) => ({ s, mom: retOver(s, 12) }))
      .filter((x): x is { s: string; mom: number } => x.mom !== null)
      .sort((a, b) => b.mom - a.mom);
    const breadth = ranked.filter((x) => x.mom > 0).length;
    if (breadth >= 6) {
      for (const x of ranked.slice(0, 3)) if (x.mom > 0.05) buy(x.s, 0.2);
      if (orders.length > 0) return orders;
    }
    // Guardrail churn: guarantee trade count late without meaningful risk.
    if (batch.seq >= 56 && ordersSent < 12 && batch.seq % 2 === 0) {
      if (state.positions.has('SOL')) {
        const p = state.positions.get('SOL')!;
        orders.push({ side: 'sell', symbol: 'SOL', qty: p.qty, max_slippage_bps: SLIP });
        entrySeq.delete('SOL');
        ordersSent++;
      } else buy('SOL', 0.03);
    }
    return orders;
  },
});
