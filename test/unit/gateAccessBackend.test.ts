/**
 * End-to-end over the real backend: sign-ins and approvals issue and DM
 * links, the token index answers /api/access/check, admin actions (approve,
 * revoke, rotate) take effect immediately, and gate links wait on people's
 * Slack names.
 *
 * Runs against a throwaway DATA_DIR. Slack is simulated at `fetch`: a
 * directory answers `users.info` / `users.list`, and every `chat.postMessage`
 * is recorded as a DM. Only `Date` is faked, so the change lock still behaves.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "next-auth";
import { afterAll, describe, expect, it, vi } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "pfs-gate-access-"));
process.env.DATA_DIR = dataDir;

vi.useFakeTimers({ toFake: ["Date"] });
// Saturday 11am PDT.
vi.setSystemTime(new Date("2026-05-23T18:00:00Z"));

type Person = { slack: string; real: string; display: string; email: string };

/** What Slack's Web API says about each account. Tests edit it. */
const directory = new Map<string, { real_name: string; display_name: string; deleted: boolean; email: string }>();
/** When set, Slack's user-reading methods fail with this error. */
let readFailure: string | null = null;

type Dm = { channel: string; text: string };

/**
 * Every `chat.postMessage`, in order, across the whole file. Kept here rather
 * than read off `fetchMock.mock.calls`, because Vitest clears mock calls
 * before each test (`clearMocks` defaults to true since Vitest 5) and these
 * steps count DMs sent in earlier ones.
 */
const sentDms: Dm[] = [];

function setNames(person: Person, real = person.real, display = person.display, deleted = false) {
	directory.set(person.slack, { real_name: real, display_name: display, deleted, email: person.email });
}

const member = (id: string) => {
	const entry = directory.get(id);
	return entry && { id, deleted: entry.deleted, profile: entry };
};

const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
	const method = url.split("/").pop();
	if (method === "users.info" || method === "users.list" || method === "users.lookupByEmail") {
		if (readFailure) return Response.json({ ok: false, error: readFailure });
		if (method === "users.lookupByEmail") {
			const email = new URLSearchParams(init?.body as string).get("email") ?? "";
			const id = [...directory.entries()].find(([, entry]) => entry.email && entry.email === email)?.[0];
			const user = id ? member(id) : undefined;
			return Response.json(user ? { ok: true, user } : { ok: false, error: "users_not_found" });
		}
		if (method === "users.list") {
			return Response.json({
				ok: true,
				members: [...directory.keys()].map(member),
				response_metadata: { next_cursor: "" },
			});
		}
		const id = new URLSearchParams(init?.body as string).get("user") ?? "";
		const user = member(id);
		return Response.json(user ? { ok: true, user } : { ok: false, error: "user_not_found" });
	}
	if (method === "chat.postMessage") sentDms.push(JSON.parse(init?.body as string) as Dm);
	return Response.json({ ok: true, channel: "D1", ts: "1" });
});
vi.stubGlobal("fetch", fetchMock);

const { Context, checkAccess, PermissionError, syncSlackNames } = await import("~/server/backend");

afterAll(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	rmSync(dataDir, { recursive: true, force: true });
});

const dmsTo = (slackId: string) => sentDms.filter(d => d.channel === slackId);
const lastDmTo = (slackId: string) => dmsTo(slackId).at(-1) as Dm;
const tokensIn = (text: string) => [...text.matchAll(/\/g\/([A-Za-z0-9_-]{32,})/g)].map(m => m[1] as string);

/** Let fire-and-forget DM work finish, so "nothing was sent" is a real observation. */
const settle = () => new Promise(resolve => setTimeout(resolve, 100));

/** Sign in with Slack's OIDC profile, which has one `name` claim and no display name. */
function session(person: Person, oidcName: string): Session {
	return {
		user: { id: person.slack, name: oidcName, email: person.email, image: "" },
		expires: "2099-01-01T00:00:00.000Z",
	};
}

async function signIn(person: Person, oidcName = person.real) {
	const ctx = new Context(session(person, oidcName), "vitest", "127.0.0.1");
	await ctx.getTeams(); // resolves (and creates/syncs) the user
	return ctx;
}

const ADA: Person = { slack: "U_ADA", real: "Ada Admin", display: "Ada Admin (TSL)", email: "ada@example.com" };
const JANE: Person = { slack: "U_JANE", real: "Jane Doe", display: "Jane Doe (1234, 5678)", email: "jane@example.com" };
const BOB: Person = { slack: "U_BOB", real: "Bob Roe", display: "Bob Roe (1234)", email: "bob@example.com" };
const LAPTOP: Person = {
	slack: "U_LAPTOP",
	real: "Robotics Laptop",
	display: "Robotics Laptop",
	email: "laptop@example.com",
};
/** In the workspace, but never signs in to the scheduler. */
const STRANGER: Person = { slack: "U_STRANGER", real: "Stranger 42", display: "", email: "" };
const NIA: Person = { slack: "U_NIA", real: "Nia New", display: "Nia New (5678)", email: "nia@example.com" };

for (const person of [ADA, JANE, BOB, LAPTOP, STRANGER]) setNames(person);

// Shared across the sequential steps below.
let admin: InstanceType<typeof Context>;
let jane: InstanceType<typeof Context>;
let adaId: string;
let janeId: string;
let bobId: string;
let janePersonal: string;
let bobPersonal: string;
let team1234: string;
let team5678: string;

async function idOf(displayName: string): Promise<string> {
	const users = await admin.getUsers();
	return users.find(u => u.displayName === displayName)?.id as string;
}

describe("gate access, end to end", () => {
	it("issues the first admin their personal link at sign-in — admins hold general gate access by being admins", async () => {
		admin = await signIn(ADA);
		expect(await admin.getTeams()).toBe("admin");
		adaId = await idOf(ADA.display);

		await vi.waitFor(() => expect(dmsTo(ADA.slack)).toHaveLength(1));
		const tokens = tokensIn(lastDmTo(ADA.slack).text);
		expect(tokens).toHaveLength(1);
		expect(await checkAccess(tokens[0] as string, "gate")).toMatchObject({
			valid: true,
			grant: "personal",
			user: { name: ADA.display },
		});
		expect((await admin.listPersonalAccess())[adaId]).toMatchObject({ status: "active", nameIssues: [] });
	});

	it("can't revoke an admin's access, and approving one changes nothing", async () => {
		await expect(admin.setGeneralAccessApproved(adaId, false)).rejects.toThrow(/always have general gate access/);
		const result = await admin.setGeneralAccessApproved(adaId, true);
		expect(result).toMatchObject({ approved: true, linkIssued: true, notified: 0, failed: 0 });
		expect(dmsTo(ADA.slack)).toHaveLength(1);
		expect((await admin.listPersonalAccess())[adaId]?.status).toBe("active");
	});

	it("takes a newcomer's teams from their Slack display name, and sends both team links", async () => {
		jane = await signIn(JANE);
		expect(await jane.getTeams()).toEqual([1234, 5678]);
		janeId = await idOf(JANE.display);

		await vi.waitFor(() => expect(dmsTo(JANE.slack)).toHaveLength(1));
		const tokens = tokensIn(lastDmTo(JANE.slack).text);
		expect(tokens).toHaveLength(2);

		for (const t of tokens) {
			// No reservations yet, so the team links are shut.
			expect(await checkAccess(t, "gate")).toMatchObject({ valid: false, grant: "team", reason: "outside_window" });
		}

		expect((await admin.listTeamAccess()).map(t => String(t.team))).toEqual(["1234", "5678"]);
		// Reveal tells us which shared token belongs to which team.
		team1234 = (await admin.revealTeamAccessLink(1234)).token;
		team5678 = (await admin.revealTeamAccessLink(5678)).token;
		expect(tokens.sort()).toEqual([team1234, team5678].sort());

		expect((await admin.listPersonalAccess())[janeId]?.status).toBe("not_approved");
	});

	it("approving that mentor DMs just the personal link", async () => {
		await admin.setGeneralAccessApproved(janeId, true);
		expect(dmsTo(JANE.slack)).toHaveLength(2);

		const tokens = tokensIn(lastDmTo(JANE.slack).text);
		expect(tokens).toHaveLength(1);
		janePersonal = tokens[0] as string;
		expect(await checkAccess(janePersonal, "gate")).toMatchObject({
			valid: true,
			grant: "personal",
			team: null,
			reservation_id: null,
		});
	});

	it("doesn't re-send links on a later sign-in, and ignores the sign-in name once Slack has spoken", async () => {
		jane = await signIn(JANE, "Somebody Else (9999)");
		await settle();
		expect(dmsTo(JANE.slack)).toHaveLength(2);
		expect(await jane.getTeams()).toEqual([1234, 5678]);
		expect(await jane.getName()).toBe(JANE.real);
	});

	it("gives a teammate the same shared team link, and their own personal link once approved", async () => {
		await signIn(BOB);
		await vi.waitFor(() => expect(dmsTo(BOB.slack)).toHaveLength(1));
		expect(tokensIn(lastDmTo(BOB.slack).text)).toEqual([team1234]);

		bobId = await idOf(BOB.display);
		await admin.setGeneralAccessApproved(bobId, true);
		[bobPersonal] = tokensIn(lastDmTo(BOB.slack).text) as [string];
		expect(bobPersonal).not.toBe(janePersonal);
		expect((await admin.revealPersonalAccessLink(bobId)).token).toBe(bobPersonal);
	});

	it("opens a team link around a reservation, and tells the rest of the team", async () => {
		const janeBefore = dmsTo(JANE.slack).length;
		// Book tomorrow (a date-only string is UTC midnight, so "today" can read as
		// the past on a machine west of UTC), then move the clock into the window.
		const reservation = await jane.addReservation({
			date: "2026-05-24",
			slot: "10:00am",
			team: 1234,
			priority: false,
		});
		await vi.waitFor(() => expect(dmsTo(BOB.slack)).toHaveLength(3));
		expect(lastDmTo(BOB.slack).text).toContain(`/g/${team1234}`);
		await settle();
		expect(dmsTo(JANE.slack)).toHaveLength(janeBefore); // the creator isn't told about their own booking

		vi.setSystemTime(new Date("2026-05-24T18:00:00Z"));
		expect(await checkAccess(team1234, "gate")).toMatchObject({
			valid: true,
			grant: "team",
			team: { id: "1234" },
			reservation_id: reservation.id,
			user: null,
		});
		// Jane's other team has no booking.
		expect(await checkAccess(team5678, "gate")).toMatchObject({ valid: false, reason: "outside_window" });
	});

	it("rotating a team link kills the old one and DMs every member the new one", async () => {
		const result = await admin.rotateTeamAccessLink(1234);
		expect(result).toMatchObject({ notified: 2, failed: 0, held: 0 });

		expect(await checkAccess(team1234, "gate")).toMatchObject({ valid: false, reason: "unknown_token" });

		const rotated = tokensIn(lastDmTo(BOB.slack).text);
		expect(rotated).toHaveLength(1);
		expect(tokensIn(lastDmTo(JANE.slack).text)).toEqual(rotated);
		expect(lastDmTo(JANE.slack).text).toContain("no longer works");

		team1234 = rotated[0] as string;
		expect(await checkAccess(team1234, "gate")).toMatchObject({ valid: true, grant: "team" });

		// Everyone was told, so signing in again sends nothing new.
		const before = dmsTo(JANE.slack).length;
		jane = await signIn(JANE);
		await settle();
		expect(dmsTo(JANE.slack)).toHaveLength(before);
	});

	it("rotating a personal link kills the old one and DMs its owner", async () => {
		const result = await admin.rotatePersonalAccessLink(janeId);
		expect(result).toMatchObject({ notified: 1, failed: 0, skipped: null });

		expect(await checkAccess(janePersonal, "gate")).toMatchObject({ valid: false, reason: "unknown_token" });
		const [fresh] = tokensIn(lastDmTo(JANE.slack).text);
		expect(fresh).toBeDefined();
		expect(await checkAccess(fresh as string, "gate")).toMatchObject({ valid: true, grant: "personal" });
		janePersonal = fresh as string;
	});

	it("labels links with who they're for, in front of the same random part", () => {
		expect(team1234).toMatch(/^team-1234-[A-Za-z0-9_-]{32}$/);
		expect(janePersonal).toMatch(/^jane-d-1234-5678-[A-Za-z0-9_-]{32}$/);
	});

	it("doesn't accept a label without the random part", async () => {
		expect(await checkAccess("team-1234", "gate")).toMatchObject({ valid: false, reason: "unknown_token" });
		expect(await checkAccess("jane-d-1234-5678", "gate")).toMatchObject({ valid: false, reason: "unknown_token" });
	});

	it("lists someone's own links without their tokens, and shows one when asked", async () => {
		const mine = await jane.getMyGateLinks();
		expect(mine.held).toBe(false);
		expect(mine.personal).not.toBeNull();
		expect(mine.teams.map(t => t.team).sort()).toEqual([1234, 5678]);
		expect(JSON.stringify(mine)).not.toContain(team1234);
		expect(JSON.stringify(mine)).not.toContain(janePersonal);

		expect(await jane.revealMyTeamLink(1234)).toMatchObject({ team: 1234, token: team1234 });
		expect(await jane.revealMyPersonalLink()).toEqual({ token: janePersonal });
	});

	it("lets a member replace their team's link, and tells the team who did", async () => {
		const result = await jane.rotateMyTeamLink(1234);
		expect(result).toMatchObject({ notified: 2, failed: 0 });

		expect(await checkAccess(team1234, "gate")).toMatchObject({ valid: false, reason: "unknown_token" });
		expect(lastDmTo(BOB.slack).text).toContain("*replaced* by Jane Doe (1234, 5678)");

		const [fresh] = tokensIn(lastDmTo(BOB.slack).text);
		expect(fresh).toMatch(/^team-1234-/);
		team1234 = fresh as string;
	});

	it("lets someone replace their own personal link", async () => {
		expect(await jane.rotateMyPersonalLink()).toMatchObject({ notified: 1, failed: 0, skipped: null });

		expect(await checkAccess(janePersonal, "gate")).toMatchObject({ valid: false, reason: "unknown_token" });
		const [fresh] = tokensIn(lastDmTo(JANE.slack).text);
		expect(await checkAccess(fresh as string, "gate")).toMatchObject({ valid: true, grant: "personal" });
		janePersonal = fresh as string;
	});

	it("won't let a member touch a team they aren't on", async () => {
		await expect(jane.revealMyTeamLink(9999)).rejects.toBeInstanceOf(PermissionError);
		await expect(jane.rotateMyTeamLink(9999)).rejects.toBeInstanceOf(PermissionError);
		await expect(admin.rotateMyTeamLink(1234)).rejects.toBeInstanceOf(PermissionError);
	});

	it("revoking general gate access deletes the personal link but leaves team links alone", async () => {
		const result = await admin.setGeneralAccessApproved(janeId, false);
		expect(result).toMatchObject({ approved: false, linkIssued: false });

		expect(await checkAccess(janePersonal, "gate")).toMatchObject({ valid: false, reason: "unknown_token" });
		expect(await checkAccess(team1234, "gate")).toMatchObject({ valid: true });
		expect((await admin.listPersonalAccess())[janeId]?.status).toBe("not_approved");
		await expect(admin.revealPersonalAccessLink(janeId)).rejects.toThrow(/isn't approved/);

		// Signing in doesn't bring it back.
		const before = dmsTo(JANE.slack).length;
		jane = await signIn(JANE);
		await settle();
		expect(dmsTo(JANE.slack)).toHaveLength(before);
	});

	it("re-approving issues a fresh personal link straight away, never the old one", async () => {
		const before = dmsTo(JANE.slack).length;
		await admin.setGeneralAccessApproved(janeId, true);
		expect(dmsTo(JANE.slack)).toHaveLength(before + 1);

		const tokens = tokensIn(lastDmTo(JANE.slack).text);
		expect(tokens).toHaveLength(1);
		expect(tokens[0]).not.toBe(janePersonal);
		janePersonal = tokens[0] as string;
		expect(await checkAccess(janePersonal, "gate")).toMatchObject({ valid: true, grant: "personal" });
	});

	it("tells a newcomer with wrong names what to fix, once, and refuses to approve them", async () => {
		const laptop = await signIn(LAPTOP);
		expect(await laptop.getTeams()).toEqual([]);
		const laptopId = await idOf(LAPTOP.display);

		await vi.waitFor(() => expect(dmsTo(LAPTOP.slack)).toHaveLength(1));
		const nudge = lastDmTo(LAPTOP.slack).text;
		expect(nudge).toContain("on hold");
		expect(nudge).toContain("Display name doesn't end with team number(s) in parentheses (now `Robotics Laptop`)");
		expect(tokensIn(nudge)).toEqual([]);

		// Approval is refused while the names are wrong; the DM isn't repeated for the same names.
		await expect(admin.setGeneralAccessApproved(laptopId, true)).rejects.toThrow(/don't follow the format/);
		expect((await admin.listPersonalAccess())[laptopId]).toMatchObject({
			status: "not_approved",
			nameIssues: ["display_name_no_affiliation"],
		});
		await expect(admin.revealPersonalAccessLink(laptopId)).rejects.toThrow(/isn't approved/);

		// Same wrong names, so no second DM.
		await signIn(LAPTOP);
		await settle();
		expect(dmsTo(LAPTOP.slack)).toHaveLength(1);

		// A different wrong pair still earns no second DM: once per person, for now.
		setNames(LAPTOP, "Robotics Laptop", "Laptop (robotics)");
		await admin.checkSlackNamesNow();
		await signIn(LAPTOP);
		await settle();
		expect(dmsTo(LAPTOP.slack)).toHaveLength(1);
		setNames(LAPTOP);
	});

	it("shuts personal links overnight", async () => {
		vi.setSystemTime(new Date("2026-05-25T06:30:00Z")); // 11:30pm PDT
		expect(await checkAccess(janePersonal, "gate")).toMatchObject({
			valid: false,
			reason: "outside_window",
			window_starts_at: "2026-05-25T15:00:00.000Z",
		});
		vi.setSystemTime(new Date("2026-05-25T18:00:00Z"));
	});

	it("holds someone's links as soon as their display name loses its team, and tells them once", async () => {
		const before = dmsTo(JANE.slack).length;
		setNames(JANE, JANE.real, "Jane");
		await syncSlackNames();

		expect(await checkAccess(janePersonal, "gate")).toMatchObject({ valid: false, reason: "revoked" });
		expect((await admin.listPersonalAccess())[janeId]).toMatchObject({
			status: "invalid_name",
			nameIssues: ["display_name_no_affiliation"],
		});
		// Booking still works: teams stay as they were.
		expect(await jane.getTeams()).toEqual([1234, 5678]);

		await vi.waitFor(() => expect(dmsTo(JANE.slack)).toHaveLength(before + 1));
		expect(lastDmTo(JANE.slack).text).toContain("on hold");
		await syncSlackNames();
		await settle();
		expect(dmsTo(JANE.slack)).toHaveLength(before + 1);
	});

	it("leaves the link out of reservation notices and rotations while names are wrong", async () => {
		const bob = await signIn(BOB);
		let before = dmsTo(JANE.slack).length;
		await bob.addReservation({ date: "2026-05-26", slot: "10:00am", team: 1234, priority: false });
		await vi.waitFor(() => expect(dmsTo(JANE.slack)).toHaveLength(before + 1));
		expect(lastDmTo(JANE.slack).text).toContain("Team 1234");
		expect(tokensIn(lastDmTo(JANE.slack).text)).toEqual([]);

		before = dmsTo(JANE.slack).length;
		const result = await admin.rotateTeamAccessLink(1234);
		expect(result).toMatchObject({ notified: 1, held: 1 });
		expect(dmsTo(JANE.slack)).toHaveLength(before);
		team1234 = tokensIn(lastDmTo(BOB.slack).text)[0] as string;
	});

	it("sends the held links as soon as the names are fixed", async () => {
		const before = dmsTo(JANE.slack).length;
		setNames(JANE);
		await syncSlackNames();

		await vi.waitFor(() => expect(dmsTo(JANE.slack)).toHaveLength(before + 1));
		// Only what she hasn't had: the team link rotated while she was on hold.
		expect(tokensIn(lastDmTo(JANE.slack).text)).toEqual([team1234]);
		expect(await checkAccess(janePersonal, "gate")).toMatchObject({ valid: true, grant: "personal" });
		expect((await admin.listPersonalAccess())[janeId]).toMatchObject({ status: "active", nameIssues: [] });
	});

	it("holds links while the full name carries team numbers, and suggests the fix", async () => {
		setNames(BOB, "Bob Roe (1234)");
		await syncSlackNames();

		expect(await checkAccess(bobPersonal, "gate")).toMatchObject({ valid: false, reason: "revoked" });
		await vi.waitFor(() => expect(lastDmTo(BOB.slack).text).toContain("on hold"));
		expect(lastDmTo(BOB.slack).text).toContain("• Full name: `Bob Roe`");

		const report = await admin.getSlackNameReport();
		expect(report.problems.find(p => p.slackId === BOB.slack)).toMatchObject({
			userId: bobId,
			issues: ["full_name_not_just_a_name"],
			suggestion: { realName: "Bob Roe", displayName: null },
		});

		setNames(BOB);
		await syncSlackNames();
		expect(await checkAccess(bobPersonal, "gate")).toMatchObject({ valid: true });
	});

	it("holds the links of a deactivated Slack account", async () => {
		setNames(BOB, BOB.real, BOB.display, true);
		await syncSlackNames();
		expect(await checkAccess(bobPersonal, "gate")).toMatchObject({ valid: false, reason: "revoked" });
		expect((await admin.listPersonalAccess())[bobId]).toMatchObject({
			status: "invalid_name",
			nameIssues: ["unverified"],
		});

		const before = dmsTo(BOB.slack).length;
		setNames(BOB);
		await syncSlackNames();
		expect(await checkAccess(bobPersonal, "gate")).toMatchObject({ valid: true });
		await settle();
		expect(dmsTo(BOB.slack)).toHaveLength(before);
	});

	it("audits the whole workspace, including people who never signed in, and can DM them", async () => {
		const report = await admin.checkSlackNamesNow();
		expect(report).toMatchObject({ status: "ok", error: null, memberCount: 5 });
		expect(report.problems.map(p => [p.slackId, p.userId !== null])).toEqual([
			[LAPTOP.slack, true],
			[STRANGER.slack, false],
		]);
		expect(report.problems[1]).toMatchObject({
			realName: "Stranger 42",
			displayName: "",
			issues: ["full_name_not_just_a_name", "display_name_missing"],
			suggestion: { realName: "Stranger", displayName: "Stranger (42)" },
		});

		// The laptop was already DM'd by the scheduler, so it's left alone: one message per person, for now.
		const dry = await admin.nudgeSlackNameProblems(true);
		expect(dry).toMatchObject({ dryRun: true, total: 1, succeeded: 1, failed: 0, skipped: 1 });
		await settle();
		expect(dmsTo(STRANGER.slack)).toHaveLength(0);

		const laptopDmsBefore = dmsTo(LAPTOP.slack).length;
		const sent = await admin.nudgeSlackNameProblems(false);
		expect(sent).toMatchObject({ dryRun: false, total: 1, succeeded: 1, failed: 0, skipped: 1 });
		expect(dmsTo(LAPTOP.slack)).toHaveLength(laptopDmsBefore);
		expect(dmsTo(STRANGER.slack)).toHaveLength(1);
		expect(lastDmTo(STRANGER.slack).text).not.toContain("on hold");
		expect(lastDmTo(STRANGER.slack).text).toContain("• Display name: `Stranger (42)`");
	});

	it("reports a Slack token without users:read, and keeps the last results", async () => {
		const checkedAt = (await admin.getSlackNameReport()).checkedAt;
		readFailure = "missing_scope";
		const report = await admin.checkSlackNamesNow();
		expect(report).toMatchObject({ status: "missing_scope", checkedAt, memberCount: 5 });
		expect(report.problems).toHaveLength(2);
		await expect(admin.nudgeSlackNameProblems(false)).rejects.toThrow(/haven't been read/);

		// Links already verified stay live.
		expect(await checkAccess(janePersonal, "gate")).toMatchObject({ valid: true });
	});

	it("lets a newcomer book with teams from their sign-in name when Slack can't be read, but holds their links", async () => {
		setNames(NIA);
		const nia = await signIn(NIA, "Nia New (5678)");
		expect(await nia.getTeams()).toEqual([5678]);
		const niaId = await idOf("Nia New (5678)").catch(() => undefined);
		expect(niaId).toBeUndefined(); // no display name known yet
		await settle();
		expect(dmsTo(NIA.slack)).toHaveLength(0);

		readFailure = null;
		expect((await admin.checkSlackNamesNow()).status).toBe("ok");
		// The first check sends nothing by itself; her next visit does.
		await settle();
		expect(dmsTo(NIA.slack)).toHaveLength(0);
		await signIn(NIA);
		await vi.waitFor(() => expect(dmsTo(NIA.slack)).toHaveLength(1));
		expect(tokensIn(lastDmTo(NIA.slack).text)).toEqual([team5678]);
	});

	it("identifies a session carrying Auth.js's random UUID instead of a Slack id by email, and stores the real id", async () => {
		// Every session issued before the jwt callback in auth/config.ts looks like this.
		const stale: Session = {
			user: { id: "5d1c0f2e-1111-4222-8333-444455556666", name: JANE.real, email: JANE.email, image: "" },
			expires: "2099-01-01T00:00:00.000Z",
		};
		const ctx = new Context(stale, "vitest", "127.0.0.1");
		expect(Array.isArray(await ctx.getTeams())).toBe(true);
		expect(await ctx.getSlackUserId()).toBe(JANE.slack);
		expect(await ctx.getMySlackNames()).toMatchObject({ identified: true, displayName: JANE.display });

		await settle();
		const mappings = JSON.parse(readFileSync(join(dataDir, "slack.json"), "utf-8")) as { slackId: string }[];
		expect(mappings.length).toBeGreaterThan(0);
		expect(mappings.filter(m => !m.slackId.startsWith("U_"))).toEqual([]);
	});

	it("still serves someone Slack can't find by email: they can book, and the notice says links are waiting", async () => {
		const uma: Session = {
			user: {
				id: "7a9b8c7d-2222-4333-8444-555566667777",
				name: "Uma Unknown (1234)",
				email: "uma@example.com",
				image: "",
			},
			expires: "2099-01-01T00:00:00.000Z",
		};
		const ctx = new Context(uma, "vitest", "127.0.0.1");
		// Teams from the sign-in name, as before Slack could be read
		expect(await ctx.getTeams()).toEqual([1234]);
		expect(await ctx.getSlackUserId()).toBeNull();
		expect(await ctx.getMySlackNames()).toMatchObject({ identified: false, ok: false, issues: ["unverified"] });

		const reservation = await ctx.addReservation({
			date: "2026-05-27",
			slot: "07:00pm",
			team: "1234",
			notes: "",
			priority: false,
		});
		expect(reservation.team).toBe("1234");

		await settle();
		// Nothing was DM'd into the void
		expect(sentDms.some(d => !d.channel)).toBe(false);
		const mappings = JSON.parse(readFileSync(join(dataDir, "slack.json"), "utf-8")) as { slackId: string }[];
		expect(mappings.filter(m => !m.slackId.startsWith("U_"))).toEqual([]);
	});

	const booking = { date: "2026-05-28", slot: "10:00am", team: "1234", notes: "", priority: false };

	it("refuses booking for someone whose display name lists no team, and says how to fix it", async () => {
		const laptop = await signIn(LAPTOP);
		expect((await laptop.getMySlackNames()).ok).toBe(false);

		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await expect(laptop.addReservation(booking)).rejects.toThrow(/doesn't list a team.*\(1234\)/);
		} finally {
			warn.mockRestore();
		}
	});

	it("lets someone book once their display name lists the team, even with the full name still wrong", async () => {
		// Booking only needs the display name's team; gate links still wait on both names.
		setNames(LAPTOP, "Robotics Laptop 1234", "Robotics Laptop (1234)");
		try {
			await admin.checkSlackNamesNow();
			const laptop = await signIn(LAPTOP);
			expect((await laptop.getMySlackNames()).ok).toBe(false);

			const reservation = await laptop.addReservation(booking);
			expect(reservation.date).toBe("2026-05-28");
		} finally {
			setNames(LAPTOP);
			await admin.checkSlackNamesNow();
		}
	});

	it("keeps link and name administration admin-only", async () => {
		await expect(jane.revealTeamAccessLink(1234)).rejects.toBeInstanceOf(PermissionError);
		await expect(jane.rotatePersonalAccessLink(bobId)).rejects.toBeInstanceOf(PermissionError);
		await expect(jane.setGeneralAccessApproved(janeId, true)).rejects.toBeInstanceOf(PermissionError);
		await expect(jane.listPersonalAccess()).rejects.toBeInstanceOf(PermissionError);
		await expect(jane.getSlackNameReport()).rejects.toBeInstanceOf(PermissionError);
		await expect(jane.checkSlackNamesNow()).rejects.toBeInstanceOf(PermissionError);
		await expect(jane.nudgeSlackNameProblems(true)).rejects.toBeInstanceOf(PermissionError);
	});

	it("persists approvals, Slack names and both link stores", async () => {
		await settle();
		const season = join(dataDir, "2026");

		const personal = JSON.parse(readFileSync(join(season, "personalAccess.json"), "utf-8")) as { token: string }[];
		expect(personal.map(p => p.token)).toEqual(expect.arrayContaining([janePersonal, bobPersonal]));
		expect(personal).toHaveLength(3); // Ada, Jane, Bob — never the laptop

		expect(existsSync(join(season, "teamAccess.json"))).toBe(true);
		const teams = JSON.parse(readFileSync(join(season, "teamAccess.json"), "utf-8")) as { token: string }[];
		expect(teams.map(t => t.token).sort()).toEqual([team1234, team5678].sort());

		const users = JSON.parse(readFileSync(join(dataDir, "users.json"), "utf-8")) as Record<string, unknown>[];
		const approved = users.filter(u => u.generalAccessApproved === true).map(u => u.displayName);
		expect(approved.sort()).toEqual([ADA.display, BOB.display, JANE.display].sort());
		// Everyone Slack could identify has verified names; Uma, unknown to Slack, is the one exception
		const unsynced = users.filter(u => typeof u.slackNamesSyncedAt !== "string").map(u => u.email);
		expect(unsynced).toEqual(["uma@example.com"]);
		const laptop = users.find(u => u.displayName === LAPTOP.display);
		expect(laptop?.slackNameNudgeSentFor).toBe(JSON.stringify([LAPTOP.real, LAPTOP.display]));
		expect(users.some(u => "accessToken" in u)).toBe(false);
	});
});

describe("approving someone without a team, end to end", () => {
	const GUS: Person = { slack: "U_GUS", real: "Gus Guest", display: "Gus Guest", email: "gus@example.com" };
	const LEE: Person = { slack: "U_LEE", real: "Lee Left", display: "Lee Left (5678)", email: "lee@example.com" };
	let gusId: string;
	let gusPersonal: string;

	const statusOf = async (id: string) => (await admin.listPersonalAccess())[id];
	const listedProblems = async () => (await admin.checkSlackNamesNow()).problems.map(p => p.slackId);

	it("has to be asked for, and then issues and DMs their link", async () => {
		setNames(GUS);
		await signIn(GUS);
		gusId = await idOf(GUS.display);
		expect(await listedProblems()).toContain(GUS.slack);
		expect(await statusOf(gusId)).toMatchObject({ status: "not_approved", onlyLacksTeam: true });
		await expect(admin.setGeneralAccessApproved(gusId, true)).rejects.toThrow(/don't follow the format/);

		expect(await admin.setGeneralAccessApproved(gusId, true, { withoutTeam: true })).toMatchObject({
			approved: true,
			linkIssued: true,
			notified: 1,
		});
		gusPersonal = tokensIn(lastDmTo(GUS.slack).text)[0] as string;
		expect(await checkAccess(gusPersonal, "gate")).toMatchObject({ valid: true, grant: "personal" });
		expect(await statusOf(gusId)).toMatchObject({
			status: "active",
			nameIssues: [],
			onlyLacksTeam: false,
			approvedWithoutTeam: true,
		});
	});

	it("stops asking them to list a team, but still doesn't let them book", async () => {
		const before = dmsTo(GUS.slack).length;
		expect(await listedProblems()).not.toContain(GUS.slack);
		const gus = await signIn(GUS);
		expect(await gus.getMySlackNames()).toMatchObject({ ok: true, issues: [] });
		await settle();
		expect(dmsTo(GUS.slack)).toHaveLength(before);

		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await expect(
				gus.addReservation({ date: "2026-05-28", slot: "10:00am", team: "1234", notes: "", priority: false }),
			).rejects.toThrow(/doesn't list a team/);
		} finally {
			warn.mockRestore();
		}
	});

	it("follows them onto a team and off it again, keeping their own link throughout", async () => {
		setNames(GUS, GUS.real, "Gus Guest (5678)");
		await syncSlackNames();
		const gus = await signIn(GUS);
		expect(await gus.getTeams()).toEqual([5678]);
		await vi.waitFor(() => expect(tokensIn(lastDmTo(GUS.slack).text)).toEqual([team5678]));
		expect(await checkAccess(gusPersonal, "gate")).toMatchObject({ valid: true });

		const before = dmsTo(GUS.slack).length;
		setNames(GUS);
		await syncSlackNames();
		expect(await gus.getTeams()).toEqual([]);
		expect(await checkAccess(gusPersonal, "gate")).toMatchObject({ valid: true });
		await settle();
		expect(dmsTo(GUS.slack)).toHaveLength(before);
	});

	it("still holds their link when their names break another rule", async () => {
		setNames(GUS, "Gus Guest 42");
		await syncSlackNames();
		expect(await checkAccess(gusPersonal, "gate")).toMatchObject({ valid: false, reason: "revoked" });
		expect(await statusOf(gusId)).toMatchObject({ status: "invalid_name", onlyLacksTeam: false });
		setNames(GUS);
		await syncSlackNames();
		expect(await checkAccess(gusPersonal, "gate")).toMatchObject({ valid: true });
	});

	it("goes away with the approval", async () => {
		await admin.setGeneralAccessApproved(gusId, false);
		expect(await checkAccess(gusPersonal, "gate")).toMatchObject({ valid: false });
		expect(await statusOf(gusId)).toMatchObject({
			status: "not_approved",
			onlyLacksTeam: true,
			approvedWithoutTeam: false,
		});
		expect(await listedProblems()).toContain(GUS.slack);
	});

	it("lets an approved member who left their team keep their link, off that team", async () => {
		setNames(LEE);
		const lee = await signIn(LEE);
		await admin.checkSlackNamesNow();
		const leeId = await idOf(LEE.display);
		await admin.setGeneralAccessApproved(leeId, true);
		const leePersonal = tokensIn(lastDmTo(LEE.slack).text)[0] as string;

		// Leaving still holds the link: approval with a team isn't approval without one.
		setNames(LEE, LEE.real, "Lee Left");
		await syncSlackNames();
		expect(await checkAccess(leePersonal, "gate")).toMatchObject({ valid: false, reason: "revoked" });
		expect(await statusOf(leeId)).toMatchObject({ status: "invalid_name", onlyLacksTeam: true });
		expect(await lee.getTeams()).toEqual([5678]);

		await admin.setGeneralAccessApproved(leeId, true, { withoutTeam: true });
		expect(await checkAccess(leePersonal, "gate")).toMatchObject({ valid: true });
		expect(await lee.getTeams()).toEqual([]);
	});
});

describe("priority and the waitlist, end to end", () => {
	const KAI: Person = { slack: "U_KAI", real: "Kai Lee", display: "Kai Lee (4321)", email: "kai@example.com" };
	const standingDms = () => dmsTo(KAI.slack).filter(d => /waitlisted|has a place/.test(d.text));

	/** Fill a slot to its places, team 4321 booking last, so a priority line bumps 4321. */
	async function fillSlot(date: string) {
		for (const team of [1001, 1002, 1003]) {
			await admin.addReservation({ date, slot: "10:00am", team, notes: "", priority: false });
		}
		return admin.addReservation({ date, slot: "10:00am", team: 4321, notes: "", priority: false });
	}

	it("tells a team when a priority booking pushes it onto the waitlist, and again when it gets a place back", async () => {
		setNames(KAI);
		await signIn(KAI);
		await fillSlot("2026-05-29");
		await settle();
		expect(standingDms()).toEqual([]);

		const priority = await admin.addReservation({
			date: "2026-05-29",
			slot: "10:00am",
			team: 5555,
			notes: "",
			priority: true,
		});
		expect(priority.priority).toBe(true);
		await settle();
		expect(standingDms()).toHaveLength(1);
		expect(standingDms()[0]?.text).toContain("Team 4321 is now *waitlisted*");
		expect(standingDms()[0]?.text).toContain("Team 5555 booked the slot with priority");

		// Every line was kept: a full slot refuses nobody
		const lines = (await admin.listReservations("2026-05-29")).filter(r => r.slot === "10:00am");
		expect(lines).toHaveLength(5);

		await admin.removeReservation({ id: priority.id });
		await settle();
		expect(standingDms()).toHaveLength(2);
		expect(standingDms()[1]?.text).toContain("Team 4321 has a place on the practice field again");
	});

	it("doesn't tell anyone once the slot has started", async () => {
		const before = standingDms().length;
		// 11am on the 25th: the 10am slot is under way. Admins may book it anyway.
		await fillSlot("2026-05-25");
		await admin.addReservation({ date: "2026-05-25", slot: "10:00am", team: 5555, notes: "", priority: true });
		await settle();
		expect(standingDms()).toHaveLength(before);
	});
});

describe("weekly limits, end to end", () => {
	// Monday 2026-05-25, 11am: the week runs to Sunday the 31st.
	const LIV: Person = { slack: "U_LIV", real: "Liv Ray", display: "Liv Ray (2468)", email: "liv@example.com" };
	const MO: Person = { slack: "U_MO", real: "Mo Park", display: "Mo Park (8642)", email: "mo@example.com" };
	const book = (ctx: InstanceType<typeof Context>, date: string, slot: string, team: number, priority = false) =>
		ctx.addReservation({ date, slot, team, notes: "", priority });

	it("refuses a second priority booking in a week, and nothing else", async () => {
		setNames(LIV);
		const liv = await signIn(LIV);

		const first = await book(liv, "2026-05-26", "10:00am", 2468, true);
		await expect(book(liv, "2026-05-27", "10:00am", 2468, true)).rejects.toThrow(
			"Team 2468 already has its priority booking for the week of 2026-05-25 (2026-05-26 at 10:00am). Book without priority, or cancel that one first.",
		);
		await expect(book(liv, "2026-05-27", "10:00am", 2468, true)).rejects.toBeInstanceOf(PermissionError);

		// An ordinary booking, and priority in the next week, are fine
		await book(liv, "2026-05-27", "10:00am", 2468);
		await book(liv, "2026-06-01", "10:00am", 2468, true);

		const usage = await liv.getWeeklyUsage({ team: "2468", date: "2026-05-28" });
		expect(usage).toMatchObject({ weekStart: "2026-05-25", priorityAllowance: 1, lines: 2, cap: 7 });
		expect(usage.priorityUsed.map(u => u.id)).toEqual([first.id]);

		// Cancelling it gives the priority back
		await liv.removeReservation({ id: first.id });
		await book(liv, "2026-05-28", "10:00am", 2468, true);

		// Admins are exempt
		const extra = await book(admin, "2026-05-29", "04:00pm", 2468, true);
		expect(extra.priority).toBe(true);
	});

	it("sorts a team's bookings past 7 in a week last, and tells the team when that moves it", async () => {
		setNames(MO);
		await signIn(MO);
		const standingDms = () => dmsTo(MO.slack).filter(d => /waitlisted|has a place/.test(d.text));

		// Week of Monday June 8th. Admins can book past the advance window.
		for (const date of ["2026-06-08", "2026-06-09", "2026-06-10", "2026-06-11", "2026-06-12", "2026-06-13"]) {
			await book(admin, date, "10:00am", 8642);
		}
		for (const team of [1001, 1002, 1003]) await book(admin, "2026-06-14", "10:00am", team);
		const seventh = await book(admin, "2026-06-14", "10:00am", 8642);
		await book(admin, "2026-06-14", "10:00am", 1004);
		const slotOn14th = async () => (await admin.listReservations("2026-06-14")).filter(r => r.slot === "10:00am");
		expect((await slotOn14th()).find(r => r.id === seventh.id)?.overWeeklyCap).toBeUndefined();
		await settle();
		expect(standingDms()).toEqual([]);

		// A priority booking counts first, so the 14th's line goes past the 7, sorts
		// after 1004 and lands on the waitlist
		const priority = await book(admin, "2026-06-09", "04:00pm", 8642, true);
		expect(priority.overWeeklyCap).toBeUndefined();
		await settle();
		expect(standingDms()).toHaveLength(1);
		expect(standingDms()[0]?.text).toContain("Team 8642 is now *waitlisted* for the practice field: 2026-06-14");
		expect(standingDms()[0]?.text).toContain("past your team's 7 bookings for the week");
		expect((await slotOn14th()).find(r => r.id === seventh.id)?.overWeeklyCap).toBe(true);

		// Another booking is accepted, flagged, and its notice says why it sorts last
		const ninth = await book(admin, "2026-06-10", "04:00pm", 8642);
		expect(ninth.overWeeklyCap).toBe(true);
		await settle();
		expect(lastDmTo(MO.slack).text).toContain("Past your team's 7 bookings for the week");

		// The flag is worked out, never stored
		const stored = readFileSync(join(dataDir, "2026", "reservations.json"), "utf-8");
		expect(stored).not.toContain("overWeeklyCap");

		// Cancelling the priority line brings the 14th's back within the 7. The ninth is
		// still past it, so the 14th's is the one that moves up.
		await admin.removeReservation({ id: priority.id });
		await settle();
		const promoted = standingDms().filter(d => /has a place/.test(d.text));
		expect(promoted).toHaveLength(1);
		expect(promoted[0]?.text).toContain("2026-06-14");
		expect(promoted[0]?.text).toContain("back within your team's 7 bookings for the week");
	});
});
