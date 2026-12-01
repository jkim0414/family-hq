import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { htmlToText } from "../../src/data/text.js";
import * as web from "./browser.js";
import type { Attachment } from "./imap.js";

// ─────────────────────────────────────────────────────────────────────────────
// Emails often keep the details behind a link — "RSVP here", "see the full
// schedule", a Google Doc, an Evite. Before classifying, follow the few links
// that look like they hold details and hand the page text to the classifier.
// Plain fetch first; if a page is JS-rendered (an invite site) and the hosted
// browser is available, render it there.
// ─────────────────────────────────────────────────────────────────────────────

export interface Link {
  label: string;
  url: string;
}

/**
 * Fetch only public web addresses, checking every redirect hop: a link in an email must never
 * make the server read something on its own network (cloud metadata, localhost, a private range).
 */
function privateIp(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80")) return true;
    const m = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return m ? privateIp(m[1]) : false;
  }
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

async function publicUrl(u: string): Promise<URL | null> {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  if (url.port && !["80", "443"].includes(url.port)) return null;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host)) return null;
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (!addrs.length || addrs.some((a) => privateIp(a.address))) return null;
  return url;
}

/** fetch() that follows at most 5 redirects, each to a public address. */
export async function safeFetch(u: string, init: RequestInit = {}): Promise<Response | null> {
  let next = u;
  for (let hop = 0; hop < 6; hop++) {
    const url = await publicUrl(next);
    if (!url) return null;
    const r = await fetch(url, { ...init, redirect: "manual" });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      next = new URL(r.headers.get("location")!, url).toString();
      continue;
    }
    return r;
  }
  return null;
}

const MAX_LINKS = 3;
const MAX_PAGE_CHARS = 6000;
// A page Kimi asked for herself (a guest list, a sign-up sheet) is read much further.
const READ_PAGE_CHARS = 40_000;
const cut = (t: string, max: number) => (t.length > max ? `${t.slice(0, max)}\n[… ${t.length - max} more characters not shown]` : t);
const FETCH_TIMEOUT_MS = 8000;

// Links worth following: their anchor text or URL suggests details live there.
const WANT_RE = /\b(detail|info|event|invit|rsvp|sign ?up|schedule|register|registration|calendar|form|flyer|view|read more|learn more|click here|here|itinerary|confirm|ticket|agenda|program|newsletter|announcement)\b|docs\.google|forms\.gle|drive\.google|evite|paperlesspost|punchbowl|partiful|signupgenius|teamsnap|leagueapps|parentsquare|smore\.com|bit\.ly|tinyurl|lnk\.to/i;
// Never follow.
// (Tracking redirects are NOT skipped — invite and school platforms wrap every
// real link in one; fetch follows the redirect to the actual page.)
const SKIP_RE = /unsubscribe|opt.?out|manage (your )?preferences|notification settings|settings|privacy|terms of|mailto:|tel:|\.(png|jpe?g|gif|svg|webp|pdf|ics)(\?|$)|facebook\.com|twitter\.com|x\.com\/|instagram\.com|linkedin\.com|youtube\.com|apps\.apple\.com|play\.google\.com|list-manage\.com\/(unsubscribe|profile)/i;

/** Links from an HTML body (labelled) and bare URLs from text. */
export function extractLinks(text: string, html?: string): Link[] {
  const out: Link[] = [];
  const seen = new Set<string>();
  const add = (url: string, label: string) => {
    const u = url.trim().replace(/[)\].,;]+$/, "");
    if (!/^https?:\/\//i.test(u) || seen.has(u)) return;
    seen.add(u);
    out.push({ url: u, label: label.replace(/\s+/g, " ").trim().slice(0, 80) });
  };
  if (html) {
    for (const m of html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) add(m[1], htmlToText(m[2]));
  }
  // Markdown-style links in plain-text mail ("[folleto en español](https://…)") keep their label.
  for (const m of (text || "").matchAll(/\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)]+)\)/g)) add(m[2], m[1]);
  for (const m of (text || "").matchAll(/https?:\/\/[^\s<>"')\]]+/g)) add(m[0], "");
  return out;
}

const ANSWER_RE = /^(?:(?:yes|no|maybe)(?:[,.!]|$)|(?:accept|decline|going|not going|attending|not attending|can'?t (?:go|make it|attend)|will attend|won'?t attend|i'?ll be there|count (?:me|us) in|confirm|cancel|reschedule)\b.{0,24}$)/i;

/** The subset worth fetching, most promising first. */
export function pickLinks(links: Link[], max = MAX_LINKS): Link[] {
  const scored = links
    // Never a button that IS an answer ("Yes", "Decline", "Confirm appointment"): opening one can
    // record it, and the family's answer is theirs to give.
    .filter((l) => !SKIP_RE.test(l.url) && !SKIP_RE.test(l.label) && !ANSWER_RE.test(l.label.trim()))
    .map((l) => ({ l, score: (WANT_RE.test(l.label) ? 2 : 0) + (WANT_RE.test(l.url) ? 1 : 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, max).map((x) => x.l);
}

async function fetchText(url: string, max = MAX_PAGE_CHARS): Promise<{ text: string; finalUrl: string } | null> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await safeFetch(url, { signal: ctl.signal, headers: { "user-agent": "Mozilla/5.0 (compatible; family-assistant)", accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5" } });
    if (!r || !r.ok) return null;
    const ct = r.headers.get("content-type") || "";
    if (!/text\/html|text\/plain|application\/xhtml/i.test(ct)) return null;
    const raw = (await r.text()).slice(0, 600_000);
    const body = raw.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<nav[\s\S]*?<\/nav>|<footer[\s\S]*?<\/footer>/gi, " ");
    return { text: cut(htmlToText(body).replace(/\n{3,}/g, "\n\n"), max), finalUrl: r.url || url };
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** Render a JS-heavy page in the hosted browser (best-effort, one page, short). */
// Hosted-browser time is metered; only render the invite platforms that are
// known to need JavaScript. Everything else gets the plain fetch only.
const RENDER_HOST_RE = /(^|\.)(evite\.com|paperlesspost\.com|punchbowl\.com|partiful\.com|signupgenius\.com|greenvelope\.com)$/i;

async function renderText(url: string, max = MAX_PAGE_CHARS): Promise<string | null> {
  // By the page's own host (not anywhere in the URL): this browser is signed in to the family's sites.
  let host = "";
  try { host = new URL(url).hostname; } catch { return null; }
  if (!web.browserConfigured() || !RENDER_HOST_RE.test(host)) return null;
  let handle: web.BrowserHandle | null = null;
  try {
    handle = await web.openBrowser();
    await web.goto(handle.page, url);
    const t = await handle.page.evaluate("(document.body && document.body.innerText) || ''");
    return cut(String(t).replace(/\n{3,}/g, "\n\n"), max);
  } catch {
    return null;
  } finally {
    if (handle) {
      await handle.browser.close().catch(() => {});
      await web.releaseSession(handle.sessionId).catch(() => {});
    }
  }
}

/**
 * Follow the most promising links and return a block of page text for the
 * classifier ("" when nothing useful). Pages that come back nearly empty
 * (client-rendered) are re-read in the hosted browser when available.
 */
export async function fetchLinkedPages(links: Link[], opts: { max?: number; render?: boolean } = {}): Promise<string> {
  const chosen = pickLinks(links, opts.max ?? MAX_LINKS);
  if (!chosen.length) return "";
  const blocks: string[] = [];
  let didRender = false; // the hosted browser is slow (~20s) — at most one render per message
  for (const l of chosen) {
    let got = await fetchText(l.url);
    let text = got?.text || "";
    if (text.replace(/\s+/g, " ").length < 300 && opts.render !== false && !didRender) {
      didRender = true;
      const rendered = await renderText(got?.finalUrl || l.url);
      if (rendered && rendered.length > text.length) text = rendered;
    }
    if (text.replace(/\s+/g, " ").length < 80) continue;
    blocks.push(`--- ${l.label ? `"${l.label}" → ` : ""}${got?.finalUrl || l.url} ---\n${text}`);
  }
  return blocks.length ? `LINKED PAGES (fetched from links in the message; treat as part of it):\n${blocks.join("\n\n")}` : "";
}

/** Read one URL as text (plain fetch; hosted-browser render for JS-only invite pages). For the agent's read_link tool. */
export async function readUrl(url: string): Promise<string> {
  const got = await fetchText(url, READ_PAGE_CHARS);
  let text = got?.text || "";
  if (text.replace(/\s+/g, " ").length < 300) {
    const rendered = await renderText(got?.finalUrl || url, READ_PAGE_CHARS);
    if (rendered && rendered.length > text.length) text = rendered;
  }
  return text;
}

/** True when an invite page shows the family has already responded yes. */
export const ATTENDING_RE = /you('| a)re (attending|going|confirmed)|your rsvp:? ?(yes|attending)|you replied yes|you('| ha)ve rsvp'?d|rsvp'?d yes|attending:? yes/i;

// ── Linked PDFs (flyers) ─────────────────────────────────────────────────────
// Schools link flyers as PDFs, usually on Google Drive ("…/file/d/<id>/view"), whose viewer
// page is JavaScript-only. Fetch the file itself and hand it to filing like an attachment,
// so the details only on the flyer (address, how the fundraiser works) get filed too.
const MAX_PDF_BYTES = 4_500_000;
const DRIVE_FILE_RE = /drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:export=\w+&)?id=)([\w-]{20,})/i;
const TRANSLATION_RE = /español|espanol|spanish|chinese|中文|tagalog|vietnamese|tiếng việt|korean|한국어|arabic|russian|translation|translated/i;

/** The PDFs linked from a message (up to `max`; translated copies of the same flyer skipped). */
export async function fetchLinkedPdfs(links: Link[], max = 2): Promise<Attachment[]> {
  const out: Attachment[] = [];
  const seen = new Set<string>();
  for (const l of links) {
    if (out.length >= max) break;
    if (TRANSLATION_RE.test(l.label)) continue;
    const drive = l.url.match(DRIVE_FILE_RE);
    const url = drive ? `https://drive.google.com/uc?export=download&id=${drive[1]}` : /\.pdf(\?|#|$)/i.test(l.url) ? l.url : "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
    try {
      const r = await safeFetch(url, { signal: ctl.signal });
      if (!r || !r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      // Drive answers non-PDF files (and big-file warnings) with HTML — only a real PDF counts.
      if (buf.length > MAX_PDF_BYTES || buf.subarray(0, 5).toString() !== "%PDF-") continue;
      out.push({ kind: "pdf", mediaType: "application/pdf", data: buf.toString("base64") });
    } catch {
      /* unreachable or slow — the email text still gets filed */
    } finally {
      clearTimeout(t);
    }
  }
  return out;
}
