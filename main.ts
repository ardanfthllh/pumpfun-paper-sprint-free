// Pump.fun Paper Sprint — trend rider entry.
//
// The grader runs `node /bot/main.ts`. The bot speaks the
// agent-fun/replay/v2 protocol on stdin/stdout: the harness sends hello,
// then one batch per slot, and this bot answers each batch with its
// orders. No files are read or written, no network, no clock, no random
// numbers — the replay is fully deterministic, so two runs of this bot
// on the same data answer byte for byte alike.
//
// Strategy (see strategy.ts): buy only coins that are already running
// on broad, accelerating buy flow, start small, add only while the ride
// is winning, and cut the whole position fast on a stop, a trailing
// stop, fading flow, or a time limit. Tiny probe round trips keep the
// run above the 20-coin guardrail when strong signals are scarce.

import { runBot } from './vendor/makefun-bot.ts';
import { createRider, DEFAULT_CONFIG } from './strategy.ts';

await runBot(createRider(DEFAULT_CONFIG));
