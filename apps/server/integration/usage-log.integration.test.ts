import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  descendants,
  logPath,
  parseStat,
  reportPath,
  saveReport,
  saveTrace,
  startUsageLog,
  tracePath,
} from "./support/usage-log";

describe("usage log", () => {
  const dir = mkdtempSync(join(tmpdir(), "bvhr-usage-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("reads a process line whose name holds spaces and brackets", () => {
    const fields = Array.from({ length: 50 }, () => "0");
    fields[0] = "S"; // state, which comes right after the name
    fields[1] = "42"; // parent
    fields[11] = "150"; // user time in clock ticks
    fields[12] = "50"; // system time
    fields[21] = "256"; // resident pages
    const r = parseStat(`777 (my (odd) name) ${fields.join(" ")}`);
    expect(r).toEqual({ pid: 777, parent: 42, name: "my (odd) name", cpuSeconds: 2, megabytes: 1 });
    expect(parseStat("garbage")).toBeNull();
  });

  test("finds a process and everything it started, and nothing else", () => {
    const p = (pid: number, parent: number) => ({ pid, parent, name: "x", cpuSeconds: 0, megabytes: 0 });
    const all = [p(1, 0), p(10, 1), p(11, 10), p(12, 11), p(20, 1)];
    expect(
      descendants(all, 10)
        .map((r) => r.pid)
        .sort(),
    ).toEqual([10, 11, 12]);
    expect(descendants(all, 99)).toEqual([]);
  });

  test("LOAD_LOG chooses the file, or turns the log off", () => {
    expect(logPath("full-match", "/srv", { LOAD_LOG: "off" })).toBe("");
    expect(logPath("full-match", "/srv", { LOAD_LOG: join(dir, "a.log") })).toBe(join(dir, "a.log"));
    expect(logPath("lobby", "/srv", {})).toMatch(/^\/srv\/load-logs\/lobby-\d{8}-\d{6}\.log$/);
  });

  test("the report is saved next to the log, under the same name, and not at all without a log", () => {
    expect(reportPath("/srv/load-logs/full-match-20260101-000000.log")).toBe(
      "/srv/load-logs/full-match-20260101-000000-report.txt",
    );
    expect(reportPath("/tmp/custom")).toBe("/tmp/custom-report.txt");
    const usage = { file: join(dir, "run.log") } as Parameters<typeof saveReport>[0];
    expect(saveReport(usage, "line one\nline two\n\n")).toBe(join(dir, "run-report.txt"));
    expect(readFileSync(join(dir, "run-report.txt"), "utf8")).toBe("line one\nline two\n");
    expect(saveReport(null, "ignored")).toBeNull();
    expect(tracePath("/srv/load-logs/full-match-20260101-000000.log")).toBe(
      "/srv/load-logs/full-match-20260101-000000-trace.txt",
    );
    expect(saveTrace(usage, "game\n")).toBe(join(dir, "run-trace.txt"));
    expect(readFileSync(join(dir, "run-trace.txt"), "utf8")).toBe("game\n");
    expect(saveTrace(null, "ignored")).toBeNull();
  });

  test("writes a header and one line a second with the CPU and memory of the process", async () => {
    const file = join(dir, "run.log");
    process.env.LOAD_LOG = file;
    try {
      const burn = Bun.spawn(["sh", "-c", "while :; do :; done"]); // a busy child stands in for the Worker
      const log = startUsageLog({
        testName: "unit",
        serverDir: dir,
        serverPid: process.pid,
        workerName: "sh",
        columns: ["games"],
        extra: () => [7],
      });
      await Bun.sleep(2_600);
      burn.kill();
      const summary = log.stop();
      const lines = readFileSync(file, "utf8").trim().split("\n");
      expect(lines[0]).toBe("seconds games worker_cpu_pct worker_main_cpu_pct worker_mb test_cpu_pct test_mb");
      expect(lines.length).toBeGreaterThanOrEqual(3);
      for (const line of lines.slice(1)) {
        const cols = line.split(" ").map(Number);
        expect(cols).toHaveLength(7);
        expect(cols[1]).toBe(7);
        expect(cols[6]).toBeGreaterThan(0); // this process uses some memory
      }
      // The busy child is measured as the worker: about one core, and some memory.
      const last = lines.at(-1)?.split(" ").map(Number) ?? [];
      expect(last[2]).toBeGreaterThan(50);
      expect(last[3]).toBeGreaterThan(50); // a single-threaded child: its main thread is all of its CPU
      expect(last[4]).toBeGreaterThan(0);
      expect(summary?.workerCpuMax).toBeGreaterThan(50);
      expect(summary?.workerMainCpuMax).toBeGreaterThan(50);
      expect(summary?.file).toBe(file);
    } finally {
      delete process.env.LOAD_LOG;
    }
  });
});
