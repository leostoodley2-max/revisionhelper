// On Fly.io, keep everything that touches the accounts database on one
// machine.
//
// Fly starts two machines for an app by default, and each machine has its
// own SQLite database (accounts.js). Without this, someone signs in on one
// machine, and their next request (often the browser's /wisp/ tunnel) lands
// on the other, which has never heard of their session: the engine can't
// connect, sign-ins vanish, and balances split in two.
//
// Every machine reads the app's started machines from Fly's internal DNS and
// agrees on the same "home" machine (the lowest ID). The others answer
// requests that need the database with a `fly-replay` header, which tells
// Fly's proxy to send the request (WebSocket upgrades included) to the home
// machine instead. If the home machine can't be reached, Fly falls back to
// the machine that was asked, so the site keeps working.
//
// Off everywhere else (Render, local): FLY_MACHINE_ID / FLY_APP_NAME unset.
"use strict";

const dns = require("node:dns").promises;

const self = process.env.FLY_MACHINE_ID;
const app = process.env.FLY_APP_NAME;
const enabled = !!(self && app) && process.env.FLY_SINGLE_HOME !== "off";
let home = null; // machine ID to replay to, or null to serve here
let refreshed = false;

async function refresh() {
  try {
    const records = await dns.resolveTxt("vms." + app + ".internal");
    // One TXT string like "3d8d9e0a1b2c3d lhr,148e2a3b4c5d6e lhr".
    const ids = records.flat().join(",").split(",")
      .map((entry) => entry.trim().split(/\s+/)[0]).filter(Boolean).sort();
    const next = ids[0] && ids[0] !== self ? ids[0] : null;
    if (next !== home || !refreshed) console.log("[fly] " + (next ? "sending account requests to machine " + next : "this machine (" + self + ") handles accounts"));
    home = next;
    refreshed = true;
  } catch (error) {
    // DNS hiccup: keep the last answer.
  }
}

if (enabled) {
  void refresh();
  setInterval(refresh, 15_000).unref();
}

// Paths that read or write accounts (everything else is static files and is
// served by whichever machine gets the request).
const STATEFUL = /^\/(api|app|admin|diagnostics)(\/|\.html$|$)/;

// The header value, or null when this machine should answer itself.
function replayTarget(req) {
  if (!home) return null;
  if (req.headers["fly-replay-src"]) return null; // already replayed once
  return "instance=" + home + ";fallback=prefer_self";
}

// Express middleware for ordinary requests.
function middleware(req, res, next) {
  const target = STATEFUL.test(req.path) && replayTarget(req);
  if (!target) return next();
  res.set({ "fly-replay": target, "Cache-Control": "no-store" }).status(409).end();
}

// For WebSocket upgrades: returns true if the request was handed off. The
// upgrade must not be accepted here, just answered with the replay header.
function replayUpgrade(req, socket) {
  const target = replayTarget(req);
  if (!target) return false;
  socket.end("HTTP/1.1 409 Conflict\r\nfly-replay: " + target + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  return true;
}

module.exports = { middleware, replayUpgrade, info: () => (enabled ? { machine: self, home: home || self } : null) };
