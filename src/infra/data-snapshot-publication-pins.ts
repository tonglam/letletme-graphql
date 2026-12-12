import { GraphQLError } from "graphql";
import type { GraphQLContext } from "../graphql/context";
import {
	readDataPublicationItemsAtManifest,
	readDataPublicationItemsObserved,
	readDataPublicationManifest,
	type DataPublication,
	type DataPublicationManifest,
} from "./data-publication";

export const CORE_PUBLICATION_ITEMS = [
	"events",
	"teams",
	"players",
	"phases",
	"fixtures",
	"currentEventId",
] as const;

export const TEAM_SELECTION_CORE_PUBLICATION_ITEMS = [
	...CORE_PUBLICATION_ITEMS,
	"selectionRules",
] as const;

type CoreIdentity = Readonly<{ seasonCode: string; publicationId: string; revision: string }>;

type CorePublicationPin = {
	manifest: Promise<DataPublicationManifest | null>;
	publication?: Promise<DataPublication | null>;
	identity?: CoreIdentity;
	conflict?: GraphQLError;
};

const corePublicationPinMemo = new WeakMap<object, CorePublicationPin>();

export const corePublicationConflict = (context: GraphQLContext): GraphQLError | undefined =>
	corePublicationPinMemo.get(context.requestScope ?? context)?.conflict;

// Compare and bind synchronously after validation. Concurrent PostgreSQL reads
// can finish in either order, and Apollo may use a shallow context copy.
export const bindCoreIdentity = (context: GraphQLContext, snapshot: CoreIdentity): string => {
	const pin = reserveCorePublicationPin(context, "manifest");
	if (pin.conflict) throw pin.conflict;
	const { seasonCode, publicationId, revision } = snapshot;
	const expected = pin.identity;
	const datasetRevision = `core-${revision}`;
	if (
		seasonCode !== context.currentSeason.seasonCode ||
		(context.dataRevision?.match(/^core-\d+$/) && context.dataRevision !== datasetRevision) ||
		(expected &&
			(expected.seasonCode !== seasonCode ||
				expected.publicationId !== publicationId ||
				expected.revision !== revision))
	) {
		pin.conflict = new GraphQLError("Core publication changed during execution", {
			extensions: { code: "DEPENDENCY_UNAVAILABLE" },
		});
		throw pin.conflict;
	}
	pin.identity ??= { seasonCode, publicationId, revision };
	context.dataRevision ??= datasetRevision;
	return datasetRevision;
};

export const bindCoreRevision = <T extends CoreIdentity>(
	context: GraphQLContext,
	loading: Promise<T>
): Promise<T> =>
	loading.then((snapshot) => {
		bindCoreIdentity(context, snapshot);
		return snapshot;
	});

export const reserveCorePublicationPin = (
	context: GraphQLContext,
	mode: "manifest" | "publication"
): CorePublicationPin => {
	const requestScope = context.requestScope ?? context;
	const existing = corePublicationPinMemo.get(requestScope);
	if (existing) {
		if (mode === "publication" && !existing.publication) {
			existing.publication = existing.manifest.then((manifest) =>
				manifest
					? readDataPublicationItemsAtManifest(context.redis, manifest, CORE_PUBLICATION_ITEMS)
					: null
			);
		}
		return existing;
	}

	const scope = {
		dataset: "fpl:core" as const,
		seasonCode: context.currentSeason.seasonCode,
	};
	if (mode === "publication") {
		const read = readDataPublicationItemsObserved(context.redis, scope, CORE_PUBLICATION_ITEMS);
		const pin: CorePublicationPin = {
			publication: read.then((value) => value.publication),
			manifest: read.then((value) => value.observedManifest),
		};
		corePublicationPinMemo.set(requestScope, pin);
		return pin;
	}

	const pin: CorePublicationPin = {
		manifest: readDataPublicationManifest(context.redis, scope),
	};
	corePublicationPinMemo.set(requestScope, pin);
	return pin;
};

export const readPinnedCorePublicationItems = async (
	context: GraphQLContext,
	requiredItemNames: readonly string[]
): Promise<DataPublication | null> => {
	const requestScope = context.requestScope ?? context;
	let pin = corePublicationPinMemo.get(requestScope);
	if (!pin) {
		const scope = {
			dataset: "fpl:core" as const,
			seasonCode: context.currentSeason.seasonCode,
		};
		const read = readDataPublicationItemsObserved(context.redis, scope, requiredItemNames);
		const publication = read.then((value) => value.publication);
		pin = {
			manifest: read.then(
				(value) => value.observedManifest ?? readDataPublicationManifest(context.redis, scope)
			),
		};
		corePublicationPinMemo.set(requestScope, pin);
		return publication;
	}
	if (pin.publication) {
		const publication = await pin.publication;
		if (publication && requiredItemNames.every((name) => Object.hasOwn(publication.items, name))) {
			return publication;
		}
	}
	const manifest = await pin.manifest;
	return manifest
		? readDataPublicationItemsAtManifest(context.redis, manifest, requiredItemNames)
		: null;
};
