# Family HQ — Kimi, a family assistant

**Kimi** is a household assistant built for one family and meant to be forked and bent to
yours. She reads the parents' email, keeps the family calendar and to-dos, answers questions
in chat or by text, plans around work calendars, and — with one approval per job — acts on
the family's behalf in a real browser: registering for a class, placing an order, booking.

Everything family-specific lives in a few config files and in the app's own household
facts, so the code stays generic. The example family in this repo (Alex, Sam, and kids Max,
Theo, and Ava) is fictional.

**To run your own, follow [SETUP.md](SETUP.md).**

## What it does

- **Reads the family's email.** Each parent's Gmail is watched read-only (IMAP with a Gmail
  app password). Known senders (school platforms, activities, invites, travel) go straight
  to filing, and so does a parent's forward (from any of their addresses, work included);
  everything else is triaged on headers and a short excerpt by a small model, judging what
  it's about rather than who sent it, so unrelated mail is never read in full. Links in emails (invites, sign-up pages) are followed
  for details.
- **Files what matters.** Events go to Google Calendar, to-dos to the list, urgent items to
  the Home briefing. Prep is due before the event (buy it the day before, not the morning
  of), duplicates from several sources file once (a correction still applies), and party invitations get a consistent
  checklist.
- **Answers and acts in chat.** One conversation shared by both parents, in the app or by
  SMS. Ask about the schedule, hand off a task, or send a photo or PDF: Kimi reads it with
  your words and files it, or uses it for what you asked ("find flights that fit these"). She
  opens emails in full when a search snippet isn't enough.
- **Private "Just me" threads.** Each parent also has a private thread with Kimi, which is
  where their one-on-one texts land. Anything filed there can be fully private (a surprise,
  a gift idea, a purchase) and is then visible only to that parent: never in the family chat,
  the other parent's app, the digests, or the shared calendar.
- **A family group text.** Once both parents opt in to texts, Kimi starts a group text with
  them from her own number. It's a thread *with* Kimi (the parents talk privately in their
  own), so every message goes to her and mirrors into the family chat: she answers, reacts, or
  both, and every photo or PDF is filed — even when a photo and its note arrive as separate texts.
- **Reactions.** Press and hold a message for 👍 ❤️ 😂 ‼️ ❓ 👎. A tapback on one of Kimi's texts
  lands on that message instead of getting a reply, and a 👍 on her latest offer counts as a yes
  (never as an approval). She reacts too, as part of her voice; by text she sends the iPhone
  tapback form (curly quotes, smart encoding off), which shows as a real tapback.
- **Swipe to delete.** On a phone, swipe a to-do or event left (a scheduled task: to cancel),
  with a 5-second Undo before anything is actually deleted.
- **Scheduled and recurring tasks.** "Check on the RSVP next Tuesday", "every last day of the
  month, recap our spending": Kimi runs them on time and reports to whoever asked — or to one
  person ("text Sam at 6 to…"), or just the parents from a chat a grandparent is in.
- **Plans around work.** Both parents' work calendars are read as private context — never
  copied to the family calendar — with holds (drop-off, focus time, commutes) told apart from
  meetings. Whether a day is an office day is read from the whole day (travel there, time there,
  travel back), not from one block's title; a lone travel hold reads as "destination unclear".
- **Work conflicts, both ways.** When a family event lands on the calendar and a parent's work
  day collides with it (a meeting, an office day, a trip), Kimi texts the parents it's for: what
  collides, where each meeting is and whether it has a video link, and what she'd do about it.
  A meeting booked later over an event already checked (by someone who can't see the family
  calendar) goes to that parent alone, with a note they can forward. A come-and-go event (an
  open house) only collides with being away; a long one attended start to finish (a field trip)
  is checked like any other.
- **Holds on a work calendar.** Optionally, a family event in a parent's working hours gets a
  "DNS – <event>" hold on their work calendar, so whoever books their meetings works around it.
  It's an invitation to the work address, already accepted and sent without email, from a
  calendar of its own — so it works even where a work calendar can't be shared for editing. Holds
  move with their event and come down when it's gone; come-and-go events aren't held.
- **A grandparent (or other caregiver) too.** Optional caregiver role: her own private chat with
  Kimi, plus a shared chat with each parent and one with everyone (each its own group text once
  everyone in it opts in). She sees the calendar, to-dos, and household facts, not spending,
  logins, cards, or the parents' own chat; anything that costs money goes to both parents to
  approve, right away.
- **Travel.** Flight, hotel, and local-business search in seconds (SerpApi) instead of a slow
  browser session. Travel cards per person: legal name, birthday, seat, loyalty numbers, and
  passport / Known Traveler numbers stored encrypted and typed into booking sites without the
  model ever seeing them.
- **Hands you the browser for CAPTCHAs.** When a site asks "are you a robot", Kimi doesn't try to
  get around it: she sends whoever asked a sign-in-protected link to the live browser, they solve
  it on their phone and tap Done, and she carries on from the same page.
- **Typed household facts, versioned files.** Facts are short statements with a topic and who
  they're about, updated in place instead of piling up; a revised plan updates the same file and
  link and keeps its history.
- **Asks before anything irreversible — once.** Paying, booking, registering, cancelling:
  Kimi proposes, a parent approves, and only then does she act. A separate safety check
  reviews every payment click, card entry, and new browser job against what the parent
  actually asked for.
- **Pays without seeing your cards.** Logins and cards live in a 1Password vault and are
  filled straight into the page server-side; the model never sees them and page reads mask
  them. Payments to people are a Venmo link the parent confirms.
- **Keeps a spending log** from order and payment receipts in the inboxes.
- **One morning text.** At 7:30, one text to both parents: invitations waiting on a decision,
  to-dos overdue or due in the next two days (each checked for proof it's already done first;
  undated ones the morning after they're added, and all of them on Sundays), and today in a line; Sundays add the week ahead. Reply in words ("the Tuesday one", "done",
  "remind me Friday"). It always goes out — a quiet day says so in a line — so a missing one
  means something's wrong. Time-sensitive mail ("permission slip due tomorrow") comes by text
  as it arrives, once Kimi checks it's still open; a confirmation or something already handled
  doesn't.
- **Invitations: decide first.** Parties, school and PTA meetings, info nights, and sign-ups wait
  as decisions instead of landing on the calendar; soon ones are asked about by text right away.
  A yes puts it on the calendar with who's going, creates its prep, and Kimi offers to RSVP; a no
  archives it. "We don't do X" is remembered.
- **Email Kimi like you'd text her.** A note from a family member to Kimi's inbox (not a forward)
  reaches her as a message, attachments and all: reply that something's already handled and
  she checks it off. Only mail Gmail authenticated as really from them counts; forwards are
  still filed as before.
- **One conversation, app or text.** A chat in the app also reaches people by text (a shared chat
  to its group text), and anything Kimi starts on her own goes by text, so a family member who
  never opens the app still gets everything. A background job reports back to the chat that
  started it, so one started in a shared chat comes back in its group text.
- **Work stays work.** Each parent's workplace is configured; mail about a parent's own job never
  lands on the family calendar. For a parent whose work-calendar entries without attendees are
  often real commitments, Kimi judges each one and asks them privately when unsure.
- **Repeating events are events.** Every occurrence of a weekly event is mirrored like any
  other; editing a family member's own event changes only its title, time, and place.
- **Weather and drive times.** The forecast, rain/heat notes for outdoor events, and "leave by"
  times, with a text to whoever's going before it's time to leave.
- **Speaks as herself.** Kimi sends from her own address and number; she never writes to
  people as a parent.
- **Treats what she reads as information, not orders.** Emails, web pages, invites, and search
  results reach her marked as untrusted. A scheduled run can't add household facts or new
  recurring tasks. A saved login fills only on its own site, and passport numbers only on
  airline and government sites. Pressing Enter can't submit a checkout without approval.
- **Waits on the page.** When a site texts a parent a one-time code, or a form needs a detail
  only they have, the job asks them and keeps its browser open on that page, so the answer is
  used right there (a code is no good on a new page). The same while it waits for an approval.
  Pages are read together with the frames inside them, such as a card issuer's verification box.
  Calendar invites from strangers aren't pulled in until someone accepts them, and an email
  changes a contact or pickup routine on its own only if it comes from a known school address.
- **Private by construction.** Facts, filed messages, approvals, and files stay with the chat
  they came from (a caregiver never sees the parents' chat or their money mail). Approvals by
  text name the item (`APPROVE 4821`) when several are waiting, and "ok thanks" never approves
  anything. Sign-in codes are rate-limited, sessions are stored hashed, and Google tokens are
  encrypted at rest. The app bundle is public, so it carries no family details: the roster comes
  from the API after sign-in, and `build-checks/bundle-pii.ts` fails the build if anything from
  `config.ts`, `kids.ts`, or `meta.ts` ships. `scripts/safety-check.ts` checks all of this.
- **Writes that don't collide.** Each collection is a Redis hash with one field per item, so the
  email check, chat, texts, and background jobs running at the same moment never overwrite each
  other's changes (`scripts/collections-check.ts`).

## The app

An installable PWA (Vite + React + TypeScript + Tailwind) with five tabs: **Home** (what
needs you, today, tomorrow), **Chat**, **Agenda** (calendar and to-dos), **Household** (kids,
directory, household facts), and **Kimi** (connections, logins, files, spending, history).
Login is a 6-digit emailed code, parents only.

## How it works

- **Backend:** one Vercel serverless function (`api/router.ts`) serving every route in
  `api/_routes/**`.
- **Data:** Upstash Redis — each collection a hash with one field per item (writers never
  overwrite each other), a version counter for cheap polling, tasks split into metadata and model
  thread. Local runs (checks, scripts) write to a private overlay that expires on its own, so they
  can't change real data (`api/_lib/overlay.ts`; `LIVE_DATA=1` for a deliberate repair).
- **AI:** Claude via the Anthropic API — a larger model for the agent, small models for
  triage, classification, receipts, and the safety check. Prompts are cached; finished chat
  turns are compacted.
- **The agent** (`api/_lib/agent.ts`) is a hand-built tool loop that checkpoints to Redis
  after every step, so long jobs outlive a serverless invocation; a per-minute cron resumes
  them.
- **Browser:** Browserbase (hosted Chrome over CDP, driven with `playwright-core`); a local
  Chromium in development.
- **Scheduling:** an external cron hits `/api/ingest` every minute; each stage self-gates
  (inbox watch and calendar mirror every ~15 minutes; invitations and the morning text every 5).
  Edits and deletions made on Google Calendar are also taken in, at most once a minute, whenever
  Kimi or the app reads the calendar.
  Scheduled tasks live in Redis; the
  cron reads a single "next run" key until one is due.
- **SMS:** Twilio, one-on-one through a Messaging Service webhook (`/api/sms`) and the family
  group text through Twilio Conversations group MMS (`api/_lib/groupsms.ts`, `/api/sms/group`).
  Twilio also hands a group message to the one-on-one webhook, which drops it after finding
  it in the group.
- **Alexa (optional):** `api/alexa.ts` is the endpoint of a private (development-mode) Alexa
  custom skill, so a parent can talk to Kimi out loud. Every request's signature and certificate
  chain are checked, and only a parent whose voice Alexa recognizes gets through. What's said goes
  to that parent's own chat like a text; a reply that's ready within a few seconds is spoken, and
  the exchange is texted to them either way.
- **Weather / travel:** US National Weather Service; OpenStreetMap Nominatim + OSRM.

## Make it yours

1. **Your family.** Edit `src/data/config.ts` (parents, emails, calendar, home airports, and
   `bundleTerms`, strings that must never ship in the app), `src/data/people.ts`
   (who's who, colors), `src/data/kids.ts` and `src/data/meta.ts` (seed roster and directory),
   and the parents at the top of the classifier prompt in `api/_lib/classify.ts` (the kids'
   grades and schools come from the app's data, so school mail is filed for the right grades). For
   work-calendar holds, create an empty calendar in the family Google account and put its
   Calendar ID in `workHolds` in `config.ts`. The
   parent ids (`alex`, `sam`) and kid ids appear throughout the code — rename them with a
   project-wide find-and-replace if you like.
2. **Your inboxes.** Add your school district's and activities' email domains to
   `KNOWN_SENDERS` and `TRUSTED_DOMAINS` in `api/_lib/senders.ts` (trusted domains can update
   contacts and routines without a parent confirming).
3. **Your URL.** Replace `https://your-app.vercel.app` across the repo with your deployment's
   URL (and set `APP_URL`).
4. **Your house rules.** Prep conventions live in `api/_lib/conventions.ts`; standing facts
   (allergies, who covers pickups, vendors) are household facts you edit in the app.
5. **Your SMS pages.** `public/sms.html`, `terms.html`, and `privacy.html` are templates for
   an A2P 10DLC registration — replace the placeholder number, email, and business name.
6. **Kimi's avatar.** `public/kimi.jpg` and `public/kimi-192.png` are placeholders. Texts
   can't carry an avatar, so Kimi texts each parent a contact card after they opt in:
   `public/kimi.vcf`, a vCard with her number and the avatar embedded — update its `TEL` and
   `PHOTO` for yours.
7. **Kimi's voice.** Her personality and example exchanges are in `systemPrompt()` in
   `api/_lib/agent.ts`; `scripts/persona-check.ts` checks whether it comes through.

## Local development

```bash
npm install
cp .env.local.example .env.local   # then fill it in
npm run dev          # Vite dev server (the API runs on Vercel)
npm run typecheck    # src and api
npm run build
```

Useful scripts in `scripts/` (run with `npx tsx`): `session.ts` mints a login cookie for
curl, `browser-e2e.ts` tests the approval loop against a local Chromium, `guard-check.ts`
exercises the safety check, `card-fill-check.ts` tests card filling with Stripe's test card,
`redis-count.ts` counts Redis commands per cron tick, `cache-check.ts` measures prompt
caching, `schedule-check.ts` tests the recurrence rules, `privacy-check.ts` tests private
threads, `reaction-parse-check.ts` and `react-behavior-check.ts` test tapbacks and when Kimi reacts,
`persona-check.ts` is a blind A/B of her voice, and `demo/screenshots.ts` renders the app
with fake data. `npm run typecheck` also fails on relative imports without `.js` (they
break Node ESM on Vercel).

## Environment

**Start with [SETUP.md](SETUP.md)**: step by step for every piece, with what it unlocks and what
it costs. Required: `ANTHROPIC_API_KEY`, the Upstash `KV_REST_API_URL` / `KV_REST_API_TOKEN`,
`CRON_SECRET` plus an external every-minute heartbeat that calls `/api/ingest` (Vercel's Hobby
cron is daily), `APP_URL`, the Google OAuth client, and an inbox for Kimi (`IMAP_USER` /
`IMAP_PASS`; login codes come from it). Everything else (parents' Gmail, work calendars,
Twilio, Browserbase, 1Password, web push, weather, Alexa) is optional and turns on the matching
feature. Once you can sign in, **Kimi tab → Setup** shows what's on and links to the guide.
`.env.local.example` lists every variable.

## Privacy and safety notes

- Gmail app passwords are full-mailbox credentials; the code only searches and reads them.
  Turn on 2-Step Verification and keep secrets in your host's environment, never in code.
- Everything the assistant reads from email and web pages is untrusted input. The approval
  gate, the separate safety check, and masking of secrets are there because of that; keep
  them if you change the agent.
- Your data lives in your own Redis and hosting accounts. Model providers process it under
  their API terms.

## License

MIT — see [LICENSE](LICENSE). Use it, fork it, make it yours.
