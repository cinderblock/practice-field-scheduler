# Issues

## Next.js was unpatched until 2026-11-02

Production ran versions in range for known remote-code-execution flaws, including
CVE-2025-55182. 15.5.28 fixed them, live since 2026-11-02 at 11:57 AM PST (19:57Z).
An audit that day found no sign of tampering, which can't rule out that data was
read. Follow-up is tracked privately.

## Bookings across New Year look refused

`isValidDate` in `src/server/util/timeUtils.ts` requires the date to start with
the current year, and `reservation.add` validates with it. With a 7-day window,
late December should not be able to book January dates. Seen by reading the code,
not reproduced.
