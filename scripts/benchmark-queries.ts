#!/usr/bin/env bun
/**
 * Temporary benchmark script for all GraphQL queries.
 *
 * Runs every Query resolver repeatedly against the existing Redis cache state.
 * This script is read-only from Redis' perspective: cache-delete and cache-write
 * commands are blocked so benchmark runs do not mutate verified live keys.
 *
 * Reports are grouped by domain and printed to stdout. Persist JSON only when
 * BENCHMARK_OUTPUT_FILE explicitly points outside the repository.
 */

import { ApolloServer } from "@apollo/server";
import { isAbsolute, relative, resolve } from "node:path";
import type Redis from "ioredis";
import type { QueryResultRow } from "pg";
import type { GraphQLContext } from "../src/graphql/context";
import { schema } from "../src/graphql/schema";
import { validateDatabaseContract } from "../src/infra/database-contract";
import { database } from "../src/infra/database";
import { closeDbPool } from "../src/infra/db-pool";
import { logger } from "../src/infra/logger";
import { closeRedis, connectRedis, getRateLimitRedis, getRedis } from "../src/infra/redis";
import { ReadModelClient } from "../src/infra/read-model-client";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

type BenchmarkResult = {
	domain: string;
	query: string;
	iterations: number;
	timeoutMs: number;
} & ReturnType<typeof summarizeQuery>;

type QueryDefinition = {
	domain: string;
	name: string;
	operation: string;
	variables: Record<string, unknown>;
	resultExtractor: (data: Record<string, unknown> | null) => number | null;
};

type TimedOperationResult =
	| { status: "OK"; ms: number; resultCount: number | null; error: null }
	| { status: "ERROR" | "TIMEOUT" | "NOT_READY"; ms: null; resultCount: null; error: string };

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const readBoundedInt = (
	value: string | undefined,
	fallback: number,
	min: number,
	max: number
): number => {
	const parsed = Number(value ?? fallback);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(min, Math.min(Math.trunc(parsed), max));
};

const BENCHMARK_ITERATIONS = readBoundedInt(Bun.env.BENCHMARK_ITERATIONS, 5, 1, 20);
const QUERY_TIMEOUT_MS = readBoundedInt(Bun.env.BENCHMARK_TIMEOUT_MS, 30_000, 1000, 300_000);
const BENCHMARK_OUTPUT_FILE = Bun.env.BENCHMARK_OUTPUT_FILE?.trim() || null;
const BENCHMARK_QUERY_FILTER = Bun.env.BENCHMARK_QUERY_FILTER?.trim() || null;
const BENCHMARK_FRESH_CACHE = Bun.env.BENCHMARK_FRESH_CACHE === "true";
const BENCHMARK_ENTRY_ID = (() => {
	const raw = Bun.env.BENCHMARK_ENTRY_ID?.trim();
	if (!raw) return null;
	const parsed = Number(raw);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
})();

const resolveExternalOutputFile = (value: string | null): string | null => {
	if (!value) return null;
	if (!isAbsolute(value))
		throw new Error("BENCHMARK_OUTPUT_FILE must be an absolute path outside the repository");
	const candidate = resolve(value);
	const repositoryRoot = resolve(import.meta.dir, "..");
	const relativePath = relative(repositoryRoot, candidate);
	if (relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath))) {
		throw new Error("BENCHMARK_OUTPUT_FILE must point outside the current repository");
	}
	return candidate;
};

const nowIso = (): string => new Date().toISOString();

const countValue = (val: unknown): number => {
	if (val === null || val === undefined) return 0;
	if (Array.isArray(val)) return val.length;

	if (
		val &&
		typeof val === "object" &&
		"items" in val &&
		Array.isArray((val as Record<string, unknown>).items)
	) {
		return ((val as Record<string, unknown>).items as unknown[]).length;
	}

	if (
		val &&
		typeof val === "object" &&
		"results" in val &&
		Array.isArray((val as Record<string, unknown>).results)
	) {
		return ((val as Record<string, unknown>).results as unknown[]).length;
	}

	if (val && typeof val === "object") {
		const directArrays = Object.values(val as Record<string, unknown>).filter(Array.isArray);
		if (directArrays.length > 0) {
			return directArrays.reduce((sum, arr) => sum + arr.length, 0);
		}
	}

	return 1;
};

const extractResultCount = (data: Record<string, unknown> | null, field: string): number | null => {
	if (!data) return null;
	return countValue(data[field]);
};

const percentile = (values: number[], pct: number): number | null => {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const index = Math.ceil((pct / 100) * sorted.length) - 1;
	return sorted[Math.min(Math.max(index, 0), sorted.length - 1)];
};

export const formatMs = (value: number | null): string =>
	value !== null ? value.toFixed(1) : "N/A";

export function summarizeQuery(samples: readonly TimedOperationResult[]) {
	const successful = samples.filter((sample) => sample.status === "OK");
	const samplesMs = successful.map((sample) => sample.ms);
	const failures = samples.filter((sample) => sample.status !== "OK");
	const sampleCounts = {
		ok: samplesMs.length,
		error: failures.filter((s) => s.status === "ERROR").length,
		timeout: failures.filter((s) => s.status === "TIMEOUT").length,
		notReady: failures.filter((s) => s.status === "NOT_READY").length,
	};
	const status: TimedOperationResult["status"] | "PARTIAL" = sampleCounts.ok
		? failures.length
			? "PARTIAL"
			: "OK"
		: sampleCounts.notReady && sampleCounts.notReady === samples.length
			? "NOT_READY"
			: sampleCounts.timeout && sampleCounts.timeout === samples.length
				? "TIMEOUT"
				: "ERROR";
	return {
		status,
		sampleCounts,
		samplesMs,
		medianMs: percentile(samplesMs, 50),
		p95Ms: percentile(samplesMs, 95),
		minMs: samplesMs.length ? Math.min(...samplesMs) : null,
		maxMs: samplesMs.length ? Math.max(...samplesMs) : null,
		resultCount: successful.at(-1)?.resultCount ?? null,
		error: failures.length
			? failures
					.slice(0, 3)
					.map((s) => s.error)
					.join(", ")
			: null,
	};
}

export function summarizeBenchmark(rows: readonly ReturnType<typeof summarizeQuery>[]) {
	const samples = rows.flatMap((r) => r.samplesMs);
	const count = (status: ReturnType<typeof summarizeQuery>["status"]) =>
		rows.filter((r) => r.status === status).length;
	const sampleCounts = { ok: samples.length, error: 0, timeout: 0, notReady: 0 };
	for (const row of rows) {
		sampleCounts.error += row.sampleCounts.error;
		sampleCounts.timeout += row.sampleCounts.timeout;
		sampleCounts.notReady += row.sampleCounts.notReady;
	}
	return {
		okQueries: count("OK"),
		partialQueries: count("PARTIAL"),
		failedQueries: count("ERROR"),
		timedOutQueries: count("TIMEOUT"),
		notReadyQueries: count("NOT_READY"),
		sampleCounts,
		totalSamples: samples.length,
		medianMs: percentile(samples, 50),
		p95Ms: percentile(samples, 95),
	};
}

const WRITE_COMMANDS = new Set([
	"del",
	"unlink",
	"set",
	"setex",
	"psetex",
	"mset",
	"hset",
	"hmset",
	"hdel",
	"expire",
	"pexpire",
	"expireat",
	"pexpireat",
	"persist",
	"incr",
	"incrby",
	"decr",
	"decrby",
	"sadd",
	"srem",
	"zadd",
	"lpush",
	"rpush",
	"flushdb",
	"flushall",
]);

const isWriteCommand = (command: string): boolean => WRITE_COMMANDS.has(command.toLowerCase());

const simulatedWriteResult = (command: string): Promise<unknown> => {
	const normalized = command.toLowerCase();
	if (["set", "setex", "psetex", "mset", "hmset"].includes(normalized)) {
		return Promise.resolve("OK");
	}
	return Promise.resolve(0);
};

const createReadOnlyPipeline = (
	pipeline: ReturnType<Redis["pipeline"]>
): ReturnType<Redis["pipeline"]> =>
	new Proxy(pipeline, {
		get(target, prop, receiver): unknown {
			if (typeof prop === "string" && isWriteCommand(prop)) {
				return () => receiver as ReturnType<Redis["pipeline"]>;
			}
			const value: unknown = Reflect.get(target, prop, receiver);
			if (typeof value !== "function") return value;
			const callable = value as (...args: unknown[]) => unknown;
			return (...args: unknown[]): unknown => callable.apply(target, args);
		},
	});

const createReadOnlyRedis = (redis: Redis): Redis =>
	new Proxy(redis, {
		get(target, prop, receiver): unknown {
			if (prop === "pipeline") {
				return (...args: Parameters<Redis["pipeline"]>) =>
					createReadOnlyPipeline(target.pipeline(...args));
			}
			if (typeof prop === "string" && isWriteCommand(prop)) {
				return (..._args: unknown[]) => simulatedWriteResult(prop);
			}
			const value: unknown = Reflect.get(target, prop, receiver);
			if (typeof value !== "function") return value;
			const callable = value as (...args: unknown[]) => unknown;
			return (...args: unknown[]): unknown => callable.apply(target, args);
		},
	}) as Redis;

class QueryTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`Query timed out after ${timeoutMs}ms`);
		this.name = "QueryTimeoutError";
	}
}

async function runTimedOperation(
	apollo: ApolloServer<GraphQLContext>,
	context: GraphQLContext,
	query: QueryDefinition
): Promise<TimedOperationResult> {
	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	try {
		const start = performance.now();
		const timeout = new Promise<never>((_, reject) => {
			timeoutId = setTimeout(
				() => reject(new QueryTimeoutError(QUERY_TIMEOUT_MS)),
				QUERY_TIMEOUT_MS
			);
		});
		const response = await Promise.race([
			apollo.executeOperation(
				{ query: query.operation, variables: query.variables },
				{ contextValue: context }
			),
			timeout,
		]);
		const ms = performance.now() - start;

		if (response.body.kind !== "single") {
			return {
				status: "ERROR",
				ms: null,
				resultCount: null,
				error: "MULTIPART_RESPONSE",
			};
		}

		const body = response.body.singleResult;
		if (body.errors && body.errors.length > 0) {
			const notReady = body.errors.every(
				(e) => e.extensions?.code === "TOURNAMENT_INSIGHTS_NOT_READY"
			);
			return {
				status: notReady ? "NOT_READY" : "ERROR",
				ms: null,
				resultCount: null,
				error: notReady ? "TOURNAMENT_INSIGHTS_NOT_READY" : "GRAPHQL_ERROR",
			};
		}

		return {
			status: "OK",
			ms,
			resultCount: query.resultExtractor(body.data as Record<string, unknown> | null),
			error: null,
		};
	} catch (e) {
		const isTimeout = e instanceof QueryTimeoutError;
		return {
			status: isTimeout ? "TIMEOUT" : "ERROR",
			ms: null,
			resultCount: null,
			error: isTimeout ? "TIMEOUT" : "EXECUTION_ERROR",
		};
	} finally {
		if (timeoutId) clearTimeout(timeoutId);
	}
}

/* ------------------------------------------------------------------ */
/* ID Discovery (real data from DB)                                    */
/* ------------------------------------------------------------------ */

type DiscoveryRow = QueryResultRow & {
	event_id: number | null;
	player_id: number | null;
	entry_id: number | null;
	team_id: number | null;
	league_id: number | null;
	tournament_id: number | null;
	fixture_event_id: number | null;
	next_fixture_event_id: number | null;
	entry_event_id: number | null;
	entry_event_entry_id: number | null;
	player_stat_event_id: number | null;
};

async function discoverIds(seasonId: number): Promise<{
	eventId: number | null;
	playerId: number | null;
	entryId: number | null;
	teamId: number | null;
	leagueId: number | null;
	tournamentId: number | null;
	fixtureEventId: number | null;
	nextFixtureEventId: number | null;
	entryEventId: number | null;
	entryEventEntryId: number | null;
	playerStatEventId: number | null;
}> {
	const row = (
		await database.query<DiscoveryRow>(
			`WITH chosen_event AS (
				SELECT COALESCE(
					MAX(event_id) FILTER (WHERE is_current),
					MIN(event_id)
				) AS event_id
				FROM fpl.events
				WHERE season_id = $1
			), entry_event AS (
				SELECT entry_id, event_id
				FROM competition.entry_event_results
				WHERE season_id = $1
				ORDER BY event_id DESC, entry_id
				LIMIT 1
			)
			SELECT
				(SELECT event_id FROM chosen_event) AS event_id,
				(SELECT MIN(element_id) FROM fpl.players WHERE season_id = $1) AS player_id,
				(SELECT MIN(entry_id) FROM competition.entries WHERE season_id = $1) AS entry_id,
				(SELECT MIN(team_id) FROM fpl.teams WHERE season_id = $1) AS team_id,
				(SELECT MIN(league_id) FROM competition.entry_leagues WHERE season_id = $1) AS league_id,
				(SELECT MIN(tournament_id) FROM competition.tournaments WHERE season_id = $1) AS tournament_id,
				(SELECT MIN(event_id) FROM fpl.fixtures WHERE season_id = $1) AS fixture_event_id,
				(
					SELECT MIN(event_id)
					FROM fpl.fixtures
					WHERE season_id = $1
					  AND event_id > (SELECT event_id FROM chosen_event)
				) AS next_fixture_event_id,
				(SELECT event_id FROM entry_event) AS entry_event_id,
				(SELECT entry_id FROM entry_event) AS entry_event_entry_id,
				(SELECT MAX(event_id) FROM fpl.player_event_snapshots WHERE season_id = $1)
					AS player_stat_event_id`,
			[seasonId]
		)
	).rows[0];
	if (!row) throw new Error("Unable to discover benchmark identifiers");
	const numberOrNull = (value: number | null): number | null =>
		value === null ? null : Number(value);
	return {
		eventId: numberOrNull(row.event_id),
		playerId: numberOrNull(row.player_id),
		entryId: numberOrNull(row.entry_id),
		teamId: numberOrNull(row.team_id),
		leagueId: numberOrNull(row.league_id),
		tournamentId: numberOrNull(row.tournament_id),
		fixtureEventId: numberOrNull(row.fixture_event_id),
		nextFixtureEventId: numberOrNull(row.next_fixture_event_id),
		entryEventId: numberOrNull(row.entry_event_id),
		entryEventEntryId: numberOrNull(row.entry_event_entry_id),
		playerStatEventId: numberOrNull(row.player_stat_event_id),
	};
}

/* ------------------------------------------------------------------ */
/* Build query definitions                                             */
/* ------------------------------------------------------------------ */

function buildQueries(ids: Awaited<ReturnType<typeof discoverIds>>): QueryDefinition[] {
	const today = new Date();
	const todayStr = today.toISOString().split("T")[0];

	const q: QueryDefinition[] = [];

	// Helper to push queries
	const add = (
		domain: string,
		name: string,
		operation: string,
		variables: Record<string, unknown>,
		resultField: string
	): void => {
		q.push({
			domain,
			name,
			operation,
			variables,
			resultExtractor: (data) => extractResultCount(data, resultField),
		});
	};

	/* events */
	if (ids.eventId) {
		add(
			"events",
			"event",
			"query Event($id: Int!) { event(id: $id) { id name } }",
			{ id: ids.eventId },
			"event"
		);
	}
	add("events", "events", "query Events { events(limit: 10) { id name } }", {}, "events");
	add(
		"events",
		"currentEventInfo",
		"query CurrentEventInfo { currentEventInfo { currentEvent nextUtcDeadline } }",
		{},
		"currentEventInfo"
	);

	/* players */
	if (ids.playerId) {
		add(
			"players",
			"player",
			"query Player($id: Int!) { player(id: $id) { id webName } }",
			{ id: ids.playerId },
			"player"
		);
	}
	add("players", "players", "query Players { players(limit: 10) { id webName } }", {}, "players");
	add(
		"players",
		"playersForPicker",
		"query PlayersForPicker { playersForPicker(limit: 10) { items { id webName } nextCursor } }",
		{},
		"playersForPicker"
	);
	if (ids.teamId) {
		add(
			"players",
			"team",
			"query Team($id: Int!) { team(id: $id) { id name } }",
			{ id: ids.teamId },
			"team"
		);
	}
	add("players", "teams", "query Teams { teams { id name } }", {}, "teams");
	if (ids.playerStatEventId) {
		add(
			"players",
			"topTransfersIn",
			"query TopTransfersIn($eventId: Int!) { topTransfersIn(eventId: $eventId, limit: 5) { transfersInEvent transfersOutEvent player { id webName } } }",
			{ eventId: ids.playerStatEventId },
			"topTransfersIn"
		);
		add(
			"players",
			"topTransfersOut",
			"query TopTransfersOut($eventId: Int!) { topTransfersOut(eventId: $eventId, limit: 5) { transfersInEvent transfersOutEvent player { id webName } } }",
			{ eventId: ids.playerStatEventId },
			"topTransfersOut"
		);
	}

	/* playerValues */
	add(
		"playerValues",
		"playerValues",
		`query PlayerValues($changeDate: Date!) { playerValues(changeDate: $changeDate) { playerId playerName } }`,
		{ changeDate: todayStr },
		"playerValues"
	);
	if (ids.playerId) {
		add(
			"playerValues",
			"playerValueHistory",
			"query PlayerValueHistory($playerId: Int!) { playerValueHistory(playerId: $playerId) { playerId changeDate } }",
			{ playerId: ids.playerId },
			"playerValueHistory"
		);
	}

	/* playerDetail */
	if (ids.playerId && ids.eventId) {
		add(
			"playerDetail",
			"playerDetail",
			"query PlayerDetail($playerId: Int!, $eventId: Int!) { playerDetail(playerId: $playerId, eventId: $eventId) { id webName } }",
			{ playerId: ids.playerId, eventId: ids.eventId },
			"playerDetail"
		);
	}

	/* fixtures */
	add("fixtures", "fixtures", "query Fixtures { fixtures(limit: 10) { id code } }", {}, "fixtures");
	if (ids.fixtureEventId) {
		add(
			"fixtures",
			"eventFixtures",
			"query EventFixtures($eventId: Int!) { eventFixtures(eventId: $eventId) { id code } }",
			{ eventId: ids.fixtureEventId },
			"eventFixtures"
		);
	}

	/* live */
	if (ids.eventId) {
		add(
			"live",
			"liveScores",
			"query LiveScores($eventId: Int!) { liveScores(eventId: $eventId) { totalPoints minutes } }",
			{ eventId: ids.eventId },
			"liveScores"
		);
		if (ids.playerId) {
			add(
				"live",
				"playerLive",
				"query PlayerLive($playerId: Int!, $eventId: Int!) { playerLive(playerId: $playerId, eventId: $eventId) { totalPoints minutes } }",
				{ playerId: ids.playerId, eventId: ids.eventId },
				"playerLive"
			);
		}
		add(
			"live",
			"eventLive",
			"query EventLive($eventId: Int!) { eventLive(eventId: $eventId) { event { id } performances { totalPoints minutes } } }",
			{ eventId: ids.eventId },
			"eventLive"
		);
		if (ids.playerId) {
			add(
				"live",
				"eventLiveExplain",
				"query EventLiveExplain($eventId: Int!, $elementId: Int!) { eventLiveExplain(eventId: $eventId, elementId: $elementId) { elementId stats { totalPoints } } }",
				{ eventId: ids.eventId, elementId: ids.playerId },
				"eventLiveExplain"
			);
		}
	}

	/* live matchday desks */
	if (ids.eventId) {
		add(
			"live",
			"liveContext",
			"query LiveContext { liveContext { season coreRevision currentEventId nextEventId scoreCoreRevision state dataAvailability delivery { state servedFrom } } }",
			{},
			"liveContext"
		);
	}
	if (ids.nextFixtureEventId) {
		add(
			"live",
			"nextEventFixtures",
			"query NextEventFixtures($eventId: Int!) { eventFixtures(eventId: $eventId) { id code } }",
			{ eventId: ids.nextFixtureEventId },
			"eventFixtures"
		);
	}

	/* entries */
	if (ids.entryId) {
		add(
			"entries",
			"entryLookup",
			"query EntryLookup($id: Int!) { entryLookup(id: $id) { status retryable source persistenceState entry { id entryName } } }",
			{ id: ids.entryId },
			"entryLookup"
		);
		add(
			"entries",
			"entryHistory",
			"query EntryHistory($entryId: Int!) { entryHistory(entryId: $entryId) { results { eventId } history { season } } }",
			{ entryId: ids.entryId },
			"entryHistory"
		);
	}
	if (ids.entryEventEntryId && ids.entryEventId) {
		add(
			"entries",
			"entryEventResult",
			"query EntryEventResult($entryId: Int!, $eventId: Int!) { entryEventResult(entryId: $entryId, eventId: $eventId) { eventPoints eventRank } }",
			{ entryId: ids.entryEventEntryId, eventId: ids.entryEventId },
			"entryEventResult"
		);
		add(
			"entries",
			"entryTransferHistory",
			"query EntryTransferHistory($entryId: Int!) { entryTransferHistory(entryId: $entryId) { eventId transfers { elementIn elementOut } } }",
			{ entryId: ids.entryEventEntryId },
			"entryTransferHistory"
		);
		if (ids.entryEventEntryId) {
			add(
				"entries",
				"entryTransferHistory_live",
				"query EntryTransferHistoryLive($entryId: Int!, $live: Boolean!) { entryTransferHistory(entryId: $entryId, live: $live) { eventId transfers { elementIn elementOut elementInPoints elementOutPoints elementInPlayed elementOutPlayed } } }",
				{ entryId: ids.entryEventEntryId, live: true },
				"entryTransferHistory"
			);
		}
	}

	/* Live Points V2 */
	if (ids.entryEventEntryId && ids.entryEventId) {
		add(
			"livePoints",
			"calcLivePointsByEntry",
			"query CalcLivePointsByEntry($eventId: Int!, $entryId: Int!) { calcLivePointsByEntry(eventId: $eventId, entryId: $entryId) { availability delivery { state servedFrom } score { eventPoints netEventPoints } pickList { element webName } } }",
			{ eventId: ids.entryEventId, entryId: ids.entryEventEntryId },
			"calcLivePointsByEntry"
		);
		add(
			"livePoints",
			"calcLivePointsForEntries_single",
			"query CalcLivePointsForEntries($eventId: Int!, $entryIds: [Int!]!) { calcLivePointsForEntries(eventId: $eventId, entryIds: $entryIds) { results { availability delivery { state } score { eventPoints } } meta { totalEntries succeededCount } } }",
			{ eventId: ids.entryEventId, entryIds: [ids.entryEventEntryId] },
			"calcLivePointsForEntries"
		);
		if (ids.entryId && ids.entryId !== ids.entryEventEntryId) {
			add(
				"livePoints",
				"calcLivePointsForEntries_batch",
				"query CalcLivePointsForEntriesBatch($eventId: Int!, $entryIds: [Int!]!) { calcLivePointsForEntries(eventId: $eventId, entryIds: $entryIds) { results { availability delivery { state } score { eventPoints } } meta { totalEntries succeededCount } } }",
				{
					eventId: ids.entryEventId,
					entryIds: [ids.entryEventEntryId, ids.entryId],
				},
				"calcLivePointsForEntries"
			);
		}
	}
	/* leagues */
	if (ids.entryId) {
		add(
			"leagues",
			"entryLeagues",
			"query EntryLeagues($entryId: Int!) { entryLeagues(entryId: $entryId) { id name } }",
			{ entryId: ids.entryId },
			"entryLeagues"
		);
	}
	if (ids.leagueId && ids.eventId) {
		add(
			"leagues",
			"leagueEventResults",
			"query LeagueEventResults($leagueId: Int!, $eventId: Int!) { leagueEventResults(leagueId: $leagueId, eventId: $eventId) { eventPoints overallPoints } }",
			{ leagueId: ids.leagueId, eventId: ids.eventId },
			"leagueEventResults"
		);
	}

	/* tournaments */
	if (ids.tournamentId) {
		add(
			"tournaments",
			"tournamentEntryIds",
			"query TournamentEntryIds($tournamentId: Int!) { tournamentEntryIds(tournamentId: $tournamentId) }",
			{ tournamentId: ids.tournamentId },
			"tournamentEntryIds"
		);
	}
	if (ids.tournamentId && ids.eventId) {
		add(
			"tournaments",
			"tournamentEventResults",
			"query TournamentEventResults($tournamentId: Int!, $eventId: Int!) { tournamentEventResults(tournamentId: $tournamentId, eventId: $eventId) { eventPoints overallPoints } }",
			{ tournamentId: ids.tournamentId, eventId: ids.eventId },
			"tournamentEventResults"
		);
	}
	if (ids.tournamentId && ids.eventId && ids.entryId) {
		add(
			"tournaments",
			"tournamentEntryRankingSummary",
			"query TournamentEntryRankingSummary($tournamentId: Int!, $eventId: Int!, $entryId: Int!) { tournamentEntryRankingSummary(tournamentId: $tournamentId, eventId: $eventId, entryId: $entryId) { overallRank tournamentOverallRank } }",
			{
				tournamentId: ids.tournamentId,
				eventId: ids.eventId,
				entryId: ids.entryId,
			},
			"tournamentEntryRankingSummary"
		);
	}

	/* eventOverallResult */
	add(
		"eventOverallResult",
		"eventOverallResult",
		"query EventOverallResult { eventOverallResult { event averageScore highestScore } }",
		{},
		"eventOverallResult"
	);

	/* eventStats */
	if (ids.tournamentId && ids.eventId) {
		add(
			"eventStats",
			"tournamentSelectionStats",
			"query TournamentSelectionStats($tournamentId: Int!, $eventId: Int!) { tournamentSelectionStats(tournamentId: $tournamentId, eventId: $eventId, limit: 5) { totalEntries goalkeepers { id } defenders { id } } }",
			{ tournamentId: ids.tournamentId, eventId: ids.eventId },
			"tournamentSelectionStats"
		);
	}

	/* miniProgram */
	add(
		"miniProgram",
		"miniProgramNotice",
		"query MiniProgramNotice { miniProgramNotice }",
		{},
		"miniProgramNotice"
	);

	return q;
}

/* ------------------------------------------------------------------ */
/* Execution                                                           */
/* ------------------------------------------------------------------ */

async function runBenchmark(): Promise<void> {
	logger.info("Starting benchmark...");
	const benchmarkOutputFile = resolveExternalOutputFile(BENCHMARK_OUTPUT_FILE);

	// Bootstrap
	const contract = await validateDatabaseContract(database);
	// ioredis prints the endpoint to stderr if no error listener is installed.
	for (const client of [getRedis(), getRateLimitRedis()]) {
		client.on("error", () => logger.warn("Benchmark Redis connection failed"));
	}
	await connectRedis();
	const redis = createReadOnlyRedis(getRedis());
	const createContext = (iteration?: number): GraphQLContext => ({
		requestScope: {},
		data: new ReadModelClient(database, contract.currentSeason),
		database,
		currentSeason: contract.currentSeason,
		// Entry-scoped reads, including public transfer history, use the same
		// revisioned cache keys as the runtime. Without this value the benchmark
		// fails before the resolver and cannot produce operation evidence.
		dataRevision:
			BENCHMARK_FRESH_CACHE && iteration !== undefined
				? `${contract.datasetRevision}.benchmark-${iteration + 1}`
				: contract.datasetRevision,
		redis,
		logger: logger.child({}, { level: "silent" }),
	});

	const apollo = new ApolloServer<GraphQLContext>({ schema });
	await apollo.start();

	const ids = await discoverIds(contract.currentSeason.seasonId);
	if (BENCHMARK_ENTRY_ID !== null) {
		// A high-fanout entry makes the expensive public transfer path visible in
		// evidence instead of benchmarking only the smallest discovered entry.
		ids.entryId = BENCHMARK_ENTRY_ID;
		ids.entryEventEntryId = BENCHMARK_ENTRY_ID;
	}
	const allQueries = buildQueries(ids);
	const queries = BENCHMARK_QUERY_FILTER
		? allQueries.filter((query) => query.name === BENCHMARK_QUERY_FILTER)
		: allQueries;
	if (queries.length === 0) {
		throw new Error("No benchmark query matched the filter");
	}

	const results: BenchmarkResult[] = [];

	// Warm one operation without sharing its request-scoped caches with the measured samples.
	logger.info("Priming connections with a warm-up query...");
	try {
		await apollo.executeOperation(
			{ query: "query Warmup { currentEventInfo { currentEvent } }" },
			{ contextValue: createContext() }
		);
	} catch {
		// ignore
	}

	for (const q of queries) {
		logger.info({ domain: q.domain, query: q.name }, "Benchmarking query");

		const samples: TimedOperationResult[] = [];
		for (let i = 0; i < BENCHMARK_ITERATIONS; i++) {
			samples.push(await runTimedOperation(apollo, createContext(i), q));
		}
		results.push({
			domain: q.domain,
			query: q.name,
			iterations: BENCHMARK_ITERATIONS,
			timeoutMs: QUERY_TIMEOUT_MS,
			...summarizeQuery(samples),
		});
	}

	await apollo.stop();

	/* ---------------------------------------------------------------- */
	/* Reporting                                                         */
	/* ---------------------------------------------------------------- */

	// Group by domain
	const grouped = new Map<string, BenchmarkResult[]>();
	for (const r of results) {
		const list = grouped.get(r.domain) ?? [];
		list.push(r);
		grouped.set(r.domain, list);
	}

	// Console output
	console.log(`\n${"=".repeat(100)}`);
	console.log("GRAPHQL QUERY BENCHMARK RESULTS (direct Apollo execution, excludes HTTP)");
	console.log(`Timestamp: ${nowIso()}`);
	console.log("Redis:     configured primary read-only endpoint (address redacted)");
	console.log("Postgres:  read-only Data Platform");
	console.log(
		`Mode:      read-only Redis, ${BENCHMARK_ITERATIONS} samples/query${
			BENCHMARK_QUERY_FILTER ? `, filter=${queries[0].name}` : ""
		}${BENCHMARK_FRESH_CACHE ? ", fresh-cache" : ""}`
	);
	console.log(`Timeout:   ${QUERY_TIMEOUT_MS} ms/query sample`);
	console.log("=".repeat(100));

	const domains = Array.from(grouped.keys()).sort();
	for (const domain of domains) {
		const rows = grouped.get(domain) ?? [];
		console.log(`\n📦 Domain: ${domain}`);
		console.log("─".repeat(100));
		console.log(
			`  ${"Query".padEnd(40)} ${"Median".padStart(10)} ${"P95".padStart(10)} ${"Min".padStart(10)} ${"Max".padStart(10)} ${"Status".padStart(8)} ${"Count".padStart(8)}`
		);
		console.log("─".repeat(100));
		for (const r of rows) {
			const count = r.resultCount !== null ? String(r.resultCount) : "N/A";
			const queryName = r.query.length > 38 ? `${r.query.slice(0, 35)}...` : r.query;
			console.log(
				`  ${queryName.padEnd(40)} ${formatMs(r.medianMs).padStart(10)} ${formatMs(r.p95Ms).padStart(10)} ${formatMs(r.minMs).padStart(10)} ${formatMs(r.maxMs).padStart(10)} ${r.status.padStart(8)} ${count.padStart(8)}`
			);
			if (r.error) {
				console.log(`    error: ${r.error}`);
			}
		}
	}

	// Summary
	const summary = summarizeBenchmark(results);
	const { sampleCounts } = summary;

	console.log(`\n${"=".repeat(100)}`);
	console.log("SUMMARY");
	console.log("=".repeat(100));
	console.log(`Total queries:      ${results.length}`);
	console.log(`Iterations/query:   ${BENCHMARK_ITERATIONS}`);
	console.log(
		`Collected samples:  ${summary.totalSamples} successful, ${sampleCounts.error} errors, ${sampleCounts.timeout} timed out, ${sampleCounts.notReady} not ready`
	);
	console.log(`OK queries:         ${summary.okQueries} / ${results.length}`);
	console.log(`Partial queries:    ${summary.partialQueries} / ${results.length}`);
	console.log(`Failed queries:     ${summary.failedQueries} / ${results.length}`);
	console.log(`Timed out queries:  ${summary.timedOutQueries} / ${results.length}`);
	console.log(`Not ready queries:  ${summary.notReadyQueries} / ${results.length}`);
	console.log(`Median (ms):        ${formatMs(summary.medianMs)}`);
	console.log(`P95 (ms):           ${formatMs(summary.p95Ms)}`);
	console.log("=".repeat(100));

	// Write JSON report
	const report = {
		meta: {
			timestamp: nowIso(),
			execution: "apollo-direct",
			databaseMode: "read-only",
			datasetRevision: contract.datasetRevision,
			totalQueries: results.length,
			iterations: BENCHMARK_ITERATIONS,
			timeoutMs: QUERY_TIMEOUT_MS,
			queryFilter: BENCHMARK_QUERY_FILTER ? queries[0].name : null,
			freshCache: BENCHMARK_FRESH_CACHE,
			redisMode: "read-only",
		},
		summary,
		results,
	};

	if (benchmarkOutputFile) {
		await Bun.write(benchmarkOutputFile, JSON.stringify(report, null, 2));
		console.log("\nJSON report saved outside the repository.\n");
	} else {
		console.log(
			"\nJSON report was not written; set BENCHMARK_OUTPUT_FILE to an absolute path outside the repository to persist it.\n"
		);
	}
}

if (import.meta.main) {
	runBenchmark()
		.then(() => Promise.all([closeRedis(), closeDbPool()]))
		.catch(() => {
			logger.error("Benchmark failed");
			process.exit(1);
		});
}
