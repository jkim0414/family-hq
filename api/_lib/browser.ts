import { chromium, type Browser, type Page } from "playwright-core";
import { redis } from "./db.js";

// ─────────────────────────────────────────────────────────────────────────────
// The agent's hands: a real Chromium the assistant drives over CDP.
//   • Production: Browserbase hosted sessions (keepAlive) — they outlive our
//     serverless invocations, so a task can span cron ticks and reconnect.
//   • Dev/tests: BROWSER_CDP_URL points at a local Chromium started with
//     --remote-debugging-port.
// Pages are exposed to the model as text: a numbered list of interactive
// elements plus the visible text. Screenshots only on request.
// ─────────────────────────────────────────────────────────────────────────────

const BB = "https://api.browserbase.com/v1";
const bbHeaders = () => ({ "x-bb-api-key": process.env.BROWSERBASE_API_KEY!, "content-type": "application/json" });

export function browserConfigured(): boolean {
  return !!process.env.BROWSER_CDP_URL || !!(process.env.BROWSERBASE_API_KEY && process.env.BROWSERBASE_PROJECT_ID);
}

export interface BrowserHandle {
  browser: Browser;
  page: Page;
  sessionId: string; // "local" in dev
  /** Reconnected to the session the task already had: the page is as it was left. */
  resumed: boolean;
}

// One persistent browser profile (cookies, local storage) shared by every task,
// so a site the assistant signed into once stays signed in — no 2FA dance on
// every job. Created on first use and remembered.
async function bbContextId(): Promise<string | null> {
  const cached = await redis.get<string>("bb_context_id").catch(() => null);
  if (cached) return cached;
  const r = await fetch(`${BB}/contexts`, { method: "POST", headers: bbHeaders(), body: JSON.stringify({ projectId: process.env.BROWSERBASE_PROJECT_ID }) });
  if (!r.ok) {
    console.error("Browserbase context create failed", r.status, (await r.text()).slice(0, 200));
    return null;
  }
  const { id } = (await r.json()) as { id: string };
  await redis.set("bb_context_id", id).catch(() => {});
  return id;
}

// A session ends at this age whatever it's doing (Browserbase's timeout is a lifetime, not an idle
// limit), so it has to cover a whole job plus the wait for a parent's code or approval in the middle.
// Jobs release their session when they finish, stop, or have waited long enough; this is the backstop.
const SESSION_LIFETIME_S = 3600;

async function bbCreate(timeout = SESSION_LIFETIME_S, viewport?: { width: number; height: number }): Promise<{ id: string; connectUrl: string }> {
  const contextId = await bbContextId();
  const r = await fetch(`${BB}/sessions`, {
    method: "POST",
    headers: bbHeaders(),
    body: JSON.stringify({
      projectId: process.env.BROWSERBASE_PROJECT_ID,
      keepAlive: true,
      // An abandoned session (killed function, forgotten task) bills until this expires.
      // Login state lives in the persistent context; the open page lives only in the session.
      timeout,
      // No session recording or logs: Kimi types card numbers, passwords, and one-time codes here
      // (masking on screen doesn't keep them out of a DOM recording).
      browserSettings: { ...(contextId ? { context: { id: contextId, persist: true } } : {}), ...(viewport ? { viewport } : {}), recordSession: false, logSession: false },
    }),
  });
  if (r.status === 402) throw new Error("The hosted browser (Browserbase) is out of minutes on its plan — add minutes or upgrade at browserbase.com, then ask again. Nothing was done.");
  if (!r.ok) throw new Error(`Browserbase create ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return (await r.json()) as { id: string; connectUrl: string };
}

async function bbGet(id: string): Promise<{ id: string; status: string; connectUrl?: string } | null> {
  const r = await fetch(`${BB}/sessions/${id}`, { headers: bbHeaders() });
  if (!r.ok) return null;
  return (await r.json()) as { id: string; status: string; connectUrl?: string };
}

/**
 * A browser for a person to take over (a CAPTCHA Kimi can't do): a fresh session on the same
 * profile (so it's signed in), opened at `url`, left running for `minutes` — Kimi continues in it.
 */
export async function openForHuman(url: string, minutes = 15): Promise<string> {
  // Phone-sized, so the live view is legible when it's opened from a text (sites serve their mobile layout).
  const s = await bbCreate(minutes * 60, { width: 430, height: 880 });
  const browser = await chromium.connectOverCDP(s.connectUrl);
  const page = await pickPage(browser);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
  await browser.close().catch(() => {}); // disconnects; keepAlive keeps the session running
  return s.id;
}

/** Whether a hosted session is still running. */
export async function sessionRunning(id?: string): Promise<boolean> {
  if (!id || !process.env.BROWSERBASE_API_KEY) return false;
  return (await bbGet(id).catch(() => null))?.status === "RUNNING";
}

/** The live, interactive view of a session (Browserbase's debugger page), valid for `seconds`. */
export async function liveViewUrl(id: string, seconds = 900): Promise<string | null> {
  const r = await fetch(`${BB}/sessions/${id}/debug?expiresIn=${Math.max(60, Math.min(21600, seconds))}`, { headers: bbHeaders() }).catch(() => null);
  if (!r?.ok) return null;
  const j = (await r.json().catch(() => null)) as { debuggerFullscreenUrl?: string } | null;
  return j?.debuggerFullscreenUrl || null;
}

/** End a hosted session (no-op for local). Best-effort. */
export async function releaseSession(sessionId?: string): Promise<void> {
  if (!sessionId || sessionId === "local" || !process.env.BROWSERBASE_API_KEY) return;
  await fetch(`${BB}/sessions/${sessionId}`, { method: "POST", headers: bbHeaders(), body: JSON.stringify({ status: "REQUEST_RELEASE" }) }).catch(() => {});
}

async function pickPage(browser: Browser): Promise<Page> {
  const ctx = browser.contexts()[0] || (await browser.newContext());
  const pages = ctx.pages();
  return pages[pages.length - 1] || (await ctx.newPage());
}

/** Connect to the task's existing session if it's still alive, else start one. */
export async function openBrowser(existingSessionId?: string): Promise<BrowserHandle> {
  if (process.env.BROWSER_CDP_URL) {
    const browser = await chromium.connectOverCDP(process.env.BROWSER_CDP_URL);
    return { browser, page: await pickPage(browser), sessionId: "local", resumed: !!existingSessionId };
  }
  if (!browserConfigured()) throw new Error("No browser configured (set BROWSERBASE_API_KEY + BROWSERBASE_PROJECT_ID)");
  let sessionId = existingSessionId;
  let connectUrl: string | undefined;
  if (sessionId) {
    const s = await bbGet(sessionId).catch(() => null);
    if (s?.status === "RUNNING" && s.connectUrl) connectUrl = s.connectUrl;
  }
  if (!connectUrl) {
    const s = await bbCreate();
    sessionId = s.id;
    connectUrl = s.connectUrl;
  }
  const resumed = !!existingSessionId && sessionId === existingSessionId;
  const browser = await chromium.connectOverCDP(connectUrl);
  return { browser, page: await pickPage(browser), sessionId: sessionId!, resumed };
}

// ── Page operations ──────────────────────────────────────────────────────────

const SEL = (n: number) => `[data-hq="${n}"]`;

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(400);
}

type Frame = import("playwright-core").Frame;
type Locator = import("playwright-core").Locator;

// Elements are numbered across the page and the frames embedded in it (a bank's verification box,
// a sign-in widget, a payment form), and tagged so a later click finds them. The page's own are
// 0–219; each listed frame gets its own thousand (1000…, 2000…), and the <iframe> element is tagged
// with which one it is — in its parent's document, where the frame's own scripts can't reach — so a
// number can only ever resolve inside the frame it was listed under.
const FRAME_BASE = 1000;
const READ_SCRIPT = (maxText: number, maxEls: number, offset = 0, cap = 220) => `(() => {
  const sel = 'a[href],button,input,select,textarea,[role="button"],[role="link"],[role="checkbox"],[role="tab"],[role="menuitem"],[contenteditable="true"]';
  const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  document.querySelectorAll('[data-hq]').forEach((e) => e.removeAttribute('data-hq'));
  const els = Array.from(document.querySelectorAll(sel)).filter(vis).slice(0, ${cap});
  const lines = els.map((e, j) => {
    const i = j + ${offset};
    e.setAttribute('data-hq', String(i));
    const tag = e.tagName.toLowerCase();
    const type = (e.getAttribute('type') || '').toLowerCase();
    let text = (e.innerText || '').trim();
    if (!text && e.labels && e.labels[0]) text = (e.labels[0].innerText || '').trim();
    if (!text) text = e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.getAttribute('title') || e.getAttribute('name') || '';
    text = String(text).replace(/\\s+/g, ' ').slice(0, 60);
    const extra = [];
    if (tag === 'input' && (type === 'radio' || type === 'checkbox')) extra.push('name=' + e.name + ' value=' + e.value + (e.checked ? ' checked' : ''));
    else if (tag === 'input' || tag === 'textarea') {
      // Never show the model a secret it didn't type: passwords, anything Kimi filled from the vault, card fields.
      const secret = type === 'password' || e.hasAttribute('data-hq-secret') || /^cc-/.test(e.getAttribute('autocomplete') || '') || /card.?num|cc.?num|cvc|cvv|csc|security.?code/i.test((e.name || '') + ' ' + (e.id || ''));
      if (e.value) extra.push(secret ? 'value=(hidden, filled)' : 'value="' + String(e.value).slice(0, 40) + '"');
      if (e.required) extra.push('required');
    }
    if (tag === 'select') extra.push('options: ' + Array.from(e.options).slice(0, 15).map((o) => o.value + (o.selected ? '*' : '')).join('|'));
    // Links are clicked by number; the address only matters for an icon-only link.
    if (tag === 'a' && !text) { try { const u = new URL(e.href); extra.push('→ ' + (u.pathname + u.search).slice(0, 60)); } catch {} }
    return '[' + i + '] ' + tag + (type ? '(' + type + ')' : '') + ' "' + text + '"' + (extra.length ? ' ' + extra.join(' ') : '');
  });
  const text = (document.body && document.body.innerText || '').replace(/\\n{3,}/g, '\\n\\n').slice(0, ${maxText});
  // Cap the list: a busy page (site menus, footers) can list hundreds of links.
  let out = '', n = 0;
  for (const l of lines) { if (out.length + l.length > ${maxEls}) break; out += (out ? '\\n' : '') + l; n++; }
  if (n < lines.length) out += '\\n(… ' + (lines.length - n) + ' more further down — browse_read with a larger maxText lists them all)';
  return { elements: out, text, count: els.length, title: document.title || '' };
})()`;

const within = <T>(p: Promise<T>, ms: number, otherwise: T): Promise<T> => Promise.race([p.catch(() => otherwise), new Promise<T>((r) => setTimeout(() => r(otherwise), ms))]);

/**
 * The frames a person would see as part of the page: on screen and big enough to hold something
 * (not the 1-pixel trackers), biggest first. A card issuer's "enter the code we texted you" box and
 * many sign-in and payment forms live in one.
 */
async function shownFrames(page: Page): Promise<Frame[]> {
  const frames = page.frames().filter((f) => f !== page.mainFrame() && !f.isDetached()).slice(0, 20);
  const sized = await Promise.all(
    frames.map((f) =>
      within(
        (async () => {
          const el = await f.frameElement();
          const box = (await el.isVisible()) ? await el.boundingBox() : null;
          return box && box.width >= 120 && box.height >= 60 ? { f, area: box.width * box.height } : null;
        })(),
        2500,
        null
      )
    )
  );
  return sized.filter((x): x is { f: Frame; area: number } => !!x).sort((a, b) => b.area - a.area).slice(0, 5).map((x) => x.f);
}

const frameHost = (f: Frame) => {
  try {
    return new URL(f.url()).host.replace(/^www\./, "") || "this site";
  } catch {
    return "this site";
  }
};

/** The page as the model sees it: URL, title, numbered interactive elements, visible text — and the same for each frame shown in it. */
export async function readPage(page: Page, maxText = 6000): Promise<string> {
  await settle(page);
  const data = (await page.evaluate(READ_SCRIPT(maxText, Math.max(3000, Math.round(maxText * 1.2))))) as { elements: string; text: string; count: number };
  const shown = await shownFrames(page);
  // Which frame is which belongs to this read only.
  await Promise.all(page.frames().map((f) => within(f.evaluate("document.querySelectorAll('[data-hq-frame]').forEach((e) => e.removeAttribute('data-hq-frame'))"), 1500, null)));
  let framed = "";
  for (const [k, f] of shown.entries()) {
    const tagged = await within((async () => { await (await f.frameElement()).evaluate((e, i) => (e as any).setAttribute("data-hq-frame", String(i)), k); return true; })(), 2000, false);
    if (!tagged) continue;
    const d = (await within(f.evaluate(READ_SCRIPT(1500, 2500, (k + 1) * FRAME_BASE, 60)), 4000, null)) as { elements: string; text: string; count: number; title: string } | null;
    if (!d || (!d.count && d.text.trim().length < 20)) continue;
    framed += `\n\nEMBEDDED FRAME from ${frameHost(f)}${d.title ? ` ("${d.title.slice(0, 60)}")` : ""} — shown inside this page; use its [n] like any other:\n${d.elements || "(no buttons or fields)"}\nFRAME TEXT:\n${d.text.trim() || "(empty)"}`;
  }
  return `URL: ${page.url()}\nTITLE: ${await page.title()}\n\nINTERACTIVE ELEMENTS (reference by [n]):\n${data.elements || "(none)"}\n\nPAGE TEXT:\n${data.text || "(empty)"}${framed}`;
}

/** The page's visible text, with the text of the frames shown in it (for the safety check's short list of facts). */
export async function pageText(page: Page): Promise<string> {
  const main = String(await page.evaluate("document.body ? document.body.innerText : ''").catch(() => ""));
  const frames = await Promise.all((await shownFrames(page).catch(() => [])).map((f) => within(f.evaluate("document.body ? document.body.innerText : ''") as Promise<string>, 2500, "")));
  return [main, ...frames.map((t) => String(t).slice(0, 3000))].filter((t) => t.trim()).join("\n");
}

/** The frame element [n] was listed in: the page itself, or the frame tagged for that number range. */
async function frameFor(page: Page, n: number): Promise<Frame | null> {
  if (n < FRAME_BASE) return page.mainFrame();
  const sel = `[data-hq-frame="${Math.floor(n / FRAME_BASE) - 1}"]`;
  // The page's own tag first: a frame can tag elements inside itself, but not in the page above it.
  for (const f of [page.mainFrame(), ...page.frames().filter((x) => x !== page.mainFrame() && !x.isDetached())]) {
    const el = await within(f.locator(sel).first().elementHandle({ timeout: 1000 }), 1500, null);
    const inner = el ? await el.contentFrame().catch(() => null) : null;
    if (inner) return inner;
  }
  return null;
}

/** Element [n], in the page or in the frame the last read listed it under. */
async function at(page: Page, n: number): Promise<Locator> {
  const frame = (await frameFor(page, n)) || page.mainFrame(); // not there: the action reports it
  return frame.locator(SEL(n)).first();
}

/**
 * The site element [n] belongs to: the page's, or its frame's when the frame is from somewhere
 * else. A secret is checked against this, not the address bar: a frame from another site inside a
 * page you trust is still another site.
 */
export async function hostOfElement(page: Page, n: number): Promise<string> {
  const frame = await frameFor(page, n);
  if (!frame || frame === page.mainFrame()) return hostOfPage(page);
  try {
    const u = new URL(frame.url());
    // about:blank / srcdoc frames are written by the page that holds them.
    return /^https?:$/.test(u.protocol) ? u.host.replace(/^www\./, "").toLowerCase() : hostOfPage(page);
  } catch {
    return hostOfPage(page);
  }
}

export async function elementText(page: Page, n: number): Promise<string> {
  // A text field's value is never its label: it may hold a password or a card number Kimi filled.
  return (await (await at(page, n))
    .evaluate((e: any) => {
      const t = String(e.type || "").toLowerCase();
      const isButton = e.tagName === "BUTTON" || (e.tagName === "INPUT" && /^(submit|button|reset|image)$/.test(t));
      return (e.innerText || (isButton ? e.value : "") || e.getAttribute("aria-label") || e.getAttribute("title") || "").trim();
    }, undefined, { timeout: 3000 })
    .catch(() => "")) as string;
}

/**
 * What pressing Enter would do: the label of the submit button of the form that element [n] (or
 * the focused element) is in — so Enter in a checkout form counts as clicking "Place order".
 */
export async function enterTargetLabel(page: Page, n?: number): Promise<string> {
  const find = (start: any) => {
    const doc: any = (globalThis as any).document;
    const el: any = start || doc.activeElement;
    const form = el && (el.form || (el.closest && el.closest("form")));
    if (!form) return "";
    const btn: any = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
    return btn ? String(btn.innerText || btn.value || btn.getAttribute("aria-label") || "").trim() : "(form)";
  };
  if (typeof n === "number") return (await (await at(page, n)).evaluate(find, undefined, { timeout: 3000 }).catch(() => "")) as string;
  // The focus may be inside a frame (an embedded sign-up or checkout form): ask each.
  for (const f of [page.mainFrame(), ...page.frames().filter((x) => x !== page.mainFrame() && !x.isDetached())]) {
    const label = (await within(f.evaluate(find, null) as Promise<string>, 1500, "")) as string;
    if (label) return label;
  }
  return "";
}

/** The label of the focused element (what Space would press). */
export async function focusedLabel(page: Page): Promise<string> {
  const read = () => {
    const a: any = (globalThis as any).document.activeElement;
    // A focused <iframe> means the real focus is inside it: that frame answers.
    return a && a.tagName !== "IFRAME" && a.tagName !== "BODY" ? String(a.innerText || (/^(submit|button)$/i.test(a.type || "") ? a.value : "") || a.getAttribute("aria-label") || "").trim() : "";
  };
  for (const f of [page.mainFrame(), ...page.frames().filter((x) => x !== page.mainFrame() && !x.isDetached())]) {
    const label = (await within(f.evaluate(read) as Promise<string>, 1500, "")) as string;
    if (label) return label;
  }
  return "";
}

/** The host of the page, without "www.". */
export function hostOfPage(page: Page): string {
  try {
    return new URL(page.url()).host.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

/** clickText found the element but the caller's check said not to click it. */
export class NotClicked extends Error {
  constructor(public label: string) {
    super("not clicked");
  }
}

/** Click the first visible element whose text matches — for toggles and custom widgets browse_read doesn't number. Returns what it clicked. */
export async function clickText(page: Page, text: string, nth = 0, ok?: (label: string) => Promise<boolean>): Promise<string> {
  let loc = page.getByText(text, { exact: false }).nth(nth);
  // Not in the page itself: look in the frames shown in it.
  if (!(await loc.count().catch(() => 0))) {
    for (const f of await shownFrames(page).catch(() => [])) {
      const inFrame = f.getByText(text, { exact: false }).nth(nth);
      if (await within(inFrame.count(), 1500, 0)) { loc = inFrame; break; }
    }
  }
  const label = ((await loc.innerText({ timeout: 5000 }).catch(() => "")) || text).trim().slice(0, 80);
  // What the words matched can be more than the words ("Buy" finds "Buy now"): the caller judges
  // the element actually found, before it's clicked.
  if (ok && !(await ok(label))) throw new NotClicked(label);
  await loc.click({ timeout: 10000 });
  await settle(page);
  return label;
}

export async function goto(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await settle(page);
}

export async function click(page: Page, n: number): Promise<void> {
  const loc = await at(page, n);
  // First find out whether it can be clicked at all, without clicking: a real click that then
  // times out waiting for a slow page has still clicked, and must never be followed by another.
  const reachable = await loc.click({ trial: true, timeout: 2500 }).then(() => true, () => false);
  if (reachable) await loc.click({ timeout: 10000 });
  else {
    if (!(await loc.count().catch(() => 0))) throw new Error(`[${n}] isn't on the page any more — browse_read again`);
    // Something is on top of it. A styled radio button or checkbox sits under its own label, and a
    // click there passes through to it. Anything else on top (a cookie wall, a sticky bar) is NOT
    // what was chosen, so the click goes to the element itself rather than to whatever covers it.
    const underOwnLabel = await loc
      .evaluate((el: any) => {
        const r = el.getBoundingClientRect();
        const top = el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!top) return false;
        if (top === el || el.contains(top)) return true;
        const label = top.closest("label");
        return !!label && (label.control === el || label.contains(el));
      }, undefined, { timeout: 3000 })
      .catch(() => false);
    if (underOwnLabel) await loc.click({ force: true, timeout: 3000 });
    else await loc.dispatchEvent("click", undefined, { timeout: 3000 });
  }
  await settle(page);
}

export async function type(page: Page, n: number, text: string, pressEnter = false): Promise<void> {
  const loc = await at(page, n);
  await loc.fill(text, { timeout: 10000 });
  if (pressEnter) {
    await loc.press("Enter");
    await settle(page);
  }
}

/** Type a vault secret into [n] and hide it from later reads and screenshots. */
export async function typeSecret(page: Page, n: number, text: string): Promise<void> {
  // Masked before it's filled, so a failed fill never leaves the value readable on the page; and a
  // failure reports nothing about the value (Playwright errors can echo what was typed).
  const loc = await at(page, n);
  await mask(loc);
  await loc.fill(text, { timeout: 10000 }).catch(() => {
    throw new Error(`couldn't fill [${n}] — is it a text field? browse_read to check`);
  });
}


export async function select(page: Page, n: number, value: string): Promise<void> {
  const loc = await at(page, n);
  await loc.selectOption(value, { timeout: 10000 }).catch(async () => {
    await loc.selectOption({ label: value }, { timeout: 10000 });
  });
  await settle(page);
}

export async function press(page: Page, key: string): Promise<void> {
  await page.keyboard.press(key);
  await settle(page);
}

// ── Payment cards ────────────────────────────────────────────────────────────
// Checkout forms put card fields in the page or, very often, in a payment
// provider's iframe (Stripe, Braintree, Adyen…), which the element list can't
// see. So card filling finds the fields itself, across every frame, by the
// standard autocomplete names and common field names. Filled fields are masked.

export interface CardFill {
  number: string;
  expMonth: string; // MM
  expYear: string; // YYYY
  cvc: string;
  name: string;
  zip: string | null;
}

const CARD_FIELDS: Record<"number" | "exp" | "expMonth" | "expYear" | "cvc" | "name" | "zip", string[]> = {
  number: [
    'input[autocomplete="cc-number"]', 'input[name*="cardnumber" i]', 'input[name*="card_number" i]', 'input[name*="card-number" i]',
    'input[name*="ccnumber" i]', 'input[name*="cc-number" i]', 'input[name*="cc_number" i]', 'input[id*="cardnumber" i]', 'input[id*="card-number" i]',
    'input[id*="card_number" i]', 'input[data-elements-stable-field-name="cardNumber"]', 'input[name="encryptedCardNumber"]',
    'input[placeholder*="card number" i]', 'input[aria-label*="card number" i]', 'input[name="number"]',
  ],
  exp: [
    'input[autocomplete="cc-exp"]', 'input[data-elements-stable-field-name="cardExpiry"]', 'input[name*="exp-date" i]', 'input[name*="expdate" i]',
    'input[name*="exp_date" i]', 'input[name*="expiry" i]', 'input[name*="expiration" i]', 'input[id*="expiry" i]', 'input[id*="exp-date" i]', 'input[id*="exp_date" i]',
    'input[id*="expdate" i]', 'input[id*="expiration" i]', 'input[name="encryptedExpiryDate"]', 'input[placeholder*="MM / YY" i]', 'input[placeholder*="MM/YY" i]',
    'input[placeholder="MMYY" i]', 'input[aria-label*="expir" i]',
  ],
  expMonth: [
    'select[autocomplete="cc-exp-month"]', 'input[autocomplete="cc-exp-month"]', 'select[name*="exp_month" i]', 'select[name*="expmonth" i]',
    'select[name*="month" i]', 'select[id*="month" i]', 'input[name*="exp_month" i]', 'input[name*="expmonth" i]', 'input[name="encryptedExpiryMonth"]',
  ],
  expYear: [
    'select[autocomplete="cc-exp-year"]', 'input[autocomplete="cc-exp-year"]', 'select[name*="exp_year" i]', 'select[name*="expyear" i]',
    'select[name*="year" i]', 'select[id*="year" i]', 'input[name*="exp_year" i]', 'input[name*="expyear" i]', 'input[name="encryptedExpiryYear"]',
  ],
  cvc: [
    'input[autocomplete="cc-csc"]', 'input[data-elements-stable-field-name="cardCvc"]', 'input[name*="cvc" i]', 'input[name*="cvv" i]', 'input[name*="csc" i]',
    'input[name*="securitycode" i]', 'input[name*="security_code" i]', 'input[name*="security-code" i]', 'input[id*="cvc" i]', 'input[id*="cvv" i]',
    'input[name="encryptedSecurityCode"]', 'input[placeholder*="CVC" i]', 'input[placeholder*="CVV" i]', 'input[aria-label*="security code" i]',
  ],
  name: ['input[autocomplete="cc-name"]', 'input[name*="cardholder" i]', 'input[name*="nameoncard" i]', 'input[name*="name_on_card" i]', 'input[id*="cardholder" i]', 'input[placeholder*="name on card" i]'],
  // Billing-specific ZIP fields only; a generic ZIP counts only inside a payment provider's own frame.
  zip: ['input[autocomplete="billing postal-code"]', 'input[name*="billingpostal" i]', 'input[id*="billingpostal" i]', 'input[name*="billing_zip" i]', 'input[name*="billingzip" i]', 'input[data-elements-stable-field-name="postalCode"]'],
};
const GENERIC_ZIP = ['input[autocomplete="postal-code"]', 'input[name*="postal" i]', 'input[name*="zip" i]', 'input[placeholder*="ZIP" i]'];
const PAYMENT_FRAME_RE = /stripe|braintree|adyen|squareup|square\.site|checkout\.com|paypal|authorize\.net|cybersource|worldpay|recurly|chargebee|spreedly|vgs/i;

// A form that names its fields its own way still labels them for people: the last resort is the
// field whose label reads as that part of a card.
const CARD_LABELS: Partial<Record<keyof typeof CARD_FIELDS, RegExp>> = {
  number: /card\s*(number|no\.?|#)/i,
  exp: /expir|exp\.?\s*date|valid\s+(thru|through|until)|\bmm\s*\/?\s*yy/i,
  cvc: /security\s*code|\bcv[vc]2?\b|\bcsc\b|verification\s*(code|value|number)/i,
};

async function byLabel(frame: Frame, kind: keyof typeof CARD_FIELDS) {
  const label = CARD_LABELS[kind];
  if (!label) return null;
  const loc = frame.getByLabel(label);
  const count = await loc.count().catch(() => 0);
  for (let i = 0; i < Math.min(count, 3); i++) {
    const el = loc.nth(i);
    if ((await el.isVisible().catch(() => false)) && (await el.evaluate((e: any) => e.tagName === "INPUT" && !/^(checkbox|radio|hidden|submit|button)$/i.test(e.type || "")).catch(() => false))) return el;
  }
  return null;
}

/** How this expiry field wants the date written: MM/YY, MM/YYYY, or MMYY. */
async function expiryText(exp: Locator, mm: string, yyyy: string): Promise<string> {
  const yy = yyyy.slice(-2);
  const ph = ((await exp.getAttribute("placeholder").catch(() => "")) || "").toUpperCase();
  const max = Number((await exp.getAttribute("maxlength").catch(() => "")) || 0);
  return ph.includes("YYYY") || max >= 7 ? `${mm}/${yyyy}` : ph.includes("/") || max === 5 ? `${mm}/${yy}` : `${mm}${yy}`;
}

/** Type the expiry the way the field shows it wants; a field that formats as you type may want digits only. */
async function typeExpiry(exp: Locator, mm: string, yyyy: string): Promise<void> {
  const digits = (v: string) => v.replace(/\D/g, "");
  const want = await expiryText(exp, mm, yyyy);
  await typeInto(exp, want);
  // Read back while it still has focus (some fields hide their value once you leave them).
  const got = digits(await exp.inputValue().catch(() => want));
  if (got === digits(want)) return;
  await typeInto(exp, digits(want));
}

/** A payment provider's own frame (where card fields usually live). */
export const isPaymentHost = (host: string) => PAYMENT_FRAME_RE.test(host);

async function firstVisible(frame: import("playwright-core").Frame, sels: string[]) {
  for (const sel of sels) {
    const loc = frame.locator(sel);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 3); i++) {
      const el = loc.nth(i);
      if (await el.isVisible().catch(() => false)) return el;
    }
  }
  return null;
}

async function mask(el: import("playwright-core").Locator) {
  await el.evaluate((e: any) => {
    e.setAttribute("data-hq-secret", "1");
    e.style.setProperty("-webkit-text-security", "disc");
  }).catch(() => {});
}

async function typeInto(el: import("playwright-core").Locator, value: string) {
  await el.click({ timeout: 5000 }).catch(() => {});
  await el.fill("", { timeout: 5000 }).catch(() => {});
  // Typing key by key works with the formatting/masking inputs payment providers use.
  await el.pressSequentially(value, { delay: 35, timeout: 15000 });
}

async function chooseOption(el: import("playwright-core").Locator, candidates: string[]) {
  for (const v of candidates) {
    if (await el.selectOption(v, { timeout: 3000 }).then(() => true).catch(() => false)) return true;
    if (await el.selectOption({ label: v }, { timeout: 3000 }).then(() => true).catch(() => false)) return true;
  }
  return false;
}

/**
 * Put one part of the card into the field the model points at, for a form whose fields fillCard
 * didn't recognize. The value comes from the vault and is masked like the rest.
 */
export async function fillCardField(page: Page, n: number, part: "number" | "expiry" | "security code", card: CardFill): Promise<void> {
  const el = await at(page, n);
  const tag = await el.evaluate((e: any) => e.tagName.toLowerCase(), undefined, { timeout: 3000 }).catch(() => "");
  if (tag !== "input") throw new Error(`[${n}] isn't a text field`);
  await mask(el);
  await (part === "expiry" ? typeExpiry(el, card.expMonth.padStart(2, "0"), card.expYear) : typeInto(el, part === "number" ? card.number : card.cvc)).catch(() => {
    throw new Error(`couldn't type the ${part} into [${n}]`);
  });
}

/** Fill whatever card fields the checkout shows. Returns which fields were filled (never the values). */
export async function fillCard(page: Page, card: CardFill): Promise<string[]> {
  const filled: string[] = [];
  const mm = card.expMonth.padStart(2, "0");
  const yy = card.expYear.slice(-2);
  // Fields recognized by how the form names them come first, in every frame: one found only by its
  // label never takes the number ahead of a real card field elsewhere on the page.
  const scans = [];
  for (const frame of page.frames()) scans.push({ frame, named: { num: await firstVisible(frame, CARD_FIELDS.number), exp: await firstVisible(frame, CARD_FIELDS.exp), cvc: await firstVisible(frame, CARD_FIELDS.cvc) } });
  scans.sort((a, b) => Number(!!b.named.num) - Number(!!a.named.num));
  for (const { frame, named } of scans) {
    const month = named.exp ? null : await firstVisible(frame, CARD_FIELDS.expMonth);
    const year = named.exp ? null : await firstVisible(frame, CARD_FIELDS.expYear);
    // A label alone counts only where the form is plainly a card form: with it, the same frame has
    // both a card number and an expiry. (A "gift card number" or a "verification code" box has
    // no expiry beside it, and must never be handed the card.)
    const labeled = { num: named.num ? null : await byLabel(frame, "number"), exp: named.exp || month ? null : await byLabel(frame, "exp"), cvc: named.cvc ? null : await byLabel(frame, "cvc") };
    const cardForm = !!(named.num || labeled.num) && !!(named.exp || month || labeled.exp);
    const num = named.num || (cardForm ? labeled.num : null);
    const exp = named.exp || (cardForm ? labeled.exp : null);
    const cvc = named.cvc || (cardForm ? labeled.cvc : null);
    const name = await firstVisible(frame, CARD_FIELDS.name);
    if (!num && !exp && !cvc && !month) continue;
    if (num && !filled.includes("number")) {
      await mask(num);
      await typeInto(num, card.number).catch(() => { throw new Error("couldn't type into the card number field"); });
      filled.push("number");
    }
    if (exp && !filled.includes("expiry")) {
      await mask(exp);
      await typeExpiry(exp, mm, card.expYear).catch(() => { throw new Error("couldn't type into the expiry field"); });
      filled.push("expiry");
    }
    if (month && !filled.includes("expiry")) {
      const tag = await month.evaluate((e: any) => e.tagName.toLowerCase()).catch(() => "input");
      if (tag === "select") await chooseOption(month, [mm, String(Number(mm)), new Date(2000, Number(mm) - 1, 1).toLocaleString("en-US", { month: "long" }), `${mm} - ${new Date(2000, Number(mm) - 1, 1).toLocaleString("en-US", { month: "long" })}`]);
      else await typeInto(month, mm);
      if (year) {
        const ytag = await year.evaluate((e: any) => e.tagName.toLowerCase()).catch(() => "input");
        if (ytag === "select") await chooseOption(year, [card.expYear, yy]);
        else {
          const max = Number((await year.getAttribute("maxlength").catch(() => "")) || 0);
          await typeInto(year, max === 2 ? yy : card.expYear);
        }
      }
      filled.push("expiry");
    }
    if (cvc && !filled.includes("security code")) {
      await mask(cvc);
      await typeInto(cvc, card.cvc).catch(() => { throw new Error("couldn't type into the security code field"); });
      filled.push("security code");
    }
    if (name && card.name && !filled.includes("name")) {
      const cur = await name.inputValue().catch(() => "");
      if (!cur) {
        await typeInto(name, card.name);
        filled.push("name");
      }
    }
    // Billing ZIP only inside the card's own frame/form, and only if empty (never a shipping ZIP).
    if (num && card.zip && !filled.includes("billing ZIP")) {
      const inProviderFrame = frame !== page.mainFrame() && PAYMENT_FRAME_RE.test(frame.url());
      const zip = (await firstVisible(frame, CARD_FIELDS.zip)) || (inProviderFrame ? await firstVisible(frame, GENERIC_ZIP) : null);
      if (zip && !(await zip.inputValue().catch(() => ""))) {
        await typeInto(zip, card.zip);
        filled.push("billing ZIP");
      }
    }
  }
  await settle(page);
  return filled;
}

export async function screenshot(page: Page): Promise<string> {
  const buf = await page.screenshot({ type: "jpeg", quality: 45, fullPage: false });
  return buf.toString("base64");
}
