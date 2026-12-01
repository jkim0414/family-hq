import { waitUntil } from "@vercel/functions";
import { verifyAlexa, handleAlexa } from "./_lib/alexa.js";

// POST /api/alexa — the Kimi Alexa skill's endpoint (see api/_lib/alexa.ts). Its own function, not
// a route in router.ts: Amazon signs the exact request bytes, and the router's handlers only get
// the body already parsed. A Web-standard handler gets the raw text.

export async function POST(request: Request): Promise<Response> {
  const raw = await request.text();
  const v = await verifyAlexa({ certUrl: request.headers.get("signaturecertchainurl"), signature: request.headers.get("signature-256") }, raw);
  if (!v.ok) {
    console.warn("alexa: rejected request:", v.why);
    return new Response("bad request", { status: 400 });
  }
  const out = await handleAlexa(v.body, { defer: waitUntil });
  return Response.json(out);
}
