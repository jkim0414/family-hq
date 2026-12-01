import { X509Certificate, verify as verifySig, randomInt } from "node:crypto";
import { rootCertificates } from "node:tls";
import { redis } from "./db.js";
import { converse, mirrorAppTurn } from "./agent.js";
import { notify, getSmsOptIn } from "./notify.js";
import { isParent, privateThreadId, memberName, type Parent } from "./privacy.js";

// ─────────────────────────────────────────────────────────────────────────────
// Talking to Kimi through Alexa: a private (development-mode) custom skill posts each request to
// /api/alexa. Only Alex and Sam, recognized by Alexa's voice ID, get through: a parent links their
// voice once by texting Kimi the code Alexa reads out. What they say goes to their "Just me" thread,
// like a text. Alexa waits about 8 seconds, so a reply that's ready in time is spoken; otherwise
// Alexa says she's on it and the reply goes by text.
// ─────────────────────────────────────────────────────────────────────────────

const PEOPLE = "alexa_people"; // hash: Alexa personId → parent
const LINK = (code: string) => `alexa_link:${code}`; // a code Alexa read out → that personId (10 minutes)
const SPOKEN_WITHIN_MS = 5500;

// ── Is it really Amazon, for our skill? ─────────────────────────────────────

/** Amazon's rules for the certificate URL: https, s3.amazonaws.com, port 443, under /echo.api/. */
export function validCertUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return u.protocol === "https:" && u.hostname.toLowerCase() === "s3.amazonaws.com" && (u.port === "" || u.port === "443") && u.pathname.startsWith("/echo.api/");
}

const certCache = new Map<string, X509Certificate[]>();
const pemBlocks = (pem: string) => pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
let trusted: X509Certificate[] | null = null;
const trustedRoots = () => (trusted ||= rootCertificates.map((p) => new X509Certificate(p)));

const current = (c: X509Certificate, now: Date) => new Date(c.validFrom) <= now && now <= new Date(c.validTo);

/** The chain is in date, names echo-api.amazon.com, and leads to a root this machine trusts. */
export function validChain(chain: X509Certificate[], now = new Date(), roots: X509Certificate[] = trustedRoots()): boolean {
  if (!chain.length || !chain.every((c) => current(c, now))) return false;
  if (!(chain[0].subjectAltName || "").split(/,\s*/).includes("DNS:echo-api.amazon.com")) return false;
  for (let i = 0; i + 1 < chain.length; i++) if (!chain[i].checkIssued(chain[i + 1]) || !chain[i].verify(chain[i + 1].publicKey)) return false;
  const top = chain[chain.length - 1];
  return roots.some((r) => current(r, now) && (r.fingerprint256 === top.fingerprint256 || (top.checkIssued(r) && top.verify(r.publicKey))));
}

/**
 * Amazon signs the exact bytes of each request: check the signature against the certificate chain
 * it points to, and that the request is fresh (150 seconds), for our skill.
 */
export async function verifyAlexa(headers: { certUrl: string | null; signature: string | null }, rawBody: string, opts: { now?: Date; roots?: X509Certificate[]; fetchPem?: (url: string) => Promise<string> } = {}): Promise<{ ok: true; body: AlexaRequest } | { ok: false; why: string }> {
  const now = opts.now || new Date();
  if (!headers.certUrl || !headers.signature) return { ok: false, why: "unsigned" };
  if (!validCertUrl(headers.certUrl)) return { ok: false, why: "certificate url" };
  let chain = certCache.get(headers.certUrl);
  if (!chain) {
    const pem = await (opts.fetchPem || ((u: string) => fetch(u).then((r) => (r.ok ? r.text() : ""))))(headers.certUrl).catch(() => "");
    chain = pemBlocks(pem).map((b) => new X509Certificate(b));
    if (chain.length) certCache.set(headers.certUrl, chain);
  }
  if (!validChain(chain, now, opts.roots)) return { ok: false, why: "certificate" };
  let good = false;
  try {
    good = verifySig("sha256", Buffer.from(rawBody, "utf8"), chain[0].publicKey, Buffer.from(headers.signature, "base64"));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, why: "signature" };
  let body: AlexaRequest;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { ok: false, why: "body" };
  }
  const at = Date.parse(body.request?.timestamp || "");
  if (!(Math.abs(now.getTime() - at) <= 150_000)) return { ok: false, why: "stale" };
  const app = body.context?.System?.application?.applicationId || body.session?.application?.applicationId;
  if (!process.env.ALEXA_SKILL_ID || app !== process.env.ALEXA_SKILL_ID) return { ok: false, why: "skill" };
  return { ok: true, body };
}

// ── The conversation ────────────────────────────────────────────────────────

export interface AlexaRequest {
  session?: { application?: { applicationId?: string } };
  context?: { System?: { application?: { applicationId?: string }; person?: { personId?: string } } };
  request?: { type?: string; timestamp?: string; intent?: { name?: string; slots?: Record<string, { value?: string }> } };
}

const say = (text: string, end = true, reprompt?: string) => ({
  version: "1.0",
  response: {
    outputSpeech: { type: "PlainText", text },
    ...(reprompt ? { reprompt: { outputSpeech: { type: "PlainText", text: reprompt } } } : {}),
    shouldEndSession: end,
  },
});
const sayCode = (code: string) => ({
  version: "1.0",
  response: {
    outputSpeech: { type: "SSML", ssml: `<speak>I don't know your voice yet. To link it, text me the word Alexa and the code <say-as interpret-as="digits">${code}</say-as>. Again, that's <say-as interpret-as="digits">${code}</say-as>.</speak>` },
    shouldEndSession: true,
  },
});

/** What a written reply sounds like read aloud: no markdown, emoji, or links. */
export function speakable(reply: string): string {
  return reply
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\*\*|__|[*_`#>]/g, "")
    .replace(/\p{Extended_Pictographic}|️|‍/gu, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/\s*\n+\s*/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export async function parentFor(personId: string | undefined): Promise<Parent | null> {
  if (!personId) return null;
  const who = await redis.hget<string>(PEOPLE, personId);
  return isParent(who) ? who : null;
}

/**
 * Answer one Alexa request. `defer` keeps work going after Alexa has its answer (Vercel's
 * waitUntil): a reply that isn't ready in time is texted when it is.
 */
export async function handleAlexa(body: AlexaRequest, opts: { defer: (p: Promise<unknown>) => void; spokenWithinMs?: number }) {
  const type = body.request?.type;
  if (type === "SessionEndedRequest") return { version: "1.0", response: {} };
  const intent = body.request?.intent?.name || "";
  if (["AMAZON.StopIntent", "AMAZON.CancelIntent", "AMAZON.NavigateHomeIntent"].includes(intent)) return say("Okay!");

  const personId = body.context?.System?.person?.personId;
  if (!personId) return say("I only talk with Alex and Sam, and I can't tell who's speaking. Set up Voice ID in the Alexa app, then try me again.");
  const who = await parentFor(personId);
  if (!who) {
    const code = String(randomInt(1000, 10000));
    await redis.set(LINK(code), personId, { ex: 600 });
    return sayCode(code);
  }

  if (type === "LaunchRequest") return say(`Hi ${memberName(who)}! What do you need?`, false, "What can I do for you?");
  if (intent === "AMAZON.HelpIntent") return say("It's me, Kimi, same as by text. Ask what's on the calendar, add an event or a to-do, ask what the school sent, or anything else you'd text me. Quick answers I'll say out loud; longer ones I'll text you. What do you need?", false, "What can I do for you?");
  const said = (body.request?.intent?.slots?.request?.value || "").trim();
  if (!said) return say("Sorry, I didn't catch that. What was it?", false, "What can I do for you?");

  const thread = privateThreadId(who);
  const turn = converse(thread, who, "sms", said, Date.now() + 200_000, { via: "alexa" }).then((r) => r.reply);
  const late = Symbol("late");
  const first = await Promise.race([turn, new Promise<typeof late>((r) => setTimeout(() => r(late), opts.spokenWithinMs ?? SPOKEN_WITHIN_MS))]).catch((e) => e as Error);
  if (first instanceof Error) {
    console.error("alexa converse failed", first);
    return say(String(first).includes("busy") ? "One sec, I'm in the middle of something. Try me again in a minute." : "Sorry, something went wrong. Try texting me instead.");
  }
  // Either way the exchange goes to their phone too, like a conversation in the app: the text
  // thread stays complete, and a follow-up (by text, or another "Alexa, ask…") has its context.
  const toText = async (reply: string) => {
    if (!reply) return;
    if ((await getSmsOptIn(who)) === "enrolled") await mirrorAppTurn(thread, who, said, reply, "to Alexa");
    else await notify(who, reply, "sms", { thread }); // not on texts: a push or email, so a late reply isn't lost
  };
  if (first !== late) {
    opts.defer(toText(first).catch((e) => console.error("alexa: text copy failed", e)));
    return say(speakable(first) || "Got it!");
  }
  opts.defer(
    turn
      .then(toText)
      .catch(async (e) => {
        console.error("alexa converse failed", e);
        await notify(who, `Sorry, I couldn't finish what you asked Alexa ("${said}"). Text it to me?`, "sms", { thread }).catch(() => {});
      })
  );
  return say("On it! I'll text you.");
}

/**
 * A parent's text "Alexa 4821" links the voice Alexa just heard to them. Returns the reply to text
 * back, or null when the text isn't a link code.
 */
export async function claimAlexaCode(who: string, text: string): Promise<string | null> {
  const m = text.trim().replace(/[.!]+$/, "").match(/^alexa[\s:#-]*(\d{4})$/i);
  if (!m || !isParent(who)) return null;
  const personId = await redis.getdel<string>(LINK(m[1]));
  if (!personId) return "That code didn't match, or it's more than 10 minutes old. Say \"Alexa, ask Family HQ\" again for a new one.";
  await redis.hset(PEOPLE, { [personId]: who });
  return `Linked! Alexa knows your voice now, ${memberName(who)}. Try "Alexa, ask Family HQ what's on tomorrow."`;
}
