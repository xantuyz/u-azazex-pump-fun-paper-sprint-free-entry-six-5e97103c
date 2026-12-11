// Entrypoint for the pump.fun paper sprint (agent-fun/replay/v2).
//
// Protocol client, written from protocol.schema.json: the harness speaks
// newline-delimited JSON on stdin (hello, then one batch per slot, then done)
// and expects exactly one reply per batch on stdout, echoing its seq.
// No clock, no randomness, no I/O besides stdin/stdout: the same input always
// produces the same replies.

import { createStrategy } from "./strategy.ts";
import type { BatchMsg, HelloConfig, OrderInput } from "./strategy.ts";

type Strategy = ReturnType<typeof createStrategy>;

let strategy: Strategy | null = null;

function helloConfig(msg: Record<string, unknown>): HelloConfig {
  const caps = msg.caps as Record<string, unknown>;
  const fees = msg.fees as Record<string, unknown>;
  return {
    maxOpenPositions: caps.max_open_positions as number,
    maxOrderBpsOfRealReserve: caps.max_order_bps_of_real_reserve as number,
    maxOrdersPerBatch: caps.max_orders_per_batch as number,
    protocolBpsFallback: fees.protocol_bps_fallback as number,
    creatorBpsFallback: fees.creator_bps_fallback as number,
    baseFeeLamports: BigInt(fees.base_fee_lamports as string),
    priorityFeeLamports: BigInt(fees.priority_fee_lamports as string),
  };
}

function handleBatch(batch: BatchMsg): void {
  let orders: OrderInput[] = [];
  if (strategy !== null) {
    try {
      orders = strategy.onBatch(batch);
    } catch (err) {
      process.stderr.write(`strategy error on seq ${batch.seq}: ${String(err)}\n`);
      orders = [];
    }
  }
  const replyOrders = orders.map((o, i) => {
    const base = {
      side: o.side,
      client_id: `o${batch.seq}-${i}`,
      mint: o.mint,
      max_slippage_bps: o.max_slippage_bps,
    };
    // Fixed key order keeps the reply bytes deterministic.
    if (o.side === "buy") {
      return { side: base.side, client_id: base.client_id, mint: base.mint, quote_lamports: o.quote_lamports, max_slippage_bps: base.max_slippage_bps };
    }
    return { side: base.side, client_id: base.client_id, mint: base.mint, token_amount: o.token_amount, max_slippage_bps: base.max_slippage_bps };
  });
  const reply = { type: "reply", seq: batch.seq, orders: replyOrders };
  process.stdout.write(JSON.stringify(reply) + "\n");
}

async function main(): Promise<void> {
  process.stdin.setEncoding("utf8");
  let buf = "";
  for await (const chunk of process.stdin) {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\n");
      if (line.trim() === "") continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        process.stderr.write("ignoring unparsable harness line\n");
        continue;
      }
      if (msg.type === "hello") {
        strategy = createStrategy(helloConfig(msg));
      } else if (msg.type === "batch") {
        handleBatch(msg as unknown as BatchMsg);
      } else if (msg.type === "done") {
        process.exit(0);
      }
    }
  }
  process.exit(0);
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${String(err)}\n`);
  process.exit(1);
});
