// Vercel Build Output API function entry.
//
// The Build Output Node launcher invokes the default export as a classic Node
// `(req, res)` handler — NOT a web handler. TanStack Start emits a portable web
// fetch handler (dist/server/server.js), so we adapt: Node IncomingMessage → web
// Request, run the fetch handler, stream the web Response back onto ServerResponse.
// Node 22 has global Request/Response/Headers/ReadableStream.
//
// Bundled (with its deps + the SSR handler's dynamic ./assets chunks) into
// .vercel/output/functions/render.func/index.mjs by build-vercel.sh.
import type { IncomingMessage, ServerResponse } from "node:http";

import handler from "./dist/server/server.js";

// API route handlers that serve.ts mounts directly (TanStack Start excludes
// "-" prefixed files from its route tree). On Vercel there is no serve.ts: this
// single function receives every path on the domain, so the Stripe webhook is
// mounted here (below) to make real checkout purchases auto-grant entitlements
// in production. Everything else still falls through to the SSR handler.
import { POST as stripePOST } from "./src/routes/api/-stripe-webhook";
// BillSnap daily reminders — the cron endpoint (bearer-gated by CRON_SECRET).
import {
  GET as billsnapReminderGET,
  POST as billsnapReminderPOST,
} from "./src/routes/api/-billsnap-reminder-run";
// BillSnap email ingestion — machine endpoint (secret-gated). Mounted here the
// same way as the Stripe webhook: config.json routes every path to this one
// function, so the ingest path must be intercepted inside this entry to reach
// the handler (see the mount below).
import {
  POST as billsnapIngestPOST,
  GET as billsnapIngestGET,
} from "./src/routes/api/-billsnap-email-ingest";
// BillSnap inbound email transport — provider webhook reception. Mounted
// alongside the ingest route because config.json routes every path to this one
// function (see the mount below).
import {
  POST as billsnapInboundPOST,
  GET as billsnapInboundGET,
} from "./src/routes/api/-billsnap-email-inbound";
// BookSnap / shared UploadThing uploads — same route serve.ts mounts directly.
// Without this mount the live (Vercel) runtime 404s every /api/uploadthing call,
// so hosted PDF uploads can never receive their presigned POST. Mounted here
// the same way as the Stripe webhook: config.json routes every path to this one
// function, so the upload path must be intercepted inside this entry to reach
// the handler (see the mount below).
import {
  GET as uploadthingGET,
  POST as uploadthingPOST,
} from "./src/routes/api/-uploadthing";

const fetchHandler = handler as {
  fetch: (request: Request) => Response | Promise<Response>;
};

const toWebRequest = (req: IncomingMessage): Request => {
  const host = req.headers.host ?? "localhost";
  const proto =
    (req.headers["x-forwarded-proto"] as string | undefined) ?? "https";
  const url = `${proto}://${host}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else if (value != null) headers.set(key, value);
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(url, {
    method,
    headers,
    ...(hasBody
      ? { body: req as unknown as ReadableStream, duplex: "half" }
      : {}),
  } as RequestInit);
};

/** Writes a web Response (status/headers/streamed body) to a Node response. */
async function streamResponse(
  res: ServerResponse,
  webRes: Response,
): Promise<void> {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => res.setHeader(key, value));
  if (webRes.body) {
    const reader = webRes.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  }
  res.end();
}

export default async function vercelHandler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  try {
    const webRequest = toWebRequest(req);

    // Match API mounts on the URL *pathname*, not the raw full URL. The client
    // (src/cloudSync.ts) calls uploadthing with a query string
    // (`?actionType=upload&slug=pdfUploader`), so a raw `url.endsWith("/api/uploadthing")`
    // check never matched and the request fell through to the SPA router (HTTP 404).
    // Stripe/BillSnap are matched the same way for consistency with serve.ts.
    const requestUrl = new URL(webRequest.url);
    const pathname = requestUrl.pathname;

    // Consolidate public page signals on the apex host. Keep API endpoints on
    // either host so provider webhooks/uploads are never dependent on a host
    // redirect. GET/HEAD page requests on www receive a permanent redirect.
    const host = requestUrl.hostname.toLowerCase();
    const isPublicPageMethod = req.method === "GET" || req.method === "HEAD";
    if (
      host === "www.docsnapapp.com" &&
      isPublicPageMethod &&
      !pathname.startsWith("/api/")
    ) {
      requestUrl.hostname = "docsnapapp.com";
      res.statusCode = 308;
      res.setHeader("location", requestUrl.toString());
      res.setHeader("cache-control", "public, max-age=3600");
      res.end();
      return;
    }

    // Mount the Stripe webhook and BillSnap email ingestion here: config.json
    // routes EVERY path on the domain to this one function (single render.func,
    // no per-path rewrite), so these API paths must be intercepted inside this
    // entry for callers to reach them. Every other path falls through to SSR.
    const isStripeWebhook =
      req.method === "POST" && pathname === "/api/stripe-webhook";
    const isBillSnapIngest =
      pathname === "/api/billsnap-email-ingest" &&
      (req.method === "POST" || req.method === "GET");
    const isBillSnapInbound =
      pathname === "/api/billsnap-email-inbound" &&
      (req.method === "POST" || req.method === "GET");
    const isBillSnapReminder =
      pathname === "/api/billsnap-reminder-run" &&
      (req.method === "POST" || req.method === "GET");

    if (isStripeWebhook) {
      await streamResponse(res, await stripePOST(webRequest));
      return;
    }
    if (isBillSnapIngest) {
      const ingestRes =
        req.method === "GET"
          ? await billsnapIngestGET()
          : await billsnapIngestPOST(webRequest);
      await streamResponse(res, ingestRes);
      return;
    }
    if (isBillSnapReminder) {
      const reminderRes =
        req.method === "POST"
          ? await billsnapReminderPOST(webRequest)
          : await billsnapReminderGET(webRequest);
      await streamResponse(res, reminderRes);
      return;
    }
    if (isBillSnapInbound) {
      const inboundRes =
        req.method === "GET"
          ? await billsnapInboundGET()
          : await billsnapInboundPOST(webRequest);
      await streamResponse(res, inboundRes);
      return;
    }
    // UploadThing — BookSnap PDF (and Garage/Meeting asset) uploads. Same route
    // serve.ts mounts locally; without this mount the live runtime 404s every
    // /api/uploadthing call and hosted uploads can never get a presigned POST.
    if (pathname === "/api/uploadthing") {
      const uploadRes =
        req.method === "GET"
          ? await uploadthingGET(webRequest)
          : await uploadthingPOST(webRequest);
      await streamResponse(res, uploadRes);
      return;
    }

    const webRes = await fetchHandler.fetch(webRequest);
    await streamResponse(res, webRes);
  } catch (error) {
    // Log the detail server-side (captured by the host's function logs); never
    // return a stack trace to the public visitor of the site.
    console.error("[team-site] SSR request failed", error);
    res.statusCode = 500;
    res.setHeader("content-type", "text/plain");
    res.end("Internal Server Error");
  }
}
