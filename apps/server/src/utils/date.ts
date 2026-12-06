import { z } from "zod";

export const CALENDAR_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates that a string is a real Gregorian calendar date in exact YYYY-MM-DD format.
 * Uses setUTCFullYear to handle years 0001-0099 without JavaScript's 1900+ year offset.
 */
export function isValidCalendarDate(value: string): boolean {
  if (!CALENDAR_DATE_REGEX.test(value)) {
    return false;
  }

  const [yearStr, monthStr, dayStr] = value.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);

  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Reusable Zod string schema validating YYYY-MM-DD format and real calendar existence.
 */
export function calendarDateSchema(fieldLabel = "Date") {
  return z
    .string()
    .regex(CALENDAR_DATE_REGEX, `${fieldLabel} must be in YYYY-MM-DD format`)
    .refine(isValidCalendarDate, {
      message: `${fieldLabel} must be a valid calendar date`,
    });
}
