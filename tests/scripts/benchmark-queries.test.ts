import { describe, expect, it } from "bun:test";
import { formatMs, summarizeBenchmark, summarizeQuery } from "../../scripts/benchmark-queries";

const success = (ms: number) => ({ status: "OK", ms, resultCount: 1, error: null }) as const;
const failure = (status: "ERROR" | "TIMEOUT" | "NOT_READY") =>
	({ status, ms: null, resultCount: null, error: status }) as const;

describe("direct Apollo benchmark statistics", () => {
	it("keeps empty timings null and reports each reason for missing samples", () => {
		const rows = (["ERROR", "TIMEOUT", "NOT_READY"] as const).map((status) =>
			summarizeQuery([failure(status), failure(status)])
		);
		const totals = summarizeBenchmark(rows);
		expect(totals).toMatchObject({
			totalSamples: 0,
			okQueries: 0,
			partialQueries: 0,
			failedQueries: 1,
			timedOutQueries: 1,
			notReadyQueries: 1,
			medianMs: null,
			p95Ms: null,
			sampleCounts: { ok: 0, error: 2, timeout: 2, notReady: 2 },
		});
		expect(formatMs(totals.p95Ms)).toBe("N/A");
		for (const row of rows) {
			expect(row).toMatchObject({ medianMs: null, p95Ms: null, minMs: null, maxMs: null });
		}
	});

	it("pools only successful measurements, including partial queries", () => {
		const mixed = summarizeQuery([
			success(4),
			failure("TIMEOUT"),
			failure("NOT_READY"),
			failure("ERROR"),
		]);
		const ok = summarizeQuery([success(1), success(2), success(100)]);
		expect(mixed).toMatchObject({ status: "PARTIAL", medianMs: 4, p95Ms: 4 });
		expect(summarizeBenchmark([mixed, ok])).toMatchObject({
			totalSamples: 4,
			okQueries: 1,
			partialQueries: 1,
			failedQueries: 0,
			medianMs: 2,
			p95Ms: 100,
			sampleCounts: { ok: 4, error: 1, timeout: 1, notReady: 1 },
		});
	});

	it("preserves a measured zero and does not average per-query percentiles", () => {
		const quick = summarizeQuery(Array.from({ length: 20 }, () => success(0)));
		const slow = summarizeQuery([success(100)]);
		const totals = summarizeBenchmark([quick, slow]);
		expect(totals).toMatchObject({ totalSamples: 21, okQueries: 2, medianMs: 0, p95Ms: 0 });
		expect(formatMs(totals.medianMs)).toBe("0.0");
	});
});
