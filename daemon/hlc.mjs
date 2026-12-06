// Hybrid logical clock for last-write-wins documents.
//
// Raw device clocks let a machine that is minutes (or years) ahead win every
// conflict. This clock only ever moves forward and, once it has seen another
// desktop's timestamp, never issues a smaller one, so an edit made after
// seeing a remote edit always orders after it. It cannot make two truly
// concurrent edits agree on a "right" answer, which is why store writes also
// carry the version they replaced (see engine.applyStore) and concurrent edits
// are recorded as conflicts instead of silently dropped.

export const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;

export class HybridClock {
  constructor({ now = () => Date.now(), last = 0 } = {}) {
    this.now = now;
    this.last = Number.isFinite(last) ? last : 0;
  }

  /** A timestamp for a local write: wall time, but strictly after everything seen so far. */
  tick() {
    this.last = Math.max(this.now(), this.last + 1);
    return this.last;
  }

  /**
   * Fold in a remote timestamp. Returns false (and ignores it) when it is more
   * than a day ahead of this desktop's wall clock: one skewed desktop must not
   * drag everyone's clock into the future.
   */
  observe(remote) {
    const ts = Number(remote);
    if (!Number.isFinite(ts) || ts <= 0) return false;
    if (ts > this.now() + MAX_FUTURE_MS) return false;
    if (ts > this.last) this.last = ts;
    return true;
  }
}

/**
 * Decide what to do with an incoming store value.
 *   existing  { value, updatedAt } | undefined
 *   incoming  { value, updatedAt, parent }   parent: updatedAt of the version it replaced (undefined from old clients)
 * Returns { accept, conflict } where `conflict` is true when both desktops
 * changed the value from the same earlier version (or from versions the other
 * never saw) and the values differ.
 */
export function judgeStoreWrite(existing, incoming) {
  if (!existing) return { accept: true, conflict: false };
  if (incoming.updatedAt === existing.updatedAt) return { accept: false, conflict: false };
  const same = JSON.stringify(existing.value) === JSON.stringify(incoming.value);
  const newer = incoming.updatedAt > existing.updatedAt;
  // Built directly on our version: an ordinary update.
  if (incoming.parent !== undefined && incoming.parent === existing.updatedAt) return { accept: newer, conflict: false };
  // An old client sends no parent; fall back to plain last-write-wins.
  if (incoming.parent === undefined) return { accept: newer, conflict: false };
  // Built on something else: concurrent unless the values already agree.
  return { accept: newer, conflict: !same };
}
