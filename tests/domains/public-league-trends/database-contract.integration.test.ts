import { describe, expect, it } from "bun:test";
import { createPublicLeagueTrendsRepository } from "../../../src/domains/public-league-trends/repository";
import { buildSnapshotContext, TestRedis } from "../../helpers/data-publication";

const enabled = process.env.RUN_DATABASE_CONTRACT_INTEGRATION === "1";

describe.skipIf(!enabled)("public league trends database contract", () => {
	it("prepares the catalog query against the current Data Platform schema", async () => {
		const [{ createDatabaseExecutor }, { DatabasePool }] = await Promise.all([
			import("../../../src/infra/database"),
			import("../../../src/infra/db-pool"),
		]);

		const pool = new DatabasePool({ connectionString: process.env.DATABASE_URL!, max: 1 });
		const database = createDatabaseExecutor(undefined, () => pool.connect());
		try {
			const repository = createPublicLeagueTrendsRepository({
				query: async (sql, values) => {
					await database.query(`EXPLAIN (FORMAT JSON, COSTS OFF) ${sql}`, values);
					return { rows: [] };
				},
			});
			const context = buildSnapshotContext(new TestRedis());
			const result = await repository.list(context);

			expect(result).toEqual([]);
		} finally {
			await pool.end();
		}
	});
});
