// pump-fun-paper-trading: an early-flow sniper with staged exits for the
// make.fun Six-Hour Pump.fun Paper Trading Sprint (agent-fun/replay/v2).
// Run by the grader as `node /bot/main.ts`; the strategy lives in
// strategy.ts and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored
// byte for byte in vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
