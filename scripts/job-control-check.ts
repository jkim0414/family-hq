#!/usr/bin/env tsx
// Who controls a background job: a parent's "stop" sticks even mid-run; an approval wakes only the
// job that is waiting on that card (never a finished one, never an older card); what's asked for
// isn't approved until a parent says yes; something sent to a job mid-step reaches it; and a long
// job keeps its goal. Overlay only, nothing is sent. Two short model turns (a few cents).
import { readFileSync } from "node:fs";
for (const line of readFileSync(".env.local", "utf8").split("\n")) { const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m) process.env[m[1]] = m[2].trim(); }
const db = await import("../api/_lib/db");
if (!db.isOverlay) { console.error("refusing to run against live data (LIVE_DATA=1)"); process.exit(1); }
const agent = await import("../api/_lib/agent");
const actions = await import("../api/_lib/actions");

let pass = 0, fail = 0;
const check = (label: string, ok: boolean, detail = "") => { ok ? pass++ : fail++; console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`); };
const stamp = Date.now().toString(36);
const job = async (suffix: string, goal: string, extra: any = {}) => {
  const t: any = agent.newTask(`task-web-jobcheck-${suffix}-${stamp}`, `(check) ${suffix}`, "alex", "sms");
  Object.assign(t, { kind: "browser", privateTo: "alex", parentThread: `task-jobcheck-${stamp}`, ...extra });
  t.thread.push({ role: "user", content: `[Alex · sms · check]\nGOAL: ${goal}` });
  await db.saveTask(t);
  return t;
};
const card = (taskId: string, description: string) => actions.proposeAction({ kind: "confirm_step", title: description, summary: "check", payload: { taskId, description }, taskId, requestedBy: "agent", channel: "sms", privateTo: "alex" });

// ── A long job keeps its goal ──
{
  const msgs: any[] = [{ role: "user", content: "[Alex]\nGOAL: book the 9am class" }];
  for (let i = 0; i < 60; i++) msgs.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "browse_read", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "page" }] });
  msgs.push({ role: "user", content: "[system · approval]\nApproval GRANTED" });
  const cut = agent.trimThread(msgs, true);
  check("a job woken at step 60 still has its goal", cut.length < msgs.length && typeof cut[0].content === "string" && /GOAL: book the 9am class/.test(cut[0].content as string) && /GRANTED/.test(String(cut[cut.length - 1].content)));
}

// ── Approvals ──
{
  const t = await job("approve", "order the usual");
  const a = await card(t.id, "Order A: $35 on the Visa ending 0001");
  Object.assign(t, { status: "waiting", waitingOn: a.id, pendingApproval: "Order A: $35 on the Visa ending 0001" });
  await db.saveTask(t);
  let live: any = await db.getTask(t.id);
  check("what's asked for isn't approved before a parent answers", !live.approvedFor && !live.approvedUntil);
  await actions.decideAction(a.id, "approve", "alex");
  live = await db.getTask(t.id);
  check("a yes wakes the job with exactly what was asked approved", live.status === "running" && /Order A/.test(live.approvedFor || "") && !!live.approvedUntil && !live.pendingApproval && !!live.activeSince);

  const d = await job("decline", "order the usual");
  const b = await card(d.id, "Order B: $70 on the Visa ending 0001");
  Object.assign(d, { status: "waiting", waitingOn: b.id, pendingApproval: "Order B: $70", approvedFor: "an earlier yes", approvedUntil: undefined });
  await db.saveTask(d);
  await actions.decideAction(b.id, "decline", "alex");
  live = await db.getTask(d.id);
  check("a no leaves nothing approved", live.status === "running" && !live.approvedFor && !live.approvedUntil);

  const f = await job("finished", "order the usual", { status: "done" });
  const old = await card(f.id, "Order C: $35");
  const r = await actions.decideAction(old.id, "approve", "alex");
  live = await db.getTask(f.id);
  check("a card left over from a finished job wakes nothing", live.status === "done" && !live.approvedUntil && /already finished|moved on/.test(r.result || ""), r.result);

  const m = await job("movedon", "order the usual");
  const first = await card(m.id, "Order D: $35");
  const second = await card(m.id, "Order D, 2-pack: $70");
  Object.assign(m, { status: "waiting", waitingOn: second.id, pendingApproval: "Order D, 2-pack: $70" });
  await db.saveTask(m);
  await actions.decideAction(first.id, "approve", "alex");
  live = await db.getTask(m.id);
  check("approving an older card doesn't approve the newer request", live.status === "waiting" && live.waitingOn === second.id && !live.approvedUntil);
}

// ── Stop ──
{
  const t = await job("stop", "Reply with just the word READY. Do not use any tools.");
  const mine: any = await db.getTask(t.id); // the copy a run already in flight is holding
  mine.status = "running";
  await agent.stopTask(t.id, "alex");
  const reply = await agent.runAgent(mine, { deadlineMs: Date.now() + 60_000 });
  const live: any = await db.getTask(t.id);
  check("a job stopped while a run is in flight stays stopped", reply === "" && live.status === "cancelled", `status ${live.status}`);
}

// ── Something sent while the job was mid-step ──
{
  const t = await job("inbox", "A parent will send you a word. Reply with exactly that word and nothing else. Do not use any tools.");
  await db.redis.rpush(`task_inbox:${t.id}`, "[Alex · sms · check]\nThe word is PINEAPPLE.");
  const mine: any = await db.getTask(t.id);
  mine.status = "running";
  const reply = await agent.runAgent(mine, { deadlineMs: Date.now() + 90_000 });
  const live: any = await db.getTask(t.id);
  check("a message sent to a job mid-step reaches it", /PINEAPPLE/i.test(reply), reply.slice(0, 80));
  check("…and counts as the parent's words for the safety check", /PINEAPPLE/.test(live.parentRequest || ""));
}

await db.dropTestData();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
