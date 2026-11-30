// A machine module for the dashboard tests (loaded with --machine) that throws on its first timer, after a quiet boot:
// it never takes an action, so the replay check alone would see zero mismatches.
import type { Action, Event, Machine } from '../../src/core/events.ts';

export default (): Machine => ({
  update(e: Event): Action[] {
    if (e.k === 'timer') throw new Error('throw-machine: refused the timer');
    return [];
  },
});
