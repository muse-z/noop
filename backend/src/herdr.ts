// Optional mirror of a run in the owner's Herdr window (herdr-core, CLI `hc`).
//
// The run itself does not change: runAgent still spawns the CLI headless and parses its stream-json, so the timeout,
// deadline, stall watch, cancel and account switching stay exactly as they are. With `[herdr] enabled = true` it also
// opens one terminal of Noop's own in a "Noop" space of the window. That terminal tails a readable transcript of the
// run; when the run ends it prints how to resume the session and drops into a shell in the run's folder, so the owner
// can take over with `claude --resume <session>`.
//
// Hard rules (owner decision D-0008):
// - hc send / kill / rm only ever target an address this module started and recorded, and only while `hc get` still
//   shows that address carrying noop=1 and our noop_task label. Never a name, never a pattern, never the owner's terminals.
// - The terminal has no parent and notes off, so hc never types into an owner's session about it.
// - Any hc or herdr-app failure is logged and ignored: the run carries on headless.
// - Nothing here runs on the run's path synchronously except small file writes: every hc call is async and bounded,
//   and every entry point swallows its own errors, so a broken or hung hc cannot slow, stop or fail a run.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type Cfg, P } from "./core";

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (argv: string[]) => Promise<ExecResult>;

const CALL_TIMEOUT_MS = 5_000;
/** One short, bounded, async call: a hung hc never holds the daemon up. */
export const exec: Exec = async (argv) => {
  try {
    const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore", cwd: "/tmp" });
    const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, CALL_TIMEOUT_MS);
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    clearTimeout(t);
    return { code: code ?? 1, stdout, stderr };
  } catch (e) {
    return { code: 127, stdout: "", stderr: String(e) };
  }
};

export type HerdrCfg = { enabled: boolean; space: string; keepMinutes: number; hc: string; app: string };
export function herdrCfg(cfg: Cfg): HerdrCfg {
  const h = cfg.herdr ?? {};
  const bin = join(homedir(), ".local", "bin");
  return {
    enabled: h.enabled === true,
    space: typeof h.space === "string" && h.space.trim() ? h.space.trim() : "Noop",
    keepMinutes: Number.isFinite(h.keep_minutes) ? Math.max(0, Number(h.keep_minutes)) : 30,
    hc: h.hc || (existsSync(join(bin, "hc")) ? join(bin, "hc") : "hc"),
    app: h.app || (existsSync(join(bin, "herdr-app")) ? join(bin, "herdr-app") : "herdr-app"),
  };
}

// ---- ownership record: the only list hc kill / send may ever act on ----

type Owned = { address: string; task: string; started: string; ended?: string; dir?: string };
/** A run whose end was never recorded (daemon restarted mid-run) counts as ended after this long. */
const STALE_MS = 12 * 3_600_000;
const registryFile = () => P("logs", "herdr", "terminals.json");
export function owned(file = registryFile()): Owned[] {
  try { const v = JSON.parse(readFileSync(file, "utf8")); return Array.isArray(v) ? v : []; } catch { return []; }
}
/** Read-modify-write with no await in between, written via rename so a crash never leaves half a file. */
function update(file: string, f: (list: Owned[]) => Owned[]) {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(f(owned(file)), null, 1));
    renameSync(tmp, file);
  } catch {}
}
function forget(address: string, file: string, removeFiles: boolean) {
  const o = owned(file).find((x) => x.address === address);
  update(file, (l) => l.filter((x) => x.address !== address));
  if (removeFiles && o?.dir && o.dir.startsWith(dirname(file))) try { rmSync(o.dir, { recursive: true, force: true }); } catch {}
}

async function getTerm(address: string, h: HerdrCfg, run: Exec): Promise<any | undefined> {
  const r = await run([h.hc, "get", address, "--json"]);
  if (r.code) return undefined;
  try { return JSON.parse(r.stdout); } catch { return undefined; }
}

/** True only for an address Noop recorded at start that hc still shows with our labels. */
export async function isOwn(address: string, task: string, h: HerdrCfg, run: Exec = exec, file = registryFile()): Promise<boolean> {
  if (!/^t[0-9a-z]+$/.test(address)) return false; // a bare address, never a name or machine/path
  if (!owned(file).some((o) => o.address === address && o.task === task)) return false;
  const t = await getTerm(address, h, run);
  return !!t && t.address === address && t.labels?.noop === "1" && t.labels?.noop_task === task;
}

/** The only way this module sends text to a terminal. */
export async function sendOwn(address: string, task: string, text: string, h: HerdrCfg, run: Exec = exec, file = registryFile()): Promise<boolean> {
  if (!(await isOwn(address, task, h, run, file))) return false;
  return (await run([h.hc, "send", address, text])).code === 0;
}

/** The viewer, its tail, or the plain login shell it ends in: anything else in the foreground is the owner's. */
function ownerBusy(t: any): boolean {
  const fg = String(t?.foreground?.argv?.[0] ?? "");
  return !!fg && !/(^|\/)-?(zsh|bash|sh|fish|dash|ksh|tcsh|nu|tail|sleep)$/.test(fg);
}

/** The only way this module ends a terminal. A terminal the owner has started a program in is handed over instead:
 *  forgotten, so Noop never touches it again. */
export async function killOwn(address: string, task: string, h: HerdrCfg, run: Exec = exec, file = registryFile()): Promise<boolean> {
  if (!(await isOwn(address, task, h, run, file))) return false;
  if (ownerBusy(await getTerm(address, h, run))) { forget(address, file, false); return false; }
  await run([h.hc, "kill", address]);
  await run([h.hc, "rm", address]);
  forget(address, file, true);
  return true;
}

/** Ends recorded terminals whose run finished more than keepMinutes ago; forgets ones hc no longer knows. */
export async function sweep(h: HerdrCfg, run: Exec = exec, file = registryFile(), now = Date.now()) {
  for (const o of owned(file)) {
    const end = o.ended ? Date.parse(o.ended) : Date.parse(o.started) + STALE_MS;
    if (!(now - end >= h.keepMinutes * 60_000)) continue;
    if (!(await getTerm(o.address, h, run))) { forget(o.address, file, true); continue; }
    await killOwn(o.address, o.task, h, run, file);
  }
}

// ---- the window's space ----

/** The id of the space named `name`, made (unfocused) when missing; undefined when the window is not open. */
export async function spaceId(h: HerdrCfg, run: Exec = exec): Promise<string | undefined> {
  const find = async () => {
    const r = await run([h.app, "ls"]);
    if (r.code) return undefined;
    try { return (JSON.parse(r.stdout).spaces ?? []).find((s: any) => s.name === h.space && !s.machine)?.id as string | undefined; } catch { return undefined; }
  };
  const id = await find();
  if (id) return id;
  const made = await run([h.app, "do", "space.new", "--name", h.space, "--folder", join(homedir(), ".noop", "work"), "--machine", "", "--tab", "home", "--focus", "false"]);
  if (made.code) return undefined;
  return find();
}

/** Best effort: call the tab holding our terminal after the task, so the window reads "Noop / T-0042". */
async function nameTab(h: HerdrCfg, address: string, task: string, run: Exec) {
  const r = await run([h.app, "ls"]);
  if (r.code) return;
  try {
    for (const s of JSON.parse(r.stdout).spaces ?? []) for (const t of s.tabs ?? [])
      if ((t.terminals ?? []).length === 1 && t.terminals[0].terminal === address) { await run([h.app, "do", "tab.rename", "--id", String(t.id), "--name", task]); return; }
  } catch {}
}

// ---- readable transcript ----

/** Control characters out (ESC, OSC, BEL…): model output must not drive the owner's terminal (clipboard, title, links). */
export const safeText = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v));
const clip = (s: string, n: number) => { s = s.replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
function toolLine(name: unknown, input: any): string {
  const arg = input?.command ?? input?.file_path ?? input?.pattern ?? input?.description ?? input?.prompt ?? input?.url ?? "";
  return `▸ ${str(name)}${arg ? `  ${clip(str(arg), 160)}` : ""}`;
}
const items = (v: unknown): any[] => (Array.isArray(v) ? v.filter((c) => c && typeof c === "object") : []);

/** One stream-json line → what the owner reads in the window ("" for lines not worth showing). Never throws. */
export function readable(line: string): string {
  try {
    const e = JSON.parse(line);
    if (!e || typeof e !== "object") return "";
    const sub = e.parent_tool_use_id ? "  │ " : "";
    if (e.type === "system" && e.subtype === "init") return `· session ${str(e.session_id) || "?"} · ${str(e.model)} · ${str(e.cwd)}\n`;
    let out = "";
    if (e.type === "assistant") {
      for (const c of items(e.message?.content)) {
        if (c.type === "text" && str(c.text).trim()) out += (sub ? sub + clip(str(c.text), 200) : str(c.text).trim()) + "\n";
        else if (c.type === "tool_use") out += sub + toolLine(c.name, c.input) + "\n";
      }
    } else if (e.type === "user") {
      for (const c of items(e.message?.content)) if (c.type === "tool_result" && c.is_error) out += `${sub}  ✗ ${clip(str(c.content), 160)}\n`;
    } else if (e.type === "result") {
      out = `\n── turn finished (${str(e.subtype) || "?"}, ${str(e.num_turns) || "?"} turns, ${Math.round(Number(e.duration_ms) / 1000 || 0)}s) ──\n`;
    }
    return safeText(out);
  } catch { return ""; }
}

// ---- the mirror a run drives ----

export type Mirror = {
  /** stream-json lines as they arrive; never throws */
  line: (raw: string) => void;
  /** the run ended (any way); prints the resume hint and starts the keep timer; idempotent, never throws */
  end: (how: string) => void;
  /** settles once the terminal is up (its address) or the mirror fell back (undefined); for tests and logs */
  ready: Promise<string | undefined>;
};

const NOOP: Mirror = { line: () => {}, end: () => {}, ready: Promise.resolve(undefined) };
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Starts the mirror for one run, or returns a no-op one (switch off, not Claude, no task id). Synchronously it only
 *  writes three small files; the terminal is opened in the background, and `log` gets one line if that falls back. */
export function startMirror(opts: {
  cfg: Cfg; cli: string; task?: string; cwd: string; env?: Record<string, string>; log: (msg: string) => void;
  run?: Exec; dir?: string; registry?: string;
}): Mirror {
  const h = herdrCfg(opts.cfg);
  if (!h.enabled || opts.cli !== "claude" || !opts.task) return NOOP;
  const task = opts.task, run = opts.run ?? exec, registry = opts.registry ?? registryFile();
  const log = (m: string) => { try { opts.log(m); } catch {} };
  let transcript: string, done: string, viewer: string, dir: string;
  try {
    dir = opts.dir ?? join(dirname(registry), `${task}-${Date.now()}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    transcript = join(dir, "transcript.txt"); done = join(dir, "done"); viewer = join(dir, "viewer.sh");
    writeFileSync(transcript, `Noop ${task} · ${opts.cwd}\n(read-only view of a headless run; take over after it ends)\n\n`, { mode: 0o600 });
    writeFileSync(viewer, [
      "#!/bin/sh",
      `tail -n +1 -f ${sh(transcript)} & T=$!`,
      `while [ ! -e ${sh(done)} ]; do sleep 1; done`,
      "sleep 1; kill $T 2>/dev/null; wait $T 2>/dev/null",
      `cat ${sh(done)}`,
      `cd ${sh(opts.cwd)} 2>/dev/null`,
      `exec "\${SHELL:-/bin/zsh}" -l`,
      "",
    ].join("\n"), { mode: 0o700 });
  } catch (e) {
    log(`[herdr] ${clip(String(e), 200)}; running headless only`);
    return NOOP;
  }

  const ready = (async (): Promise<string | undefined> => {
    if ((await run([h.hc, "server", "status"])).code) { log("[herdr] hc not reachable; running headless only"); return undefined; }
    await sweep(h, run, registry).catch(() => {});
    const space = await spaceId(h, run);
    if (!space) log(`[herdr] no "${h.space}" space (window closed?); the terminal is hidden, reach it with hc attach`);
    const labels = ["noop=1", `noop_task=${task}`, ...(space ? [`herdr.space=${space}`] : [])];
    const r = await run([h.hc, "run", "--bg", "--json", "--no-parent", "--no-notify", "--outlive-parent", "--cwd", opts.cwd,
      ...labels.flatMap((l) => ["--label", l]), "/bin/sh", viewer]);
    let address: string | undefined;
    try { address = JSON.parse(r.stdout).address; } catch {}
    if (r.code || typeof address !== "string" || !/^t[0-9a-z]+$/.test(address)) {
      log(`[herdr] hc run failed (${clip(r.stderr || r.stdout, 200)}); running headless only`);
      return undefined;
    }
    const a = address;
    update(registry, (l) => [...l, { address: a, task, started: new Date().toISOString(), dir }]);
    // the window adopts the new terminal a moment after hc run returns; name its tab then
    if (space) setTimeout(() => { nameTab(h, a, task, run).catch(() => {}); }, 1_500).unref?.();
    return a;
  })().catch((e) => { log(`[herdr] ${clip(String(e), 200)}; running headless only`); return undefined; });

  let session = "", ended = false;
  const write = (s: string) => { if (s) try { appendFileSync(transcript, s); } catch {} };
  return {
    ready,
    line(raw) {
      try {
        if (!session) { const e = JSON.parse(raw); if (e && typeof e.session_id === "string") session = e.session_id; }
      } catch {}
      write(readable(raw));
    },
    end(how) {
      if (ended) return;
      ended = true;
      try {
        const cfgDir = opts.env?.CLAUDE_CONFIG_DIR ? `CLAUDE_CONFIG_DIR=${sh(opts.env.CLAUDE_CONFIG_DIR)} ` : "";
        const keep = h.keepMinutes ? `This terminal is closed in ${h.keepMinutes} min unless you start something in it.` : "";
        const resume = /^[\w-]+$/.test(session) ? `Take over:  ${cfgDir}claude --resume ${session}\n` : "";
        writeFileSync(done, safeText(`\n── Noop ${task}: ${how} ──\n`) + resume + keep + "\n\n");
      } catch {}
      void ready.then((address) => {
        if (!address) return;
        update(registry, (l) => l.map((o) => (o.address === address ? { ...o, ended: new Date().toISOString() } : o)));
        // let the viewer print the footer first
        if (h.keepMinutes === 0) setTimeout(() => { killOwn(address, task, h, run, registry).catch(() => {}); }, 3_000);
        else setTimeout(() => { sweep(h, run, registry).catch(() => {}); }, h.keepMinutes * 60_000 + 1_000).unref?.();
      }).catch(() => {});
    },
  };
}
