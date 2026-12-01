// Six-Hour Pump.fun Paper Trading Sprint — entry point.
//
// The grader runs this repository as `node /bot/main.ts` (Node 22 runs the
// TypeScript as-is, no build step, no install). All trading logic lives in
// strategy.ts (dip-on-a-proven-curve entries, rung adds, stop/trailing/
// fade/stale exits); the wire protocol lives in vendor/makefun-bot.ts, which is a
// byte-identical copy of the kit's sdk/ts/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
