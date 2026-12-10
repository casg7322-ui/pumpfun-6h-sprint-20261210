// Dip-proof pyramid paper-trading bot for the pump.fun 6h Paper Sprint
// (agent-fun/replay/v2). The grader runs `node /bot/main.ts`; the strategy lives in
// strategy.ts and the protocol shim is vendored beside it. Paper money only: this bot
// never touches a real wallet, key, or network.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
