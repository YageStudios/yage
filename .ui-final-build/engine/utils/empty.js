/**
 * Emptying a reused array without giving up its storage. `a.length = 0` (or cutting it below half
 * its capacity) hands V8's backing store back, so the pushes that refill it next frame allocate a
 * new one, growing it again step by step: garbage every frame from an array kept to avoid garbage.
 * Popping never shrinks the store, so the refill writes into the room already there.
 *
 * Import as `yage/utils/empty`.
 */
/** Empties `a`, keeping its storage. */
export const empty = (a) => {
    while (a.length)
        a.pop();
    return a;
};
/** Cuts `a` to its first `n` entries, keeping its storage. */
export const truncate = (a, n) => {
    while (a.length > n)
        a.pop();
    return a;
};
//# sourceMappingURL=empty.js.map