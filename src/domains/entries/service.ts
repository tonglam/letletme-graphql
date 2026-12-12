import type { GraphQLContext } from "../../graphql/context";
import { GraphQLError } from "graphql";
import { isPlainRecord as isRecord } from "../../contracts/guards";
import { gqlCacheKey } from "../../infra/cache-key";
import { requestEntryInfoSync } from "../../infra/entry-info-sync";
import { lookupFplEntryResult, type FplEntryLookupResult } from "../../infra/fpl-entry-lookup";
import { metrics } from "../../infra/metrics";
import { QUERY_CACHE_TTL_SECONDS, writeQueryCache } from "../../infra/query-cache";
import { buildPlayerMap } from "../../infra/player-map";
import { buildTeamMap } from "../../infra/team-map";
import { getCoreFixtureSnapshot } from "../../infra/data-snapshot";
import type { Player, Team } from "../../infra/types";
import type { ElementEventResultDataV2 as ElementEventResultData } from "../entry-live/v2-service";
import type { EntryEventTransferRow } from "../entry-live/repository";
import { entryLiveRepository } from "../entry-live/repository";
import {
	type EntryEventTransfersData,
	enrichTransferRows,
} from "../entry-live/transfer-enrichment";
import { readLivePublicationsV2, type LivePublicationReadV2 } from "../entry-live/v2-service";
import type { Entry, EntryEventResult, EntryHistoryInfo, EntryNameUsage } from "./repository";
import { entriesRepository } from "./repository";

export type EntryLookupStatus = "FOUND" | "NOT_FOUND" | "INVALID_ID" | "SATURATED" | "UNAVAILABLE";
export type EntryLookupSource = "DATABASE" | "FPL";
export type EntryPersistenceState = "NOT_REQUIRED" | "QUEUED" | "FAILED_RETRYABLE";
export type EntryLookupResult = Readonly<{
	status: EntryLookupStatus;
	entry: Entry | null;
	retryable: boolean;
	source: EntryLookupSource | null;
	persistenceState: EntryPersistenceState | null;
}>;

const FPL_ENTRY_NEGATIVE_TTL_SECONDS = 60;
const FPL_ENTRY_NEGATIVE_SENTINEL = "__entry_fpl:not_found__";
const MAX_FPL_ENTRY_IN_FLIGHT = 8;
/** FPL's regular season contains at most 38 gameweeks. */
export const MAX_ENTRY_TRANSFER_HISTORY_EVENTS = 38;
const fplEntryFlights = new Map<number, Promise<FplEntryLookupResult>>();
let fplEntryInFlight = 0;
const entryLookupMemos = new WeakMap<object, Map<number, Promise<EntryLookupResult>>>();

const requestEntryLookupMemo = (
	context: GraphQLContext
): Map<number, Promise<EntryLookupResult>> => {
	const scope = context.requestScope ?? context;
	let memo = entryLookupMemos.get(scope);
	if (!memo) {
		memo = new Map();
		entryLookupMemos.set(scope, memo);
	}
	return memo;
};

const countEntryAdmission = (
	event:
		| "negative_hit"
		| "not_found"
		| "unavailable"
		| "saturated"
		| "found"
		| "invalid_id"
		| "persistence_failed"
): void => {
	metrics.cacheRepositoryEvents.labels("entry_fpl", event).inc();
};

const recordEntryLookup = (result: EntryLookupResult): EntryLookupResult => {
	metrics.entryLookupOutcomes
		.labels(result.status, result.source ?? "NONE", result.persistenceState ?? "NONE")
		.inc();
	return result;
};

const readNegativeEntryCache = async (context: GraphQLContext, id: number): Promise<boolean> => {
	try {
		const value = await context.redis.get(gqlCacheKey(context, `entries:fpl-miss:${id}`));
		if (value === FPL_ENTRY_NEGATIVE_SENTINEL) {
			countEntryAdmission("negative_hit");
			return true;
		}
	} catch {
		context.logger.warn({ requestId: context.requestId }, "FPL entry negative cache unavailable");
	}
	return false;
};

const writeNegativeEntryCache = async (context: GraphQLContext, id: number): Promise<void> => {
	try {
		await writeQueryCache(
			context,
			gqlCacheKey(context, `entries:fpl-miss:${id}`),
			FPL_ENTRY_NEGATIVE_SENTINEL,
			FPL_ENTRY_NEGATIVE_TTL_SECONDS
		);
	} catch {
		context.logger.warn({ requestId: context.requestId }, "FPL entry negative cache write failed");
	}
};

const lookupAdmission = (id: number): Promise<FplEntryLookupResult> | null => {
	const existing = fplEntryFlights.get(id);
	if (existing) return existing;
	if (fplEntryInFlight >= MAX_FPL_ENTRY_IN_FLIGHT) return null;
	fplEntryInFlight += 1;
	const flight = lookupFplEntryResult(id);
	fplEntryFlights.set(id, flight);
	const clear = (): void => {
		fplEntryInFlight -= 1;
		if (fplEntryFlights.get(id) === flight) fplEntryFlights.delete(id);
	};
	void flight.then(clear, clear);
	return flight;
};

export type EntryGameweekTransfers = {
	eventId: number;
	eventTransfers: number;
	eventTransfersCost: number;
	transfers: EntryEventTransfersData[];
};

const isEntryGameweekTransfersArray = (value: unknown): value is EntryGameweekTransfers[] =>
	Array.isArray(value) &&
	value.every(
		(item) =>
			isRecord(item) &&
			typeof item.eventId === "number" &&
			typeof item.eventTransfers === "number" &&
			typeof item.eventTransfersCost === "number" &&
			Array.isArray(item.transfers) &&
			item.transfers.every(
				(transfer) =>
					isRecord(transfer) &&
					typeof transfer.elementInCost === "number" &&
					Number.isFinite(transfer.elementInCost) &&
					typeof transfer.elementOutCost === "number" &&
					Number.isFinite(transfer.elementOutCost)
			)
	);

const readEnrichedTransferCache = async (
	context: GraphQLContext,
	key: string
): Promise<EntryGameweekTransfers[] | null> => {
	let cached: string | null;
	try {
		cached = await context.redis.get(key);
	} catch {
		context.logger.warn({ requestId: context.requestId }, "Failed to read enriched transfer cache");
		return null;
	}
	if (cached === null) return null;
	try {
		const parsed: unknown = JSON.parse(cached);
		if (isEntryGameweekTransfersArray(parsed)) return parsed;
	} catch {
		context.logger.warn({ requestId: context.requestId }, "Malformed enriched transfer cache");
	}
	try {
		await context.redis.del(key);
	} catch {
		context.logger.warn(
			{ requestId: context.requestId },
			"Failed to evict enriched transfer cache"
		);
	}
	return null;
};

const readRawTransferCache = async (
	context: GraphQLContext,
	key: string
): Promise<string | null> => {
	try {
		return await context.redis.get(key);
	} catch {
		context.logger.warn({ requestId: context.requestId }, "Failed to read transfer history cache");
		return null;
	}
};

const uniquePositiveIds = (ids: number[]): number[] =>
	Array.from(new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0)));

const livePerformanceKey = (eventId: number, playerId: number): string => `${eventId}:${playerId}`;

type LivePerformance = {
	eventId: number;
	playerId: number;
	minutes: number | null;
	goalsScored: number | null;
	assists: number | null;
	cleanSheets: number | null;
	goalsConceded: number | null;
	ownGoals: number | null;
	penaltiesSaved: number | null;
	penaltiesMissed: number | null;
	yellowCards: number | null;
	redCards: number | null;
	saves: number | null;
	bonus: number | null;
	bps: number | null;
	starts: boolean | null;
	defensiveContribution: number | null;
	expectedGoals: string | null;
	expectedAssists: string | null;
	expectedGoalInvolvements: string | null;
	expectedGoalsConceded: string | null;
	inDreamTeam: boolean | null;
	totalPoints: number;
};

type StoredEntryPick = {
	element: number;
	position: number;
	multiplier: number;
	isCaptain: boolean;
	isViceCaptain: boolean;
};

const asNumber = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;

const asBoolean = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

const asScaled = (value: number | null | undefined, divisor: number): number =>
	typeof value === "number" ? value / divisor : 0;

const parseNullableFloat = (value: string | null | undefined): number | null => {
	if (!value) {
		return null;
	}
	const parsed = Number.parseFloat(value);
	return Number.isFinite(parsed) ? parsed : null;
};

const elementTypeName = (position: number): string => {
	switch (position) {
		case 1:
			return "GKP";
		case 2:
			return "DEF";
		case 3:
			return "MID";
		case 4:
			return "FWD";
		default:
			return "";
	}
};

const mapStoredEntryPick = (raw: unknown): StoredEntryPick | null => {
	if (!isRecord(raw)) {
		return null;
	}

	const element = asNumber(raw.element);
	const position = asNumber(raw.position);
	if (!element || !position) {
		return null;
	}

	return {
		element,
		position,
		multiplier: asNumber(raw.multiplier) ?? 0,
		isCaptain: asBoolean(raw.isCaptain) ?? asBoolean(raw.is_captain) ?? false,
		isViceCaptain: asBoolean(raw.isViceCaptain) ?? asBoolean(raw.is_vice_captain) ?? false,
	};
};

type EventFixtureTeam = {
	fixtureId: number | null;
	teamId: number;
};

const mapEntryPick = (params: {
	eventId: number;
	pick: StoredEntryPick;
	player: Player | undefined;
	team: Team | undefined;
	live: LivePerformance | undefined;
	fixtures: ReadonlyArray<{
		id: number;
		kickoffTime: string | null;
		teamHId: number;
		teamAId: number;
		teamHScore: number | null;
		teamAScore: number | null;
	}>;
	teamsById: ReadonlyMap<number, Team>;
	eventFixtureTeams: ReadonlyArray<EventFixtureTeam>;
	autoSubElements: ReadonlySet<number>;
}): ElementEventResultData => {
	const {
		eventId,
		pick,
		player,
		team,
		live,
		fixtures,
		teamsById,
		eventFixtureTeams,
		autoSubElements,
	} = params;
	const eventTeamId = eventFixtureTeams[0]?.teamId ?? 0;
	const fixtureTeamById = new Map(
		eventFixtureTeams
			.filter((item): item is EventFixtureTeam & { fixtureId: number } => item.fixtureId !== null)
			.map((item) => [item.fixtureId, item.teamId] as const)
	);
	const minutes = live?.minutes ?? 0;
	const yellowCards = live?.yellowCards ?? 0;
	const redCards = live?.redCards ?? 0;
	const playerFixtures = fixtures
		.filter((fixture) => fixtureTeamById.has(fixture.id))
		.sort((left, right) => {
			if (left.kickoffTime === null && right.kickoffTime !== null) return 1;
			if (left.kickoffTime !== null && right.kickoffTime === null) return -1;
			if (left.kickoffTime !== right.kickoffTime) {
				return (left.kickoffTime ?? "").localeCompare(right.kickoffTime ?? "");
			}
			return left.id - right.id;
		});
	const fixtureOpponents = playerFixtures.map((fixture) => {
		const eventTeamIdForFixture = fixtureTeamById.get(fixture.id);
		const wasHome = eventTeamIdForFixture === fixture.teamHId;
		const opponentId = wasHome ? fixture.teamAId : fixture.teamHId;
		const opponent = teamsById.get(opponentId);
		const score =
			fixture.teamHScore === null || fixture.teamAScore === null
				? ""
				: wasHome
					? `${fixture.teamHScore}-${fixture.teamAScore}`
					: `${fixture.teamAScore}-${fixture.teamHScore}`;
		return {
			opponentId,
			opponent,
			wasHome: wasHome ? "H" : "A",
			score,
		};
	});
	const isBlankGameweek = fixtureOpponents.length === 0;

	return {
		season: null,
		event: eventId,
		element: pick.element,
		code: player?.code ?? 0,
		webName: player?.webName ?? "",
		price: asScaled(player?.price, 10),
		elementType: player?.position ?? 0,
		elementTypeName: elementTypeName(player?.position ?? 0),
		teamId: eventTeamId,
		teamCode: team?.code ?? 0,
		teamName: team?.name ?? "",
		teamShortName: team?.shortName ?? "",
		againstId: fixtureOpponents.length === 1 ? (fixtureOpponents[0]?.opponentId ?? 0) : 0,
		againstName: isBlankGameweek
			? "BLANK"
			: fixtureOpponents
					.map((item) => item.opponent?.name ?? "")
					.filter(Boolean)
					.join(" / "),
		againstShortName: isBlankGameweek
			? "BLANK"
			: fixtureOpponents
					.map((item) => item.opponent?.shortName ?? "")
					.filter(Boolean)
					.join(" / "),
		wasHome: fixtureOpponents.map((item) => item.wasHome).join(" / "),
		score: fixtureOpponents.map((item) => item.score).join(" / "),
		position: pick.position,
		multiplier: pick.multiplier,
		isCaptain: pick.isCaptain,
		isViceCaptain: pick.isViceCaptain,
		isGwStarted: true,
		isGwFinished: true,
		isPlayed: minutes > 0 || yellowCards > 0 || redCards > 0,
		playStatus: 4,
		minutes,
		goalsScored: live?.goalsScored ?? 0,
		assists: live?.assists ?? 0,
		cleanSheets: live?.cleanSheets ?? 0,
		goalsConceded: live?.goalsConceded ?? 0,
		defensiveContribution: live?.defensiveContribution ?? 0,
		ownGoals: live?.ownGoals ?? 0,
		penaltiesSaved: live?.penaltiesSaved ?? 0,
		penaltiesMissed: live?.penaltiesMissed ?? 0,
		yellowCards,
		redCards,
		saves: live?.saves ?? 0,
		bonus: live?.bonus ?? 0,
		bps: live?.bps ?? 0,
		totalPoints: live?.totalPoints ?? 0,
		starts: live?.starts ?? null,
		expectedGoals: parseNullableFloat(live?.expectedGoals),
		expectedAssists: parseNullableFloat(live?.expectedAssists),
		expectedGoalInvolvements: parseNullableFloat(live?.expectedGoalInvolvements),
		expectedGoalsConceded: parseNullableFloat(live?.expectedGoalsConceded),
		inDreamTeam: live?.inDreamTeam ?? null,
		pickActive: pick.multiplier > 0,
		autoSub: autoSubElements.has(pick.element),
		bgw: fixtureOpponents.length === 0,
		dgw: fixtureOpponents.length > 1,
	};
};

const officialAutoSubElements = (value: unknown): Set<number> => {
	if (!Array.isArray(value)) return new Set();
	const result = new Set<number>();
	for (const candidate of value) {
		if (!isRecord(candidate)) continue;
		const elementIn = asNumber(candidate.element_in ?? candidate.elementIn);
		if (elementIn !== null && Number.isSafeInteger(elementIn) && elementIn > 0) {
			result.add(elementIn);
		}
	}
	return result;
};

async function loadEventTeamIds(
	context: GraphQLContext,
	eventId: number,
	playerIds: number[],
	fixtures: ReadonlyArray<{ id: number; kickoffTime: string | null }>
): Promise<Map<number, EventFixtureTeam[]>> {
	if (playerIds.length === 0) return new Map();
	try {
		const { data, error } = await context.data
			.read("fpl.player_fixture_stats")
			.select("element_id, event_id, fixture_id, team_id")
			.eq("event_id", eventId)
			.in("element_id", playerIds)
			.order("fixture_id", { ascending: true });
		if (error) {
			throw new Error("Failed to load event-scoped player teams", { cause: error });
		}
		const kickoffByFixtureId = new Map(
			fixtures.map((fixture) => [fixture.id, fixture.kickoffTime] as const)
		);
		const rows = (data ?? []) as Array<{
			element_id?: unknown;
			event_id?: unknown;
			fixture_id?: unknown;
			team_id?: unknown;
		}>;
		const result = new Map<number, EventFixtureTeam[]>();
		rows
			.map((raw) => {
				const fixtureId = asNumber(raw.fixture_id);
				return {
					raw,
					fixtureId,
					kickoffTime: fixtureId === null ? null : (kickoffByFixtureId.get(fixtureId) ?? null),
				};
			})
			.sort((left, right) => {
				if (left.kickoffTime === null && right.kickoffTime !== null) return 1;
				if (left.kickoffTime !== null && right.kickoffTime === null) return -1;
				if (left.kickoffTime !== right.kickoffTime) {
					return (left.kickoffTime ?? "").localeCompare(right.kickoffTime ?? "");
				}
				return (
					(left.fixtureId ?? Number.MAX_SAFE_INTEGER) - (right.fixtureId ?? Number.MAX_SAFE_INTEGER)
				);
			})
			.forEach(({ raw, fixtureId }) => {
				const elementId = asNumber(raw.element_id);
				const rowEventId = asNumber(raw.event_id);
				const teamId = asNumber(raw.team_id);
				if (elementId !== null && rowEventId === eventId && teamId !== null && teamId > 0) {
					const fixtureTeams = result.get(elementId) ?? [];
					const alreadyStored = fixtureTeams.some(
						(item) => item.fixtureId === fixtureId && item.teamId === teamId
					);
					if (!alreadyStored) fixtureTeams.push({ fixtureId, teamId });
					result.set(elementId, fixtureTeams);
				}
			});
		return result;
	} catch (error) {
		context.logger.error(
			{ requestId: context.requestId, eventId, playerCount: playerIds.length },
			"Failed to load event-scoped player teams"
		);
		throw error instanceof Error
			? error
			: new Error("Failed to load event-scoped player teams", { cause: error });
	}
}

async function buildLiveMapForEvents(
	context: GraphQLContext,
	eventIds: number[],
	playerIds: number[],
	playerIdsByEvent?: Map<number, number[]>
): Promise<Map<string, LivePerformance>> {
	const result = new Map<string, LivePerformance>();
	if (eventIds.length === 0 || playerIds.length === 0) return result;

	const uniquePlayerIds = uniquePositiveIds(playerIds);
	const allowedPlayersByEvent = playerIdsByEvent
		? new Map(
				eventIds.map((eventId) => [
					eventId,
					new Set(uniquePositiveIds(playerIdsByEvent.get(eventId) ?? uniquePlayerIds)),
				])
			)
		: null;
	let publications = new Map<number, LivePublicationReadV2>();
	try {
		publications = await readLivePublicationsV2(context, eventIds);
	} catch {
		context.logger.warn(
			{ requestId: context.requestId, eventCount: eventIds.length },
			"Live Points V2 historical projection unavailable"
		);
	}
	const missingEventIds = eventIds.filter((eventId) => !publications.has(eventId));
	if (missingEventIds.length > 0) {
		throw new Error(
			"Live Points V2 historical publication unavailable for event(s): " + missingEventIds.join(",")
		);
	}
	for (const eventId of eventIds) {
		const publication = publications.get(eventId);
		if (!publication) continue;
		const allowed = allowedPlayersByEvent?.get(eventId);
		for (const row of publication.eventLives) {
			const playerId = row.elementId;
			if (allowed && !allowed.has(playerId)) continue;
			result.set(livePerformanceKey(eventId, playerId), {
				eventId,
				playerId,
				minutes: row.minutes,
				goalsScored: row.goalsScored,
				assists: row.assists,
				cleanSheets: row.cleanSheets,
				goalsConceded: row.goalsConceded,
				ownGoals: row.ownGoals,
				penaltiesSaved: row.penaltiesSaved,
				penaltiesMissed: row.penaltiesMissed,
				yellowCards: row.yellowCards,
				redCards: row.redCards,
				saves: row.saves,
				bonus: row.bonus,
				bps: row.bps,
				starts: row.starts,
				defensiveContribution: row.defensiveContribution,
				expectedGoals: row.expectedGoals,
				expectedAssists: row.expectedAssists,
				expectedGoalInvolvements: row.expectedGoalInvolvements,
				expectedGoalsConceded: row.expectedGoalsConceded,
				inDreamTeam: row.inDreamTeam,
				totalPoints: row.totalPoints,
			});
		}
	}

	return result;
}

const entriesServiceBase = {
	getEntrySnapshot(context: GraphQLContext, id: number): Promise<Entry | null> {
		return entriesRepository.getEntrySnapshotById(context, id);
	},

	async lookupEntryById(context: GraphQLContext, id: number): Promise<EntryLookupResult> {
		if (!Number.isSafeInteger(id) || id <= 0) {
			countEntryAdmission("invalid_id");
			return recordEntryLookup({
				status: "INVALID_ID",
				entry: null,
				retryable: false,
				source: null,
				persistenceState: null,
			});
		}
		let stored: Entry | null;
		try {
			stored = await entriesRepository.getEntryById(context, id);
		} catch {
			countEntryAdmission("unavailable");
			context.logger.error({ requestId: context.requestId }, "Entry database lookup failed");
			return recordEntryLookup({
				status: "UNAVAILABLE",
				entry: null,
				retryable: true,
				source: null,
				persistenceState: null,
			});
		}
		if (stored) {
			return recordEntryLookup({
				status: "FOUND",
				entry: stored,
				retryable: false,
				source: "DATABASE",
				persistenceState: "NOT_REQUIRED",
			});
		}

		if (await readNegativeEntryCache(context, id)) {
			return recordEntryLookup({
				status: "NOT_FOUND",
				entry: null,
				retryable: false,
				source: "FPL",
				persistenceState: null,
			});
		}
		const admission = lookupAdmission(id);
		if (!admission) {
			countEntryAdmission("saturated");
			return recordEntryLookup({
				status: "SATURATED",
				entry: null,
				retryable: true,
				source: null,
				persistenceState: null,
			});
		}
		let result: FplEntryLookupResult;
		try {
			result = await admission;
		} catch {
			countEntryAdmission("unavailable");
			context.logger.error({ requestId: context.requestId }, "FPL entry lookup failed");
			return recordEntryLookup({
				status: "UNAVAILABLE",
				entry: null,
				retryable: true,
				source: null,
				persistenceState: null,
			});
		}
		if (result.status === "not_found") {
			countEntryAdmission("not_found");
			await writeNegativeEntryCache(context, id);
			return recordEntryLookup({
				status: "NOT_FOUND",
				entry: null,
				retryable: false,
				source: "FPL",
				persistenceState: null,
			});
		}
		if (result.status === "unavailable") {
			countEntryAdmission("unavailable");
			context.logger.warn(
				{ requestId: context.requestId, reason: result.reason },
				"FPL entry lookup dependency unavailable"
			);
			return recordEntryLookup({
				status: "UNAVAILABLE",
				entry: null,
				retryable: true,
				source: null,
				persistenceState: null,
			});
		}
		countEntryAdmission("found");
		const live = result.entry;

		const persistence = await requestEntryInfoSync(id);
		const persistenceState: EntryPersistenceState = persistence.ok ? "QUEUED" : "FAILED_RETRYABLE";
		if (!persistence.ok) {
			countEntryAdmission("persistence_failed");
			context.logger.warn(
				{ requestId: context.requestId, reason: persistence.reason },
				"FPL entry lookup persistence enqueue failed"
			);
		}
		return recordEntryLookup({
			status: "FOUND",
			entry: live,
			retryable: false,
			source: "FPL",
			persistenceState,
		});
	},

	async getEntryById(context: GraphQLContext, id: number): Promise<Entry | null> {
		const result = await this.lookupEntryById(context, id);
		if (result.status === "FOUND") return result.entry;
		if (result.status === "NOT_FOUND" || result.status === "INVALID_ID") return null;
		throw new GraphQLError("Entry lookup is temporarily unavailable", {
			extensions: { code: "DEPENDENCY_UNAVAILABLE" },
		});
	},

	getEntriesByIds(context: GraphQLContext, ids: number[]): Promise<Map<number, Entry>> {
		return entriesRepository.getEntriesByIds(context, ids);
	},

	getEntryNameUsage(context: GraphQLContext, entryId: number): Promise<EntryNameUsage | null> {
		return entriesRepository.getEntryNameUsage(context, entryId);
	},

	searchEntries(context: GraphQLContext, query: string, limit: number): Promise<Entry[]> {
		return entriesRepository.searchEntries(context, query, limit);
	},

	getEntryHistory(context: GraphQLContext, entryId: number): Promise<EntryEventResult[]> {
		return entriesRepository.getEntryHistory(context, entryId);
	},

	getEntryHistoryInfo(context: GraphQLContext, entryId: number): Promise<EntryHistoryInfo[]> {
		return entriesRepository.getEntryHistoryInfo(context, entryId);
	},

	getEntryEventResult(
		context: GraphQLContext,
		entryId: number,
		eventId: number
	): Promise<EntryEventResult | null> {
		return entriesRepository.getEntryEventResult(context, entryId, eventId);
	},

	getEntryEventResultsByEntryIds(
		context: GraphQLContext,
		entryIds: number[],
		eventId: number
	): Promise<Map<number, EntryEventResult>> {
		return entriesRepository.getEntryEventResultsByEntryIds(context, entryIds, eventId);
	},

	async getEntryEventPicks(
		context: GraphQLContext,
		result: EntryEventResult
	): Promise<ElementEventResultData[]> {
		const picks = result.eventPicks
			.map(mapStoredEntryPick)
			.filter((pick): pick is StoredEntryPick => pick !== null)
			.sort((a, b) => a.position - b.position);
		if (picks.length === 0) {
			return [];
		}

		const playerIds = uniquePositiveIds(picks.map((pick) => pick.element));
		const [playerMap, teamMap, liveByPlayer, fixtureSnapshot] = await Promise.all([
			buildPlayerMap(context, playerIds),
			buildTeamMap(context),
			buildLiveMapForEvents(context, [result.eventId], playerIds),
			getCoreFixtureSnapshot(context),
		]);
		const fixtures = fixtureSnapshot.fixtures.filter(
			(fixture) => fixture.eventId === result.eventId
		);
		const eventFixtureTeamsByPlayer = await loadEventTeamIds(
			context,
			result.eventId,
			playerIds,
			fixtures
		);
		const autoSubElements = officialAutoSubElements(result.eventAutoSub);

		return picks.map((pick) => {
			const player = playerMap.get(pick.element);
			// A missing event-scoped row means the player had no verified club for
			// this event. Do not substitute the player's current club: that can
			// attach a later club's fixture to an historical blank gameweek.
			const eventFixtureTeams = eventFixtureTeamsByPlayer.get(pick.element) ?? [];
			const eventTeamId = eventFixtureTeams[0]?.teamId ?? 0;
			const team = teamMap.get(eventTeamId);
			const live = liveByPlayer.get(livePerformanceKey(result.eventId, pick.element));
			return mapEntryPick({
				eventId: result.eventId,
				pick,
				player,
				team,
				live,
				fixtures,
				teamsById: teamMap,
				eventFixtureTeams,
				autoSubElements,
			});
		});
	},

	async getEntryTransferHistory(
		context: GraphQLContext,
		entryId: number,
		live = false
	): Promise<EntryGameweekTransfers[]> {
		if (!Number.isSafeInteger(entryId) || entryId <= 0) {
			return [];
		}

		const enrichedCacheKey = gqlCacheKey(
			context,
			`entries:transfer-history:enriched:${entryId}${live ? ":live" : ""}`
		);
		const innerCacheKey = gqlCacheKey(context, `entries:transfers:history:${entryId}`);

		// Check both cache keys simultaneously + pre-warm season + start team fetch in parallel
		const teamMapPromise = buildTeamMap(context);
		const [cachedEnriched, cachedInner] = await Promise.all([
			readEnrichedTransferCache(context, enrichedCacheKey),
			readRawTransferCache(context, innerCacheKey),
		]);

		if (cachedEnriched !== null) return cachedEnriched;

		const transferRows = await entryLiveRepository.getEntryTransferHistory(
			context,
			entryId,
			cachedInner
		);
		if (transferRows.length === 0) {
			return [];
		}

		const playerIds = uniquePositiveIds(
			transferRows.flatMap((row) => [row.elementIn, row.elementOut])
		);
		const eventIds = Array.from(new Set(transferRows.map((row) => row.eventId))).sort(
			(a, b) => a - b
		);
		if (eventIds.length > MAX_ENTRY_TRANSFER_HISTORY_EVENTS) {
			throw new GraphQLError("Entry transfer history exceeds the current season event bound", {
				extensions: { code: "DATA_UNAVAILABLE" },
			});
		}

		// Build per-event player map so the live pipeline only requests relevant players per event
		const playerIdsByEvent = new Map<number, number[]>();
		for (const row of transferRows) {
			const ids = playerIdsByEvent.get(row.eventId) ?? [];
			if (!ids.includes(row.elementIn)) ids.push(row.elementIn);
			if (!ids.includes(row.elementOut)) ids.push(row.elementOut);
			playerIdsByEvent.set(row.eventId, ids);
		}

		const livePromise = live
			? buildLiveMapForEvents(context, eventIds, playerIds, playerIdsByEvent)
			: Promise.resolve(new Map<string, LivePerformance>());

		const [playerMap, teamMap, liveByEventAndPlayer] = await Promise.all([
			buildPlayerMap(context, playerIds),
			teamMapPromise,
			livePromise,
		]);

		const rowsByEvent = new Map<number, EntryEventTransferRow[]>();
		for (const row of transferRows) {
			const current = rowsByEvent.get(row.eventId);
			if (current) {
				current.push(row);
			} else {
				rowsByEvent.set(row.eventId, [row]);
			}
		}

		const enriched = eventIds.map((eventId): EntryGameweekTransfers => {
			const eventRows = rowsByEvent.get(eventId) ?? [];
			const liveByPlayer = new Map<number, LivePerformance>();
			for (const row of eventRows) {
				const inLive = liveByEventAndPlayer.get(livePerformanceKey(eventId, row.elementIn));
				if (inLive) {
					liveByPlayer.set(row.elementIn, inLive);
				}
				const outLive = liveByEventAndPlayer.get(livePerformanceKey(eventId, row.elementOut));
				if (outLive) {
					liveByPlayer.set(row.elementOut, outLive);
				}
			}

			const transfers = enrichTransferRows({
				entryId,
				eventId,
				transferRows: eventRows,
				playersById: playerMap,
				teamsById: teamMap,
				liveByPlayer,
			});

			return {
				eventId,
				eventTransfers: eventRows.length,
				eventTransfersCost: eventRows.length > 1 ? (eventRows.length - 1) * 4 : 0,
				transfers,
			};
		});

		await writeQueryCache(
			context,
			enrichedCacheKey,
			JSON.stringify(enriched),
			QUERY_CACHE_TTL_SECONDS.HISTORICAL
		);
		return enriched;
	},
};

export const entriesService = {
	...entriesServiceBase,
	async lookupEntryById(context: GraphQLContext, id: number): Promise<EntryLookupResult> {
		if (!Number.isSafeInteger(id) || id <= 0) {
			return entriesServiceBase.lookupEntryById(context, id);
		}
		const memo = requestEntryLookupMemo(context);
		const existing = memo.get(id);
		if (existing) return existing;
		const pending = entriesServiceBase.lookupEntryById(context, id);
		memo.set(id, pending);
		try {
			return await pending;
		} catch (error) {
			memo.delete(id);
			throw error;
		}
	},
};
