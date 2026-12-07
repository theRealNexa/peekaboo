const http = require("http");
const { WebSocketServer } = require("ws");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const admin = require("firebase-admin");

const PORT = process.env.PORT || 3000;
const ADMIN_CODENAME = process.env.ADMIN_CODENAME;
if (!ADMIN_CODENAME) {
  console.error("Missing ADMIN_CODENAME env var. Set it before starting the server.");
  process.exit(1);
}

// Constant-time codename check
function isValidCodename(input) {
  if (typeof input !== "string") return false;
  const a = crypto.createHash("sha256").update(input).digest();
  const b = crypto.createHash("sha256").update(ADMIN_CODENAME).digest();
  return crypto.timingSafeEqual(a, b);
}

// ── Firebase init ─────────────────────────────────────────────
// Production: FIREBASE_KEY holds the service account JSON.
// Local dev: FIREBASE_KEY_PATH points to a key file kept outside git.
function loadServiceAccount() {
  if (process.env.FIREBASE_KEY) {
    try { return JSON.parse(process.env.FIREBASE_KEY); }
    catch { console.error("FIREBASE_KEY is not valid JSON."); process.exit(1); }
  }
  const keyPath = process.env.FIREBASE_KEY_PATH || path.join(__dirname, "firebase-key.json");
  try { return JSON.parse(fs.readFileSync(keyPath, "utf8")); }
  catch {
    console.error("No Firebase credentials. Set FIREBASE_KEY (JSON) or FIREBASE_KEY_PATH.");
    process.exit(1);
  }
}
admin.initializeApp({ credential: admin.credential.cert(loadServiceAccount()) });
const db = admin.firestore();
const snapshotsCol = db.collection("snapshots");

// ── Helpers ───────────────────────────────────────────────────
function getDomain(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); }
  catch { return "unknown"; }
}

async function addSnapshot(text, url) {
  const domain = getDomain(url);
  const snap = {
    url,
    domain,
    text,
    preview: text.slice(0, 150),
    timestamp: Date.now()
  };
  const ref = await snapshotsCol.add(snap);
  return { id: ref.id, ...snap };
}

const HISTORY_LIMIT = 300;

async function getHistory() {
  // Only fetch the light fields, never the full text, and cap the count
  const qs = await snapshotsCol
    .orderBy("timestamp", "desc")
    .limit(HISTORY_LIMIT)
    .select("url", "domain", "timestamp", "preview")
    .get();
  const grouped = {};
  qs.forEach(doc => {
    const d = doc.data();
    const domain = d.domain || getDomain(d.url);
    if (!grouped[domain]) grouped[domain] = [];
    grouped[domain].push({
      id: doc.id,
      url: d.url,
      timestamp: d.timestamp,
      preview: d.preview || ""
    });
  });
  return grouped;
}

async function getSnapshot(id) {
  const doc = await snapshotsCol.doc(id).get();
  if (!doc.exists) return null;
  return { id: doc.id, ...doc.data() };
}

async function deleteSnapshot(id) {
  await snapshotsCol.doc(id).delete();
}

async function deleteDomain(domain) {
  const qs = await snapshotsCol.where("domain", "==", domain).get();
  const batch = db.batch();
  qs.forEach(doc => batch.delete(doc.ref));
  await batch.commit();
}

async function bulkDelete(ids) {
  const batch = db.batch();
  ids.forEach(id => batch.delete(snapshotsCol.doc(id)));
  await batch.commit();
}

// ── Text processing ───────────────────────────────────────────
function processText(raw) {
  const lines = raw.split("\n").map(l => l.trim()).filter(l => l.length > 1);
  const isQuiz = lines.some(l => /^(q\d+[\.\)]|question\s+\d+|\d+[\.\)])/i.test(l));
  const isNumberedList = lines.filter(l => /^\d+[\.\)]\s+/.test(l)).length > 3;
  const navPatterns = /^(home|menu|search|login|sign in|sign up|about|contact|privacy|terms|cookie|subscribe|follow|share|like|tweet|next|previous|back|skip|close|ok|cancel|yes|no|submit|send|more|load more|see more|show more|read more|view all|all rights reserved|copyright|©)$/i;
  const wordCounts = {};
  lines.forEach(l => { wordCounts[l] = (wordCounts[l] || 0) + 1; });
  const filtered = lines.filter(l => {
    if (l.split(" ").length <= 2 && navPatterns.test(l.trim())) return false;
    if (wordCounts[l] > 3 && l.split(" ").length < 5) return false;
    return true;
  });
  if (isQuiz) return formatQuiz(filtered);
  if (isNumberedList) return formatNumberedList(filtered);
  return formatArticle(filtered);
}

function formatQuiz(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^(q\d+[\.\)]|question\s+\d+|\d+[\.\)])/i.test(l)) {
      out.push("\n" + l); i++;
      while (i < lines.length && /^[a-dA-D][\.\)]\s+/.test(lines[i])) {
        out.push("  " + lines[i]); i++;
      }
    } else { out.push(l); i++; }
  }
  return out.join("\n").trim();
}

function formatNumberedList(lines) {
  return lines.map(l => /^\d+[\.\)]\s+/.test(l) ? "\n" + l : "   " + l).join("\n").trim();
}

function formatArticle(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const wc = l.split(" ").length;
    const nextIsLonger = lines[i+1] && lines[i+1].split(" ").length > wc;
    if (wc <= 8 && !l.endsWith(".") && !l.endsWith(",") && nextIsLonger) {
      out.push("\n── " + l + " ──");
    } else { out.push(l); }
  }
  return out.join("\n").trim();
}

// ── HTTP server ───────────────────────────────────────────────
const viewers = new Set();
const senders = new Set();
let lastSnap = null;

// Firestore write control: save only after a URL's text has been stable for
// SAVE_DEBOUNCE_MS, and never save the same text twice for the same URL.
const SAVE_DEBOUNCE_MS = 5000;
const pendingSaves = new Map();   // url -> { timer, text }
const lastSavedText = new Map();  // url -> text

function scheduleSave(text, url) {
  const existing = pendingSaves.get(url);
  if (existing) clearTimeout(existing.timer);
  const timer = setTimeout(async () => {
    pendingSaves.delete(url);
    if (lastSavedText.get(url) === text) return;
    try {
      const snap = await addSnapshot(text, url);
      lastSavedText.set(url, text);
      console.log(`Saved snapshot ${snap.id} (${text.length} chars) from ${url}`);
    } catch (e) { console.error("Save error:", e.message); }
  }, SAVE_DEBOUNCE_MS);
  pendingSaves.set(url, { timer, text });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost`);
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,x-codename");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  const isAdmin = isValidCodename(req.headers["x-codename"]);

  try {
    // GET /history
    if (req.method === "GET" && u.pathname === "/history") {
      const h = await getHistory();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(h)); return;
    }

    // GET /snapshot/:id
    if (req.method === "GET" && u.pathname.startsWith("/snapshot/")) {
      const id = u.pathname.split("/")[2];
      const snap = await getSnapshot(id);
      if (!snap) { res.writeHead(404); res.end("Not found"); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(snap)); return;
    }

    // DELETE /snapshot/:id
    if (req.method === "DELETE" && u.pathname.startsWith("/snapshot/")) {
      const id = u.pathname.split("/")[2];
      if (id === "__test__") {
        // codename verification probe
        if (!isAdmin) { res.writeHead(403); res.end("Forbidden"); return; }
        res.writeHead(404); res.end("Not found"); return;
      }
      if (!isAdmin) { res.writeHead(403); res.end("Forbidden"); return; }
      await deleteSnapshot(id);
      res.writeHead(200); res.end("Deleted"); return;
    }

    // DELETE /domain/:domain
    if (req.method === "DELETE" && u.pathname.startsWith("/domain/")) {
      if (!isAdmin) { res.writeHead(403); res.end("Forbidden"); return; }
      const domain = decodeURIComponent(u.pathname.split("/")[2]);
      await deleteDomain(domain);
      res.writeHead(200); res.end("Deleted"); return;
    }

    // DELETE /snapshots (bulk)
    if (req.method === "DELETE" && u.pathname === "/snapshots") {
      if (!isAdmin) { res.writeHead(403); res.end("Forbidden"); return; }
      let body = "";
      req.on("data", d => body += d);
      req.on("end", async () => {
        try {
          const { ids } = JSON.parse(body);
          await bulkDelete(ids);
          res.writeHead(200); res.end("Deleted");
        } catch { res.writeHead(400); res.end("Bad request"); }
      });
      return;
    }

    // Serve viewer static files
    const viewerDir = path.resolve(__dirname, "../viewer");
    let reqPath;
    try { reqPath = decodeURIComponent(u.pathname); } catch { res.writeHead(400); res.end("Bad request"); return; }
    const filePath = path.resolve(viewerDir, "." + (reqPath === "/" ? "/index.html" : reqPath));
    if (filePath !== viewerDir && !filePath.startsWith(viewerDir + path.sep)) {
      res.writeHead(403); res.end("Forbidden"); return;
    }
    const ext = path.extname(filePath);
    const mime = { ".html": "text/html", ".css": "text/css", ".js": "application/javascript" };
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); res.end("Not found"); return; }
      res.writeHead(200, { "Content-Type": mime[ext] || "text/plain" });
      res.end(data);
    });

  } catch (e) {
    console.error("Server error:", e);
    res.writeHead(500); res.end("Server error");
  }
});

// ── WebSocket ─────────────────────────────────────────────────
const wss = new WebSocketServer({ server });

function broadcastViewerCount() {
  const msg = JSON.stringify({ type: "viewer_count", count: viewers.size });
  viewers.forEach(v => { if (v.readyState === 1) v.send(msg); });
}

wss.on("connection", (ws, req) => {
  const u = new URL(req.url, "http://localhost");
  const role = u.searchParams.get("role");

  if (role === "viewer") {
    viewers.add(ws);
    broadcastViewerCount();
    console.log(`Viewer connected. Total: ${viewers.size}`);
    if (lastSnap) ws.send(JSON.stringify({ type: "text", ...lastSnap }));
    ws.on("close", () => {
      viewers.delete(ws);
      broadcastViewerCount();
      console.log(`Viewer disconnected. Total: ${viewers.size}`);
    });

  } else if (role === "sender") {
    senders.add(ws);
    console.log(`Sender connected. Total: ${senders.size}`);
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === "text" && typeof msg.text === "string" && typeof msg.url === "string") {
          const processed = processText(msg.text);
          const timestamp = Date.now();
          lastSnap = { text: processed, url: msg.url, timestamp };
          const payload = JSON.stringify({ type: "text", ...lastSnap });
          let sent = 0;
          viewers.forEach(v => { if (v.readyState === 1) { v.send(payload); sent++; } });
          scheduleSave(processed, msg.url);
          console.log(`Broadcast to ${sent} viewer(s), ${processed.length} chars from ${msg.url}`);
        }
      } catch (e) { console.error("Message error:", e.message); }
    });
    ws.on("close", () => {
      senders.delete(ws);
      console.log(`Sender disconnected. Remaining: ${senders.size}`);
      // Only report offline when the last sender is gone
      if (senders.size === 0) {
        viewers.forEach(v => { if (v.readyState === 1) v.send(JSON.stringify({ type: "offline" })); });
      }
    });
  } else {
    ws.close();
  }
});

server.listen(PORT, () => {
  console.log(`\n✅ TextCast server running at http://localhost:${PORT}\n`);
});