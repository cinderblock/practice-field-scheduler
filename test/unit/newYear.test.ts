/**
 * Booking across New Year, through the real input schema and backend.
 *
 * Data is filed by year, and a restart at New Year moves the server on to the new year's files. So a
 * January booking made in December has to be accepted *and* still be there after that restart.
 *
 * The host's zone is pinned to UTC, as in the production container, so the server's calendar year
 * and the field's disagree on New Year's Eve.
 *
 * `Date` is faked only after `@date-fns/tz` has loaded; see reservationWindow.test.ts. `setInterval` is
 * faked so that a backend left over from an earlier boot can't see the new year and exit the process. A
 * restart is played by dropping the backend's module and globals and importing it again.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "next-auth";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Reservation } from "~/types";

/** 1:00 PM on 28 December 2026 at the field. */
const LateDecember = new Date("2026-12-28T21:00:00Z");
/** 5:00 PM on 31 December 2026 at the field; already 2027 in UTC. */
const NewYearsEve = new Date("2027-01-01T01:00:00Z");
/** 8:00 AM on 1 January 2027 at the field. */
const NewYearsDay = new Date("2027-01-01T16:00:00Z");

const originalZone = process.env.TZ;
let dataDir: string;
let globalsBefore: Set<string>;

/** Start the server at `now` over whatever is on disk. */
async function boot(now: Date) {
	vi.useRealTimers();
	vi.resetModules();
	for (const key of Object.keys(globalThis)) {
		if (key.startsWith("__") && !globalsBefore.has(key)) Reflect.deleteProperty(globalThis, key);
	}
	await import("@date-fns/tz");
	vi.useFakeTimers({ toFake: ["Date", "setInterval"] });
	vi.setSystemTime(now);

	const { Context } = await import("~/server/backend");
	const { reservationSchema } = await import("~/server/api/schemas/reservation");

	const as = (id: string) => {
		const session = { user: { id, name: id, email: `${id}@example.test`, image: "" }, expires: "2028-01-01T00:00:00Z" };
		return new Context(session as unknown as Session, "vitest", "127.0.0.1");
	};
	return {
		as,
		/** What the `reservation.add` route does: check the input, then book it. */
		book: async (date: string, id = "member") =>
			as(id).addReservation(
				reservationSchema.parse({ date, slot: "10:00am", team: "1234", notes: "", priority: false }),
			),
		datesOn: async (date: string) => (await as("member").listReservations(date)).map(r => r.date),
	};
}

const fileFor = (year: number) => join(dataDir, String(year), "reservations.json");
const storedDates = (year: number) =>
	(JSON.parse(readFileSync(fileFor(year), "utf-8")) as Reservation[]).map(r => r.date);

beforeAll(() => {
	globalsBefore = new Set(Object.keys(globalThis));
	process.env.TZ = "UTC";
	process.env.TIME_ZONE = "America/Los_Angeles";
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({ ok: false, error: "invalid_auth" })),
	);
});

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "pfs-new-year-"));
	process.env.DATA_DIR = dataDir;
	const user = (id: string, teams: "admin" | number[]) => ({
		id: `${id}-uid`,
		name: id,
		email: `${id}@example.test`,
		teams,
		created: LateDecember,
		updated: LateDecember,
		image: "",
	});
	writeFileSync(join(dataDir, "users.json"), JSON.stringify([user("admin", "admin"), user("member", [1234])]));
});

afterEach(() => {
	vi.useRealTimers();
	rmSync(dataDir, { recursive: true, force: true });
});

afterAll(() => {
	vi.unstubAllGlobals();
	if (originalZone === undefined) delete process.env.TZ;
	else process.env.TZ = originalZone;
});

// Every test boots the backend afresh, and the first pays for a cold import.
describe("booking across New Year", { timeout: 30_000 }, () => {
	it("accepts a January date in late December, up to the end of the window", async () => {
		const { book } = await boot(LateDecember);
		expect((await book("2027-01-04")).date).toBe("2027-01-04");
		await expect(book("2027-01-05")).rejects.toThrow(/more than 7 days in advance/);
	});

	it("still has the January booking after the restart at New Year", async () => {
		const december = await boot(LateDecember);
		await december.book("2026-12-30");
		await december.book("2027-01-02");

		const january = await boot(NewYearsDay);
		expect(await january.datesOn("2027-01-02")).toEqual(["2027-01-02"]);
	});

	it("files each booking under its own year, and keeps both through a restart in December", async () => {
		const first = await boot(LateDecember);
		await first.book("2026-12-30");
		await first.book("2027-01-02");

		const second = await boot(LateDecember);
		await second.book("2027-01-03");

		expect(storedDates(2026)).toEqual(["2026-12-30"]);
		expect(storedDates(2027)).toEqual(["2027-01-02", "2027-01-03"]);
	});

	it("keeps a cancelled January booking cancelled", async () => {
		const december = await boot(LateDecember);
		const { id } = await december.book("2027-01-02");
		await december.as("member").removeReservation({ id });

		const january = await boot(NewYearsDay);
		expect(await january.datesOn("2027-01-02")).toEqual([]);
	});

	it("leaves next year's file alone until there is something to put in it", async () => {
		const { book } = await boot(LateDecember);
		await book("2026-12-30");
		expect(existsSync(fileFor(2027))).toBe(false);
	});

	it("stays on the field's year on New Year's Eve, when UTC has moved on", async () => {
		const { book } = await boot(NewYearsEve);
		expect((await book("2026-12-31")).date).toBe("2026-12-31");
		expect((await book("2027-01-01")).date).toBe("2027-01-01");
		expect(storedDates(2026)).toEqual(["2026-12-31"]);
	});

	it("refuses years whose files aren't loaded, even for an admin", async () => {
		const { book } = await boot(LateDecember);
		await expect(book("2025-12-31", "admin")).rejects.toThrow(/Invalid date/);
		await expect(book("2028-01-01", "admin")).rejects.toThrow(/Invalid date/);
	});
});
