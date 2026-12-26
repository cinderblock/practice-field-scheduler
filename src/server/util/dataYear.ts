import { fieldToday } from "./slotTime";
import { isValidDate } from "./timeUtils";

/*
 * Scheduling data is filed under `DATA_DIR/<year>/`, and the server loads the current year's files. A
 * record dated in a year that isn't loaded would drop out of sight at the next restart, so these are
 * the limits on which dates may be stored. Years are the field's, not the server's: a container
 * running in UTC would otherwise move on to the new year in the afternoon of New Year's Eve.
 */

/** The current year at the field, as it appears in a date and in a data path. */
export function fieldYear(now = new Date()): string {
	return fieldToday(now).slice(0, 4);
}

/** The year after `fieldYear`. */
export function nextFieldYear(now = new Date()): string {
	return (Number(fieldYear(now)) + 1).toString().padStart(4, "0");
}

/** A date in the current year: all that blackouts, holidays, and field issue reports can be filed for. */
export function isThisYearsDate(date: string): boolean {
	return isValidDate(date) && date.startsWith(`${fieldYear()}-`);
}

/** A date reservations can be stored for: this year or, so the window can cross New Year, next year. */
export function isReservationDate(date: string): boolean {
	return isThisYearsDate(date) || (isValidDate(date) && date.startsWith(`${nextFieldYear()}-`));
}
