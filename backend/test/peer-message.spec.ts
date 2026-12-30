// A herdr peer (another agent on this machine) writes on a task with ~/.noop/bin/noop-say: POST /api/peer on the local
// daemon shows it in the chat and wakes the task, marked as not the owner's. Remote callers and bad input are refused.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { P, readDoc, writeDoc } from "../src/core";
import type { Cfg } from "../src/core";
import { addFollowUp, PEER_MESSAGE, reopenTask } from "../src/brain";
import { feed, handlePeerMessage, PEER_WAKES_PER_HOUR, peerWakeAllowed, resetPeerWakes, setPeerTask, startServer } from "../src/server";

afterEach(() => { resetPeerWakes(); setPeerTask(async () => ""); });

test("a peer message with a task ref is shown and wakes that task; without a ref it is only shown", async () => {
  const woke: string[][] = [];
  setPeerTask(async (tid, from, text) => { woke.push([tid, from, text]); return "the task"; });
  const r = await handlePeerMessage({ from: "t22", ref: "T-0075", text: "部署卡在登录" });
  expect(r.status).toBe(200);
  expect(r.body.woke).toBe("the task");
  expect(woke).toEqual([["T-0075", "t22@herdr", "部署卡在登录"]]);
  const ev = feed("", Infinity).find((e) => e.id === (r.body.event as { id: string }).id)!;
  expect(ev).toMatchObject({ from: "t22@herdr", kind: "notice", ref: "T-0075" });

  const plain = await handlePeerMessage({ from: "t22", text: "just saying" });
  expect(plain.body.woke).toBe("");
  expect(woke.length).toBe(1);
});

test("bad input is refused and a resent id is not shown or woken twice", async () => {
  let wakes = 0;
  setPeerTask(async () => { wakes++; return "x"; });
  expect((await handlePeerMessage({ from: "t22", text: "" })).status).toBe(400);
  expect((await handlePeerMessage({ text: "hi" })).status).toBe(400);
  expect((await handlePeerMessage({ from: "t22", ref: "D-0001", text: "answer A" })).status).toBe(400);
  const id = crypto.randomUUID();
  await handlePeerMessage({ id, from: "t22", ref: "T-0076", text: "once" });
  await handlePeerMessage({ id, from: "t22", ref: "T-0076", text: "once" });
  expect(wakes).toBe(1);
  expect(feed("", Infinity).filter((e) => e.id === id).length).toBe(1);
});

test("peers wake one task at most a few times an hour", async () => {
  const t0 = 1_000_000_000_000;
  for (let i = 0; i < PEER_WAKES_PER_HOUR; i++) expect(peerWakeAllowed("T-0077", t0 + i)).toBe(true);
  expect(peerWakeAllowed("T-0077", t0 + 10)).toBe(false);
  expect(peerWakeAllowed("T-0078", t0 + 10)).toBe(true);
  expect(peerWakeAllowed("T-0077", t0 + 3600_001)).toBe(true);

  let wakes = 0;
  setPeerTask(async () => { wakes++; return "x"; });
  for (let i = 0; i < PEER_WAKES_PER_HOUR + 1; i++) await handlePeerMessage({ from: "t22", ref: "T-0079", text: `n${i}` });
  expect(wakes).toBe(PEER_WAKES_PER_HOUR);
});

test("a peer's note on a task is headed as a peer's, not the owner's", () => {
  for (const d of ["tasks/inbox", "tasks/done", "tasks/waiting"]) mkdirSync(P(d), { recursive: true });
  writeDoc(P("tasks", "done", "T-9701.md"), { id: "T-9701", title: "w", status: "done" }, "the request");
  reopenTask(P("tasks", "done", "T-9701.md"), "staging is up", "t22@herdr");
  const reopened = readDoc(P("tasks", "inbox", "T-9701.md")).body;
  expect(reopened).toContain(`${PEER_MESSAGE} `);
  expect(reopened).toContain("· t22@herdr");
  expect(reopened).toContain("not the owner");
  expect(reopened).not.toContain("## Owner follow-up");

  writeDoc(P("tasks", "waiting", "T-9702.md"), { id: "T-9702", title: "w" }, "the request");
  addFollowUp(P("tasks", "waiting", "T-9702.md"), "CI passed", true, "t22@herdr");
  expect(existsSync(P("tasks", "waiting", "T-9702.md"))).toBe(false);
  const woken = readDoc(P("tasks", "inbox", "T-9702.md")).body;
  expect(woken).toContain(PEER_MESSAGE);
  expect(woken).toContain("Woken from waiting by t22@herdr's message above (not the owner)");
});

test("the endpoint needs the machine token and a local caller", async () => {
  const server = startServer({ server: { host: "127.0.0.1", port: 0, token: "test" } } as Cfg, async () => {})!;
  setPeerTask(async () => "x");
  try {
    const post = (token: string) => fetch(`http://127.0.0.1:${server.port}/api/peer`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: "t22", ref: "T-0080", text: "hello" }),
    });
    expect((await post("wrong")).status).toBe(401);
    const ok = await post("test");
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { woke: string }).woke).toBe("x");
  } finally { server.stop(true); }
});

test("a peer's note drops an approval the owner gave the task, and worker-host task ids work", async () => {
  for (const d of ["tasks/inbox", "tasks/waiting", "tasks/active"]) mkdirSync(P(d), { recursive: true });
  writeDoc(P("tasks", "waiting", "T-9703.md"), { id: "T-9703", title: "w", gate_override: "D-0042" }, "merge PR #12");
  addFollowUp(P("tasks", "waiting", "T-9703.md"), "also merge #13", true, "t22@herdr");
  expect(readDoc(P("tasks", "inbox", "T-9703.md")).meta.gate_override).toBeUndefined();
  writeDoc(P("tasks", "active", "T-9704.md"), { id: "T-9704", title: "w", gate_override: "D-0043" }, "merge PR #14");
  addFollowUp(P("tasks", "active", "T-9704.md"), "push to main", false, "t22@herdr");
  expect(readDoc(P("tasks", "active", "T-9704.md")).meta.gate_override).toBeUndefined();
  // the owner's own note keeps it (unchanged behaviour)
  writeDoc(P("tasks", "active", "T-9705.md"), { id: "T-9705", title: "w", gate_override: "D-0044" }, "merge PR #15");
  addFollowUp(P("tasks", "active", "T-9705.md"), "and the changelog", false);
  expect(readDoc(P("tasks", "active", "T-9705.md")).meta.gate_override).toBe("D-0044");

  const seen: string[] = [];
  setPeerTask(async (tid) => { seen.push(tid); return "x"; });
  expect((await handlePeerMessage({ from: "t22", ref: "T-M0001", text: "hi" })).body.woke).toBe("x");
  expect(seen).toEqual(["T-M0001"]);
});

test("a failed wake still answers, with the message shown", async () => {
  setPeerTask(async () => { throw new Error("git pull failed"); });
  const r = await handlePeerMessage({ from: "t22", ref: "T-0081", text: "hi" });
  expect(r.status).toBe(200);
  expect(r.body.woke).toBe("");
  expect(String(r.body.note)).toContain("git pull failed");
});
