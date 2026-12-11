// Dip-bounce paper trader for the pump.fun replay: buy a confirmed dip, exit on
// take-profit, stop, trailing stop, or a hard hold limit. Run by the grader as
// `node /bot/main.ts`; the SDK shim is vendored byte for byte in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createDipBounceBot, DEFAULT_PARAMS } from './strategy.ts';

const onBatch = createDipBounceBot(DEFAULT_PARAMS);

await runBot({ onBatch });
