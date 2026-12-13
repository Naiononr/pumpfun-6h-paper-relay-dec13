// Entrypoint for the pump.fun 6h free paper replay bot.
// The grader runs `node main.ts`; the wire protocol (hello, batch, orders,
// slot) is handled by the vendored kit shim, the decisions by strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
