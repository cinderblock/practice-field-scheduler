/**
 * Accounts don't expire by age, through the real backend.
 *
 * Loading users.json used to disable every account created more than 1.5 years earlier and drop
 * disabled ones after 2, however recently they had been used. That locked out the site's first
 * admins and members, who got an error page in place of the calendar.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "next-auth";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Context as BackendContext } from "~/server/backend";

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

let dataDir: string;
let Context: typeof BackendContext;

const user = (id: string, teams: "admin" | number[], yearsOld: number, disabled?: boolean) => ({
	id: `${id}-uid`,
	name: id,
	email: `${id}@example.test`,
	teams,
	created: new Date(Date.now() - yearsOld * YEAR_MS),
	updated: new Date(),
	image: "",
	...(disabled ? { disabled } : {}),
});

const teamsOf = (id: string) => {
	const session = { user: { id, name: id, email: `${id}@example.test`, image: "" }, expires: "2099-01-01T00:00:00Z" };
	return new Context(session as unknown as Session, "vitest", "127.0.0.1").getTeams();
};

beforeAll(async () => {
	dataDir = mkdtempSync(join(tmpdir(), "pfs-account-age-"));
	process.env.DATA_DIR = dataDir;
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({ ok: false, error: "invalid_auth" })),
	);
	writeFileSync(
		join(dataDir, "users.json"),
		JSON.stringify([
			user("admin", "admin", 1.6),
			user("member", [1234], 5),
			user("blocked", [1234], 0.1, true),
			user("long-blocked", [1234], 5, true),
		]),
	);
	({ Context } = await import("~/server/backend"));
}, 30_000);

afterAll(() => {
	vi.unstubAllGlobals();
	rmSync(dataDir, { recursive: true, force: true });
});

describe("account age", () => {
	it("doesn't lock out an old account", async () => {
		expect(await teamsOf("admin")).toBe("admin");
		expect(await teamsOf("member")).toEqual([1234]);
	});

	it("keeps an account that was disabled on purpose disabled, however old", async () => {
		await expect(teamsOf("blocked")).rejects.toThrow("User disabled");
		await expect(teamsOf("long-blocked")).rejects.toThrow("User disabled");
	});
});
