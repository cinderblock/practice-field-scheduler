# Issues

## Next.js was unpatched until 2026-11-02

Production ran versions in range for known remote-code-execution flaws, including
CVE-2025-55182. 15.5.28 fixed them, live since 2026-11-02 at 11:57 AM PST (19:57Z).
An audit that day found no sign of tampering, which can't rule out that data was
read. Follow-up is tracked privately.

## Admins can't close January days until January

Blackouts and holidays only accept dates in the current year. In late December, an admin who adds one for
January gets "Invalid date", though teams can already book those days. Until New Year the only way to keep a
January day clear is to cancel its bookings.

## Weekly limits start over partway through New Year's week

On 1 January the server stops loading the old year's reservations. Bookings from the last days of December
then don't count toward the limits for the week they share with January, so a team can go over them.
