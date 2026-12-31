export type AddReservationArgs = Pick<
	Reservation,
	"date" | "slot" | "team" | "notes" | "priority" | "host" | "extraRobot"
>;

export type RemoveReservationArgs = {
	id: string;
	reason?: string;
};

export type SetReservationNotesArgs = {
	id: string;
	notes: string;
};

export type Reservation = {
	id: string;
	date: EventDate;
	slot: TimeSlot;
	created: Date;
	userId: UserId; // ID of the user who last modified the reservation
	priority: boolean; // True if the team requested priority on this reservation
	abandoned?: Date;
	team: TeamFull;
	// Set on a guest ("buddy") reservation: the team that booked field time for
	// the visiting `team`. The host is responsible for the guest, and it is the
	// host's access that covers the block.
	host?: TeamFull;
	// A line for another robot from a team that may already be in the slot. Only
	// these can repeat a team in a slot.
	extraRobot?: boolean;
	notes?: string;
	// Derived, never stored: set only on copies sent to browsers and feeds. The line
	// is past its team's weekly booking cap, so it sorts after the slot's other
	// lines. See `src/server/util/weeklyLimits.ts`.
	overWeeklyCap?: true;
};

/**
 * One occurrence of an event on the site's own calendar (SITE_CALENDAR_ICS_URL). Display only: it
 * never affects booking; blackouts are what close the field.
 */
export type SiteCalendarEvent = {
	/** Unique per occurrence: the event's UID, plus the original start for a repeating event */
	id: string;
	title: string;
	/** Whole days with no times, rather than a span of hours */
	allDay: boolean;
	/** Milliseconds since the epoch. An all-day event runs from midnight to midnight in the site's zone. */
	start: number;
	/** Exclusive */
	end: number;
	/** The dates (YYYY-MM-DD, in the site's zone) the event touches, in order */
	dates: EventDate[];
};
/////// Public-ish Interfaces //////

export type EventDate = string; // YYYY-MM-DD format
export type UserId = string;
export type Team = number;
export type TeamFull = Team | string;

export type TimeSlot = string; // HH:mm format

/**
 * A period during which the field is unavailable.
 *
 * A blackout covers the inclusive date range `date`..`endDate`. `endDate` is omitted for a
 * single day. `slot` restricts the blackout to one time slot on each of those days; when it is
 * omitted the whole day is blacked out.
 */
export type Blackout = {
	id: string;
	date: EventDate; // First day of the blackout, inclusive
	endDate?: EventDate; // Last day of the blackout, inclusive. Omitted for a single day.
	slot?: TimeSlot; // Omitted to black out the entire day
	created: Date;
	userId: UserId; // ID of the user who last modified the blackout
	deleted?: Date; // Date when the blackout was removed
	reason?: string;
};

export type AddBlackoutArgs = Pick<Blackout, "date" | "endDate" | "slot" | "reason">;

export type SiteEvent = {
	date: EventDate;
	created: Date;
	userId: UserId; // ID of the user who last modified the event
	deleted?: Date; // Date when the event was removed
	notes?: string;
};

export type UserEntry = {
	id: UserId;
	name: string; // Full name (real_name from Slack)
	displayName?: string; // Display name (display_name from Slack) - optional for backward compatibility
	created: Date;
	updated: Date;
	disabled?: boolean;
	teams: Team[] | "admin";
	email: string;
	image: string;
	// Access tokens (team and personal) we've already DM'd this user. Lets
	// rotation self-heal: if a current token isn't in here, the next login DMs
	// the new link.
	gateLinkSentTokens?: string[];
	// Granted by an admin ("Approve general gate access"). Only approved people
	// hold a personal gate link; nobody has one by default, so shared or
	// unverified accounts simply never get approved.
	generalAccessApproved?: boolean;
	// Granted along with it ("Approve without a team") to someone an admin knows
	// who isn't on a team: their display name may be just a name. Every other
	// name rule still applies, and revoking the approval clears this too.
	approvedWithoutTeam?: boolean;
	// When `name` and `displayName` were last taken from Slack's Web API.
	// Unset means they've never been verified there (sign-in alone can't see
	// the display name), so gate links are held.
	slackNamesSyncedAt?: Date;
	// The (full name, display name) pair we DM'd this person about fixing. Set
	// at all means they've been told: the scheduler DMs about names once per
	// person, for now, whatever they change them to afterwards.
	slackNameNudgeSentFor?: string;
};

/**
 * Per-team access token for tool integrations (currently just the gate).
 *
 * One link per team, shared among its members: anyone holding the URL can
 * use the tool during that team's reservation windows. Rotated on request
 * (team or admin); stored per season, so a new year starts with fresh links.
 */
export type TeamAccess = {
	team: TeamFull;
	/** URL-safe, readable label then random; goes in `${GATE_BASE_URL}/g/<token>`. */
	token: string;
	created: Date;
	/** When the token was last rotated (absent if never). */
	rotated?: Date;
	/** Who performed the last rotation: an admin or a team member (absent for the initial issue). */
	rotatedBy?: UserId;
};

/**
 * Per-person access token. Unlike a team link it isn't tied to reservations:
 * it works any day within site hours (see `src/server/access.ts`), so it is
 * issued only to approved members and must not be shared.
 */
export type PersonalAccess = {
	userId: UserId;
	/** URL-safe, readable label then random; goes in `${GATE_BASE_URL}/g/<token>`. */
	token: string;
	created: Date;
	/** When the token was last rotated (absent if never). */
	rotated?: Date;
	/** Who performed the last rotation: an admin or the owner (absent for the initial issue). */
	rotatedBy?: UserId;
};

/**
 * Where a person stands with general gate access, as shown to admins:
 * - `active`: approved, and their personal link exists
 * - `not_issued`: approved, link not created yet (issued on approval or sign-in)
 * - `not_approved`: no general gate access (the default)
 * - `invalid_name`: approved, but their Slack name doesn't parse, so the link is inactive
 * - `disabled`: the account is disabled
 */
export type PersonalAccessStatus = "active" | "not_issued" | "not_approved" | "invalid_name" | "disabled";

/** One point of the hourly forecast. Values are null where the provider has no data. */
export type WeatherSample = {
	time: number; // Epoch milliseconds
	temperature: number | null; // Celsius
	precipitationProbability: number | null; // 0-100, over the hour before `time`
	weatherCode: number | null; // WMO weather interpretation code
	isDay: boolean | null; // Whether it's daylight at `time`
};

export type WeatherForecast = {
	/** Resolved place, for display. Coordinates when the location was configured as coordinates. */
	location: string;
	updated: Date; // When the forecast was fetched
	/** Hourly samples in chronological order, limited to the hours around reservation time */
	samples: WeatherSample[];
};

/**
 * An FRC event at least one of our teams is registered for, from FIRST's FRC Events API.
 *
 * "Our teams" are the team numbers on the site's user accounts.
 */
export type FrcEvent = {
	season: number;
	/** FIRST's event code, e.g. "CASJ". Unique within a season. */
	code: string;
	name: string;
	/** FIRST's tournament type, e.g. "Regional", "DistrictEvent", "OffSeason" */
	type: string;
	/** Competition week, numbered as FIRST and The Blue Alliance show it (1 = Week 1, 0 = Week 0). Null outside the season's weeks (off-season, Championship). */
	week: number | null;
	/** First day, in the event's own time zone, as FIRST publishes it */
	start: EventDate;
	/** Last day, inclusive, in the event's own time zone */
	end: EventDate;
	venue: string;
	city: string;
	stateProv: string;
	country: string;
	website?: string;
	/** Our teams registered for it, ascending */
	teams: Team[];
};

/** The dates a competition week spans, from every event that week (ours or not) */
export type FrcSeasonWeek = { season: number; week: number; start: EventDate; end: EventDate };

export type FrcEventsSnapshot = {
	updated: Date; // When the snapshot was fetched
	/** Seasons FIRST has published events for, ascending */
	seasons: number[];
	weeks: FrcSeasonWeek[];
	/** Our teams' events, in order of start date */
	events: FrcEvent[];
};

export type Holiday = {
	id: string;
	name: string;
	date: EventDate;
	icon: string; // Emoji or icon identifier
	url?: string; // Optional URL for more info
	created?: Date; // Optional for system holidays
	userId?: UserId; // Optional for system holidays
	deleted?: Date;
};

/** What kind of problem a field issue report is about. */
export type FieldIssueKind =
	| "safety"
	| "repair_needed"
	| "repair_made"
	| "not_reset"
	| "game_pieces"
	| "left_behind"
	| "gate_access"
	| "pfms"
	| "other";

/**
 * One picture attached to a field issue report: either a photo from the reporter's device
 * or a frame the server grabbed from one of the shop's cameras when the report was filed.
 *
 * The bytes live on disk under `DATA_DIR/<year>/issues/<issueId>/<file>`; the record only
 * names the file.
 */
export type FieldIssueSnapshot = {
	id: string;
	source: "device" | "camera";
	/** Which camera, as labelled in `FIELD_CAMERAS`. Only for `camera` snapshots. */
	camera?: string;
	/** Filename inside the issue's directory, e.g. `3f2a…-camera.jpg`. Never a path. */
	file: string;
	contentType: string;
	/** Size on disk, in bytes. */
	bytes: number;
	taken: Date;
};

/**
 * A problem with the practice field, reported by whoever noticed it from the calendar.
 *
 * Reports are tied to the day and time slot whose button they came from: that's the
 * practice block the report is about, which is not always the one happening when it is
 * filed (a field that wasn't reset is noticed by the next team).
 */
export type FieldIssue = {
	id: string;
	kind: FieldIssueKind;
	date: EventDate;
	slot: TimeSlot;
	created: Date;
	/** Who filed it. */
	userId: UserId;
	/** The reporter's team, when they gave one. */
	team?: TeamFull;
	notes?: string;
	snapshots: FieldIssueSnapshot[];
	/** Set by an admin once the report has been dealt with. */
	resolved?: Date;
	resolvedBy?: UserId;
	resolution?: string;
	/** Set when an admin removed the report outright (it stays in the file, hidden). */
	deleted?: Date;
};

export type AddFieldIssueArgs = Pick<FieldIssue, "kind" | "date" | "slot" | "team" | "notes"> & {
	/** Grab a frame from each configured shop camera as well. Defaults to true. */
	captureCameras?: boolean;
};
