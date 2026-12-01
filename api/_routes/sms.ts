import type { VercelRequest, VercelResponse } from "@vercel/node";
import { waitUntil } from "@vercel/functions";
import { validTwilioSignature, twilioAuth, readMedia, MEDIA_OK, SMS_WELCOME, SMS_HELP, OPT_OUT_WORDS, type FetchedMedia } from "../_lib/twilio.js";
import { ensureGroups, closeGroupAfterStop, postedToGroup } from "../_lib/groupsms.js";
import { userForPhone, sendSms, smsBody, smsConfigured, getSmsOptIn, setSmsOptIn, CONTACT_CARD_URL } from "../_lib/notify.js";
import { converse } from "../_lib/agent.js";
import { coalesce } from "../_lib/coalesce.js";
import { privateThreadId, isParent } from "../_lib/privacy.js";
import { pendingFor, pickPending, decideAction } from "../_lib/actions.js";
import { parseReactionText } from "../_lib/reactions.js";
import { handleReaction } from "../_lib/tapbacks.js";
import { claimAlexaCode } from "../_lib/alexa.js";

// POST /api/sms — Twilio inbound-message webhook for one-on-one texts. Each parent's texts
// land on their private "Just me" thread and the reply is texted back. (The family group
// text arrives through Twilio Conversations instead — see smsgroup.ts.)
// Twilio expects a response within ~15s, so we acknowledge immediately and let
// the agent run in the background (waitUntil); the cron resumes it if needed.

async function fetchTwilioMedia(body: Record<string, string>): Promise<FetchedMedia[]> {
  const n = Math.min(Number(body.NumMedia || 0), 4);
  const out: FetchedMedia[] = [];
  for (let i = 0; i < n; i++) {
    const url = body[`MediaUrl${i}`];
    const type = (body[`MediaContentType${i}`] || "").toLowerCase();
    if (!url || !MEDIA_OK.test(type)) continue;
    // Twilio's credentials go only to Twilio.
    let host = "";
    try { host = new URL(url).protocol === "https:" ? new URL(url).hostname : ""; } catch { /* invalid */ }
    if (!/(^|\.)twilio\.com$/.test(host)) continue;
    const m = await readMedia(await fetch(url, { headers: { authorization: twilioAuth() } }).catch(() => null), type);
    if (m) out.push(m);
  }
  return out;
}

const xml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const twiml = (res: VercelResponse, body = "") => {
  res.setHeader("content-type", "text/xml");
  res.status(200).send(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`);
};

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") return res.status(405).send("POST only");
  if (!smsConfigured()) return res.status(503).send("SMS not configured");
  if (!validTwilioSignature(req)) return res.status(403).send("bad signature");

  const body = (req.body || {}) as Record<string, string>;
  const from = body.From || "";
  const text = (body.Body || "").trim();
  const who = userForPhone(from);
  if (!who || (!text && !Number(body.NumMedia || 0))) return twiml(res); // unknown sender or empty → silently ignore

  // Opt-in / opt-out keywords. Twilio blocks and confirms STOP itself; the registered welcome
  // (START) and help (HELP) replies are sent from here, word for word as registered — Twilio's
  // own START reply only goes to numbers re-subscribing after a STOP. (If Advanced Opt-Out in the
  // Twilio console also has an opt-in or help message set, clear it there to avoid a duplicate.)
  const word = text.toUpperCase().replace(/[^A-Z]/g, "");

  // A family group text also arrives here; the group handler (smsgroup.ts) answers it there.
  if (!["START", "UNSTOP", "Y"].includes(word) && (await postedToGroup(from, text, who, String(body.MessageSid || body.SmsSid || "")))) return twiml(res);
  if (OPT_OUT_WORDS.includes(word)) {
    await setSmsOptIn(who, "stopped");
    waitUntil(closeGroupAfterStop(who));
    return twiml(res);
  }
  if (word === "START" || word === "UNSTOP") {
    await setSmsOptIn(who, "pending");
    return twiml(res, `<Message>${xml(SMS_WELCOME)}</Message>`);
  }
  // YES is one of Twilio's reserved opt-in keywords: Twilio answers a bare "yes" with the
  // welcome message itself. It never completes enrollment (only "Y" does — see below) and
  // it isn't an approval shortcut, so we add nothing; an enrolled parent's "yes" still
  // reaches Kimi as an ordinary reply.
  const state = await getSmsOptIn(who);
  if (word === "YES" && state !== "enrolled") return twiml(res);
  if (word === "HELP" || word === "INFO") return twiml(res, `<Message>${xml(SMS_HELP)}</Message>`);

  // Double opt-in: after START's welcome, "Y" completes enrollment.
  if (state === "pending") {
    if (word === "Y") {
      await setSmsOptIn(who, "enrolled");
      // Right after the confirmation: Kimi's contact card, so her photo shows next to her texts.
      waitUntil(
        (async () => {
          await new Promise((r) => setTimeout(r, 3000));
          await sendSms(from, "Here's my contact card. Tap it and save me so my photo shows up next to my texts! ✨", CONTACT_CARD_URL).catch((e) => console.error("contact card failed", e));
          // Start the group texts for every shared chat whose members have now all opted in.
          await new Promise((r) => setTimeout(r, 3000));
          await ensureGroups().catch((e) => console.error("group text setup failed", e));
        })()
      );
      return twiml(
        res,
        "<Message>Family HQ: You're enrolled. Kimi will text you about your household. Msg frequency varies. Msg &amp; data rates may apply. Reply HELP for help, STOP to opt out.</Message>"
      );
    }
    return twiml(res); // not confirmed yet — send nothing else
  }
  if (state !== "enrolled") return twiml(res); // never opted in, or opted out

  // A tapback on one of Kimi's texts arrives as `Liked “…”`: put it on that message. Quiet,
  // unless it's a 👍 on her latest offer — then she takes it as a yes.
  const tap = parseReactionText(text);
  if (tap) {
    waitUntil(
      (async () => {
        try {
          const { reply, matched } = await handleReaction(privateThreadId(who), who, "sms", tap);
          if (reply) await sendSms(from, reply);
          // It read like a tapback but quotes nothing Kimi or they said ('Loved "the aquarium", can
          // we go again Saturday?'): it's a message, and she answers it.
          if (!matched) {
            const r = await converse(privateThreadId(who), who, "sms", text, Date.now() + 200_000);
            if (r.reply) await sendSms(from, r.reply);
          }
        } catch (e) {
          console.error("sms reaction failed", e);
        }
      })()
    );
    return twiml(res);
  }

  // A photo or PDF goes to Kimi with the words (she files it, or uses it for what was asked).
  if (Number(body.NumMedia || 0) > 0) {
    waitUntil(
      (async () => {
        try {
          const media = await fetchTwilioMedia(body);
          if (!media.length) {
            await sendSms(from, "I couldn't open that attachment. Send a photo (JPEG or PNG) or a PDF, or add it in Family HQ.");
            return;
          }
          const { reply } = await converse(privateThreadId(who), who, "sms", text, Date.now() + 200_000, { attachments: media });
          if (reply) await sendSms(from, reply);
        } catch (e) {
          console.error("sms media failed", e);
          await sendSms(from, String(e).includes("busy") ? "One sec — I'm mid-task. Send it again in a minute." : "Something went wrong with that attachment. Try again, or add it in Family HQ.").catch(() => {});
        }
      })()
    );
    return twiml(res);
  }

  // "Alexa 4821": linking the voice Alexa just heard to this parent (api/_lib/alexa.ts).
  const linked = await claimAlexaCode(who, text);
  if (linked) return twiml(res, `<Message>${xml(smsBody(linked))}</Message>`);

  // Approval shortcut: "APPROVE" / "DECLINE" acts on the most recent pending
  // proposal without waking the agent. Fast enough to answer inline. ("Cancel" is
  // not a shortcut: carriers treat CANCEL as an opt-out keyword, and "yes" isn't
  // either: Twilio reserves YES as an opt-in keyword.)
  // Only the whole message counts ("Ok thanks" or "Send me the schedule" never approves anything),
  // and with several waiting it names one by its code.
  const cmd = text.trim().toLowerCase().replace(/[.!]+$/, "");
  // (Not "send": it's an ordinary reply to "want me to send it?", which Kimi should hear, not a
  // shortcut that approves whatever happens to be waiting.)
  const said = cmd.match(/^(approve|decline)(?:\s+#?(\d{4}))?$/);
  if (isParent(who) && said) {
    const { action: pending, ask } = pickPending(await pendingFor(who), said[2]);
    if (!pending) return twiml(res, `<Message>${smsBody(ask!).replace(/&/g, "&amp;").replace(/</g, "&lt;")}</Message>`);
    const approve = said[1] !== "decline";
    const a = await decideAction(pending.id, approve ? "approve" : "decline", who);
    const msg = a.status === "executed" ? `✅ ${a.title} — ${a.result}` : a.status === "declined" ? `Declined: ${a.title}` : `⚠️ ${a.title} failed: ${a.error}`;
    return twiml(res, `<Message>${smsBody(msg).replace(/&/g, "&amp;").replace(/</g, "&lt;")}</Message>`);
  }

  waitUntil(
    (async () => {
      try {
        // One-on-one texts are this parent's private "Just me" thread (a group text would be the family chat).
        // Several texts in a row (a long message split by the phone): answer them once, together.
        const whole = await coalesce(`sms:${who}`, text);
        if (whole === null) return;
        const { reply } = await converse(privateThreadId(who), who, "sms", whole, Date.now() + 200_000);
        if (reply) await sendSms(from, reply);
      } catch (e) {
        console.error("sms converse failed", e);
        if (String(e).includes("busy")) await sendSms(from, "One sec — I'm mid-task. Text me again in a minute.").catch(() => {});
      }
    })()
  );
  twiml(res);
}
