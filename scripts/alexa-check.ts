#!/usr/bin/env tsx
// The Alexa skill (api/_lib/alexa.ts), end to end without Amazon: only correctly signed, fresh
// requests for our skill get in (checked with a stand-in certificate chain made here); an unknown
// voice gets a code, and the parent's "Alexa 1234" text links it; a linked parent's question
// reaches Kimi on their own thread and comes back spoken, or by text when it runs long.
// Uses the model for two Kimi turns (~$0.50). Overlay only; nothing is sent.
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate, createPrivateKey, sign } from "node:crypto";
for (const line of readFileSync(".env.local", "utf8").split("\n")) { const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m) process.env[m[1]] = m[2].trim(); }
const db = await import("../api/_lib/db");
const al = await import("../api/_lib/alexa");
if (!db.isOverlay) { console.error("refusing to run against live data (LIVE_DATA=1)"); process.exit(1); }

let pass = 0, fail = 0;
const check = (label: string, ok: boolean, detail = "") => { ok ? pass++ : fail++; console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`); };

// ── Signatures ──
check("Amazon's certificate URL is accepted", al.validCertUrl("https://s3.amazonaws.com/echo.api/echo-api-cert.pem") && al.validCertUrl("https://s3.amazonaws.com:443/echo.api/../echo.api/echo-api-cert.pem") && al.validCertUrl("HTTPS://s3.AmazonAWS.com/echo.api/x.pem"));
check("other certificate URLs are refused", ![
  "http://s3.amazonaws.com/echo.api/echo-api-cert.pem",
  "https://notamazon.com/echo.api/echo-api-cert.pem",
  "https://s3.amazonaws.com/EcHo.aPi/echo-api-cert.pem",
  "https://s3.amazonaws.com/invalid.path/echo-api-cert.pem",
  "https://s3.amazonaws.com:563/echo.api/echo-api-cert.pem",
  "https://s3.amazonaws.com/echo.api/../invalid.path/x.pem",
].some(al.validCertUrl));

const dir = mkdtempSync(join(tmpdir(), "alexa-check-"));
const ssl = (...a: string[]) => execFileSync("openssl", a, { cwd: dir, stdio: "pipe" });
const ca = (name: string) => { ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.pem`, "-days", "2", "-subj", `/CN=${name}`, "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"); };
ca("root"); ca("otherroot");
ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=echo-api.amazon.com");
writeFileSync(join(dir, "ext.cnf"), "subjectAltName=DNS:echo-api.amazon.com\n");
ssl("x509", "-req", "-in", "leaf.csr", "-CA", "root.pem", "-CAkey", "root.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "1", "-extfile", "ext.cnf");
const pem = readFileSync(join(dir, "leaf.pem"), "utf8") + readFileSync(join(dir, "root.pem"), "utf8");
const roots = [new X509Certificate(readFileSync(join(dir, "root.pem")))];
const leafKey = createPrivateKey(readFileSync(join(dir, "leaf.key")));
process.env.ALEXA_SKILL_ID = "amzn1.ask.skill.check";
let n = 0;
const certUrl = () => `https://s3.amazonaws.com/echo.api/check-${n++}.pem`; // a fresh URL each time (the chain is cached per URL)
const envelope = (extra: any = {}) => JSON.stringify({ version: "1.0", context: { System: { application: { applicationId: "amzn1.ask.skill.check" } } }, request: { type: "LaunchRequest", timestamp: new Date().toISOString() }, ...extra });
const signed = (body: string) => sign("sha256", Buffer.from(body), leafKey).toString("base64");
const v = (body: string, sig: string, o: any = {}) => al.verifyAlexa({ certUrl: certUrl(), signature: sig }, body, { roots, fetchPem: async () => o.pem ?? pem, ...o });

const good = envelope();
check("a signed, fresh request for our skill gets in", (await v(good, signed(good))).ok);
check("a changed body is refused", !(await v(good.replace("LaunchRequest", "IntentRequest"), signed(good))).ok);
check("no signature is refused", !(await al.verifyAlexa({ certUrl: certUrl(), signature: null }, good, { roots, fetchPem: async () => pem })).ok);
const old = envelope({ request: { type: "LaunchRequest", timestamp: new Date(Date.now() - 200_000).toISOString() } });
check("an old request is refused", !(await v(old, signed(old))).ok);
const other = envelope({ context: { System: { application: { applicationId: "amzn1.ask.skill.someone-else" } } } });
check("another skill's request is refused", !(await v(other, signed(other))).ok);
check("a chain we don't trust is refused", !(await v(good, signed(good), { roots: [new X509Certificate(readFileSync(join(dir, "otherroot.pem")))] })).ok);
check("an expired certificate is refused", !(await v(good, signed(good), { now: new Date(Date.now() + 3 * 86400_000) })).ok);
check("a certificate for another name is refused", !(await v(good, signed(good), { pem: readFileSync(join(dir, "root.pem"), "utf8") })).ok);

// ── Who's talking ──
const deferred: Promise<unknown>[] = [];
const defer = (p: Promise<unknown>) => void deferred.push(p);
const req = (personId: string | undefined, request: any) => ({ context: { System: { ...(personId ? { person: { personId } } : {}) } }, request });
const ask = (text: string) => ({ type: "IntentRequest", intent: { name: "KimiIntent", slots: { request: { value: text } } } });
const speech = (r: any) => r.response?.outputSpeech?.text || r.response?.outputSpeech?.ssml || "";

const nobody = await al.handleAlexa(req(undefined, ask("what's on tomorrow")), { defer });
check("a voice Alexa doesn't recognize is turned away", /only talk with Alex and Sam/.test(speech(nobody)), speech(nobody));
const pid = `amzn1.ask.person.check${Date.now().toString(36)}`;
const unknown = await al.handleAlexa(req(pid, ask("what's on tomorrow")), { defer });
const code = speech(unknown).match(/digits">(\d{4})</)?.[1];
check("a new voice gets a link code and nothing else", !!code && !deferred.length, speech(unknown));
check("a text that isn't a code is left alone", (await al.claimAlexaCode("alex", "Alexa what's on tomorrow")) === null);
check("a wrong code doesn't link", /didn't match/.test((await al.claimAlexaCode("alex", `Alexa ${code === "1111" ? "2222" : "1111"}`)) || ""));
check("Grandma can't link a voice", (await al.claimAlexaCode("grandma", `Alexa ${code}`)) === null && (await al.parentFor(pid)) === null);
check("the parent's \"Alexa 1234\" text links it", /Linked/.test((await al.claimAlexaCode("alex", `alexa ${code}.`)) || "") && (await al.parentFor(pid)) === "alex");
check("a code works once", /didn't match/.test((await al.claimAlexaCode("sam", `Alexa ${code}`)) || "") && (await al.parentFor(pid)) === "alex");
const hi = await al.handleAlexa(req(pid, { type: "LaunchRequest" }), { defer });
check("a linked parent is greeted by name and Alexa listens", /Hi Alex/.test(speech(hi)) && hi.response.shouldEndSession === false);

// ── Talking to Kimi ──
const t0 = Date.now();
const spoken = await al.handleAlexa(req(pid, ask("what's on the calendar tomorrow")), { defer, spokenWithinMs: 120_000 });
const secs = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`\nKimi (spoken, took ${secs}s): ${speech(spoken)}\n`);
check("Kimi answers out loud, in plain speech", !!speech(spoken) && !/https?:|[*#•]|\p{Extended_Pictographic}/u.test(speech(spoken)), speech(spoken).slice(0, 200));
check("…and the exchange is texted to them too", deferred.length === 1);
const thread: any = await db.getTask("task-private-alex");
const last = [...(thread?.log || [])].reverse().find((e: any) => e.kind === "user");
check("it's on Alex's own thread, tagged as spoken", last?.via === "alexa" && /calendar tomorrow/.test(last?.text || ""));
const slow = await al.handleAlexa(req(pid, ask("thanks, and what's on Saturday")), { defer, spokenWithinMs: 1 });
check("a slow reply: Alexa says it'll come by text", /I'll text you/.test(speech(slow)) && deferred.length === 2, speech(slow));
await Promise.all(deferred);
const after: any = await db.getTask("task-private-alex");
console.log(`Kimi (texted): ${after?.lastReply}\n`);
check("…and the reply is there to text", !!after?.lastReply && after.lastReply !== thread?.lastReply);
console.log(`(A spoken answer took ${secs}s; Alexa allows about 8, and the skill waits 5.5.)`);

await db.dropTestData();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
