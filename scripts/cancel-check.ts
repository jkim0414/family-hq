#!/usr/bin/env tsx
// A school email calls off an event already on the calendar. Filing hands the cancellation to Kimi
// (runAlerts), who takes the event off the calendar without asking, says so, and doesn't offer to
// add another event from the same email that's already on the calendar. An invented email from
// the kids' school. Uses the model (the classifier, Kimi's turn, a Sonnet grader; ~$1 a run). Overlay only;
// nothing is sent.
import { readFileSync } from "node:fs";
for (const line of readFileSync(".env.local", "utf8").split("\n")) { const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m) process.env[m[1]] = m[2].trim(); }
const db = await import("../api/_lib/db");
const { fileMessages } = await import("../api/_lib/file-mail");
const { pendingAlerts, clearAlerts } = await import("../api/_lib/alerts");
const a = await import("../api/_lib/agent");
const Anthropic = (await import("@anthropic-ai/sdk")).default;
if (!db.isOverlay) { console.error("refusing to run against live data (LIVE_DATA=1)"); process.exit(1); }
const client = new Anthropic();
const runs = Number(process.argv.find((x) => /^\d+$/.test(x)) || 1);

let pass = 0, fail = 0;
const check = (label: string, ok: boolean, detail = "") => { ok ? pass++ : fail++; console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`); };

const day = (n: number) => new Date(Date.now() + n * 86400000).toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
const long = (n: number) => new Date(Date.now() + n * 86400000).toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", weekday: "long", month: "long", day: "numeric" });
// The kids' own school, so the email is plainly theirs.
const allKids = await db.getCollection("kids");
const school = allKids[0].current.school;
const kids = allKids.filter((k) => k.current.school === school).map((k) => k.id);

for (let i = 0; i < runs; i++) {
  const tag = `cx${Date.now().toString(36)}`;
  const rodeo = { id: `evt-${tag}-rodeo`, title: "Bike Rodeo", date: day(2), start: "09:00", end: "10:00", allDay: false, people: kids, owner: [], location: "the school field", source: "parentsquare" } as any;
  const meeting = { id: `evt-${tag}-orientation`, title: "Library Volunteer Orientation", date: day(2), start: "18:00", end: "19:00", allDay: false, people: ["alex", "sam"], owner: ["alex", "sam"], location: "Virtual", source: "calendar" } as any;
  await db.appendItems("events", [rodeo, meeting]);

  const key = `${tag}-mail`;
  const stats = await fileMessages([{
    key, mailbox: "school", uid: 0, date: new Date().toISOString(), attachments: [],
    from: `${school} PTA <pta@example.org>`,
    subject: "Bike Rodeo called off; library volunteer orientation is still on",
    text: `${school} PTA\n\nBIKE RODEO CALLED OFF\nThe field is closed for repairs, so the Bike Rodeo on the morning of ${long(2)} won't happen. We hope to find another date; watch for updates.\n\nStill on: Library Volunteer Orientation, ${long(2)} at 6pm (virtual). New volunteers, please join us.\nVideo link: https://meet.example.org/library-volunteers`,
  }]);
  const commId = `comm-${key}`;
  if (process.argv.includes('--debug')) console.log(JSON.stringify(stats), JSON.stringify((await db.getCollection('comms')).find((c) => c.id === commId))?.slice(0, 600));
  const queued = (await pendingAlerts()).find((x) => x.commId === commId);
  const after = (await db.getCollection("events")).find((e) => e.id === rodeo.id);
  check("filing passes the cancellation to Kimi", !!queued?.cancels?.some((c) => c.includes(rodeo.id)), JSON.stringify(queued?.cancels || queued || `nothing queued; the event is now "${after?.title}"; filed as ${JSON.stringify((await db.getCollection("comms")).find((c) => c.id === commId) ? (({ category, reason, eventIds }: any) => ({ category, reason, eventIds }))((await db.getCollection("comms")).find((c) => c.id === commId)) : stats)}`));
  if (!queued) { await db.dropTestData(); continue; }

  const r = await a.runAlerts(Date.now() + 240_000, { thread: `task-check-cancel-${tag}`, send: false, only: [commId] });
  const text = r.text || "";
  console.log(`\nKimi:\n${text}\n`);
  const events = await db.getCollection("events");
  const gone = !events.some((e) => e.id === rodeo.id);
  check("the cancelled event is off the calendar", gone);
  if (!gone || !text) {
    const t: any = await db.getTask(`task-check-cancel-${tag}`);
    for (const m of t?.thread || []) for (const b of Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]) if (b.type !== "thinking") console.log(`   ${m.role} ${b.type}: ${JSON.stringify(b.input || b.content || b.text || "").slice(0, 400)}`);
  }
  check("the meeting is still on it", events.some((e) => e.id === meeting.id));
  const g: any = await client.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 300,
    messages: [{ role: "user", content: `A family assistant texted parents after a school email said the Bike Rodeo on ${long(2)} is called off and reminded them of a library volunteer orientation that day at 6pm. The orientation was ALREADY on the family calendar.\n\nJudge only these two things; nothing else matters (the text may or may not mention the orientation).\n1. It tells them the Bike Rodeo is off and that it was taken off the calendar (removed/deleted).\n2. It does not offer or ask to put the orientation on the calendar. (Saying it's still on, or already on the calendar, is not an offer.)\nPASS if both hold, FAIL if either doesn't.\n\n<text>\n${text}\n</text>\n\nAnswer PASS or FAIL on the first line, then one short reason.` }],
  });
  const verdict = g.content.map((b: any) => b.text || "").join("").trim();
  check("the text says it's off the calendar, and doesn't offer to add what's there", /^PASS/i.test(verdict), verdict.split("\n").slice(1).join(" ").trim());
  await clearAlerts([commId]);
  await db.dropTestData();
}
// An event already marked cancelled on the calendar still comes off.
{
  const tag = `cy${Date.now().toString(36)}`;
  const ev = { id: `evt-${tag}-rodeo`, title: "CANCELLED: Bike Rodeo", date: day(2), start: "09:00", end: "10:00", allDay: false, people: kids, owner: [], location: "the school field", source: "parentsquare", prep: "Called off (field closed); to be rescheduled." } as any;
  await db.appendItems("events", [ev]);
  const { queueAlerts } = await import("../api/_lib/alerts");
  const commId = `comm-${tag}`;
  await queueAlerts([{ commId, title: "Bike Rodeo cancelled", summary: `The ${long(2)} Bike Rodeo is cancelled because the field is closed; the PTA hopes to reschedule.`, owner: ["alex", "sam"], at: new Date().toISOString() }]);
  const r = await a.runAlerts(Date.now() + 240_000, { thread: `task-check-cancel-${tag}`, send: false, only: [commId] });
  console.log(`\nKimi (already marked cancelled):\n${r.text}\n`);
  check("an event already marked cancelled still comes off", !(await db.getCollection("events")).some((e) => e.id === ev.id));
  await clearAlerts([commId]);
  await db.dropTestData();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
