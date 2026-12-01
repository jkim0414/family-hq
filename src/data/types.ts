// ─────────────────────────────────────────────────────────────────────────────
// Core domain types for the family family-hq hub.
// All persisted data conforms to these shapes. The data files (kids.ts, meta.ts,
// comms.ts, events.ts, todos.ts) are the source of truth maintained by the
// ingestion workflow (you forward/paste an item → it gets classified & filed).
// ─────────────────────────────────────────────────────────────────────────────

export type KidId = "max" | "theo" | "ava";

/** Where a communication originated. */
export type Source =
  | "parentsquare"
  | "aeries"
  | "band"
  | "brightwheel"
  | "email"
  | "text"
  | "calendar"
  | "other";

/**
 * The classification that drives whether something surfaces to the parents.
 * - fyi:      logged only (e.g. "kids did Hamma beads Monday"). Never surfaces.
 * - calendar: a dated event (→ Google Calendar). Surfaces in Calendar/Today.
 * - action:   requires the parents to do something (e.g. "send a white shirt Friday").
 * - alert:    time-sensitive AND action-required. Surfaces loudly on Today.
 */
export type Category = "fyi" | "calendar" | "action" | "alert";

export interface Kid {
  id: KidId;
  firstName: string;
  fullName: string;
  dob: string; // ISO date
  color: string; // tailwind-ish hex for UI accents
  current: {
    school: string;
    program: string; // e.g. "Kindergarten", "Preschool", "Daycare"
    teachers: string[];
    aftercare?: string;
  };
  fall: {
    program: string;
    teachers: string[]; // may contain "TBD"
    school: string;
    aftercare?: string;
  };
  /** Channels that carry comms for this kid. */
  channels: Source[];
}

export interface Contact {
  id: string;
  name: string;
  role: string; // "Kindergarten teacher", "Aftercare lead", "Daycare", ...
  kidIds: KidId[];
  org?: string;
  email?: string;
  phone?: string;
  /** Venmo username, for one-tap payments the parent completes in Venmo. */
  venmo?: string;
  notes?: string;
}

export interface Place {
  id: string;
  name: string;
  kind: "school" | "daycare" | "aftercare";
  address?: string;
  phone?: string;
  website?: string;
  notes?: string;
}

export interface Routine {
  id: string;
  kidId: KidId;
  label: string; // "Drop-off", "Pick-up"
  detail: string; // who/when/where; free text, parents fill in
}

/** A single ingested communication. */
export interface Comm {
  id: string;
  receivedAt: string; // ISO datetime the parent received it
  source: Source;
  people?: string[]; // who it's FOR / about (family ids or guest names)
  owner?: string[]; // who's RESPONSIBLE (usually alex/sam)
  kidIds?: KidId[]; // legacy; read via peopleOf()
  category: Category;
  subject: string;
  /** One-line plain-English summary of what it is. */
  summary: string;
  /** Why it was classified this way (transparency for the smart filter). */
  reason?: string;
  /** The original text, kept for reference (fetched on demand by the app). */
  raw?: string;
  /** Set by /api/data when `raw` exists but was left out of the payload. */
  hasRaw?: boolean;
  /** Which mailbox it came from: the forwarding inbox, or a parent's own Gmail (watched). */
  mailbox?: "school" | "alex" | "sam";
  /** Filed from a chat: it stays with that chat's people (one member, or its members). */
  privateTo?: Member;
  audience?: Member[];
  /** IDs of events / todos spun out of this comm. */
  eventIds?: string[];
  todoIds?: string[];
}

export interface Invite {
  status: "pending" | "yes" | "no" | "expired";
  /** RSVP deadline, if any (YYYY-MM-DD). */
  rsvpBy?: string;
  /** How to RSVP: a link, an email address, or instructions. */
  rsvp?: string;
  /** When Kimi asked the parents about it (urgent ask or the morning roundup). */
  askedAt?: string;
  decidedBy?: string; // a member, or "facts" (the household said they skip this kind)
  decidedAt?: string;
  /** Who's going (family ids or names), from a yes. */
  going?: string[];
  /** Prep to-dos waiting for a yes (gift, treats…). */
  heldTodos?: { title: string; detail?: string; due?: string; priority: "normal" | "high"; owner?: string[]; people?: string[] }[];
}

export interface CalEvent {
  id: string;
  title: string;
  date: string; // ISO date (YYYY-MM-DD) — start/departure date
  start?: string; // optional HH:mm (local to startTz)
  end?: string; // optional HH:mm (local to endTz)
  /** Arrival/end date if it differs from `date` (e.g. a red-eye landing next day). Defaults to `date`. */
  endDate?: string; // YYYY-MM-DD
  /** IANA timezone of the start time (e.g. "America/Los_Angeles"). For flights, the departure airport's zone. */
  startTz?: string;
  /** IANA timezone of the end time (e.g. "America/New_York"). For flights, the arrival airport's zone. */
  endTz?: string;
  allDay: boolean;
  people?: string[];
  owner?: string[];
  kidIds?: KidId[]; // legacy; read via peopleOf()
  location?: string;
  /** What to bring / prep, if any. */
  prep?: string;
  source?: Source;
  commId?: string;
  /** Google Calendar event id once synced. */
  gcalId?: string;
  /** An occurrence of a repeating Google Calendar event: the series it belongs to. */
  seriesId?: string;
  /**
   * Something the family is INVITED to (a party, a district meeting, an info night): it waits for
   * a parent's decision before it goes on the calendar, gets prep to-dos, or is RSVP'd.
   * Absent = a fixed date (no school, a scheduled game, an appointment).
   */
  invite?: Invite;
  /**
   * A long event people come and go from (an open house, a festival) rather than attend start to
   * finish: no work hold and no meeting-clash check. Set by filing, else judged (dropin.ts).
   */
  dropIn?: boolean;
  /** Estimated drive from home in minutes (set by the travel stage for events with a location). */
  travelMin?: number;
  /** The location string travelMin was computed for — recomputed when the location changes. */
  travelFor?: string;
  /** Private to one parent (made in their "Just me" chat); absent = shared with the family. */
  privateTo?: Member;
  /** Visible only to these members (an item kept within a shared chat); absent = everyone it'd otherwise reach. */
  audience?: Member[];
}

/**
 * How a scheduled task repeats. Dates are evaluated in the home time zone.
 * weekly: `weekdays` (0 = Sunday … 6 = Saturday; default: the first run's weekday).
 * monthly: `monthDay` (1–31, clamped to short months; -1 = the last day) OR `nth` (e.g. {n: 1, weekday: 2} = first Tuesday; n = -1 for the last).
 * yearly: the first run's month and day.
 */
export interface Repeat {
  freq: "daily" | "weekly" | "monthly" | "yearly";
  interval?: number; // every N days/weeks/months/years (default 1)
  weekdays?: number[];
  monthDay?: number;
  nth?: { n: number; weekday: number };
  until?: string; // YYYY-MM-DD, inclusive
}

/** Something Kimi does at a set time — once, or on a repeat. */
export interface Schedule {
  id: string;
  title: string; // short label, e.g. "Monthly spending recap"
  instruction: string; // what Kimi should do when it fires
  owner: Member; // who asked — they get the result
  notify: "owner" | "both";
  /** One other person the result goes to ("text Sam at 6 to…"), instead of whoever asked. */
  notifyTo?: Member;
  channel: Channel; // where the asker was when they set it up
  /** The chat thread it runs in and reports to (default: the family chat). */
  thread?: string;
  time: string; // HH:mm, home time
  anchor: string; // YYYY-MM-DD of the first run (repeat intervals count from here)
  repeat?: Repeat; // absent = one-time
  nextRunAt?: string; // ISO; absent when finished
  active: boolean;
  createdAt: string;
  lastRunAt?: string;
  runs?: number;
  /** Private to one parent (made in their "Just me" chat); absent = shared with the family. */
  privateTo?: Member;
  /** Visible only to these members (an item kept within a shared chat); absent = everyone it'd otherwise reach. */
  audience?: Member[];
}

/** One purchase, from a receipt in a parent's inbox (or a checkout Kimi completed). */
export type SpendCategory = "groceries" | "dining" | "kids" | "household" | "shopping" | "travel" | "health" | "subscriptions" | "gifts" | "other";
export interface Purchase {
  id: string;
  category?: SpendCategory;
  date: string; // YYYY-MM-DD
  merchant: string;
  amount: number; // in `currency`
  currency: string; // "USD"
  description: string; // what was bought, short
  orderNumber?: string;
  cardLast4?: string;
  account: "alex" | "sam"; // whose inbox the receipt came from
  /** True when Kimi placed the order (matched to an approved browser checkout). */
  byKimi?: boolean;
  source: "email";
  /** The receipt message it came from (account:uidValidity:uid), for de-duplication. */
  sourceKey?: string;
  createdAt: string;
  /** Private to one parent (made in their "Just me" chat); absent = shared with the family. */
  privateTo?: Member;
  /** Visible only to these members (an item kept within a shared chat); absent = everyone it'd otherwise reach. */
  audience?: Member[];
}

// A structured change to family metadata (kid info, directory, routines).
export type MetadataOp =
  | { kind: "set_teacher"; kidId: string; term: "current" | "fall"; teachers: string[] }
  | { kind: "set_contact"; name: string; role?: string; kidIds?: string[]; email?: string; phone?: string }
  | { kind: "set_routine"; kidId: string; label: string; detail: string }
  | { kind: "set_school"; kidId: string; term: "current" | "fall"; school: string }
  | { kind: "promote_kid"; kidId: string } // new school year: fall → current
  // Calendar deletion (preview→confirm). eventIds = Google Calendar ids;
  // storeIds = matching app-store event ids to remove alongside (reconcile flow).
  | { kind: "delete_events"; eventIds: string[]; storeIds?: string[] }
  | {
      kind: "edit_events";
      eventIds: string[];
      set: { date?: string; start?: string; end?: string; location?: string; title?: string };
    };

// A proposed metadata change awaiting the user's one-tap approval.
export interface Suggestion {
  id: string;
  description: string; // human-readable, e.g. "Set Max's fall teacher to Ms. X"
  op: MetadataOp;
  createdAt: string;
  commId?: string;
  notBefore?: string; // optional date gate (e.g. only show on/after first day)
}

/**
 * A household member's own contact details (Alex, Sam, Grandma). They come from the app's
 * configuration (the numbers Kimi texts), not from household facts or "People we rely on".
 */
export interface FamilyContact {
  id: Member;
  name: string;
  relation: string;
  phone: string;
  email: string;
}

// Standing household facts an EA would know — drives proactive to-do inference.
export interface ProfilePerson {
  id: string;
  name: string;
  phone?: string;
  relation: string; // "Friend family" | "Relative (helps with childcare)" | "Service" | ...
  note?: string; // partner, kids, role, etc.
  /** Venmo username, for one-tap payments the parent completes in Venmo. */
  venmo?: string;
}
/** What a household fact is about (see src/data/facts.ts for labels and order). */
export type FactTopic = "health" | "food" | "school" | "activities" | "childcare" | "work" | "home" | "travel" | "vendors" | "gifts" | "other";
/** One standing fact Kimi works from ("Ava: swim lessons Saturdays at 9"). Updated in place, never appended twice. */
export interface Fact {
  id: string;
  topic: FactTopic;
  /** Who it's about: member/kid ids ("theo", "sam"); absent = the household. */
  about?: string[];
  text: string;
  updatedAt: string;
  /** Kept within a chat's people (e.g. the parents, from their chat): absent = everyone in the household. */
  audience?: Member[];
}
export interface HouseholdProfile {
  facts: Fact[];
  people: ProfilePerson[]; // friends, relatives, service providers
  /** Old free-text sections; read once into facts (normalizeProfile) and no longer written. */
  sections?: { key: string; title: string; body: string }[];
}

/** A frequent-flyer / hotel loyalty account ("Delta SkyMiles", "1234567890"). Not a secret. */
export interface LoyaltyAccount {
  program: string;
  number: string;
}
/**
 * One person's travel card, as the app and Kimi see it. The passport and Known Traveler numbers
 * are stored encrypted and only ever shown as their last four; Kimi fills them into a booking
 * page without seeing them.
 */
export interface Traveler {
  id: string; // person id (alex, sam, grandma, max, …)
  /** Exactly as on their ID / passport. */
  firstName?: string;
  middleName?: string;
  lastName?: string;
  dob?: string; // YYYY-MM-DD
  gender?: "M" | "F" | "X";
  seat?: "window" | "aisle" | "any";
  notes?: string;
  loyalty: LoyaltyAccount[];
  ktn?: { last4: string };
  passport?: { last4: string; country?: string; expires?: string };
  updatedAt?: string;
}

export interface Todo {
  id: string;
  title: string;
  detail?: string;
  due?: string; // ISO date
  people?: string[];
  owner?: string[];
  kidIds?: KidId[]; // legacy; read via peopleOf()
  priority: "normal" | "high";
  done: boolean;
  source?: Source;
  commId?: string;
  /** When it was added (ISO), stamped by the server. One with no due date is mentioned the morning after. */
  createdAt?: string;
  /** Private to one parent (made in their "Just me" chat); absent = shared with the family. */
  privateTo?: Member;
  /** Visible only to these members (an item kept within a shared chat); absent = everyone it'd otherwise reach. */
  audience?: Member[];
}

// ── Agent tasks ──────────────────────────────────────────────────────────────
// A task is a persistent conversation thread the assistant works on: the shared
// family chat ("task-main") plus any long-running jobs it spawns. The raw model
// thread is opaque to the client; `log` is the human-readable transcript.
/** The parents (full access). */
export type ParentId = "alex" | "sam";
/** Everyone who uses Kimi: the parents and the caregiver. */
export type Member = ParentId | "grandma";

export type TaskStatus = "open" | "running" | "waiting" | "blocked" | "done" | "failed" | "cancelled";
/** Where a message came from / where replies go: the app, a one-on-one text, or the family group text. */
export type Channel = "app" | "sms" | "group";

export interface TaskLogEntry {
  at: string; // ISO
  kind: "user" | "assistant" | "tool" | "system";
  who?: string; // speaker name for user entries
  text: string;
  /** Where a user message came from when it isn't its task's channel ("alexa": spoken to the family's Alexa). */
  via?: "alexa";
  /** Tapback-style reactions (from the app, or a phone's "Liked “…”" text). Merged in when served. */
  reactions?: Reaction[];
}

/** One person's reaction to a chat message (one per person per message). */
export interface Reaction {
  by: Member | "kimi";
  emoji: string;
  at: string;
}

// ── Actions: anything that touches the outside world (approve-by-default) ────
// The agent PROPOSES; a parent approves (app or SMS "APPROVE"); only then does
// it execute. Every decision and execution lands in the audit log.
export type ActionKind = "send_email" | "confirm_step";
export type ActionStatus = "proposed" | "executed" | "declined" | "failed";
export interface EmailPayload {
  to: string[];
  cc?: string[];
  subject: string;
  body: string; // plain text
}
// A browser task asking permission for an irreversible step (pay, book, register, cancel…).
export interface StepPayload {
  taskId: string;
  description: string; // exactly what will happen: item, amount, date, recipient
  url?: string;
  screenshot?: string; // base64 JPEG of the page at the moment of asking
  hasScreenshot?: boolean; // set by /api/data, which leaves the image out (GET /api/action?id=…&shot=1)
}
export interface Action {
  id: string;
  kind: ActionKind;
  status: ActionStatus;
  title: string; // one line, e.g. 'Email Ms. Rivera re: field trip form'
  summary: string; // why / what it accomplishes
  payload: EmailPayload | StepPayload;
  /** The chat it came from (where the app shows its card). */
  thread?: string;
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
  executedAt?: string;
  result?: string;
  error?: string;
  taskId?: string;
  requestedBy: "alex" | "sam" | "agent";
  /** A caregiver who asked for this (e.g. Grandma's purchase): she sees its status; a parent decides. */
  requester?: Member;
  channel: Channel;
  /** Private to one parent (made in their "Just me" chat); absent = shared with the family. */
  privateTo?: Member;
  /** Visible only to these members (an item kept within a shared chat); absent = everyone it'd otherwise reach. */
  audience?: Member[];
}

export interface AuditEntry {
  id: string;
  at: string;
  kind: string; // proposed | approved | declined | executed | failed | file_created | file_shared
  summary: string;
  by?: string;
  ref?: string; // action/file id
  /** Private to one parent (made in their "Just me" chat); absent = shared with the family. */
  privateTo?: Member;
  /** Visible only to these members (an item kept within a shared chat); absent = everyone it'd otherwise reach. */
  audience?: Member[];
}

// A rendered page the assistant produced (a comparison, a plan, an itinerary).
// Private (login required) unless `public` — then the share token in the URL grants access.
export interface FileDoc {
  id: string;
  title: string;
  markdown: string;
  createdAt: string;
  updatedAt: string;
  public: boolean;
  shareToken?: string;
  taskId?: string;
  /** Private to one parent (made in their "Just me" chat); absent = shared with the family. */
  privateTo?: Member;
  /** Visible only to these members (an item kept within a shared chat); absent = everyone it'd otherwise reach. */
  audience?: Member[];
  /** The chat it was made in (where the app shows it). */
  thread?: string;
  /** Earlier versions, oldest first (a revised plan updates its file instead of making a "v2"). */
  versions?: { title: string; markdown: string; updatedAt: string }[];
  /** The calendar event it's for (its notes link here). */
  eventId?: string;
}

export interface Task {
  id: string;
  title: string;
  status: TaskStatus;
  kind?: "chat" | "browser"; // browser = background task driving a real browser
  browserSessionId?: string; // hosted browser session to reconnect to across cron ticks
  /** While the job waits on a person (a code, an approval), its browser stays open on the page until this time (ISO). */
  browserHoldUntil?: string;
  waitingOn?: string; // action id when paused for a parent's approval; "takeover"; "parent" (a question asked with ask_parent)
  approvedUntil?: string; // ISO — window during which irreversible clicks are allowed
  approvedFor?: string; // what the parent approved (the request_approval description)
  /** What the job has asked approval for and not yet been answered; becomes approvedFor when granted. */
  pendingApproval?: string;
  /** When a person last set the job going (approved, answered, took over) — its give-up clock runs from here (ISO). */
  activeSince?: string;
  /** The parent's own words that started this job (for the safety check). */
  parentRequest?: string;
  /** Why the safety check last blocked a step — shown to the parent with the next approval request. */
  guardNote?: string;
  /** Private to one parent (made in their "Just me" chat); absent = shared with the family. */
  privateTo?: Member;
  /** Visible only to these members (an item kept within a shared chat); absent = everyone it'd otherwise reach. */
  audience?: Member[];
  /** For a background task: the chat thread that started it (results are posted back there). */
  parentThread?: string;
  /** A parent approved the pending step after seeing the safety check's flag on it (it's their call). */
  guardOverride?: boolean;
  /** Checks only: who a throwaway chat stands in for, e.g. the group chat with Grandma. */
  members?: Member[];
  /** Waiting for a person to take over the browser (a CAPTCHA): where, why, who may, and the session they opened. */
  takeover?: { token: string; reason: string; url: string; at: string; to: Member[]; sessionId?: string };
  channel: Channel; // where the last message came from (and where replies go)
  owner: Member; // who to notify with proactive replies
  createdAt: string;
  updatedAt: string;
  thread: unknown[]; // Anthropic.MessageParam[] — server-side only
  log: TaskLogEntry[];
  nextCheckAt?: string; // ISO — when the cron should resume/check in
  followupNote?: string; // what the assistant promised to do at nextCheckAt
  lastReply?: string;
}
