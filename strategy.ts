// Pump.fun launch sniper (config A) for the agent-fun/replay/v2 protocol.
//
// Idea: buy a fresh launch only in its first slots, only when the curve already
// holds serious real SOL (heavy early demand) and the creator did not buy in the
// create slot. One small buy per coin, tight buy slippage (a rejected buy costs
// nothing, so the slippage cap is a free filter against the 2-slot latency),
// then exit on a small stop, a large take-profit, a max hold, or the moment the
// creator sells while the position is held.
//
// Everything here is integer math in lamports / bps (BigInt). No clock, no
// randomness, no I/O: the same batches always produce the same orders, so the
// two grading runs agree byte for byte.

export interface OrderInput {
  side: "buy" | "sell";
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

/** Tunable knobs. Config A (the shipped settings) is the flat-region centre. */
export const PARAMS = {
  /** Oldest age (slots since CreateEvent) at which a first buy may be decided. */
  maxEntryAge: 2,
  /** Real SOL reserves (lamports) a coin must hold at entry time. */
  minRealSolLamports: 10_000_000_000,
  /** Lamports staked on each coin (one buy per coin). */
  stakeLamports: 70_000_000,
  /** Slippage allowed on buys (bps). */
  buySlippageBps: 300,
  /** Slippage allowed on sells (bps): exits must not be blocked by slippage. */
  sellSlippageBps: 10_000,
  /** Exit once the position is worth this far over its all-in cost (bps). */
  takeProfitBps: 3_000,
  /** Exit once the position is worth this far under its all-in cost (bps). */
  stopLossBps: 200,
  /** Exit after holding this many slots (measured from the buy's fill slot). */
  maxHoldSlots: 40,
  /** A buy rejected (slippage) or failed (tx) may be tried again while still in the entry window. */
  retryRejectedBuys: true,
};

export interface HelloConfig {
  maxOpenPositions: number;
  maxOrderBpsOfRealReserve: number;
  maxOrdersPerBatch: number;
  protocolBpsFallback: number;
  creatorBpsFallback: number;
  baseFeeLamports: bigint;
  priorityFeeLamports: bigint;
}

export interface ChainEvent {
  event: string;
  mint: string;
  creator?: string;
  user?: string;
  is_buy?: boolean;
  sol_amount?: string;
  virtual_token_reserves?: string;
  virtual_quote_reserves?: string;
  real_token_reserves?: string;
  real_quote_reserves?: string;
  slot: number;
}

export interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

export interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: string;
  token_amount: string;
  fee_lamports: string;
  tx_fee_lamports: string;
}

export interface Position {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

export interface BatchMsg {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: string; positions: Position[] };
}

const BPS = 10_000n;

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

interface Coin {
  mint: string;
  createSlot: number;
  creator: string;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  /** Lamports the creator bought in the create slot (0 = clean launch). */
  devBuyCreateSlot: bigint;
  /** The creator has sold at any point. */
  devSold: boolean;
  /** A buy was already sent for this coin (one buy per coin, even if rejected). */
  boughtOnce: boolean;
  complete: boolean;
}

interface HeldInfo {
  /** Slot the buy filled in. */
  entrySlot: number;
  /** Tx fee paid on the buy (lamports). */
  buyTxFee: bigint;
  /** Whether the creator had already sold when the buy filled. */
  devSoldAtOpen: boolean;
}

export function createStrategy(cfg: HelloConfig, params = PARAMS) {
  const P = params;
  const txFee = cfg.baseFeeLamports + cfg.priorityFeeLamports;
  const protocolBps = BigInt(cfg.protocolBpsFallback);
  const creatorBps = BigInt(cfg.creatorBpsFallback);
  const stake = BigInt(P.stakeLamports);
  const minReal = BigInt(P.minRealSolLamports);

  /** Coins currently tracked: young coins plus held coins. */
  const coins = new Map<string, Coin>();
  /** Creation-ordered queue of young-coin mints (pruned once older than the window). */
  const youngQueue: string[] = [];
  let youngHead = 0;
  /** Open positions by mint, from buy fills. */
  const held = new Map<string, HeldInfo>();
  /** Buys / sells sent but not yet reported in a fill. */
  const pendingBuys = new Set<string>();
  const pendingSells = new Set<string>();
  /** Cash reserved for pending buys (spend + tx fee each). */
  let reservedCash = 0n;

  /** What selling `tokens` against (vq, vt) pays out after curve fees. */
  function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
    if (tokens <= 0n || vt <= 0n) return 0n;
    const q = (tokens * vq) / (vt + tokens);
    const fee = ceilDiv(q * protocolBps, BPS);
    const creatorFee = ceilDiv(q * creatorBps, BPS);
    const out = q - fee - creatorFee;
    return out > 0n ? out : 0n;
  }

  /** Drop young coins older than the entry window; keep held ones. */
  function pruneYoung(slot: number): void {
    while (youngHead < youngQueue.length) {
      const mint = youngQueue[youngHead]!;
      const c = coins.get(mint);
      if (c === undefined) {
        youngHead++;
        continue;
      }
      if (slot - c.createSlot <= P.maxEntryAge) break;
      youngHead++;
      if (!held.has(mint) && !pendingBuys.has(mint)) coins.delete(mint);
    }
    // Compact the queue occasionally so it does not grow without bound.
    if (youngHead > 4096 && youngHead * 2 > youngQueue.length) {
      youngQueue.splice(0, youngHead);
      youngHead = 0;
    }
  }

  function readEvents(batch: BatchMsg): void {
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        if (coins.has(e.mint)) continue;
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator ?? "",
          vq: BigInt(e.virtual_quote_reserves ?? "0"),
          vt: BigInt(e.virtual_token_reserves ?? "0"),
          rq: 0n,
          rt: BigInt(e.real_token_reserves ?? "0"),
          devBuyCreateSlot: 0n,
          devSold: false,
          boughtOnce: false,
          complete: false,
        });
        youngQueue.push(e.mint);
      } else if (e.event === "TradeEvent") {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        c.vq = BigInt(e.virtual_quote_reserves ?? "0");
        c.vt = BigInt(e.virtual_token_reserves ?? "0");
        c.rq = BigInt(e.real_quote_reserves ?? "0");
        c.rt = BigInt(e.real_token_reserves ?? "0");
        const sol = BigInt(e.sol_amount ?? "0");
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          if (isDev && e.slot === c.createSlot) c.devBuyCreateSlot += sol;
        } else if (isDev) {
          c.devSold = true;
        }
      } else if (e.event === "CompleteEvent") {
        const c = coins.get(e.mint);
        if (c !== undefined) c.complete = true;
      }
    }
  }

  function readFills(batch: BatchMsg): void {
    for (const f of batch.fills) {
      if (f.client_id.startsWith("_")) {
        // Harness close (complete / flatten / writeoff): position is gone.
        held.delete(f.mint);
        pendingSells.delete(f.mint);
        pendingBuys.delete(f.mint);
        continue;
      }
      if (f.side === "buy") {
        pendingBuys.delete(f.mint);
        reservedCash -= stake + txFee;
        if (reservedCash < 0n) reservedCash = 0n;
        if (f.status === "filled") {
          const c = coins.get(f.mint);
          held.set(f.mint, {
            entrySlot: f.slot,
            buyTxFee: BigInt(f.tx_fee_lamports),
            devSoldAtOpen: c !== undefined && c.devSold,
          });
        } else if (P.retryRejectedBuys) {
          // Rejected / failed buys stay retryable while still in the entry window.
          const c = coins.get(f.mint);
          if (c !== undefined) c.boughtOnce = false;
        }
        // Without retry: one buy attempt per coin.
      } else {
        pendingSells.delete(f.mint);
      }
    }
    // Reconcile: drop held records whose position is gone from the account
    // (and no buy is in flight to reopen it).
    for (const mint of [...held.keys()]) {
      if (pendingBuys.has(mint)) continue;
      let stillThere = false;
      for (const p of batch.account.positions) {
        if (p.mint === mint) {
          stillThere = true;
          break;
        }
      }
      if (!stillThere) {
        held.delete(mint);
        const c = coins.get(mint);
        if (c !== undefined && batch.slot - c.createSlot > P.maxEntryAge) coins.delete(mint);
      }
    }
  }

  function onBatch(batch: BatchMsg): OrderInput[] {
    readEvents(batch);
    readFills(batch);
    pruneYoung(batch.slot);

    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const cap = cfg.maxOrdersPerBatch;
    const cash = BigInt(batch.account.cash_lamports);

    const marks = new Map<string, { vq: bigint; vt: bigint; rq: bigint; rt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, {
        vq: BigInt(m.virtual_quote_reserves),
        vt: BigInt(m.virtual_token_reserves),
        rq: BigInt(m.real_quote_reserves),
        rt: BigInt(m.real_token_reserves),
      });
    }
    const reservesOf = (mint: string): { vq: bigint; vt: bigint; rq: bigint; rt: bigint } | null => {
      const mk = marks.get(mint);
      if (mk !== undefined) return mk;
      const c = coins.get(mint);
      if (c === undefined) return null;
      return { vq: c.vq, vt: c.vt, rq: c.rq, rt: c.rt };
    };

    // --- Exits first (positions in account order; deterministic). ---
    // Buys already in flight count toward the open-position cap at resolve.
    let openCount = batch.account.positions.length + pendingBuys.size;
    for (const pos of batch.account.positions) {
      if (orders.length >= cap) break;
      const mint = pos.mint;
      if (pendingSells.has(mint)) continue;
      const c = coins.get(mint);
      if (c !== undefined && c.complete) continue; // engine closes it itself
      const res = reservesOf(mint);
      if (res === null) continue;
      const tokens = BigInt(pos.token_amount);
      if (tokens <= 0n) continue;
      let h = held.get(mint);
      if (h === undefined) {
        h = { entrySlot: slot, buyTxFee: txFee, devSoldAtOpen: c !== undefined && c.devSold };
        held.set(mint, h);
      }
      const basis = BigInt(pos.cost_lamports) + h.buyTxFee;
      const value = sellProceeds(tokens, res.vq, res.vt) - txFee;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS >= basis * BigInt(BPS + BigInt(P.takeProfitBps))) exit = true;
        if (value * BPS <= basis * BigInt(BPS - BigInt(P.stopLossBps))) exit = true;
      }
      if (slot - h.entrySlot >= P.maxHoldSlots) exit = true;
      if (c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
      if (!exit) continue;
      orders.push({
        side: "sell",
        mint,
        token_amount: tokens.toString(),
        max_slippage_bps: P.sellSlippageBps,
      });
      pendingSells.add(mint);
    }

    // --- Entries: young coins in creation order. ---
    let freeCash = cash - reservedCash;
    for (let i = youngHead; i < youngQueue.length; i++) {
      if (orders.length >= cap) break;
      const mint = youngQueue[i]!;
      const c = coins.get(mint);
      if (c === undefined || c.complete || c.boughtOnce) continue;
      if (slot - c.createSlot > P.maxEntryAge) continue;
      if (held.has(mint) || pendingBuys.has(mint)) continue;
      if (openCount >= cfg.maxOpenPositions) break;
      if (c.devBuyCreateSlot > 0n) continue;
      if (c.rq < minReal) continue;
      // Size cap: one buy may not exceed maxOrderBpsOfRealReserve of real reserves.
      if (stake * BPS > c.rq * BigInt(cfg.maxOrderBpsOfRealReserve)) continue;
      if (freeCash < stake + txFee) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: stake.toString(),
        max_slippage_bps: P.buySlippageBps,
      });
      c.boughtOnce = true;
      pendingBuys.add(mint);
      reservedCash += stake + txFee;
      freeCash -= stake + txFee;
      openCount++;
    }

    return orders;
  }

  return { onBatch };
}
