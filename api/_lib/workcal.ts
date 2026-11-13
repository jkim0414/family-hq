import ical from "node-ical";
import { createHash } from "node:crypto";
import { redis } from "./db.js";
import Anthropic from "@anthropic-ai/sdk";
import { recordUsage } from "./usage.js";

const judge = new Anthropic();
import { CONFIG } from "../../src/data/config.js";
import { safeFetch } from "./links.js";
import { getCal } from "./calendar.js";
import type { calendar_v3 } from "googleapis";
import { utcToWall, fmt12, HOME_TZ } from "../../src/data/tz.js";

// ─────────────────────────────────────────────────────────────────────────────
// The parents' WORK calendars, read-only, as planning context. Never copied
// into the family agenda. Two ways in:
//   • google — the work calendar is shared with alex@example.com (the account
//     Kimi already uses for the family calendar); `id` is the work address.
//   • ics    — a private "publish calendar" link (Outlook / Microsoft 365, or
//     Google's secret iCal address).
// Free/busy-only shares work too: they come back as untitled "Busy" blocks.
// ─────────────────────────────────────────────────────────────────────────────

export type Parent = "alex" | "sam";
export interface WorkCalConfig {
  source: "google" | "ics";
  id: string; // work email (google) or https://…ics (ics)
}
export interface WorkBlock {
  start: string; // ISO
  end: string; // ISO
  allDay: boolean;
  title: string; // "Busy" when only free/busy is shared
  outOfOffice: boolean;
  /** A block the parent placed on their own calendar (no other attendees): Dropoff, DNS, travel, focus. Not a meeting. */
  hold: boolean;
  /** A commute on a day that reads, as a whole, as working on-site. */
  travel: boolean;
  /** Travel that might be the commute in, on a day that doesn't say whether they're going in. */
  maybeCommute?: boolean;
  /** A flight or airport run — the parent is on a trip, not at the office. */
  trip?: boolean;
  /** An attendee-less entry Kimi isn't sure about (treated as busy; she asks the parent). */
  unsure?: boolean;
  /** Where it is, as written on the invite (a room, an address, a neighborhood). */
  location?: string;
  /** Has a video link (can be joined from anywhere). */
  video?: boolean;
  /** A hold Kimi placed for a family event (workholds.ts) — the event itself, not something else. */
  kimiHold?: boolean;
}

// ── Holds or commitments? ────────────────────────────────────────────────────
// For some parents (CONFIG.judgeAttendeeless) an entry with no other attendees is often a real
// commitment (a standing meeting, a shift), not a self-placed hold. Each title is judged once (a small
// model), and the parent's own answer — asked in their private chat when unsure — always wins.
export type BlockKind = "commitment" | "hold" | "unsure";
interface KindRecord { kind: BlockKind; by: "model" | "parent"; askedAt?: string }
const kindKey = (p: Parent) => `workhold:${p}`;
/** "<employer> (<shorthand its calendar uses>)" — a parent's workplace, for the model reading their calendar. */
export const workplaceOf = (p: string): string => {
  const w = CONFIG.workplaces[p];
  return w ? `${w.org}${w.terms ? ` (${w.terms})` : ""}` : "their job";
};
export const normTitle = (t: string) => t.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 120);

export async function getBlockKinds(p: Parent): Promise<Record<string, KindRecord>> {
  return ((await redis.hgetall<Record<string, KindRecord>>(kindKey(p)).catch(() => null)) || {}) as Record<string, KindRecord>;
}
export async function setBlockKind(p: Parent, title: string, kind: "commitment" | "hold"): Promise<void> {
  await redis.hset(kindKey(p), { [normTitle(title)]: { kind, by: "parent" } satisfies KindRecord });
  const keys = await redis.keys(`workcal_cache:${p}:*`).catch(() => [] as string[]);
  if (keys.length) await redis.del(...keys);
}
export async function markBlocksAsked(p: Parent, titles: string[]): Promise<void> {
  const kinds = await getBlockKinds(p);
  const at = new Date().toISOString();
  const upd: Record<string, KindRecord> = {};
  for (const t of titles) { const k = kinds[normTitle(t)]; if (k) upd[normTitle(t)] = { ...k, askedAt: at }; }
  if (Object.keys(upd).length) await redis.hset(kindKey(p), upd);
}

async function judgeTitles(p: Parent, titles: string[]): Promise<Record<string, BlockKind>> {
  if (!titles.length) return {};
  const res = await judge.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 1500,
    messages: [{ role: "user", content: `${p === "sam" ? "Sam" : "Alex"} works at ${workplaceOf(p)}. These entries on their work calendar have no other attendees. For each, decide: "commitment" (somewhere they must be or something scheduled with others: a standing meeting, a shift, a class, a duty, a committee, an event), "hold" (a block they place for themselves and can move: focus/prep time, lunch, travel, email, a reminder), or "unsure".\nTitles:\n${titles.map((t, i) => `${i}. ${t}`).join("\n")}\nReply with JSON only: {"0":"commitment", "1":"hold", ...}` }],
  });
  recordUsage("workholds", "claude-haiku-4-5", res.usage);
  const text = res.content.find((b) => b.type === "text")?.text || "{}";
  let j: Record<string, string> = {};
  try { j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch { /* all unsure */ }
  return Object.fromEntries(titles.map((t, i) => [t, (["commitment", "hold"].includes(j[String(i)]) ? j[String(i)] : "unsure") as BlockKind]));
}

/** Apply the judgment to a parent's attendee-less entries (judging new titles once). */
async function judgeHolds(p: Parent, blocks: WorkBlock[]): Promise<WorkBlock[]> {
  if (!CONFIG.judgeAttendeeless.includes(p)) return blocks;
  const candidates = blocks.filter((b) => b.hold && !b.trip && !b.travel && !b.maybeCommute && !b.outOfOffice && b.title && b.title !== "Busy");
  if (!candidates.length) return blocks;
  const kinds = await getBlockKinds(p);
  const fresh = [...new Set(candidates.map((b) => b.title))].filter((t) => !kinds[normTitle(t)]).slice(0, 40);
  if (fresh.length) {
    const judged = await judgeTitles(p, fresh).catch(() => ({}) as Record<string, BlockKind>);
    const upd: Record<string, KindRecord> = {};
    for (const t of fresh) upd[normTitle(t)] = { kind: judged[t] || "unsure", by: "model" };
    await redis.hset(kindKey(p), upd).catch(() => {});
    Object.assign(kinds, upd);
  }
  for (const b of candidates) {
    const k = kinds[normTitle(b.title)]?.kind;
    if (k === "commitment") b.hold = false;
    else if (k === "unsure") { b.hold = false; b.unsure = true; }
  }
  return blocks;
}

// Airport codes in a trip hold ("transportation to DEN", "LAX → JFK"): where the parent is going
// (any but the home airports).
const AIRPORT_RE = new RegExp(`\\b${CONFIG.homeAirports.map((a) => `(?!${a}\\b)`).join("")}[A-Z]{3}\\b`, "g");
function classify(_title: string, hold: boolean): Pick<WorkBlock, "hold" | "travel" | "trip"> {
  // Commute or trip is judged from the title by a model (placeHolds), not by its letters: "DNS –
  // School fun run" isn't a flight, and "Drive Max to swim" isn't a trip to the office.
  return { hold, trip: false, travel: false };
}

// ── Commute, trip, or neither? ───────────────────────────────────────────────
// A self-placed block can say where the parent is: commuting (an office day) or traveling (away).
// Each title is judged once and remembered.
type PlaceKind = "commute" | "trip" | "other";
const placeKey = (p: Parent) => `workplace_kind:${p}`;
const PLACE_MODEL = "claude-sonnet-5-5";
async function judgePlaces(p: Parent, titles: { title: string; when: string }[]): Promise<Record<string, PlaceKind>> {
  const res = await judge.messages.create({
    model: PLACE_MODEL,
    max_tokens: 1500,
    messages: [{ role: "user", content: `These are blocks ${p === "sam" ? "Sam" : "Alex"} (who works at ${workplaceOf(p)}) put on their own work calendar, each with when it next happens. For each, decide:
- "commute": the trip between home and their regular workplace — often just "Travel" or "Commute" at the start or end of a workday. It means they're working on-site that day.
- "trip": air travel or travel out of town — a flight, an airport or airport code, airport security, transport to an airport. They're away.
- "other": anything else, including travel to an appointment, to a kid's school, or between buildings during the day; school drop-off; a hold for a family event; focus time; lunch.
${titles.map((t, i) => `${i}. "${t.title}" (${t.when})`).join("\n")}
Reply with JSON only: {"0":"commute", "1":"other", ...}` }],
  });
  recordUsage("workholds", PLACE_MODEL, res.usage);
  const text = res.content.find((b) => b.type === "text")?.text || "{}";
  const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  return Object.fromEntries(titles.map((t, i) => [t.title, (["commute", "trip"].includes(j[String(i)]) ? j[String(i)] : "other") as PlaceKind]));
}
async function placeHolds(p: Parent, blocks: WorkBlock[]): Promise<WorkBlock[]> {
  const candidates = blocks.filter((b) => b.hold && !b.kimiHold && !b.outOfOffice && b.title && b.title !== "Busy");
  if (!candidates.length) return blocks;
  const known = ((await redis.hgetall<Record<string, PlaceKind>>(placeKey(p)).catch(() => null)) || {}) as Record<string, PlaceKind>;
  const fresh = [...new Set(candidates.map((b) => b.title))].filter((t) => !known[normTitle(t)]).slice(0, 60);
  if (fresh.length) {
    const when = (t: string) => {
      const b = candidates.find((x) => x.title === t)!;
      const s = utcToWall(new Date(b.start), HOME_TZ), e = utcToWall(new Date(b.end), HOME_TZ);
      return b.allDay ? `all day ${s.date}` : `${new Date(`${s.date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })} ${fmt12(s.time)}–${fmt12(e.time)}`;
    };
    const judged = await judgePlaces(p, fresh.map((t) => ({ title: t, when: when(t) }))).catch(() => null);
    if (judged) {
      const upd = Object.fromEntries(fresh.map((t) => [normTitle(t), judged[t]]));
      await redis.hset(placeKey(p), upd).catch(() => {});
      Object.assign(known, upd);
    }
  }
  for (const b of candidates) {
    const k = known[normTitle(b.title)];
    b.trip = k === "trip";
    b.travel = k === "commute";
  }
  return placeDays(p, blocks);
}

// ── Going in that day? ───────────────────────────────────────────────────────
// A title can say a block is travel, not where to: a bare "Travel" block can be the trip in on one day
// and a trip elsewhere on another. Whether a day is an office day is read from the whole day, once
// per version of that day.
type DayPlace = "office" | "not" | "unclear";
const PLACE_DAY_S = 30 * 86400;
async function judgeDays(p: Parent, days: { day: string; lines: string[] }[]): Promise<Record<string, DayPlace>> {
  const res = await judge.messages.create({
    model: PLACE_MODEL,
    max_tokens: 600,
    messages: [{ role: "user", content: `${p === "sam" ? "Sam" : "Alex"} works at ${workplaceOf(p)}. Below is their work calendar for some days ("hold" = a block they placed for themselves). For each day, decide whether they're working on-site at their regular workplace:
- "office": the day reads as going in — travel there and time spent there (in-person meetings, a stretch between the trip in and the trip home).
- "not": they're working from home or out elsewhere; any travel is to somewhere else (a lunch, a meeting out, an appointment, an errand).
- "unclear": the calendar doesn't settle it.
A room or office address on an invite that also has a video link doesn't by itself mean they'll be there in person — rooms ride along on recurring invites. A lone travel block says they're going somewhere, not where.
${days.map((d) => `${d.day} (${new Date(d.day + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })}):\n${d.lines.map((l) => `  ${l}`).join("\n")}`).join("\n")}
Reply with JSON only: {"YYYY-MM-DD":"office"|"not"|"unclear", ...}` }],
  });
  recordUsage("workholds", PLACE_MODEL, res.usage);
  const text = res.content.find((b) => b.type === "text")?.text || "{}";
  const j = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  return Object.fromEntries(days.map((d) => [d.day, (["office", "not"].includes(j[d.day]) ? j[d.day] : "unclear") as DayPlace]));
}
/** Exported for checks. */
export async function placeDays(p: Parent, blocks: WorkBlock[]): Promise<WorkBlock[]> {
  const byDay = new Map<string, WorkBlock[]>();
  for (const b of blocks) if (!b.allDay) (byDay.get(dayOf(b)) || byDay.set(dayOf(b), []).get(dayOf(b))!).push(b);
  const days = [...byDay].filter(([, bs]) => bs.some((b) => b.travel)).map(([day, bs]) => {
    const lines = bs.map((b) => `${fmt12(utcToWall(new Date(b.start), HOME_TZ).time)}–${fmt12(utcToWall(new Date(b.end), HOME_TZ).time)} ${b.title}${b.hold ? " (hold)" : ""}${b.location ? ` [at ${b.location}]` : ""}${b.video ? " [video link]" : ""}`);
    return { day, lines, key: `workday_place:${p}:${day}:${createHash("sha1").update(lines.join("\n")).digest("hex").slice(0, 12)}` };
  });
  if (!days.length) return blocks;
  const cached = await redis.mget<(DayPlace | null)[]>(...days.map((d) => d.key)).catch(() => days.map(() => null));
  const place: Record<string, DayPlace> = {};
  days.forEach((d, i) => { if (cached[i]) place[d.day] = cached[i]!; });
  const fresh = days.filter((d) => !place[d.day]);
  if (fresh.length) {
    const judged = await judgeDays(p, fresh).catch(() => null);
    for (const d of fresh) {
      place[d.day] = judged?.[d.day] || "unclear";
      if (judged) await redis.set(d.key, place[d.day], { ex: PLACE_DAY_S }).catch(() => {});
    }
  }
  for (const [day, bs] of byDay) {
    if (place[day] === "office" || !place[day]) continue;
    for (const b of bs.filter((x) => x.travel)) {
      b.travel = false;
      b.maybeCommute = place[day] === "unclear";
    }
  }
  return blocks;
}

const cfgKey = (p: Parent) => `workcal:${p}`;
const CACHE_S = 10 * 60;

/** The addresses a parent sends from: their personal email, and their work address (their connected work calendar's). */
export async function parentAddresses(p: Parent): Promise<string[]> {
  const out = [(CONFIG.parents as Record<string, { email: string }>)[p]?.email?.toLowerCase()].filter(Boolean) as string[];
  const w = await getWorkCalConfig(p).catch(() => null);
  if (w?.source === "google" && w.id.includes("@")) out.push(w.id.toLowerCase());
  return out;
}

export async function getWorkCalConfig(p: Parent): Promise<WorkCalConfig | null> {
  return (await redis.get<WorkCalConfig>(cfgKey(p))) ?? null;
}
export async function setWorkCalConfig(p: Parent, cfg: WorkCalConfig | null): Promise<void> {
  if (cfg) await redis.set(cfgKey(p), cfg);
  else await redis.del(cfgKey(p));
  // drop cached reads for this parent
  const keys = await redis.keys(`workcal_cache:${p}:*`).catch(() => [] as string[]);
  if (keys.length) await redis.del(...keys);
}

/** Parse what a parent typed: an email → Google share, a URL → ICS feed. */
export function parseWorkCalInput(raw: string): WorkCalConfig | null {
  const v = raw.trim().replace(/^webcal:\/\//i, "https://");
  if (/^https?:\/\//i.test(v)) return { source: "ics", id: v };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return { source: "google", id: v.toLowerCase() };
  return null;
}

/** The place, without meeting links (those just mean "video", and carry passcodes). */
const placeOf = (loc?: string | null): string => String(loc || "").replace(/https?:\/\/\S+/g, "").replace(/^[\s,;]+|[\s,;]+$/g, "").replace(/\s*[,;]\s*[,;]\s*/g, ", ").slice(0, 120);
const VIDEO_RE = /\b(zoom\.us|meet\.google\.com|teams\.microsoft\.com|webex\.com)\b/i;
// "Leave for PTA meeting" is a departure, not time off — only unambiguous phrases count.
const OOO_RE = /\b(ooo|out of (the )?office|vacation|pto|holiday|day off|days off|off work|on leave|parental leave|maternity leave|paternity leave|sick day|sick leave)\b/i;

async function readGoogle(id: string, from: Date, to: Date): Promise<WorkBlock[]> {
  const cal = await getCal();
  if (!cal) throw new Error("Google Calendar isn't connected");
  try {
    // A busy calendar runs past one page (250) over a few weeks.
    const items: calendar_v3.Schema$Event[] = [];
    let pageToken: string | undefined;
    do {
      const res = await cal.events.list({ calendarId: id, timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: true, orderBy: "startTime", maxResults: 250, pageToken });
      items.push(...(res.data.items || []));
      pageToken = res.data.nextPageToken || undefined;
    } while (pageToken && items.length < 2000);
    return items
      .filter((e) => e.status !== "cancelled" && e.transparency !== "transparent")
      .filter((e) => !(e.attendees || []).some((a) => a.self && a.responseStatus === "declined"))
      .map((e) => {
        const allDay = !e.start?.dateTime;
        const title = e.summary || "Busy";
        // Anyone besides this calendar's owner (and meeting rooms) makes it a meeting.
        const others = (e.attendees || []).filter((a) => !a.self && !a.resource && a.email?.toLowerCase() !== id.toLowerCase());
        const kimiHold = Object.values(CONFIG.workHolds).some((h) => h.calendarId === e.organizer?.email);
        const hold = others.length === 0 || kimiHold;
        return {
          start: e.start?.dateTime || `${e.start?.date}T00:00:00`,
          end: e.end?.dateTime || `${e.end?.date}T00:00:00`,
          allDay,
          title,
          outOfOffice: e.eventType === "outOfOffice" || (allDay && OOO_RE.test(title)),
          ...classify(title, hold),
          ...(kimiHold ? { kimiHold: true } : {}),
          ...(placeOf(e.location) ? { location: placeOf(e.location) } : {}),
          ...(e.hangoutLink || e.conferenceData?.entryPoints?.length || VIDEO_RE.test(`${e.location || ""} ${e.description || ""}`) ? { video: true } : {}),
        };
      });
  } catch (e: any) {
    // Not visible to alex@example.com: not shared yet, or shared as free/busy only
    // (which needs a Google permission Kimi doesn't hold). Try free/busy, then explain.
    if (e?.code !== 403 && e?.code !== 404) throw e;
    const notShared = new Error(`${id} isn't shared with alex@example.com yet — in that calendar's settings, share it with alex@example.com and pick "See all event details"`);
    const fb = await cal.freebusy.query({ requestBody: { timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id }] } }).catch(() => null);
    if (!fb) throw notShared;
    const cal0 = fb.data.calendars?.[id];
    if (cal0?.errors?.length) throw notShared;
    return (cal0?.busy || []).map((b) => ({ start: b.start!, end: b.end!, allDay: false, title: "Busy", outOfOffice: false, hold: false, travel: false }));
  }
}

async function readIcs(url: string, from: Date, to: Date): Promise<WorkBlock[]> {
  const r = await safeFetch(url.replace(/^webcal:/i, "https:"), { headers: { "user-agent": "FamilyHQ/1.0" } });
  if (!r) throw new Error("that calendar link isn't a public web address");
  if (!r.ok) throw new Error(`calendar link returned ${r.status}`);
  const data = ical.sync.parseICS(await r.text());
  const out: WorkBlock[] = [];
  for (const ev of Object.values(data)) {
    if (!ev || (ev as any).type !== "VEVENT") continue;
    const e = ev as any;
    if ((e as any).status === "CANCELLED") continue;
    const allDay = (e.datetype as string) === "date";
    const title = (typeof e.summary === "string" ? e.summary : (e.summary as any)?.val) || "Busy";
    const dur = +new Date(e.end || e.start) - +new Date(e.start);
    const attendees = ([] as unknown[]).concat(e.attendee || []);
    const hold = attendees.length <= 1;
    const push = (s: Date) => {
      const end = new Date(+s + dur);
      if (end < from || s > to) return;
      const loc = typeof e.location === "string" ? e.location : (e.location as any)?.val;
      out.push({ start: s.toISOString(), end: end.toISOString(), allDay, title, outOfOffice: allDay && OOO_RE.test(title), ...classify(title, hold), ...(placeOf(loc) ? { location: placeOf(loc) } : {}), ...(VIDEO_RE.test(`${loc || ""} ${typeof e.description === "string" ? e.description : ""}`) ? { video: true } : {}) });
    };
    if (e.rrule) {
      const skip = new Set(Object.keys(e.exdate || {}).map((k) => new Date(k).toDateString()));
      for (const s of e.rrule.between(new Date(+from - 86400000), to, true)) {
        if (skip.has(s.toDateString())) continue;
        const moved = e.recurrences && Object.values(e.recurrences).find((r: any) => new Date(r.recurrenceid).toDateString() === s.toDateString());
        push(moved ? new Date((moved as any).start) : s);
      }
    } else push(new Date(e.start));
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

/** Work blocks for a parent between two instants (cached briefly). */
export async function getWorkBlocks(p: Parent, from: Date, to: Date): Promise<WorkBlock[]> {
  const cfg = await getWorkCalConfig(p);
  if (!cfg) return [];
  const key = `workcal_cache:${p}:${from.toISOString().slice(0, 13)}:${to.toISOString().slice(0, 13)}`;
  const cached = await redis.get<WorkBlock[]>(key).catch(() => null);
  if (cached) return cached;
  const blocks = await judgeHolds(p, await placeHolds(p, cfg.source === "google" ? await readGoogle(cfg.id, from, to) : await readIcs(cfg.id, from, to)));
  await redis.set(key, blocks, { ex: CACHE_S }).catch(() => {});
  return blocks;
}

/** Human-readable schedule by day, in Pacific time — for the assistant. */
/**
 * One line per day. With availabilityOnly (for the caregiver), no titles — just when the parent
 * is busy, blocked, commuting (an office day), traveling, or out.
 */
export function formatBlocks(blocks: WorkBlock[], opts: { availabilityOnly?: boolean } = {}): string {
  if (!blocks.length) return "(nothing on the work calendar)";
  // Availability-only still says enough to plan around: where a trip is to (the airport code — not
  // a meeting name), and that the whole day is a travel day, so "blocked" holds around it read right.
  const where = (b: WorkBlock) => [...new Set(b.title.match(AIRPORT_RE) || [])].slice(0, 2).join("/");
  const label = (b: WorkBlock) => (b.outOfOffice ? "out of office" : b.trip ? `traveling${where(b) ? ` (${where(b)} trip)` : ""}` : b.travel ? "commute (office day)" : b.maybeCommute ? "travel (destination unclear)" : b.hold ? "blocked" : b.unsure ? "busy (maybe movable)" : "busy");
  const byDay = new Map<string, string[]>();
  for (const b of blocks) {
    const s = utcToWall(new Date(b.start), HOME_TZ);
    const e = utcToWall(new Date(b.end), HOME_TZ);
    const day = b.allDay ? b.start.slice(0, 10) : s.date;
    const tag = b.kimiHold ? " (a hold you placed for a family event)" : b.outOfOffice ? " (OUT)" : b.trip ? " (hold: trip travel)" : b.travel ? " (hold: commute — office day)" : b.maybeCommute ? " (hold: travel — maybe into the office, maybe elsewhere; the day doesn't say)" : b.hold ? " (hold)" : b.unsure ? " (no attendees — commitment or movable? unsure)" : "";
    const place = [b.location ? `at ${b.location}` : "", b.video ? "video link" : ""].filter(Boolean).join(", ");
    const what = opts.availabilityOnly ? label(b) : `${b.title}${tag}${place ? ` [${place}]` : ""}`;
    const line = b.allDay ? `all day — ${what}` : `${fmt12(s.time)}–${fmt12(e.time)} ${what}`;
    (byDay.get(day) || byDay.set(day, []).get(day)!).push(line);
  }
  const tripDays = new Set(blocks.filter((b) => b.trip).map((b) => (b.allDay ? b.start.slice(0, 10) : utcToWall(new Date(b.start), HOME_TZ).date)));
  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([d, lines]) => `${new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}${tripDays.has(d) ? " (TRAVEL DAY — away for part of it)" : ""}: ${lines.join("; ")}`)
    .join("\n");
}

const dayOf = (b: WorkBlock) => (b.allDay ? b.start.slice(0, 10) : utcToWall(new Date(b.start), HOME_TZ).date);
const isWeekday = (d: string) => { const w = new Date(d + "T12:00:00Z").getUTCDay(); return w >= 1 && w <= 5; };

/** True when this parent commutes on (nearly) every workday in the window — then "office day" is noise. */
export function commutesDaily(blocks: WorkBlock[]): boolean {
  const workdays = new Set(blocks.filter((b) => !b.allDay && isWeekday(dayOf(b))).map(dayOf));
  const commuteDays = new Set(blocks.filter((b) => b.travel && isWeekday(dayOf(b))).map(dayOf));
  return workdays.size >= 3 && commuteDays.size >= workdays.size * 0.8;
}

/**
 * One line per day for the digest: "office day; 7 meetings, 10:00 AM–7:45 PM", "out of office",
 * "flight: UA 123 JFK to DEN". Holds (Dropoff, DNS, focus, duties) never count as meetings.
 * Pass `officeDays: false` for a parent who commutes every day.
 */
export function summarizeDay(blocks: WorkBlock[], day: string, opts: { officeDays?: boolean } = {}): string | null {
  const todays = blocks.filter((b) => (b.allDay ? b.start.slice(0, 10) <= day && day < b.end.slice(0, 10) : utcToWall(new Date(b.start), HOME_TZ).date === day));
  if (!todays.length) return null;
  // A whole day off vs. a few hours blocked as "out of office" (leaving early, an appointment).
  const dayOff = todays.find((b) => b.outOfOffice && (b.allDay || +new Date(b.end) - +new Date(b.start) >= 7 * 3600000));
  if (dayOff) return `out of office${dayOff.title && dayOff.title !== "Busy" ? ` (${dayOff.title})` : ""}`;
  const away = todays.filter((b) => b.outOfOffice && !b.allDay);
  // Holds (Dropoff, DNS, travel, focus) aren't meetings; a travel hold means an office day.
  const timed = todays.filter((b) => !b.allDay && !b.outOfOffice && !b.hold);
  const trips = todays.filter((b) => b.trip);
  const officeDay = opts.officeDays !== false && isWeekday(day) && !todays.some((b) => b.trip) && todays.some((b) => b.travel);
  const parts: string[] = [];
  if (officeDay) parts.push("office day");
  for (const t of trips) parts.push(`flight ${fmt12(utcToWall(new Date(t.start), HOME_TZ).time)} (${t.title.replace(/\s*\([A-Z0-9]{6}\)/g, "").trim()})`);
  if (timed.length) {
    const first = utcToWall(new Date(timed[0].start), HOME_TZ).time;
    const last = utcToWall(new Date(timed.reduce((m, b) => (b.end > m ? b.end : m), timed[0].end)), HOME_TZ).time;
    parts.push(`${timed.length} meeting${timed.length > 1 ? "s" : ""}, ${fmt12(first)}–${fmt12(last)}`);
  }
  for (const b of away) {
    const s = utcToWall(new Date(b.start), HOME_TZ).time, e = utcToWall(new Date(b.end), HOME_TZ).time;
    parts.push(`out ${fmt12(s)}–${fmt12(e)}${b.title && b.title !== "Busy" ? ` (${b.title})` : ""}`);
  }
  if (!parts.length) return todays.some((b) => b.hold) ? "no meetings" : todays.map((b) => b.title).join(", ");
  return parts.join("; ");
}
