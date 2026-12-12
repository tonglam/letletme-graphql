import { describe, expect, it } from "bun:test";
import {
	entriesRepository,
	type Entry,
	type EntryEventResult,
} from "../../../src/domains/entries/repository";
import { gqlCacheKey } from "../../../src/infra/cache-key";

const entryRow = (id: number) => ({
	id,
	entry_name: `Entry ${id}`,
	player_name: `Manager ${id}`,
	region: null,
	started_event: 1,
	overall_points: 100,
	overall_rank: 200,
	bank: 5,
	team_value: 1_000,
	total_transfers: 2,
	last_event_id: 1,
	last_overall_points: 100,
	last_overall_rank: 200,
	last_team_value: 1_000,
	last_bank: 5,
});

describe("entriesRepository.searchEntries", () => {
	it("fuzzy-matches entry_name and player_name with escaped ILIKE wildcards", async () => {
		let sql = "";
		let params: unknown[] = [];
		const context = {
			currentSeason: { seasonId: 2026, seasonCode: "2627" },
			dataRevision: "core-17",
			redis: {
				get: async () => null,
				set: async () => "OK",
				del: async () => 0,
			},
			database: {
				query: async (query: string, values: unknown[]) => {
					sql = query;
					params = values;
					return {
						rows: [
							entryRow(101),
							{
								...entryRow(202),
								entry_name: "WhoamI FC",
								player_name: "Tong W",
							},
						],
					};
				},
			},
			logger: { warn: () => undefined, error: () => undefined },
		} as never;

		const entries = await entriesRepository.searchEntries(context, "Who_a%", 10);

		expect(sql).toContain("FROM competition.entries");
		expect(sql).toContain("entry_name ILIKE '%' || $2 || '%' ESCAPE E'\\\\'");
		expect(sql).toContain("player_name ILIKE '%' || $2 || '%' ESCAPE E'\\\\'");
		expect(params).toEqual([2026, "Who\\_a\\%", 10]);
		expect(entries.map((entry) => entry.id)).toEqual([101, 202]);
		expect(entries[1]?.entryName).toBe("WhoamI FC");
	});

	it("returns a cached search without querying PostgreSQL", async () => {
		const cached: Entry = {
			id: 101,
			entryName: "Cached XI",
			playerName: "Manager",
			region: null,
			startedEvent: 1,
			overallPoints: 1,
			overallRank: 2,
			bank: 3,
			teamValue: 4,
			totalTransfers: 5,
			lastEventId: 1,
			lastOverallPoints: 1,
			lastOverallRank: 2,
			lastTeamValue: 4,
			lastBank: 3,
		};
		const context = {
			currentSeason: { seasonId: 2026, seasonCode: "2627" },
			dataRevision: "core-17",
			redis: {
				get: async () => JSON.stringify([cached]),
				del: async () => 0,
			},
			database: {
				query: async () => {
					throw new Error("database should not be read");
				},
			},
			logger: { warn: () => undefined, error: () => undefined },
		} as never;

		expect(await entriesRepository.searchEntries(context, "Cached", 10)).toEqual([cached]);
	});
});

describe("entriesRepository.getEntrySnapshotById", () => {
	it("reads one persisted row without touching Redis", async () => {
		let relation = "";
		let selected = "";
		let filteredId = 0;
		const context = {
			data: {
				read: (value: string) => {
					relation = value;
					return {
						select: (fields: string) => {
							selected = fields;
							return {
								eq: (_column: string, id: number) => {
									filteredId = id;
									return {
										limit: async () => ({ data: [entryRow(id)], error: null }),
									};
								},
							};
						},
					};
				},
			},
			logger: { error: () => undefined },
		} as never;

		const entry = await entriesRepository.getEntrySnapshotById(context, 101);

		expect(relation).toBe("competition.entries");
		expect(selected).toContain("entry_name");
		expect(filteredId).toBe(101);
		expect(entry?.entryName).toBe("Entry 101");
	});

	it("returns null for an unknown persisted entry without a cache fallback", async () => {
		const context = {
			data: {
				read: () => ({
					select: () => ({
						eq: () => ({
							limit: async () => ({ data: [], error: null }),
						}),
					}),
				}),
			},
			logger: { error: () => undefined },
		} as never;

		await expect(entriesRepository.getEntrySnapshotById(context, 999_999)).resolves.toBeNull();
	});
});

describe("entriesRepository.getEntryNameUsage", () => {
	const contextFor = (rows: unknown[]) => {
		let selected = "";
		const context = {
			currentSeason: { seasonId: 2026, seasonCode: "2627" },
			data: {
				read: (relation: string) => {
					expect(relation).toBe("competition.entries");
					return {
						select: (fields: string) => {
							selected = fields;
							return {
								eq: () => ({
									limit: async () => ({ data: rows, error: null }),
								}),
							};
						},
					};
				},
			},
			logger: { error: () => undefined },
		} as never;
		return { context, getSelected: () => selected };
	};

	it("deduplicates observed names, preserves order, and adds the current name", async () => {
		const { context, getSelected } = contextFor([
			{
				id: 101,
				entry_name: "Name B",
				used_entry_names: ["Name A", "name a", "Name B", "Name A"],
			},
		]);

		await expect(entriesRepository.getEntryNameUsage(context, 101)).resolves.toEqual({
			entryId: 101,
			currentEntryName: "Name B",
			usedEntryNames: ["Name A", "name a", "Name B"],
			usedEntryNameCount: 3,
		});
		expect(getSelected()).toContain("used_entry_names");
	});

	it("defensively adds the current name for an empty history and returns null for unknown IDs", async () => {
		const fixture = contextFor([{ id: 101, entry_name: "Current", used_entry_names: [] }]);
		await expect(entriesRepository.getEntryNameUsage(fixture.context, 101)).resolves.toMatchObject({
			usedEntryNames: ["Current"],
			usedEntryNameCount: 1,
		});

		const unknown = contextFor([]);
		await expect(entriesRepository.getEntryNameUsage(unknown.context, 999_999)).resolves.toBeNull();
		await expect(entriesRepository.getEntryNameUsage(unknown.context, 0)).resolves.toBeNull();
	});
});

describe("entriesRepository.getEntryHistoryInfo", () => {
	const checkpointRow = (checkedAt: string | null, count: number | null) => ({
		past_seasons_checked_at: checkedAt,
		past_seasons_count: count,
	});

	const historyRow = (season: string) => ({
		season,
		total_points: 100,
		overall_rank: 200,
	});

	it("does not expose or cache history before the checkpoint is complete", async () => {
		let historyReads = 0;
		const cacheReads: string[] = [];
		const context = {
			redis: {
				get: async (key: string) => {
					cacheReads.push(key);
					return null;
				},
				del: async () => 0,
			},
			data: {
				read: (relation: string) => {
					if (relation === "competition.entry_past_seasons") historyReads += 1;
					return {
						select: () => ({
							eq: () => ({
								limit: async () => ({
									data: relation === "competition.entries" ? [checkpointRow(null, null)] : [],
									error: null,
								}),
							}),
						}),
					};
				},
			},
			logger: { warn: () => undefined, error: () => undefined },
		} as never;

		expect(await entriesRepository.getEntryHistoryInfo(context, 6953)).toEqual([]);
		expect(historyReads).toBe(0);
		expect(cacheReads).toEqual([]);
	});

	it("keys ready history by its checkpoint and rejects partial rows", async () => {
		const cacheReads: string[] = [];
		const cacheWrites: string[] = [];
		let historyRows = [historyRow("2025/26")];
		let checkedAt = "2026-08-22T12:59:43.110Z";
		const context = {
			currentSeason: { seasonId: 2026, seasonCode: "2627" },
			dataRevision: "core-17",
			redis: {
				get: async (key: string) => {
					cacheReads.push(key);
					return null;
				},
				set: async (key: string) => {
					cacheWrites.push(key);
					return "OK";
				},
				del: async () => 0,
			},
			data: {
				read: (relation: string) => {
					if (relation === "competition.entries") {
						return {
							select: () => ({
								eq: () => ({
									limit: async () => ({
										data: [checkpointRow(checkedAt, 2)],
										error: null,
									}),
								}),
							}),
						};
					}
					return {
						select: () => ({
							eq: () => ({
								order: async () => ({ data: historyRows, error: null }),
							}),
						}),
					};
				},
			},
			logger: { warn: () => undefined, error: () => undefined },
		} as never;

		expect(await entriesRepository.getEntryHistoryInfo(context, 6953)).toEqual([]);
		expect(cacheWrites).toHaveLength(0);
		expect(cacheReads[0]).toMatch(/^llm:gql:core-17:entries-history-info:/);

		historyRows = [historyRow("2025/26"), historyRow("2024/25")];
		expect(await entriesRepository.getEntryHistoryInfo(context, 6953)).toEqual([
			{ season: "2025/26", totalPoints: 100, overallRank: 200 },
			{ season: "2024/25", totalPoints: 100, overallRank: 200 },
		]);
		expect(cacheWrites).toHaveLength(1);
		expect(cacheWrites[0]).toBe(cacheReads[1]);

		checkedAt = "2026-08-22T13:00:43.110Z";
		expect(await entriesRepository.getEntryHistoryInfo(context, 6953)).toHaveLength(2);
		expect(cacheReads[2]).not.toBe(cacheReads[1]);
	});
});

describe("entriesRepository.getEntriesByIds", () => {
	it("reports the batch size without exposing identifiers, keys or dependency details", async () => {
		const fields: unknown[] = [];
		const log = (value: unknown) => fields.push(value);
		const context = {
			currentSeason: { seasonId: 2026, seasonCode: "2627" },
			dataRevision: "core-17",
			requestId: "batch-request",
			logger: { warn: log, error: log },
			redis: {
				mget: async () => {
					throw new Error("sensitive-cache-key");
				},
			},
			data: {
				read: () => ({
					select: () => ({ in: async () => ({ error: new Error("private detail") }) }),
				}),
			},
		} as never;
		await expect(entriesRepository.getEntriesByIds(context, [918273, 918274])).rejects.toThrow(
			"Failed to batch fetch entries"
		);
		expect(fields).toEqual([
			{ requestId: "batch-request", entryCount: 2 },
			{ requestId: "batch-request", entryCount: 2 },
		]);
	});

	it("uses one revisioned cache namespace and one PostgreSQL batch for misses", async () => {
		const readKeys: string[] = [];
		const writtenKeys: string[] = [];
		let databaseReads = 0;
		const context = {
			currentSeason: { seasonId: 2026, seasonCode: "2627" },
			dataRevision: "core-17",
			redis: {
				mget: async (...keys: string[]) => {
					readKeys.push(...keys);
					return keys.map(() => null);
				},
				del: async () => 0,
				pipeline: () => {
					const pipeline = {
						set: (key: string) => {
							writtenKeys.push(key);
							return pipeline;
						},
						exec: async () => [],
					};
					return pipeline;
				},
			},
			data: {
				read: (relation: string) => {
					expect(relation).toBe("competition.entries");
					databaseReads += 1;
					return {
						select: () => ({
							in: async (_column: string, ids: number[]) => ({
								data: ids.map(entryRow),
								error: null,
							}),
						}),
					};
				},
			},
			logger: { warn: () => undefined, error: () => undefined },
		} as never;

		const entries = await entriesRepository.getEntriesByIds(context, [101, 102, 101, 0, 1.5]);

		expect(databaseReads).toBe(1);
		expect([...entries.keys()]).toEqual([101, 102]);
		expect(readKeys).toHaveLength(2);
		expect(writtenKeys).toHaveLength(2);
		const legacyKeys = [101, 102].map((id) => gqlCacheKey(context, `entries:info:${id}`));
		for (const key of [...readKeys, ...writtenKeys]) {
			expect(key.startsWith("llm:gql:core-17:entries-info:")).toBe(true);
			expect(legacyKeys).not.toContain(key);
			expect(key).not.toContain("EntryInfo:");
		}
	});

	it("accepts only a cached entry whose identity matches the requested ID", async () => {
		const cached: Entry = {
			id: 101,
			entryName: "One",
			playerName: "Manager",
			region: null,
			startedEvent: 1,
			overallPoints: 1,
			overallRank: 2,
			bank: 3,
			teamValue: 4,
			totalTransfers: 5,
			lastEventId: 1,
			lastOverallPoints: 1,
			lastOverallRank: 2,
			lastTeamValue: 4,
			lastBank: 3,
		};
		const context = {
			currentSeason: { seasonId: 2026, seasonCode: "2627" },
			dataRevision: "core-17",
			redis: {
				mget: async () => [JSON.stringify(cached)],
				del: async () => 0,
			},
			data: {
				read: () => {
					throw new Error("database should not be read");
				},
			},
			logger: { warn: () => undefined, error: () => undefined },
		} as never;

		expect(await entriesRepository.getEntryById(context, 101)).toEqual(cached);
	});
});

const cachedResult: EntryEventResult = {
	entryId: 101,
	eventId: 32,
	eventPoints: 65,
	eventRank: 100,
	overallPoints: 1_900,
	overallRank: 2_000,
	eventTransfers: 1,
	eventTransfersCost: 0,
	eventNetPoints: 65,
	eventBenchPoints: 4,
	eventChip: null,
	eventPlayedCaptain: 10,
	eventCaptainPoints: 16,
	eventAutoSub: [],
	eventPicks: [],
	richSyncedAt: "2026-08-20T00:00:00.000Z",
	teamValue: 1_020,
	bank: 5,
};

describe("entriesRepository.getEntryEventResultsByEntryIds", () => {
	it("evicts cached event results that predate official auto-sub data", async () => {
		const deletedKeys: string[] = [];
		let databaseReads = 0;
		const legacyResult = { ...cachedResult };
		delete legacyResult.eventAutoSub;
		const context = {
			currentSeason: { seasonId: 2025, seasonCode: "2526" },
			dataRevision: "core-test",
			redis: {
				mget: async () => [JSON.stringify(legacyResult)],
				del: async (key: string) => {
					deletedKeys.push(key);
					return 1;
				},
				pipeline: () => {
					const pipeline = {
						set() {
							return pipeline;
						},
						exec: async () => [],
					};
					return pipeline;
				},
			},
			data: {
				read: () => {
					databaseReads += 1;
					return {
						select: () => ({
							in: () => ({
								eq: async () => ({
									data: [
										{
											entry_id: cachedResult.entryId,
											event_id: cachedResult.eventId,
											event_points: cachedResult.eventPoints,
											event_rank: cachedResult.eventRank,
											overall_points: cachedResult.overallPoints,
											overall_rank: cachedResult.overallRank,
											event_transfers: cachedResult.eventTransfers,
											event_transfers_cost: cachedResult.eventTransfersCost,
											event_net_points: cachedResult.eventNetPoints,
											event_bench_points: cachedResult.eventBenchPoints,
											event_chip: cachedResult.eventChip,
											event_played_captain: cachedResult.eventPlayedCaptain,
											event_captain_points: cachedResult.eventCaptainPoints,
											event_picks: cachedResult.eventPicks,
											event_auto_sub: cachedResult.eventAutoSub,
											rich_synced_at: "2026-08-20T00:00:00.000Z",
											team_value: cachedResult.teamValue,
											bank: cachedResult.bank,
										},
									],
									error: null,
								}),
							}),
						}),
					};
				},
			},
			logger: { warn: () => undefined, error: () => undefined },
		} as never;

		const results = await entriesRepository.getEntryEventResultsByEntryIds(context, [101], 32);

		expect(results.get(101)).toEqual(cachedResult);
		expect(databaseReads).toBe(1);
		expect(deletedKeys).toHaveLength(1);
	});

	it("reuses the per-entry baseline cache before querying PostgreSQL", async () => {
		let databaseReads = 0;
		const context = {
			currentSeason: { seasonId: 2025, seasonCode: "2526" },
			dataRevision: "core-test",
			redis: {
				mget: async () => [JSON.stringify(cachedResult)],
				del: async () => 0,
				pipeline: () => ({
					set() {
						return this;
					},
					exec: async () => [],
				}),
			},
			data: {
				read: () => {
					databaseReads += 1;
					throw new Error("database should not be read");
				},
			},
			logger: { warn: () => undefined, error: () => undefined },
		} as never;

		const results = await entriesRepository.getEntryEventResultsByEntryIds(context, [101], 32);

		expect(results.get(101)).toEqual(cachedResult);
		expect(databaseReads).toBe(0);
	});

	it("returns PostgreSQL baselines when the best-effort cache write fails", async () => {
		const warnings: string[] = [];
		const context = {
			currentSeason: { seasonId: 2025, seasonCode: "2526" },
			dataRevision: "core-test",
			redis: {
				mget: async () => {
					throw new Error("redis unavailable");
				},
				pipeline: () => ({
					set() {
						return this;
					},
					exec: async () => {
						throw new Error("redis still unavailable");
					},
				}),
			},
			data: {
				read: () => ({
					select: () => ({
						in: () => ({
							eq: async () => ({
								data: [
									{
										entry_id: cachedResult.entryId,
										event_id: cachedResult.eventId,
										event_points: cachedResult.eventPoints,
										event_rank: cachedResult.eventRank,
										overall_points: cachedResult.overallPoints,
										overall_rank: cachedResult.overallRank,
										event_transfers: cachedResult.eventTransfers,
										event_transfers_cost: cachedResult.eventTransfersCost,
										event_net_points: cachedResult.eventNetPoints,
										event_bench_points: cachedResult.eventBenchPoints,
										event_chip: cachedResult.eventChip,
										event_played_captain: cachedResult.eventPlayedCaptain,
										event_captain_points: cachedResult.eventCaptainPoints,
										event_picks: cachedResult.eventPicks,
										rich_synced_at: "2026-08-20T00:00:00.000Z",
										team_value: cachedResult.teamValue,
										bank: cachedResult.bank,
									},
								],
								error: null,
							}),
						}),
					}),
				}),
			},
			logger: {
				warn: (_details: unknown, message: string) => warnings.push(message),
				error: () => undefined,
			},
		} as never;

		const results = await entriesRepository.getEntryEventResultsByEntryIds(context, [101], 32);

		expect(results.get(101)).toEqual(cachedResult);
		expect(warnings).toContain("Failed to batch read entry event caches");
		expect(warnings).toContain("Failed to cache entry event baselines");
	});
});
