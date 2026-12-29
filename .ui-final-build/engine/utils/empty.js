/**
 * Clear an array in place. Optimized V8 pop paths can retain its storage, while generic paths can
 * still trim it. This is not a capacity guarantee: zero-allocation buffers should retain their rows
 * and track an active count instead of changing array length.
 *
 * Import as `yage/utils/empty`.
 */
/** Empties `a` in place. */
export const empty = (a) => {
    while (a.length)
        a.pop();
    return a;
};
/** Cuts `a` to its first `n` entries in place. */
export const truncate = (a, n) => {
    while (a.length > n)
        a.pop();
    return a;
};
//# sourceMappingURL=empty.js.map