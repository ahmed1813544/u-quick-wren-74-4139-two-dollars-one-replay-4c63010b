// Hump Rider: a paper bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK shim
// is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte as vendor/makefun-bot.ts.
//
// The bot buys near the base of a coin's price hump (1.03-1.40x its create price, while buy
// flow is still positive), pyramids small adds only while the price keeps stepping up, and
// sells into the rise on a take-profit ladder, a trailing stop, a decay exit, a hard stop,
// a creator sale, or a time limit. See strategy.ts for the thesis and the parameters.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
