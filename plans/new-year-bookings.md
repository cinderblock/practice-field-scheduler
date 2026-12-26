# Bookings across New Year

**Goal:** teams can book January dates from late December, and those bookings survive the change of year.

## Findings

- Reproduced with the clock at 28 December: `reservation.add` refuses `2027-01-04` with `Invalid date`. With a 7-day window, January dates are affected from 25 December.
- `isValidDate` required the current year (since `99739e3`, 2025-06-14, no reason recorded). It matches the storage: data lives in `DATA_DIR/<year>/` and only the current year is loaded. Removing the check alone would accept January bookings into the old year's file, and they would disappear at the New Year restart.
- The year came from the server's clock. In a UTC container it changes at 4:00 PM Pacific on 31 December, so that evening's bookings would disappear and new ones would be refused.

## Decisions in the prepared fix

- Reservations are accepted for this year and next, loaded from both years' files, and written to the file for their own year. `restrictTimeframe` still sets the 7-day window; the year limit is what bounds admins, who are exempt from it.
- Blackouts, holidays, and field issue reports still take the current year only.
- The year is the field's (`TIME_ZONE`) for validation, storage, the New Year restart, and the logs page.
- Going back to the previous image is safe: it ignores next year's file until New Year, then loads it.

## Steps

- [x] Failing tests, then the fix (`test/unit/newYear.test.ts`)
- [x] Unit tests, typecheck, lint, production build, and e2e
- [x] Pushed to master as `f453dc1`; CI passed and the image is built
- [x] Live since 2026-12-26 at 12:03 AM PST (08:03Z)

## Not in this fix (see ISSUES.md)

- Blackouts and holidays for January can't be added in December.
- Weekly limits start over partway through New Year's week.
