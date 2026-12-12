import { beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { graphql } from "graphql";
import { schema } from "../../../src/graphql/schema";
import {
	calcLivePointsForEntriesV2,
	calcLivePointsByEntryV2,
	calculateLineup,
	clearLivePointsV2Lkg,
	EVENT_PLAYER_IDENTITY_SQL,
	isValidEventLiveCheckpointPayload,
	loadLiveSnapshotMetaV2,
	readLivePublicationV2,
	readLivePublicationByRefV2,
	type EventLiveRow,
} from "../../../src/domains/entry-live/v2-service";
import type { CorePlayerData } from "../../../src/infra/data-snapshot";
import {
	buildCorePublication,
	buildSnapshotContext,
	buildTestCoreData,
	buildTestEventLives,
	TestRedis,
	toPublicationFixture,
} from "../../helpers/data-publication";

const canonicalize = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.keys(value as Record<string, unknown>)
				.sort()
				.map((key) => [key, canonicalize((value as Record<string, unknown>)[key])])
		);
	}
	return value;
};

const canonicalJson = (value: unknown): string => JSON.stringify(canonicalize(value));
const hash = (value: unknown): string =>
	createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");

const publicationId = (suffix: string): string =>
	`00000000-0000-4000-8000-${suffix.padStart(12, "0")}`;

const buildV2Redis = (
	options: {
		sourceCheckedAt?: string;
		entrySourceCheckedAt?: string;
		previous?: boolean;
		state?:
			| "PRE_DEADLINE"
			| "PICKS_WAIT"
			| "PICKS_PROBE"
			| "PICKS_SYNC"
			| "LIVE_ACTIVE"
			| "BETWEEN_FIXTURES"
			| "DAY_SETTLING"
			| "GW_REVIEW"
			| "FINALIZED";
		expectedNextCheckAt?: string | null;
	} = {}
) => {
	const core = buildTestCoreData(1, {
		fixtures: buildTestCoreData(1).fixtures.map((fixture, index) =>
			fixture.eventId === 1 && index === 0 ? { ...fixture, started: true, minutes: 45 } : fixture
		),
	});
	const eventLives = buildTestEventLives(core, 1).map((row, index) =>
		index === 2 ? { ...row, minutes: 90, starts: true, totalPoints: 8 } : row
	);
	const fixtures = core.fixtures
		.filter((fixture) => fixture.eventId === 1)
		.map(toPublicationFixture);
	const sourceCheckedAt = options.sourceCheckedAt ?? new Date().toISOString();
	const entrySourceCheckedAt = options.entrySourceCheckedAt ?? sourceCheckedAt;
	const revisions = {
		lifecycle: { revision: hash({ lifecycle: "LIVE_ACTIVE" }), contentUpdatedAt: sourceCheckedAt },
		fixtureIdentity: { revision: hash(fixtures), contentUpdatedAt: sourceCheckedAt },
		scoreCore: {
			revision: hash(
				eventLives.map((row) => ({
					eventId: row.eventId,
					elementId: row.elementId,
					minutes: row.minutes,
					starts: row.starts,
					totalPoints: row.totalPoints,
				}))
			),
			contentUpdatedAt: sourceCheckedAt,
		},
		displayStats: { revision: hash(eventLives), contentUpdatedAt: sourceCheckedAt },
		explain: {
			revision: hash(eventLives.map((row) => ({ elementId: row.elementId, fixtureBreakdown: [] }))),
			contentUpdatedAt: sourceCheckedAt,
		},
		rules: {
			revision: hash({ rules: "live-points-v2-rules-1" }),
			contentUpdatedAt: sourceCheckedAt,
		},
	};
	const redis = new TestRedis(buildCorePublication("2627", 7, core));
	const addGlobal = (generation: number, id: string): string => {
		const eventLiveKey = `llm:data:v2:fpl:live:2627:1:${generation}:eventLive`;
		const fixtureKey = `llm:data:v2:fpl:live:2627:1:${generation}:fixtures`;
		const eventLivePayload = canonicalJson(eventLives);
		const fixturePayload = canonicalJson(fixtures);
		redis.values.set(eventLiveKey, eventLivePayload);
		redis.values.set(fixtureKey, fixturePayload);
		redis.values.set(
			`${eventLiveKey}:meta`,
			`${eventLives.length}|${Buffer.byteLength(eventLivePayload)}|${hash(eventLives)}`
		);
		redis.values.set(
			`${fixtureKey}:meta`,
			`${fixtures.length}|${Buffer.byteLength(fixturePayload)}|${hash(fixtures)}`
		);
		redis.values.set(
			`llm:data:v2:fpl:live:2627:1:${options.previous ? "previous" : "active"}`,
			JSON.stringify({
				contractVersion: "live-points-v2",
				publicationId: publicationId(id),
				generation,
				season: "2627",
				eventId: 1,
				state: options.state ?? "LIVE_ACTIVE",
				sourceCheckedAt,
				publishedAt: sourceCheckedAt,
				checkpointedAt: null,
				expectedNextCheckAt: options.expectedNextCheckAt ?? null,
				revisions,
				items: {
					eventLive: {
						name: "eventLive",
						key: eventLiveKey,
						type: "string",
						count: eventLives.length,
						bytes: Buffer.byteLength(eventLivePayload),
						sha256: hash(eventLives),
					},
					fixtures: {
						name: "fixtures",
						key: fixtureKey,
						type: "string",
						count: fixtures.length,
						bytes: Buffer.byteLength(fixturePayload),
						sha256: hash(fixtures),
					},
				},
			})
		);
		return id;
	};

	const picks = [
		{ element: 1, position: 1, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 2, position: 2, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 6, position: 3, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 10, position: 4, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 3, position: 5, multiplier: 1, isCaptain: true, isViceCaptain: false },
		{ element: 7, position: 6, multiplier: 1, isCaptain: false, isViceCaptain: true },
		{ element: 11, position: 7, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 15, position: 8, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 19, position: 9, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 4, position: 10, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 8, position: 11, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 12, position: 12, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 16, position: 13, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 20, position: 14, multiplier: 1, isCaptain: false, isViceCaptain: false },
		{ element: 24, position: 15, multiplier: 1, isCaptain: false, isViceCaptain: false },
	] as const;
	const input = {
		contractVersion: "live-points-v2",
		season: "2627",
		eventId: 1,
		entryId: 6953,
		picksBase: {
			revision: hash({ picks, chip: null, transferCost: 4 }),
			contentUpdatedAt: entrySourceCheckedAt,
			picks,
			chip: null,
			transferCost: 4,
		},
		previousTotals: null,
		officialAdjustment: null,
		finalResult: null,
	};
	const inputPayload = canonicalJson(input);
	const inputKey = "llm:data:v2:fpl:entry-live:2627:1:6953:1:input";
	redis.values.set(inputKey, inputPayload);
	redis.values.set(`${inputKey}:meta`, `15|${Buffer.byteLength(inputPayload)}|${hash(input)}`);
	redis.values.set(
		"llm:data:v2:fpl:entry-live:2627:1:6953:active",
		JSON.stringify({
			contractVersion: "live-points-v2",
			publicationId: publicationId("6953"),
			generation: 1,
			season: "2627",
			eventId: 1,
			entryId: 6953,
			state: "PROVISIONAL",
			sourceCheckedAt: entrySourceCheckedAt,
			publishedAt: sourceCheckedAt,
			checkpointedAt: null,
			expectedNextCheckAt: null,
			item: {
				name: "input",
				key: inputKey,
				type: "string",
				count: 15,
				bytes: Buffer.byteLength(inputPayload),
				sha256: hash(input),
			},
		})
	);
	addGlobal(1, "1");
	return redis;
};

const checkpointFixture = (final = false) => {
	const source = "2026-10-11T10:00:00.123800Z";
	const redis = buildV2Redis({ state: final ? "FINALIZED" : "LIVE_ACTIVE" });
	const key = "llm:data:v2:fpl:entry-live:2627:1:6953:active";
	const active = JSON.parse(redis.values.get(key)!) as {
		publicationId: string;
		item: { key: string };
	};
	const entry = JSON.parse(redis.values.get(active.item.key)!) as {
		picksBase: { picks: Array<{ element: number; multiplier: number }> };
	};
	redis.values.delete(key);
	const picks = entry.picksBase.picks;
	const facts = { picks, chip: null, transferCount: 2, transferCost: 4 };
	const base = { ...facts, reportedEventPoints: 16 };
	const revision = hash({ ...base, assistantManagerPoints: null });
	const score = { eventPoints: 16, totalPoints: 112 };
	const multipliers = picks.map(({ element, multiplier }) => ({ element, multiplier }));
	const finalResult = final
		? {
				revision: hash({ dataCheckedAt: source, score, picks, automaticSubs: [] }),
				picks,
				score,
				automaticSubs: [],
			}
		: null;
	const officialAdjustment = final
		? {
				revision: hash({ dataCheckedAt: source, multipliers, automaticSubs: [] }),
				multipliers,
				automaticSubs: [],
			}
		: null;
	const input = {
		...entry,
		picksBase: { ...base, revision, contentUpdatedAt: source },
		finalResult,
		officialAdjustment,
	};
	const row = {
		entry_id: 6953,
		publication_id: active.publicationId,
		generation: "2",
		state: "COMPLETE",
		row_count: 15,
		content_sha256: hash(facts),
		picks_base_revision: revision,
		input_payload: input,
		source_checked_at: source,
		content_updated_at: source,
		checkpointed_at: source,
		picks_match: true,
		chip: null,
		transfers: 2,
		transfers_cost: 4,
		final_picks: final ? picks : null,
		final_event_points: final ? 16 : null,
		final_total_points: final ? 112 : null,
		final_automatic_substitutions: final ? [] : null,
		final_source_checked_at: final ? source : null,
		data_checked_at: final ? source : null,
	};
	const context = buildSnapshotContext(redis, {
		databaseQuery: async (sql) => ({
			rows: String(sql).includes("competition.entry_event_pick_heads") ? [row] : [],
		}),
	});
	return { row, context };
};

describe("Data V2 entry checkpoint identities", () => {
	beforeEach(() => clearLivePointsV2Lkg());
	it("accepts the distinct Data row and base hashes in single and batch reads", async () => {
		const { row, context } = checkpointFixture();
		expect(row.content_sha256).not.toBe(row.picks_base_revision);
		const single = await calcLivePointsByEntryV2(context, 1, 6953);
		expect(single.availability).toBe("READY");
		expect(single.snapshot.revisions.picksBase).toBe(row.picks_base_revision);
		expect(single.pickList).toHaveLength(15);
		clearLivePointsV2Lkg();
		const batch = await calcLivePointsForEntriesV2(checkpointFixture().context, 1, [6953]);
		expect(batch.results.get(6953)?.availability).toBe("READY");
		expect(batch.results.get(6953)?.snapshot.revisions.picksBase).toBe(row.picks_base_revision);
	});
	it("retains the published FINAL revisions only with matching final evidence", async () => {
		const { row, context } = checkpointFixture(true);
		const result = await calcLivePointsByEntryV2(context, 1, 6953);
		expect(result.availability).toBe("READY");
		expect(result.score.eventPoints).toBe(16);
		expect(result.snapshot.revisions.finalResult).toBe(row.input_payload.finalResult!.revision);
		expect(result.snapshot.revisions.officialAdjustment).toBe(
			row.input_payload.officialAdjustment!.revision
		);
		clearLivePointsV2Lkg();
		const mismatch = checkpointFixture(true);
		mismatch.row.final_event_points = 17;
		expect((await calcLivePointsByEntryV2(mismatch.context, 1, 6953)).availability).not.toBe(
			"READY"
		);
	});
	it.each(["finalResult", "officialAdjustment"] as const)(
		"rejects a retained %s revision that does not authenticate its evidence",
		async (field) => {
			const { row, context } = checkpointFixture(true);
			row.input_payload[field]!.revision = "f".repeat(64);
			const result = await calcLivePointsByEntryV2(context, 1, 6953);
			expect(result.availability).not.toBe("READY");
			expect(result.pickList).toHaveLength(0);
		}
	);
	it("rejects FINAL when the durable data_checked_at moves within the millisecond", async () => {
		const { row, context } = checkpointFixture(true);
		row.data_checked_at = "2026-10-11T10:00:00.123799Z";
		expect((await calcLivePointsByEntryV2(context, 1, 6953)).availability).not.toBe("READY");
	});
	it("checks the producer's millisecond rebuild and frozen adjustment independently", async () => {
		const { row, context } = checkpointFixture(true);
		const dataCheckedAt = new Date(row.data_checked_at!).toISOString();
		const final = row.input_payload.finalResult!;
		const adjustment = row.input_payload.officialAdjustment!;
		adjustment.revision = hash({
			dataCheckedAt,
			multipliers: adjustment.multipliers,
			automaticSubs: adjustment.automaticSubs,
		});
		expect((await calcLivePointsByEntryV2(context, 1, 6953)).availability).toBe("READY");
		clearLivePointsV2Lkg();
		final.revision = hash({
			dataCheckedAt,
			score: final.score,
			picks: final.picks,
			automaticSubs: final.automaticSubs,
		});
		const result = await calcLivePointsByEntryV2(context, 1, 6953);
		expect(result.availability).toBe("READY");
		expect(result.snapshot.revisions.finalResult).toBe(final.revision);
		expect(result.snapshot.revisions.officialAdjustment).toBe(adjustment.revision);
	});
	it("rejects incomplete, mixed or stale durable inputs", async () => {
		const { row } = checkpointFixture();
		const payload = row.input_payload;
		for (const mutation of [
			{ input_payload: null },
			{ input_payload: { ...payload, entryId: 6954 } },
			{
				input_payload: { ...payload, picksBase: { ...payload.picksBase, reportedEventPoints: 68 } },
			},
			{ content_sha256: row.picks_base_revision },
			{ picks_base_revision: row.content_sha256 },
			{ picks_match: false },
			{ row_count: 14 },
			{ transfers: 1 },
			{ transfers_cost: null },
			{
				input_payload: {
					...payload,
					picksBase: {
						...payload.picksBase,
						picks: payload.picksBase.picks.map((p, i) => (i === 1 ? { ...p, multiplier: 2 } : p)),
					},
				},
			},
			{ generation: 0 },
		]) {
			clearLivePointsV2Lkg();
			const sample = checkpointFixture();
			Object.assign(sample.row, mutation);
			const result = await calcLivePointsByEntryV2(sample.context, 1, 6953);
			expect(result.availability).not.toBe("READY");
			expect(result.pickList).toHaveLength(0);
		}
	});
});

describe("Live Points V2 projection", () => {
	it("keeps a pending first bench player ahead of a later played substitute", () => {
		const playerTypes = [1, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 1, 3, 2, 2] as const;
		const teamIds = playerTypes.map((_, index) => index + 1);
		const picks = playerTypes.map((_, index) => {
			const position = index + 1;
			return {
				element: 100 + position,
				position,
				multiplier: position <= 11 ? 1 : 0,
				isCaptain: position === 1,
				isViceCaptain: position === 2,
			};
		}) as Parameters<typeof calculateLineup>[0];
		const players = new Map<number, CorePlayerData>(
			playerTypes.map((type, index) => {
				const id = 101 + index;
				const teamId = teamIds[index]!;
				return [
					id,
					{
						id,
						code: id,
						type,
						teamId,
						price: 0,
						startPrice: 0,
						firstName: null,
						secondName: null,
						webName: `Player ${id}`,
						totalPoints: 0,
						selectedByPercent: null,
					},
				] as const;
			})
		);
		const live = (elementId: number, minutes: number): EventLiveRow => ({
			eventId: 1,
			elementId,
			minutes,
			goalsScored: 0,
			assists: 0,
			cleanSheets: 0,
			goalsConceded: 0,
			ownGoals: 0,
			penaltiesSaved: 0,
			penaltiesMissed: 0,
			yellowCards: 0,
			redCards: 0,
			saves: 0,
			bonus: 0,
			bps: 0,
			defensiveContribution: 0,
			starts: minutes > 0,
			expectedGoals: null,
			expectedAssists: null,
			expectedGoalInvolvements: null,
			expectedGoalsConceded: null,
			inDreamTeam: false,
			totalPoints: 0,
			fixtureBreakdown: [],
		});
		const liveByElement = new Map<number, EventLiveRow>(
			picks.map((pick) => [pick.element, live(pick.element, 90)])
		);
		// Three starting defenders are still pending. João Pedro is a confirmed
		// no-show, while Groß is the pending first outfield substitute and Ajer
		// is the later substitute who has already played.
		for (const position of [2, 3, 4]) liveByElement.set(100 + position, live(100 + position, 0));
		liveByElement.set(111, live(111, 0));
		liveByElement.set(112, live(112, 0));
		liveByElement.set(113, live(113, 0));
		liveByElement.set(115, live(115, 0));
		const fixture = (teamH: number, teamA: number, finished: boolean) => ({
			id: teamH * 100 + teamA,
			code: teamH * 100 + teamA,
			event: 1,
			finished,
			finishedProvisional: false,
			kickoffTime: "2026-08-25T10:00:00.000Z",
			minutes: finished ? 90 : 0,
			started: finished,
			teamH,
			teamA,
			teamHScore: finished ? 1 : null,
			teamAScore: finished ? 1 : null,
			teamHDifficulty: 3,
			teamADifficulty: 3,
		});
		const fixtures = teamIds.map((teamId) =>
			fixture(teamId, 1000 + teamId, ![2, 3, 4, 12, 13].includes(teamId))
		) as Parameters<typeof calculateLineup>[4];

		const result = calculateLineup(picks, players, liveByElement, "NONE", fixtures);

		expect(result.autoSubs.get(113)).toBe(111);
		expect(result.active.has(113)).toBe(true);
		expect(result.active.has(114)).toBe(false);
	});

	it("requires event-live checkpoint payload evidence to match its metadata", () => {
		const eventLives = buildTestEventLives(buildTestCoreData(1), 1);
		const payload = canonicalJson(eventLives);
		const bytes = Buffer.byteLength(payload, "utf8");
		const checksum = hash(eventLives);

		expect(
			isValidEventLiveCheckpointPayload(eventLives, 1, checksum, eventLives.length, bytes)
		).toBe(true);
		expect(
			isValidEventLiveCheckpointPayload(eventLives, 1, checksum, eventLives.length + 1, bytes)
		).toBe(false);
		expect(
			isValidEventLiveCheckpointPayload(eventLives, 1, checksum, eventLives.length, bytes + 1)
		).toBe(false);
		expect(
			isValidEventLiveCheckpointPayload(eventLives, 1, "f".repeat(64), eventLives.length, bytes)
		).toBe(false);
	});

	it("requires the GW1 baseline only for the GW1 identity publication", () => {
		expect(EVENT_PLAYER_IDENTITY_SQL).toContain(
			"AND (publication.event_id <> 1 OR publication.baseline_verified_at IS NOT NULL)"
		);
		expect(EVENT_PLAYER_IDENTITY_SQL).not.toMatch(
			/\n\s+AND publication\.baseline_verified_at IS NOT NULL/
		);
	});

	beforeEach(() => clearLivePointsV2Lkg());

	it("returns one complete same-event 15-pick projection without a Data/FPL request", async () => {
		clearLivePointsV2Lkg();
		const context = buildSnapshotContext(buildV2Redis());
		const result = await calcLivePointsByEntryV2(context, 1, 6953);
		expect(result.availability).toBe("READY");
		expect(result.pickList).toHaveLength(15);
		expect(new Set(result.pickList.map((pick) => pick.element)).size).toBe(15);
		expect(result.score.netEventPoints).toBe(result.score.eventPoints - 4);
		expect(result.score.totalPoints).toBeNull();
		expect(result.score.revisions.input).not.toBe("unavailable");
		expect(result.pickList.find((pick) => pick.element === 1)).toMatchObject({
			elementTypeName: "GKP",
			playStatus: 2,
		});
		expect(result.pickList.find((pick) => pick.element === 15)?.playStatus).toBe(1);
	});

	it("does not apply the 30-second live heartbeat budget to immutable picks", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis({
			sourceCheckedAt: new Date().toISOString(),
			entrySourceCheckedAt: "2026-08-01T00:00:00.000Z",
		});
		const result = await calcLivePointsByEntryV2(buildSnapshotContext(redis), 1, 6953);
		expect(result.availability).toBe("READY");
		expect(result.delivery.state).toBe("DEGRADED");
		expect(result.delivery.reasonCodes).toContain("ENTRY_METADATA_UNAVAILABLE");
		expect(result.score.times.sourceCheckedAt).toBe(result.snapshot.times.sourceCheckedAt);
	});

	it("uses the producer cadence boundary between fixtures", async () => {
		clearLivePointsV2Lkg();
		const sourceCheckedAt = new Date(Date.now() - 60_000).toISOString();
		const expectedNextCheckAt = new Date(Date.now() + 4 * 60_000).toISOString();
		const redis = buildV2Redis({
			sourceCheckedAt,
			expectedNextCheckAt,
			state: "BETWEEN_FIXTURES",
		});
		const context = buildSnapshotContext(redis);
		const result = await calcLivePointsByEntryV2(context, 1, 6953);
		const snapshot = await loadLiveSnapshotMetaV2(context, 1);

		expect(result.availability).toBe("READY");
		expect(snapshot?.delivery.state).toBe("FRESH");
		expect(snapshot?.delivery.reasonCodes).not.toContain("SOURCE_OLDER_THAN_30_SECONDS");
		expect(result.score.times.staleAt).toBe(expectedNextCheckAt);
		expect(snapshot?.times.staleAt).toBe(expectedNextCheckAt);
	});

	it("marks a cadence publication stale only after its expected check", async () => {
		clearLivePointsV2Lkg();
		const sourceCheckedAt = new Date(Date.now() - 6 * 60_000).toISOString();
		const expectedNextCheckAt = new Date(Date.now() - 60_000).toISOString();
		const redis = buildV2Redis({
			sourceCheckedAt,
			expectedNextCheckAt,
			state: "BETWEEN_FIXTURES",
		});
		const context = buildSnapshotContext(redis);
		const result = await calcLivePointsByEntryV2(context, 1, 6953);
		const snapshot = await loadLiveSnapshotMetaV2(context, 1);

		expect(snapshot?.delivery.state).toBe("STALE");
		expect(snapshot?.delivery.reasonCodes).toContain("SOURCE_PAST_EXPECTED_REFRESH");
		expect(result.score.times.staleAt).toBe(expectedNextCheckAt);
	});

	it("falls back from a corrupt current pointer to the previous complete publication", async () => {
		const redis = buildV2Redis({ previous: true });
		redis.values.set("llm:data:v2:fpl:live:2627:1:active", "not-json");
		const meta = await loadLiveSnapshotMetaV2(buildSnapshotContext(redis), 1);
		expect(meta?.delivery.servedFrom).toBe("REDIS_PREVIOUS");
		expect(meta?.delivery.state).toBe("DEGRADED");
	});

	it("fails closed when a payload metadata tuple is tampered", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		redis.values.set(
			"llm:data:v2:fpl:live:2627:1:1:eventLive:meta",
			"0|0|0000000000000000000000000000000000000000000000000000000000000000"
		);
		const result = await calcLivePointsByEntryV2(buildSnapshotContext(redis), 1, 6953);
		expect(result.availability).toBe("UNAVAILABLE");
		expect(result.pickList).toHaveLength(0);
	});

	it("rejects a checksum-valid event-live payload with an incomplete player roster", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		const itemKey = "llm:data:v2:fpl:live:2627:1:1:eventLive";
		const activeKey = "llm:data:v2:fpl:live:2627:1:active";
		// Remove an authoritative player who is not in entry 6953. The global
		// publication must still fail closed before the entry projection runs.
		const truncated = (
			JSON.parse(redis.values.get(itemKey)!) as Array<{ elementId: number }>
		).filter((row) => row.elementId !== 5);
		const payload = canonicalJson(truncated);
		const checksum = hash(truncated);
		redis.values.set(itemKey, payload);
		redis.values.set(
			`${itemKey}:meta`,
			`${truncated.length}|${Buffer.byteLength(payload)}|${checksum}`
		);
		const manifest = JSON.parse(redis.values.get(activeKey)!) as {
			items: { eventLive: { count: number; bytes: number; sha256: string } };
		};
		manifest.items.eventLive = {
			count: truncated.length,
			bytes: Buffer.byteLength(payload),
			sha256: checksum,
		};
		redis.values.set(activeKey, JSON.stringify(manifest));

		const result = await calcLivePointsByEntryV2(buildSnapshotContext(redis), 1, 6953);
		expect(result.availability).toBe("UNAVAILABLE");
		expect(result.delivery.state).toBe("UNAVAILABLE");
		expect(result.pickList).toHaveLength(0);
	});

	it("keeps a producer-validated historical roster after the current Core roster grows", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		const baseCore = buildTestCoreData(2);
		const currentCore = {
			...baseCore,
			players: [
				...baseCore.players,
				{
					...baseCore.players[0]!,
					id: 999,
					code: 10_999,
					firstName: "New",
					secondName: "Signing",
					webName: "New Signing",
				},
			],
		};
		for (const [key, value] of buildCorePublication("2627", 8, currentCore).store) {
			redis.values.set(key, value);
		}
		let databaseCalls = 0;
		const result = await calcLivePointsByEntryV2(
			buildSnapshotContext(redis, {
				dataRevision: "core-8",
				databaseQuery: async () => {
					databaseCalls += 1;
					throw new Error("Historical live roster must not query mutable snapshot scope");
				},
			}),
			1,
			6953
		);

		expect(result.availability).toBe("READY");
		expect(result.pickList).toHaveLength(15);
		expect(databaseCalls).toBe(0);
	});

	it("keeps the exact same-event projection in process LKG while Redis and PostgreSQL are down", async () => {
		clearLivePointsV2Lkg();
		const firstContext = buildSnapshotContext(buildV2Redis());
		const first = await calcLivePointsByEntryV2(firstContext, 1, 6953);
		const unavailableRedis = {
			get: async () => {
				throw new Error("redis down");
			},
			mget: async () => {
				throw new Error("redis down");
			},
		} as never;
		const context = buildSnapshotContext(unavailableRedis, {
			databaseQuery: async () => {
				throw new Error("postgres down");
			},
		});
		const result = await calcLivePointsByEntryV2(context, 1, 6953);
		expect(result.availability).toBe("READY");
		expect(result.delivery.state).toBe("DEGRADED");
		expect(result.delivery.servedFrom).toBe("PROCESS_LKG");
		expect(result.entry).toBe(first.entry);
		expect(result.event).toBe(first.event);
		expect(result.pickList).toHaveLength(15);
	});

	it("keeps a complete same-event projection renderable when player metadata is down", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		const warm = await calcLivePointsByEntryV2(buildSnapshotContext(redis), 1, 6953);
		expect(warm.availability).toBe("READY");
		for (const key of [...redis.values.keys()]) {
			if (key.startsWith("llm:data:fpl:core:2627:")) redis.values.delete(key);
		}
		const result = await calcLivePointsByEntryV2(
			buildSnapshotContext(redis, {
				databaseQuery: async () => {
					throw new Error("postgres down");
				},
			}),
			1,
			6953
		);
		expect(result.availability).toBe("READY");
		expect(result.delivery.state).toBe("DEGRADED");
		expect(result.delivery.reasonCodes).toContain("CORE_IDENTITY_UNAVAILABLE");
		expect(result.pickList).toHaveLength(15);
	});

	it("reads an exact league publication from Redis before consulting PostgreSQL", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		const active = JSON.parse(redis.values.get("llm:data:v2:fpl:live:2627:1:active")!) as {
			publicationId: string;
			generation: number;
		};
		let databaseCalls = 0;
		const result = await readLivePublicationByRefV2(
			buildSnapshotContext(redis, {
				databaseQuery: async () => {
					databaseCalls += 1;
					throw new Error("postgres down");
				},
			}),
			1,
			{ publicationId: active.publicationId, generation: active.generation }
		);
		expect(result?.servedFrom).toBe("REDIS_CURRENT");
		expect(databaseCalls).toBe(0);
	});

	it("falls back to the exact PostgreSQL checkpoint after Redis misses", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		const active = JSON.parse(redis.values.get("llm:data:v2:fpl:live:2627:1:active")!) as {
			publicationId: string;
			generation: number;
			state: string;
			sourceCheckedAt: string;
			publishedAt: string;
			revisions: unknown;
			items: {
				eventLive: { key: string; count: number; bytes: number; sha256: string };
				fixtures: { key: string; count: number; bytes: number; sha256: string };
			};
		};
		const eventLives = JSON.parse(redis.values.get(active.items.eventLive.key)!) as unknown[];
		const fixtures = JSON.parse(redis.values.get(active.items.fixtures.key)!) as unknown[];
		const checkpoint = {
			publication_id: active.publicationId,
			generation: active.generation,
			state: active.state,
			source_checked_at: active.sourceCheckedAt,
			published_at: active.publishedAt,
			checkpointed_at: active.sourceCheckedAt,
			expected_next_check_at: null,
			revisions: active.revisions,
			event_live: eventLives,
			fixtures,
			event_live_bytes: active.items.eventLive.bytes,
			fixtures_bytes: active.items.fixtures.bytes,
			event_live_sha256: active.items.eventLive.sha256,
			fixtures_sha256: active.items.fixtures.sha256,
			event_live_count: active.items.eventLive.count,
			fixtures_count: active.items.fixtures.count,
		};
		const newerCheckpoint = {
			...checkpoint,
			publication_id: publicationId("999"),
			generation: active.generation + 1,
		};
		for (const key of [...redis.values.keys()]) {
			if (key.startsWith("llm:data:v2:fpl:live:2627:1:")) redis.values.delete(key);
		}
		const databaseCalls: Array<{ sql: string; values: unknown[] }> = [];
		const result = await readLivePublicationByRefV2(
			buildSnapshotContext(redis, {
				databaseQuery: async (sql, values) => {
					const call = { sql: String(sql), values: values as unknown[] };
					databaseCalls.push(call);
					const exactQuery = call.sql.includes("publication_id = $3");
					const exactValues = call.values[2] === active.publicationId;
					return { rows: [exactQuery && exactValues ? checkpoint : newerCheckpoint] };
				},
			}),
			1,
			{ publicationId: active.publicationId, generation: active.generation }
		);

		expect(result?.servedFrom).toBe("POSTGRES_CHECKPOINT");
		expect(databaseCalls).toHaveLength(1);
		expect(databaseCalls[0]?.sql).toContain("publication_id = $3");
		expect(databaseCalls[0]?.values).toEqual([2026, 1, active.publicationId, active.generation]);
	});

	it("rejects an exact Redis publication with an incomplete expected roster", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		const itemKey = "llm:data:v2:fpl:live:2627:1:1:eventLive";
		const activeKey = "llm:data:v2:fpl:live:2627:1:active";
		const truncated = (
			JSON.parse(redis.values.get(itemKey)!) as Array<{ elementId: number }>
		).filter((row) => row.elementId !== 5);
		const payload = canonicalJson(truncated);
		const checksum = hash(truncated);
		redis.values.set(itemKey, payload);
		redis.values.set(
			`${itemKey}:meta`,
			`${truncated.length}|${Buffer.byteLength(payload)}|${checksum}`
		);
		const manifest = JSON.parse(redis.values.get(activeKey)!) as {
			items: { eventLive: { count: number; bytes: number; sha256: string } };
		};
		manifest.items.eventLive = {
			count: truncated.length,
			bytes: Buffer.byteLength(payload),
			sha256: checksum,
		};
		redis.values.set(activeKey, JSON.stringify(manifest));
		const active = JSON.parse(redis.values.get(activeKey)!) as {
			publicationId: string;
			generation: number;
		};
		const result = await readLivePublicationByRefV2(buildSnapshotContext(redis), 1, {
			publicationId: active.publicationId,
			generation: active.generation,
		});
		expect(result).toBeNull();
	});

	it("retains validated exact LKG when current fixture coverage fails", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		const warm = await readLivePublicationV2(buildSnapshotContext(redis), 1);
		expect(warm?.servedFrom).toBe("REDIS_CURRENT");
		const core = buildTestCoreData(1);
		core.fixtures.push({ ...core.fixtures[0]!, id: 999, eventId: 1 });
		for (const [key, value] of buildCorePublication("2627", 8, core).store)
			redis.values.set(key, value);
		const result = await readLivePublicationByRefV2(
			buildSnapshotContext(redis, { dataRevision: "core-8" }),
			1,
			{
				publicationId: warm!.publication.publicationId,
				generation: warm!.publication.generation,
			}
		);
		expect(result?.servedFrom).toBe("PROCESS_LKG");
		expect(result?.publication.revisions).toEqual(warm?.publication.revisions);
	});

	it("does not load unrelated payloads when an exact reference survives only in LKG", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		const warm = await readLivePublicationV2(buildSnapshotContext(redis), 1);
		expect(warm?.servedFrom).toBe("REDIS_CURRENT");
		for (const pointer of ["active", "previous"]) {
			const key = `llm:data:v2:fpl:live:2627:1:${pointer}`;
			const raw = redis.values.get(key);
			if (!raw) continue;
			const manifest = JSON.parse(raw) as { publicationId: string };
			manifest.publicationId = "00000000-0000-4000-8000-000000000999";
			redis.values.set(key, JSON.stringify(manifest));
		}
		let payloadReads = 0;
		const originalMget = redis.mget.bind(redis);
		redis.mget = async (...keys) => {
			payloadReads++;
			return originalMget(...keys);
		};
		const result = await readLivePublicationByRefV2(buildSnapshotContext(redis), 1, {
			publicationId: warm!.publication.publicationId,
			generation: warm!.publication.generation,
		});
		expect(result?.servedFrom).toBe("PROCESS_LKG");
		expect(payloadReads).toBe(0);
	});

	it("keeps repeated healthy exact-reference reads current instead of reporting fallback", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		const active = JSON.parse(redis.values.get("llm:data:v2:fpl:live:2627:1:active")!) as {
			publicationId: string;
			generation: number;
		};
		const ref = { publicationId: active.publicationId, generation: active.generation };
		const first = await readLivePublicationByRefV2(buildSnapshotContext(redis), 1, ref);
		const second = await readLivePublicationByRefV2(buildSnapshotContext(redis), 1, ref);
		expect(first?.servedFrom).toBe("REDIS_CURRENT");
		expect(second?.servedFrom).toBe("REDIS_CURRENT");
		expect(second?.publication.publicationId).toBe(first?.publication.publicationId);
		expect(second?.publication.revisions).toEqual(first?.publication.revisions);
	});

	it("serves an exact league publication from process LKG before PostgreSQL", async () => {
		clearLivePointsV2Lkg();
		const warmRedis = buildV2Redis();
		const warm = await calcLivePointsByEntryV2(buildSnapshotContext(warmRedis), 1, 6953);
		expect(warm.availability).toBe("READY");
		const active = JSON.parse(warmRedis.values.get("llm:data:v2:fpl:live:2627:1:active")!) as {
			publicationId: string;
			generation: number;
		};
		let databaseCalls = 0;
		const unavailableRedis = {
			get: async () => {
				throw new Error("redis down");
			},
			mget: async () => {
				throw new Error("redis down");
			},
		} as never;
		const result = await readLivePublicationByRefV2(
			buildSnapshotContext(unavailableRedis, {
				databaseQuery: async () => {
					databaseCalls += 1;
					throw new Error("postgres down");
				},
			}),
			1,
			{ publicationId: active.publicationId, generation: active.generation }
		);

		expect(result?.servedFrom).toBe("PROCESS_LKG");
		expect(databaseCalls).toBe(0);
		const recovered = await readLivePublicationByRefV2(buildSnapshotContext(warmRedis), 1, {
			publicationId: active.publicationId,
			generation: active.generation,
		});
		expect(recovered?.servedFrom).toBe("REDIS_CURRENT");
		expect(recovered?.publication.revisions).toEqual(result?.publication.revisions);

		// A warmed projection cannot make a corrupt current payload authoritative.
		warmRedis.values.set("llm:data:v2:fpl:live:2627:1:1:eventLive", "[]");
		const corrupt = await readLivePublicationByRefV2(buildSnapshotContext(warmRedis), 1, {
			publicationId: active.publicationId,
			generation: active.generation,
		});
		expect(corrupt?.servedFrom).toBe("PROCESS_LKG");
		expect(corrupt?.publication.revisions).toEqual(result?.publication.revisions);
	});

	it("does not reuse an entry LKG against a changed global revision vector", async () => {
		clearLivePointsV2Lkg();
		const warmRedis = buildV2Redis();
		const warm = await calcLivePointsByEntryV2(buildSnapshotContext(warmRedis), 1, 6953);
		expect(warm.availability).toBe("READY");

		const changedRedis = buildV2Redis();
		const globalKey = "llm:data:v2:fpl:live:2627:1:active";
		const global = JSON.parse(changedRedis.values.get(globalKey)!) as {
			revisions: { rules: { revision: string } };
		};
		global.revisions.rules.revision = hash({ rules: "changed-after-warm" });
		changedRedis.values.set(globalKey, JSON.stringify(global));
		changedRedis.values.delete("llm:data:v2:fpl:entry-live:2627:1:6953:active");

		const result = await calcLivePointsByEntryV2(
			buildSnapshotContext(changedRedis, {
				databaseQuery: async () => {
					throw new Error("postgres down");
				},
			}),
			1,
			6953
		);

		expect(result.availability).toBe("PENDING");
		expect(result.delivery.state).toBe("UNAVAILABLE");
		expect(result.pickList).toHaveLength(0);
	});

	it("serves the generic event publication from process LKG before Core", async () => {
		clearLivePointsV2Lkg();
		const warm = await readLivePublicationV2(buildSnapshotContext(buildV2Redis()), 1);
		expect(warm?.servedFrom).toBe("REDIS_CURRENT");
		let databaseCalls = 0;
		const unavailableRedis = {
			get: async () => {
				throw new Error("redis down");
			},
			mget: async () => {
				throw new Error("redis down");
			},
		} as never;
		const result = await readLivePublicationV2(
			buildSnapshotContext(unavailableRedis, {
				databaseQuery: async () => {
					databaseCalls += 1;
					throw new Error("postgres down");
				},
			}),
			1
		);

		expect(result?.servedFrom).toBe("PROCESS_LKG");
		expect(databaseCalls).toBe(0);
	});

	it("probes Redis entry input before using a warmed process LKG", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		const entryPointerReads: string[] = [];
		const originalGet = redis.get;
		redis.get = async (key: string) => {
			if (key.includes(":entry-live:")) entryPointerReads.push(key);
			return originalGet(key);
		};
		await calcLivePointsByEntryV2(buildSnapshotContext(redis), 1, 6953);
		entryPointerReads.length = 0;

		const result = await calcLivePointsForEntriesV2(buildSnapshotContext(redis), 1, [6953]);
		expect(result.results.get(6953)?.availability).toBe("READY");
		expect(entryPointerReads).toContain("llm:data:v2:fpl:entry-live:2627:1:6953:active");
	});

	it("does not turn an input miss into NO_PICKS", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		redis.values.delete("llm:data:v2:fpl:entry-live:2627:1:6953:active");
		const result = await graphql({
			schema,
			source: `query { calcLivePointsByEntry(eventId: 1, entryId: 6953) { availability delivery { state } pickList { element } } }`,
			contextValue: buildSnapshotContext(redis),
		});
		expect(result.errors).toBeUndefined();
		expect(result.data?.calcLivePointsByEntry).toEqual({
			availability: "PENDING",
			delivery: { state: "UNAVAILABLE" },
			pickList: [],
		});
	});

	it("batches PostgreSQL entry checkpoint fallbacks", async () => {
		clearLivePointsV2Lkg();
		const redis = buildV2Redis();
		redis.values.delete("llm:data:v2:fpl:entry-live:2627:1:6953:active");
		const databaseCalls: Array<{ sql: string; values: unknown[] }> = [];
		const context = buildSnapshotContext(redis, {
			databaseQuery: async (sql, values) => {
				databaseCalls.push({ sql: String(sql), values: values as unknown[] });
				return { rows: [] };
			},
		});
		const result = await calcLivePointsForEntriesV2(context, 1, [6953]);
		expect(result.results.size).toBe(1);
		expect(result.meta).toEqual({
			eventId: 1,
			totalEntries: 1,
			succeededCount: 1,
			failedCount: 0,
		});
		const checkpointCalls = databaseCalls.filter((call) => call.sql.includes("ANY($2::integer[])"));
		expect(checkpointCalls).toHaveLength(1);
		expect(checkpointCalls[0]?.values[1]).toEqual([6953]);
	});
});
