import { describe, expect, it } from "vitest";
import {
  CALENDAR_DATE_REGEX,
  calendarDateSchema,
  isValidCalendarDate,
} from "../../src/utils/date.js";

describe("Calendar Date Utility (M10 Stage 5)", () => {
  describe("CALENDAR_DATE_REGEX & isValidCalendarDate", () => {
    it("accepts valid standard, leap year, and boundary calendar dates", () => {
      const validDates = [
        "2026-01-01",
        "2026-06-15",
        "2026-12-31",
        "2024-02-29", // Gregorian leap year (divisible by 4)
        "2000-02-29", // Century leap year (divisible by 400)
        "0001-01-01", // Lower positive year boundary
        "9999-12-31", // Upper 4-digit year boundary
      ];

      for (const date of validDates) {
        expect(CALENDAR_DATE_REGEX.test(date)).toBe(true);
        expect(isValidCalendarDate(date), `${date} should be valid`).toBe(true);
      }
    });

    it("rejects impossible calendar dates, non-leap Feb 29, out-of-range fields, and invalid formats", () => {
      const invalidDates = [
        "2026-02-29", // Non-leap year
        "1900-02-29", // Century non-leap year (divisible by 100, not 400)
        "2026-02-30",
        "2026-02-31",
        "2026-04-31",
        "2026-06-31",
        "2026-09-31",
        "2026-11-31",
        "2026-00-10",
        "2026-13-01",
        "2026-05-00",
        "2026-05-32",
        "0000-01-01",
        "2026-2-5", // Unpadded month/day
        "2026-05-10T00:00:00Z", // ISO timestamp
        " 2026-05-10",
        "2026-05-10 ",
        "",
        "   ",
        "not-a-date",
        "2026/05/10",
      ];

      for (const date of invalidDates) {
        expect(isValidCalendarDate(date), `${date} should be invalid`).toBe(false);
      }
    });
  });

  describe("calendarDateSchema", () => {
    it("accepts valid calendar dates and preserves string value", () => {
      const schema = calendarDateSchema("Due date");
      expect(schema.parse("2024-02-29")).toBe("2024-02-29");
      expect(schema.parse("2026-11-30")).toBe("2026-11-30");
    });

    it("emits exact format and calendar error messages using fieldLabel", () => {
      const dueDateSchema = calendarDateSchema("Due date");
      const dueBeforeSchema = calendarDateSchema("dueBefore");

      const badFormat = dueDateSchema.safeParse("2026-2-5");
      expect(badFormat.success).toBe(false);
      if (!badFormat.success) {
        expect(badFormat.error.issues[0]?.message).toBe(
          "Due date must be in YYYY-MM-DD format"
        );
      }

      const badCalendar = dueBeforeSchema.safeParse("2026-02-29");
      expect(badCalendar.success).toBe(false);
      if (!badCalendar.success) {
        expect(badCalendar.error.issues[0]?.message).toBe(
          "dueBefore must be a valid calendar date"
        );
      }
    });
  });
});
