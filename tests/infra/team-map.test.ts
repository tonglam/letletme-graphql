import { describe, expect, it } from "bun:test";
import { fixturesResolvers } from "../../src/domains/fixtures/resolvers";
import { playersResolvers } from "../../src/domains/players/resolvers";
import { buildTeamMap } from "../../src/infra/team-map";
import {
	buildCorePublication,
	buildSnapshotContext,
	buildTestCoreData,
	TestRedis,
} from "../helpers/data-publication";

describe("team map core publication", () => {
	it("shares one team object per projection during parallel resolution, including context copies", async () => {
		const core = buildTestCoreData(1);
		const redis = new TestRedis(buildCorePublication("2627", 7, core));
		const context = { ...buildSnapshotContext(redis), requestScope: {} };
		const player = { teamId: 1 } as Parameters<typeof playersResolvers.Player.team>[0];
		const home = core.fixtures.find((fixture) => fixture.teamHId === 1)!;
		const away = core.fixtures.find((fixture) => fixture.teamAId === 1)!;
		const players = Array.from({ length: 100 }, () =>
			playersResolvers.Player.team(player, {}, { ...context })
		);
		const fixtures = Array.from({ length: 100 }, () => [
			fixturesResolvers.Fixture.homeTeam(home, {}, context),
			fixturesResolvers.Fixture.awayTeam(away, {}, { ...context }),
		]).flat();
		const [playerTeams, fixtureTeams] = await Promise.all([
			Promise.all(players),
			Promise.all(fixtures),
		]);
		expect(new Set(playerTeams).size).toBe(1);
		expect(new Set(fixtureTeams).size).toBe(1);
		expect(playerTeams[0]?.id).toBe(1);
		expect(fixtureTeams[0]).toEqual(playerTeams[0]);
		expect(fixtureTeams[0]).not.toBe(playerTeams[0]);
		const next = await playersResolvers.Player.team(player, {}, buildSnapshotContext(redis));
		expect(next).not.toBe(playerTeams[0]);
	});

	it("confines failed map builds to the originating request", async () => {
		const player = { teamId: 1 } as Parameters<typeof playersResolvers.Player.team>[0];
		const unavailable = buildSnapshotContext(new TestRedis());
		await expect(playersResolvers.Player.team(player, {}, unavailable)).rejects.toThrow();
		const healthy = buildSnapshotContext(new TestRedis(buildCorePublication()));
		expect((await playersResolvers.Player.team(player, {}, healthy))?.id).toBe(1);
	});

	it("preserves nullable preseason strength and request-pins the map", async () => {
		const core = buildTestCoreData(1);
		const context = buildSnapshotContext(new TestRedis(buildCorePublication("2627", 7, core)));

		const first = await buildTeamMap(context);
		const second = await buildTeamMap(context);

		expect(first).toEqual(second);
		expect(first.size).toBe(20);
		expect(first.get(1)?.strength).toBeNull();
		expect(first.get(1)?.position).toBe(1);
	});
});
