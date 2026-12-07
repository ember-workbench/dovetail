// A rank is a string that gives the order of records (a fractional index). A new rank between
// two ranks always exists, so a move never runs out of space (ADR 0032).

/** The digits of a rank, in the order of their character codes. */
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const VALID = /^[0-9A-Za-z]*[1-9A-Za-z]$/

function check(rank: string): void {
  if (!VALID.test(rank)) {
    throw new RangeError(`"${rank}" is not a rank: use 0-9, A-Z and a-z, with no 0 at the end.`)
  }
}

/** The midpoint of two fractions `0.a` and `0.b`. `b` null is 1. `a` < `b`. */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0
    while ((a[n] ?? '0') === b[n]) n++
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n))
  }
  const low = a ? DIGITS.indexOf(a[0]!) : 0
  const high = b !== null ? DIGITS.indexOf(b[0]!) : DIGITS.length
  if (high - low > 1) return DIGITS[Math.round((low + high) / 2)]!
  if (b !== null && b.length > 1) return b.slice(0, 1)
  return DIGITS[low]! + midpoint(a.slice(1), null)
}

/**
 * A rank between `before` and `after`. Without `before`, the rank is before `after`; without
 * `after`, it is after `before`; without both, it is the first rank. Throws a `RangeError` when a
 * rank is not valid, or when `before` is not less than `after`.
 */
export function rankBetween(before?: string | null, after?: string | null): string {
  if (before) check(before)
  if (after) check(after)
  if (before && after && before >= after) {
    throw new RangeError(`"${before}" is not before "${after}".`)
  }
  return midpoint(before ?? '', after || null)
}

/** Compares two ranks, for a sort. */
export function compareRanks(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
