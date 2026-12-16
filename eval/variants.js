// Ways of helping the model, compared against plain IronHarness ("baseline"). Each adds pi flags.
// A variant that lifts the pass rate without costing much more is worth building into IronHarness.
import { fileURLToPath } from 'node:url';

const hints = fileURLToPath(new URL('./hints.md', import.meta.url));

export const VARIANTS = {
  baseline: [],
  // Working habits spelled out: search before reading, check your work, stop at a block.
  hints: ['--append-system-prompt', hints],
  // More thinking per step (clamped to what the model supports).
  'think-high': ['--thinking', 'high'],
  'hints+think': ['--append-system-prompt', hints, '--thinking', 'high'],
};
