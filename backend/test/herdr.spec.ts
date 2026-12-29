import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Exec, herdrCfg, isOwn, killOwn, owned, readable, sendOwn, startMirror, sweep } from "../src/herdr";
import { cliCommand } from "../src/runner";

const H = herdrCfg({ herdr: { enabled: true, hc: "hc", app: "herdr-app" } });

/** A fake hc: terminals by address with labels; records every call. */
function fakeHc(terms: Record<string, { labels: Record<string, string>; fg?: string }>, opts: { down?: boolean; runFails?: boolean } = {}) {
  const calls: string[][] = [];
  let next = 0x50;
  const run: Exec = async (argv) => {
    calls.push(argv);
    const [bin, cmd, ...rest] = argv;
    if (opts.down) return { code: 1, stdout: "", stderr: "core not running" };
    if (bin === "herdr-app" && cmd === "ls") return { code: 0, stdout: JSON.stringify({ spaces: [{ id: "spNOOP", name: "Noop", machine: null }] }), stderr: "" };
    if (cmd === "server") return { code: 0, stdout: "{}", stderr: "" };
    if (cmd === "get") {
      const t = terms[rest[0]];
      return t ? { code: 0, stdout: JSON.stringify({ address: rest[0], labels: t.labels, foreground: { argv: [t.fg ?? "/bin/zsh"] } }), stderr: "" } : { code: 1, stdout: "", stderr: "no such terminal" };
    }
    if (cmd === "run") {
      if (opts.runFails) return { code: 2, stdout: "", stderr: "boom" };
      const address = `t${(next++).toString(16)}`;
      const labels: Record<string, string> = {};
      for (let i = 0; i < rest.length; i++) if (rest[i] === "--label") { const [k, v] = rest[++i].split("="); labels[k] = v; }
      terms[address] = { labels };
      return { code: 0, stdout: JSON.stringify({ address }), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

const tmp = () => mkdtempSync(join(tmpdir(), "herdr-spec-"));

test("switch off (default): no mirror, no hc call, and the CLI command is unchanged", async () => {
  const { run, calls } = fakeHc({});
  const m = startMirror({ cfg: {}, cli: "claude", task: "T-0001", cwd: "/tmp", log: () => {}, run, registry: join(tmp(), "r.json") });
  m.line('{"type":"system","subtype":"init","session_id":"s"}'); m.end("finished");
  expect(await m.ready).toBeUndefined();
  expect(calls).toEqual([]);
  expect(cliCommand("claude", { herdr: { enabled: true } })).toEqual(cliCommand("claude", {}));
  expect(herdrCfg({}).enabled).toBe(false);
});

test("not for codex runs or runs without a task id", () => {
  const { run, calls } = fakeHc({});
  startMirror({ cfg: { herdr: { enabled: true } }, cli: "codex", task: "T-0001", cwd: "/tmp", log: () => {}, run });
  startMirror({ cfg: { herdr: { enabled: true } }, cli: "claude", cwd: "/tmp", log: () => {}, run });
  expect(calls).toEqual([]);
});

test("herdr not running: falls back to headless with one log line", async () => {
  const { run, calls } = fakeHc({}, { down: true });
  const logs: string[] = [];
  const m = startMirror({ cfg: { herdr: { enabled: true, hc: "hc" } }, cli: "claude", task: "T-0001", cwd: "/tmp", log: (s) => logs.push(s), run, registry: join(tmp(), "r.json"), dir: tmp() });
  expect(await m.ready).toBeUndefined();
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("headless");
  expect(calls.some((c) => c[1] === "run")).toBe(false);
  m.line("{}"); m.end("finished"); // the no-op mirror is safe to drive
});

test("hc run failing also falls back, and nothing is recorded", async () => {
  const { run } = fakeHc({}, { runFails: true });
  const logs: string[] = [], reg = join(tmp(), "r.json");
  const m = startMirror({ cfg: { herdr: { enabled: true, hc: "hc", app: "herdr-app" } }, cli: "claude", task: "T-0001", cwd: "/tmp", log: (s) => logs.push(s), run, registry: reg, dir: tmp() });
  expect(await m.ready).toBeUndefined();
  expect(logs.join()).toContain("hc run failed");
  expect(owned(reg)).toEqual([]);
});

test("mirror: own terminal with labels, no parent, no notes, in the Noop space; readable transcript and resume hint", async () => {
  const terms: Record<string, any> = {};
  const { run, calls } = fakeHc(terms);
  const reg = join(tmp(), "r.json"), dir = tmp();
  const m = startMirror({ cfg: { herdr: { enabled: true, hc: "hc", app: "herdr-app", keep_minutes: 30 } }, cli: "claude", task: "T-0042", cwd: "/tmp",
    env: { CLAUDE_CONFIG_DIR: "/acct/x" }, log: () => {}, run, registry: reg, dir });
  const address = await m.ready;
  const runCall = calls.find((c) => c[1] === "run")!;
  for (const f of ["--no-parent", "--no-notify", "--bg"]) expect(runCall).toContain(f);
  expect(runCall).toContain("noop=1");
  expect(runCall).toContain("noop_task=T-0042");
  expect(runCall).toContain("herdr.space=spNOOP");
  expect(address).toMatch(/^t[0-9a-f]+$/);
  expect(owned(reg).map((o) => o.address)).toEqual([address!]);
  m.line(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1", model: "opus", cwd: "/tmp" }));
  m.line(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Looking at it." }, { type: "tool_use", name: "Bash", input: { command: "ls -la" } }] } }));
  m.line(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "evil \u001b]52;c;aGk=\u0007 done" }] } }));
  m.end("finished");
  await Bun.sleep(10);
  const t = readFileSync(join(dir, "transcript.txt"), "utf8");
  expect(t).toContain("Looking at it.");
  expect(t).toContain("▸ Bash  ls -la");
  expect(t).not.toContain("\u001b");
  expect(t).not.toContain("\u0007");
  const done = readFileSync(join(dir, "done"), "utf8");
  expect(done).toContain("CLAUDE_CONFIG_DIR='/acct/x' claude --resume sess-1");
  expect(owned(reg)[0].ended).toBeTruthy();
});

test("send/kill only reach an address Noop recorded and that still carries its labels", async () => {
  const reg = join(tmp(), "r.json");
  const terms: Record<string, any> = {
    t2: { labels: { where: "灵感 / Master" } }, // the owner's session
    t9: { labels: { noop: "1", noop_task: "T-0042" } }, // Noop's
    t7: { labels: { noop: "1", noop_task: "T-0042" } }, // labelled like ours but never recorded
  };
  writeFileSync(reg, JSON.stringify([{ address: "t9", task: "T-0042", started: "x" }, { address: "t2", task: "T-0042", started: "x" }]));
  const { run, calls } = fakeHc(terms);
  expect(await sendOwn("t2", "T-0042", "hi", H, run, reg)).toBe(false); // recorded (tampered) but labels say it is not ours
  expect(await sendOwn("t7", "T-0042", "hi", H, run, reg)).toBe(false); // labels alone are not enough
  expect(await sendOwn("t9", "T-0099", "hi", H, run, reg)).toBe(false); // another task's
  expect(await killOwn("noop-t-0042", "T-0042", H, run, reg)).toBe(false); // a name, never
  expect(await isOwn("t9", "T-0042", H, run, reg)).toBe(true);
  expect(calls.filter((c) => c[1] === "send" || c[1] === "kill")).toEqual([]);
  expect(await sendOwn("t9", "T-0042", "hi", H, run, reg)).toBe(true);
  expect(await killOwn("t9", "T-0042", H, run, reg)).toBe(true);
  expect(calls.filter((c) => c[1] === "send" || c[1] === "kill").map((c) => c[2])).toEqual(["t9", "t9"]);
  expect(owned(reg).map((o) => o.address)).toEqual(["t2"]);
});

test("sweep keeps a finished terminal for keep_minutes, and never kills one the owner took over", async () => {
  const reg = join(tmp(), "r.json"), now = Date.parse("2026-12-29T10:00:00Z");
  const terms: Record<string, any> = {
    ta: { labels: { noop: "1", noop_task: "T-1001" } },
    tb: { labels: { noop: "1", noop_task: "T-1002" }, fg: "/Users/x/.local/bin/claude" },
    tc: { labels: { noop: "1", noop_task: "T-1003" } },
  };
  writeFileSync(reg, JSON.stringify([
    { address: "ta", task: "T-1001", started: "x", ended: "2026-12-29T09:00:00Z" }, // ended an hour ago
    { address: "tb", task: "T-1002", started: "x", ended: "2026-12-29T09:00:00Z" }, // owner resumed claude in it
    { address: "tc", task: "T-1003", started: "x", ended: "2026-12-29T09:50:00Z" }, // ended 10 min ago
    { address: "td", task: "T-1004", started: "x", ended: "2026-12-29T09:00:00Z" }, // gone from hc
  ]));
  const { run, calls } = fakeHc(terms);
  await sweep(H, run, reg, now);
  expect(calls.filter((c) => c[1] === "kill").map((c) => c[2])).toEqual(["ta"]);
  // tb is handed over (forgotten, never touched again), td is gone, tc is still within keep_minutes
  expect(owned(reg).map((o) => o.address).sort()).toEqual(["tc"]);
});

test("readable(): subagent lines indented, errors shown, junk ignored", () => {
  expect(readable("not json")).toBe("");
  expect(readable("null")).toBe("");
  expect(readable(JSON.stringify({ type: "assistant", parent_tool_use_id: "x", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/a" } }] } }))).toBe("  │ ▸ Read  /a\n");
  expect(readable(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "nope" }] } }))).toContain("✗ nope");
  // odd shapes never throw (a throw here would escape into runAgent's stream reader)
  for (const l of ['{"type":"assistant","message":{"content":[null,{"type":"text","text":5}]}}', '{"type":"assistant","message":{"content":{"a":1}}}', '{"type":"user","message":null}', "[]", "1"])
    expect(typeof readable(l)).toBe("string");
});

test("a run whose end was never recorded (daemon restart) is swept after the stale window", async () => {
  const reg = join(tmp(), "r.json"), now = Date.parse("2026-12-29T23:00:00Z");
  writeFileSync(reg, JSON.stringify([{ address: "te", task: "T-2001", started: "2026-12-29T09:00:00Z" }]));
  const { run, calls } = fakeHc({ te: { labels: { noop: "1", noop_task: "T-2001" } } });
  await sweep(H, run, reg, now);
  expect(calls.filter((c) => c[1] === "kill").map((c) => c[2])).toEqual(["te"]);
});

test("a hung hc never blocks: startMirror returns at once and the run can go on", async () => {
  const run: Exec = () => new Promise(() => {}); // never answers
  const t0 = performance.now();
  const m = startMirror({ cfg: { herdr: { enabled: true, hc: "hc", app: "herdr-app" } }, cli: "claude", task: "T-0001", cwd: "/tmp", log: () => {}, run, registry: join(tmp(), "r.json"), dir: tmp() });
  m.line('{"type":"system","subtype":"init","session_id":"s"}');
  m.end("finished");
  expect(performance.now() - t0).toBeLessThan(200);
});
