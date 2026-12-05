import { describe, expect, it } from "vitest";
import {
  normalizeSearchQuery,
  resolveSearchPagination,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  SEARCH_MAX_QUERY_LENGTH,
} from "../../src/services/search.js";

describe("Search Service Pure Helpers (Unit - M9.1)", () => {
  describe("normalizeSearchQuery", () => {
    it("trims leading and trailing whitespace while preserving internal operators and phrases", () => {
      expect(normalizeSearchQuery("   login   bug  ")).toBe("login   bug");
      expect(normalizeSearchQuery('  "exact match" -ignored  ')).toBe('"exact match" -ignored');
      expect(normalizeSearchQuery("   \t\n  ")).toBe("");
    });
  });

  describe("resolveSearchPagination", () => {
    it("applies default limit and offset when omitted", () => {
      expect(resolveSearchPagination()).toEqual({
        limit: SEARCH_DEFAULT_LIMIT,
        offset: 0,
      });
    });

    it("clamps limit to SEARCH_MAX_LIMIT and rejects invalid or negative values", () => {
      expect(resolveSearchPagination({ limit: 100, offset: 5 })).toEqual({
        limit: SEARCH_MAX_LIMIT,
        offset: 5,
      });
      expect(resolveSearchPagination({ limit: 0, offset: -1 })).toEqual({
        limit: SEARCH_DEFAULT_LIMIT,
        offset: 0,
      });
      expect(resolveSearchPagination({ limit: 1.5, offset: Number.NaN })).toEqual({
        limit: SEARCH_DEFAULT_LIMIT,
        offset: 0,
      });
    });

    it("exposes expected search constant bounds", () => {
      expect(SEARCH_DEFAULT_LIMIT).toBe(20);
      expect(SEARCH_MAX_LIMIT).toBe(50);
      expect(SEARCH_MAX_QUERY_LENGTH).toBe(200);
    });
  });
});
