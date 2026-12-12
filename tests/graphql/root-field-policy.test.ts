import { describe, expect, it } from "bun:test";
import { LIGHTWEIGHT_CORE_FIELDS } from "../../src/graphql/root-field-policy";

describe("root field policy", () => {
	it("allows targeted teams and Redis notices without skipping Core for full-data roots", () => {
		expect(LIGHTWEIGHT_CORE_FIELDS.has("teams")).toBe(true);
		expect(LIGHTWEIGHT_CORE_FIELDS.has("miniProgramNotice")).toBe(true);
		expect(LIGHTWEIGHT_CORE_FIELDS.has("players")).toBe(false);
		expect(LIGHTWEIGHT_CORE_FIELDS.has("marketAvailabilityPage")).toBe(false);
	});

	it("classifies every My Tournament Review V2 root as lightweight", () => {
		for (const field of [
			"myTournamentReviewCatalog",
			"myTournamentGameweekReview",
			"myTournamentSeasonReview",
			"myTournamentReviewStatus",
		]) {
			expect(LIGHTWEIGHT_CORE_FIELDS.has(field)).toBe(true);
		}
	});

	it("keeps review cache reads independent from the Core publication", () => {
		// Review repositories pass their own settled semantic SHA to gqlCacheKey;
		// runtime-context must therefore not force an unrelated Core read.
		expect(LIGHTWEIGHT_CORE_FIELDS.has("myTournamentSeasonReviewSection")).toBe(true);
	});
});
