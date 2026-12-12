import { describe, expect, it } from "bun:test";
import { fixturesResolvers } from "../../../src/domains/fixtures/resolvers";
import { fixturesRepository } from "../../../src/domains/fixtures/repository";
import {
	buildCorePublication,
	buildSnapshotContext,
	buildTestCoreData,
	TestRedis,
} from "../../helpers/data-publication";

describe("fixturesRepository over canonical snapshots", () => {
	it("filters and paginates the full 380-fixture core dataset", async () => {
		const core = buildTestCoreData(1);
		const context = buildSnapshotContext(new TestRedis(buildCorePublication("2627", 7, core)));

		const eventFixtures = await fixturesRepository.listFixtures(context, { eventId: 1 }, 200, 0);
		const teamFixtures = await fixturesRepository.listFixtures(context, { teamId: 1 }, 200, 0);

		expect(eventFixtures).toHaveLength(10);
		expect(eventFixtures.every((fixture) => fixture.eventId === 1)).toBe(true);
		expect(teamFixtures).toHaveLength(38);
		expect(teamFixtures.every((fixture) => fixture.teamHId === 1 || fixture.teamAId === 1)).toBe(
			true
		);
	});

	it("reads the event schedule from the pinned core revision without a live publication", async () => {
		const core = buildTestCoreData(1);
		const redis = new TestRedis(buildCorePublication("2627", 7, core));
		const context = buildSnapshotContext(redis);
		const stages: string[] = [];
		Object.assign(context, {
			requestTiming: {
				start: (stage: string) => {
					stages.push(stage);
					return () => undefined;
				},
			},
		});

		const explicit = await fixturesRepository.getEventFixtures(context, 1);
		const current = await fixturesRepository.getCurrentFixtures(context);
		const resolved = await fixturesResolvers.Query.eventFixtures(
			undefined,
			{ eventId: 1 },
			context
		);

		expect(explicit).toEqual(current);
		expect(resolved).toEqual(explicit);
		expect(explicit).toHaveLength(10);
		expect(explicit.every((fixture) => fixture.eventId === 1)).toBe(true);
		expect(stages).toEqual(["fixtures.coreAcquisition"]);
	});

	it("fails closed for an unfinished current-event core score", async () => {
		const base = buildTestCoreData(1);
		const firstFixture = base.fixtures.find((fixture) => fixture.eventId === 1)!;
		const core = {
			...base,
			fixtures: base.fixtures.map((fixture) =>
				fixture.id === firstFixture.id
					? { ...fixture, started: true, teamHScore: 2, teamAScore: 0 }
					: fixture
			),
		};
		const context = buildSnapshotContext(new TestRedis(buildCorePublication("2627", 7, core)));

		const fixtures = await fixturesRepository.getEventFixtures(context, 1);

		expect(fixtures.find((fixture) => fixture.id === firstFixture.id)).toMatchObject({
			started: true,
			teamHScore: null,
			teamAScore: null,
		});
	});

	for (const [state, started, finishedProvisional, finished, showScore] of [
		["scheduled", false, false, false, false],
		["in progress", true, false, false, false],
		["provisional", true, true, false, true],
		["final", true, false, true, true],
	] as const) {
		it(`matches the current-event schedule across filters when ${state}`, async () => {
			const core = buildTestCoreData(2);
			const target = core.fixtures[10]!;
			Object.assign(target, {
				started,
				finishedProvisional,
				finished,
				teamHScore: 2,
				teamAScore: 0,
			});
			const context = buildSnapshotContext(new TestRedis(buildCorePublication("2627", 7, core)));
			const expected = (await fixturesRepository.getEventFixtures(context, 2))[0]!;
			expect(expected).toMatchObject({
				id: target.id,
				teamHScore: showScore ? 2 : null,
				teamAScore: showScore ? 0 : null,
			});
			for (const filter of [
				null,
				{ id: target.id },
				{ teamId: target.teamAId },
				{ eventId: 2 },
				{ finished },
			]) {
				const rows = await fixturesRepository.listFixtures(context, filter, 50, 0);
				expect(rows.find((row) => row.id === target.id)).toEqual(expected);
			}
			expect(target.teamHScore).toBe(2);
		});
	}

	it("only hides current scores when a page spans two gameweeks", async () => {
		const core = buildTestCoreData(2);
		for (const fixture of core.fixtures.slice(9, 11)) {
			Object.assign(fixture, { started: true, teamHScore: 0, teamAScore: 1 });
		}
		const context = buildSnapshotContext(new TestRedis(buildCorePublication("2627", 7, core)));
		const page = await fixturesResolvers.Query.fixtures(
			undefined,
			{ offset: 9, limit: 2 },
			context
		);
		expect(page.map((f) => [f.eventId, f.teamHScore, f.teamAScore])).toEqual([
			[1, 0, 1],
			[2, null, null],
		]);
	});

	it("does not treat an unassigned fixture as current when there is no current event", async () => {
		const core = buildTestCoreData(null);
		const fixture = core.fixtures[0]!;
		Object.assign(fixture, { eventId: null, teamHScore: 0, teamAScore: 0 });
		const context = buildSnapshotContext(new TestRedis(buildCorePublication("2627", 7, core)));
		const rows = await fixturesRepository.listFixtures(context, { id: fixture.id }, 1, 0);
		expect(rows[0]).toMatchObject({ eventId: null, teamHScore: 0, teamAScore: 0 });
	});

	it("returns an empty list for invalid event IDs without reading Redis", async () => {
		const context = buildSnapshotContext(new TestRedis());
		await expect(fixturesRepository.getEventFixtures(context, 0)).resolves.toEqual([]);
	});
});
