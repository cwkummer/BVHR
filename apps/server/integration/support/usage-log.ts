/**
 * Once a second, writes one line to a file with the CPU and memory the Worker (and the test process) use, next
 * to numbers the load test supplies (such as the games running). It reads `/proc`, so it only works on Linux; elsewhere
 * it does nothing.
 *
 * Every load test writes this file by default, to `apps/server/load-logs/<test>-<date and time>.log` (ignored by git).
 * `LOAD_LOG=<path>` picks another file and `LOAD_LOG=off` turns it off. The end-of-run report is saved next to the log (`saveReport`). CPU is a percentage of one core, so 100 is one busy
 * core and a Worker that uses two cores shows 200. `worker_cpu_pct` counts every thread of the Worker; `worker_main_cpu_pct`
 * only its main thread (where workerd's event loop runs), so the log shows how close the Worker is to its one-thread limit.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const PAGE_BYTES = 4096;
const CLOCK_TICKS_PER_SECOND = 100; // USER_HZ, 100 on every Linux the tests run on

export type ProcessReading = { pid: number; parent: number; name: string; cpuSeconds: number; megabytes: number };

/** Reads one `/proc/<pid>/stat` line: the name sits in brackets and may itself hold spaces and brackets. */
export function parseStat(line: string): ProcessReading | null {
  const open = line.indexOf("(");
  const close = line.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const fields = line
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const parent = Number(fields[1]);
  const userTicks = Number(fields[11]);
  const systemTicks = Number(fields[12]);
  const residentPages = Number(fields[21]);
  if ([parent, userTicks, systemTicks, residentPages].some((n) => !Number.isFinite(n))) return null;
  return {
    pid: Number(line.slice(0, open).trim()),
    parent,
    name: line.slice(open + 1, close),
    cpuSeconds: (userTicks + systemTicks) / CLOCK_TICKS_PER_SECOND,
    megabytes: (residentPages * PAGE_BYTES) / 1_048_576,
  };
}

/** CPU seconds the main thread of a process has used (the thread whose id is the process id), or null if it is gone. */
function mainThreadSeconds(pid: number): number | null {
  try {
    return parseStat(readFileSync(`/proc/${pid}/task/${pid}/stat`, "utf8"))?.cpuSeconds ?? null;
  } catch {
    return null;
  }
}

/** Every running process, or an empty list where `/proc` does not exist. */
function readAll(): ProcessReading[] {
  let entries: string[];
  try {
    entries = readdirSync("/proc").filter((e) => /^\d+$/.test(e));
  } catch {
    return [];
  }
  const out: ProcessReading[] = [];
  for (const e of entries) {
    try {
      const r = parseStat(readFileSync(`/proc/${e}/stat`, "utf8"));
      if (r) out.push(r);
    } catch {
      // The process ended while we looked.
    }
  }
  return out;
}

/** `root` and everything it started. */
export function descendants(all: ProcessReading[], root: number): ProcessReading[] {
  const children = new Map<number, ProcessReading[]>();
  for (const p of all) children.set(p.parent, [...(children.get(p.parent) ?? []), p]);
  const out: ProcessReading[] = [];
  const todo = all.filter((p) => p.pid === root);
  while (todo.length > 0) {
    const p = todo.pop() as ProcessReading;
    out.push(p);
    todo.push(...(children.get(p.pid) ?? []));
  }
  return out;
}

export type UsageSummary = {
  seconds: number;
  /** Percent of one core, over the whole run and at the busiest second. */
  workerCpuAverage: number;
  workerCpuMax: number;
  /** The same for the Worker's main threads alone. */
  workerMainCpuAverage: number;
  workerMainCpuMax: number;
  workerMegabytesStart: number;
  workerMegabytesPeak: number;
  testCpuAverage: number;
  file: string;
};

export type UsageLog = { stop(): UsageSummary | null };

const stamp = () =>
  new Date()
    .toISOString()
    .replace(/\.\d+Z$/, "")
    .replace(/[-:]/g, "")
    .replace("T", "-");

/** Where this run's log goes, or "" when it is switched off. */
export function logPath(testName: string, serverDir: string, env: Record<string, string | undefined> = process.env) {
  const chosen = env.LOAD_LOG;
  if (chosen === "off") return "";
  return chosen ? resolve(chosen) : join(serverDir, "load-logs", `${testName}-${stamp()}.log`);
}

/**
 * Starts writing the log. `serverPid` is the `wrangler dev` process: the Worker's usage is everything it started that is
 * called `workerd`. `columns` names the numbers `extra()` returns each second (they come first on every line).
 */
export function startUsageLog(options: {
  testName: string;
  serverDir: string;
  serverPid: number;
  /** The Worker's process name (default `workerd`). */
  workerName?: string;
  columns: string[];
  extra: () => (number | string)[];
}): UsageLog {
  const file = logPath(options.testName, options.serverDir);
  if (!file || readAll().length === 0) return { stop: () => null };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `${["seconds", ...options.columns, "worker_cpu_pct", "worker_main_cpu_pct", "worker_mb", "test_cpu_pct", "test_mb"].join(" ")}\n`,
  );

  const startedAt = Date.now();
  let lastAt = startedAt;
  let previous = new Map<number, number>();
  let previousMain = new Map<number, number>();
  const workerCpu: number[] = [];
  const workerMainCpu: number[] = [];
  const testCpu: number[] = [];
  const workerMb: number[] = [];

  const sample = () => {
    const now = Date.now();
    const all = readAll();
    const workers = descendants(all, options.serverPid).filter((p) => p.name === (options.workerName ?? "workerd"));
    const test = all.filter((p) => p.pid === process.pid);
    const seconds = Math.max(0.001, (now - lastAt) / 1000);
    const cpu = (group: ProcessReading[]) =>
      group.reduce((sum, p) => sum + Math.max(0, p.cpuSeconds - (previous.get(p.pid) ?? p.cpuSeconds)), 0) /
      seconds /
      0.01;
    const worker = Math.round(cpu(workers));
    const mains = new Map<number, number>();
    for (const p of workers) {
      const used = mainThreadSeconds(p.pid);
      if (used !== null) mains.set(p.pid, used);
    }
    const main = Math.round(
      [...mains].reduce((sum, [pid, used]) => sum + Math.max(0, used - (previousMain.get(pid) ?? used)), 0) /
        seconds /
        0.01,
    );
    const own = Math.round(cpu(test));
    const workerMemory = Math.round(workers.reduce((sum, p) => sum + p.megabytes, 0));
    const testMemory = Math.round(test.reduce((sum, p) => sum + p.megabytes, 0));
    if (workers.length > 0 && previous.size > 0) {
      workerCpu.push(worker);
      workerMainCpu.push(main);
      testCpu.push(own);
      workerMb.push(workerMemory);
    }
    previous = new Map([...workers, ...test].map((p) => [p.pid, p.cpuSeconds]));
    previousMain = mains;
    lastAt = now;
    appendFileSync(
      file,
      `${[Math.round((now - startedAt) / 1000), ...options.extra(), worker, main, workerMemory, own, testMemory].join(" ")}\n`,
    );
  };

  sample();
  const timer = setInterval(sample, 1_000);
  const mean = (values: number[]) => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length);
  return {
    stop() {
      clearInterval(timer);
      return {
        seconds: Math.round((Date.now() - startedAt) / 1000),
        workerCpuAverage: Math.round(mean(workerCpu)),
        workerCpuMax: Math.max(0, ...workerCpu),
        workerMainCpuAverage: Math.round(mean(workerMainCpu)),
        workerMainCpuMax: Math.max(0, ...workerMainCpu),
        workerMegabytesStart: workerMb[0] ?? 0,
        workerMegabytesPeak: Math.max(0, ...workerMb),
        testCpuAverage: Math.round(mean(testCpu)),
        file,
      };
    },
  };
}

/** Where a run's report goes: next to its log, with the same name and `-report.txt` in place of `.log`. */
export function reportPath(logFile: string): string {
  return `${logFile.replace(/\.log$/, "")}-report.txt`;
}

/** Where a run's bot trace goes: next to its log, with `-trace.txt` in place of `.log`. */
export function tracePath(logFile: string): string {
  return `${logFile.replace(/\.log$/, "")}-trace.txt`;
}

/** Saves the bot trace next to the usage log. Returns the file, or null when there is no log. */
export function saveTrace(usage: UsageSummary | null, trace: string): string | null {
  if (!usage) return null;
  const file = tracePath(usage.file);
  writeFileSync(file, `${trace.trim()}\n`);
  return file;
}

/** Saves the end-of-run report next to the usage log. Returns the file, or null when there is no log (`LOAD_LOG=off`, or no `/proc`). */
export function saveReport(usage: UsageSummary | null, report: string): string | null {
  if (!usage) return null;
  const file = reportPath(usage.file);
  writeFileSync(file, `${report.trim()}\n`);
  return file;
}

/** One line for the end-of-run report. */
export function describeUsage(u: UsageSummary | null): string {
  if (!u) return "  worker CPU and memory:       not measured (no /proc, or LOAD_LOG=off)";
  return `  worker CPU and memory:       CPU ${u.workerCpuAverage}% on average, ${u.workerCpuMax}% at most (of one core; main thread ${u.workerMainCpuAverage}% on average, ${u.workerMainCpuMax}% at most); memory ${u.workerMegabytesStart} MB at the start, ${u.workerMegabytesPeak} MB at most; the test process used ${u.testCpuAverage}% CPU; log: ${u.file}`;
}
