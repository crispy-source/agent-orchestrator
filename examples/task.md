Add `parseDuration(text)` to `src/duration.js`, the inverse of `formatDuration`.

- Accepts hours, minutes and seconds in that order, each at most once: `1h 30m`, `45s`, `2h5s`. Whitespace between parts is optional; surrounding whitespace is ignored; units are case-insensitive.
- Returns whole seconds as a number.
- Throws `TypeError` for non-string input and `RangeError` for anything else that is invalid: empty text, unknown units, repeated or out-of-order units, negative or fractional numbers, bare numbers, results above `Number.MAX_SAFE_INTEGER`.
- `parseDuration(formatDuration(n)) === n` for every non-negative safe integer.
- Add tests for all of the above. No new dependencies.
