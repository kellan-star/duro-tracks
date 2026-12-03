#!/usr/bin/env node
/**
 * Weekly Avoma -> Google Drive transcript sync, routed by sales team.
 *
 * Standalone: needs only Node 20+ (built-in fetch) and `googleapis`. No app,
 * no SQLite, no Railway. Intended to run from GitHub Actions on a schedule.
 *
 * For each meeting in the scanned window it downloads the transcript (or notes
 * as a fallback) and uploads it to:
 *
 *     <GDRIVE_FOLDER_ID> / <Team> / <account-domain> / <meeting-uuid>.txt
 *
 * The team is decided by which configured rep attended the call (see
 * teams.json). Meetings with no known rep go under "_unassigned". Files already
 * present are skipped, so re-runs (and overlapping windows) are cheap.
 *
 * Env:
 *   AVOMA_API_KEY                 (required) Avoma REST key
 *   GOOGLE_SERVICE_ACCOUNT_JSON   (required) service-account key JSON (raw or base64)
 *   GDRIVE_FOLDER_ID              (required) the "Avoma Sales Transcripts" folder id
 *   LOOKBACK_DAYS                 (optional) window to scan, default 14. Set large
 *                                 (e.g. 400) for a one-time historical backfill.
 *   INTERNAL_DOMAINS             (optional) comma list of our own domains to ignore
 *                                 when guessing the account, default durolabs.co,altium.com
 *   ONLY_CONFIGURED_TEAMS         (optional) 1/true to skip meetings that match no
 *                                 team in teams.json (no "_unassigned" folder) —
 *                                 i.e. pull only the configured team(s)' calls.
 */
import { google } from "googleapis";
import { readFileSync } from "fs";

const AVOMA_API_KEY = need("AVOMA_API_KEY");
const GDRIVE_FOLDER_ID = need("GDRIVE_FOLDER_ID");
const SA_RAW = need("GOOGLE_SERVICE_ACCOUNT_JSON");
const LOOKBACK_DAYS = parseInt(process.env.LOOKBACK_DAYS || "14", 10);
// When set, skip meetings that don't match any team in teams.json (no
// "_unassigned" folder) — use it to pull only the configured team(s)' calls.
const ONLY_CONFIGURED_TEAMS = /^(1|true|yes)$/i.test(process.env.ONLY_CONFIGURED_TEAMS || "");
const INTERNAL_DOMAINS = (process.env.INTERNAL_DOMAINS || "durolabs.co,altium.com")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const PERSONAL_DOMAINS = new Set([
  "gmail.com", "outlook.com", "hotmail.com", "yahoo.com", "icloud.com",
  "me.com", "aol.com", "proton.me", "protonmail.com", "live.com",
]);

const AVOMA_BASE = "https://api.avoma.com";
const SLICE_DAYS = 30; // chunk long windows so Avoma never sees a huge date range

// team name -> Set of rep emails (lowercased)
const TEAMS = loadTeams();
// rep email -> team name
const REP_TO_TEAM = new Map();
for (const [team, emails] of Object.entries(TEAMS)) {
  for (const e of emails) REP_TO_TEAM.set(e.toLowerCase(), team);
}

function need(name) {
  const v = process.env[name];
  if (!v) { console.error(`Missing required env: ${name}`); process.exit(1); }
  return v;
}

function loadTeams() {
  const path = new URL("./teams.json", import.meta.url);
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const out = {};
  for (const [team, emails] of Object.entries(raw)) {
    out[team] = (Array.isArray(emails) ? emails : []).map((e) => String(e).toLowerCase());
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Avoma REST (bearer auth, pagination, retry on 429/5xx) ------------------
async function avoma(path, params) {
  const url = new URL(path, AVOMA_BASE);
  if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  for (let attempt = 0; attempt < 6; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${AVOMA_API_KEY}` } });
    } catch {
      await sleep(Math.min(2000 * 2 ** attempt, 15000));
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      const ra = parseInt(res.headers.get("retry-after") || "0", 10);
      await sleep(ra > 0 ? ra * 1000 : Math.min(2000 * 2 ** attempt, 15000));
      continue;
    }
    if (res.status === 404) return { __notFound: true };
    if (!res.ok) throw new Error(`Avoma ${res.status} ${path}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }
  throw new Error(`Avoma: retries exhausted for ${path}`);
}

async function fetchMeetingsSlice(fromISO, toISO) {
  const all = [];
  let page = 1;
  for (;;) {
    const res = await avoma("/v1/meetings/", {
      from_date: fromISO, to_date: toISO, page_size: "100", page: String(page),
    });
    for (const m of res.results || []) all.push(m);
    if (!res.next) break;
    page++;
  }
  return all;
}

async function fetchMeetings(fromDate, toDate) {
  const all = [];
  let cursor = new Date(fromDate);
  while (cursor < toDate) {
    const sliceEnd = new Date(Math.min(cursor.getTime() + SLICE_DAYS * 864e5, toDate.getTime()));
    const part = await fetchMeetingsSlice(cursor.toISOString(), sliceEnd.toISOString());
    all.push(...part);
    cursor = sliceEnd;
  }
  return all;
}

async function fetchTranscript(uuid) {
  const res = await avoma("/v1/transcriptions/", { meeting_uuid: uuid });
  if (res.__notFound) return null;
  let text = "";
  if (Array.isArray(res.results)) text = res.results.map((t) => (typeof t.data === "string" ? t.data : "")).filter(Boolean).join("\n");
  else if (typeof res.data === "string") text = res.data;
  return text.trim() ? text : null;
}

async function fetchNotes(uuid, fromISO, toISO) {
  const res = await avoma("/v1/notes/", {
    meeting_uuid: uuid, output_format: "markdown", from_date: fromISO, to_date: toISO, page_size: "20",
  });
  if (res.__notFound || !Array.isArray(res.results) || res.results.length === 0) return null;
  const text = res.results.map((n) => (typeof n.data === "string" ? n.data : JSON.stringify(n.data))).filter(Boolean).join("\n\n");
  return text.trim() ? text : null;
}

function meetingEmails(meeting) {
  const emails = [];
  if (meeting.organizer_email) emails.push(String(meeting.organizer_email).toLowerCase());
  for (const a of meeting.attendees || []) if (a.email) emails.push(String(a.email).toLowerCase());
  return emails;
}

// Which team owns this call = the team whose reps attended most. "_unassigned"
// when no configured rep is present.
function assignTeam(meeting) {
  const tally = new Map();
  for (const e of meetingEmails(meeting)) {
    const team = REP_TO_TEAM.get(e);
    if (team) tally.set(team, (tally.get(team) || 0) + 1);
  }
  let best = "_unassigned", bestN = 0;
  for (const [team, n] of tally) if (n > bestN) { best = team; bestN = n; }
  return best;
}

function accountDomain(meeting) {
  const counts = new Map();
  for (const e of meetingEmails(meeting)) {
    const dom = e.split("@")[1];
    if (!dom || INTERNAL_DOMAINS.includes(dom) || PERSONAL_DOMAINS.has(dom)) continue;
    counts.set(dom, (counts.get(dom) || 0) + 1);
  }
  let best = null, bestN = 0;
  for (const [dom, n] of counts) if (n > bestN) { best = dom; bestN = n; }
  return best;
}

// --- Google Drive ------------------------------------------------------------
function driveClient() {
  let creds;
  try { creds = JSON.parse(SA_RAW); }
  catch { creds = JSON.parse(Buffer.from(SA_RAW, "base64").toString("utf8")); }
  const auth = new google.auth.GoogleAuth({
    credentials: creds,
    scopes: ["https://www.googleapis.com/auth/drive"],
  });
  return google.drive({ version: "v3", auth });
}

const ALL = { supportsAllDrives: true, includeItemsFromAllDrives: true };
const folderCache = new Map();   // "parentId/name" -> folder id
const folderFiles = new Map();   // folderId -> Set(existing file names)

// Retry Drive calls on Google's transient limits. A big backfill easily trips
// the per-user write rate limit (403 userRateLimitExceeded / rateLimitExceeded)
// and the sharing-quota 429s; both clear on backoff.
async function withRetry(fn, label) {
  for (let attempt = 0; attempt < 7; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const status = e?.status || e?.code;
      const reason = e?.errors?.[0]?.reason || "";
      const retryable =
        status === 429 || status === 500 || status === 502 || status === 503 ||
        (status === 403 && /rateLimitExceeded|userRateLimitExceeded/i.test(reason));
      if (!retryable || attempt === 6) throw e;
      const wait = Math.min(1000 * 2 ** attempt, 32000) + Math.floor(Math.random() * 500);
      console.log(`[avoma-drive] ${label}: ${reason || status} — backing off ${wait}ms (attempt ${attempt + 1})`);
      await sleep(wait);
    }
  }
}

// Find a subfolder by name WITHOUT creating it. Returns id or null.
async function lookupFolder(drive, parentId, name) {
  const key = `${parentId}/${name}`;
  if (folderCache.has(key)) return folderCache.get(key);
  const q = `'${parentId}' in parents and name = ${JSON.stringify(name)} and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const list = await withRetry(() => drive.files.list({ q, fields: "files(id)", ...ALL }), "lookup folder");
  const id = list.data.files?.[0]?.id || null;
  if (id) folderCache.set(key, id);
  return id;
}

async function ensureSubfolder(drive, parentId, name) {
  const existing = await lookupFolder(drive, parentId, name);
  if (existing) return existing;
  const created = await withRetry(() => drive.files.create({
    requestBody: { name, mimeType: "application/vnd.google-apps.folder", parents: [parentId] },
    fields: "id", ...ALL,
  }), "create folder");
  const id = created.data.id;
  folderCache.set(`${parentId}/${name}`, id);
  return id;
}

// Load (once) the set of file names already in a folder, so we don't do a list
// call per file — fewer API calls = far less chance of hitting the rate limit.
async function existingNames(drive, folderId) {
  if (folderFiles.has(folderId)) return folderFiles.get(folderId);
  const names = new Set();
  let pageToken;
  do {
    const res = await withRetry(() => drive.files.list({
      q: `'${folderId}' in parents and trashed = false`,
      fields: "nextPageToken, files(name)", pageSize: 1000, pageToken, ...ALL,
    }), "list files");
    for (const f of res.data.files || []) names.add(f.name);
    pageToken = res.data.nextPageToken;
  } while (pageToken);
  folderFiles.set(folderId, names);
  return names;
}

async function uploadText(drive, parentId, name, content) {
  await withRetry(() => drive.files.create({
    requestBody: { name, parents: [parentId] },
    media: { mimeType: "text/plain", body: content },
    fields: "id", ...ALL,
  }), "upload");
  folderFiles.get(parentId)?.add(name);
}

// --- Main --------------------------------------------------------------------
async function main() {
  const now = new Date();
  const from = new Date(now.getTime() - LOOKBACK_DAYS * 864e5);
  const fromISO = from.toISOString();
  const toISO = now.toISOString();

  console.log(`[avoma-drive] window ${fromISO} .. ${toISO} (last ${LOOKBACK_DAYS} days)`);
  console.log(`[avoma-drive] teams: ${Object.keys(TEAMS).map((t) => `${t}(${TEAMS[t].length})`).join(", ")}`);
  const drive = driveClient();

  const meetings = await fetchMeetings(from, now);
  console.log(`[avoma-drive] ${meetings.length} meetings in window`);

  const byTeam = {};
  let uploaded = 0, skipped = 0, noContent = 0, offTeam = 0, fetchErrors = 0;

  for (const m of meetings) {
    const uuid = m.uuid;
    if (!uuid) continue;

    const team = assignTeam(m);
    if (ONLY_CONFIGURED_TEAMS && team === "_unassigned") { offTeam++; continue; }
    const domain = accountDomain(m) || "_ungrouped";

    // Resume-friendly pre-check: if this meeting is already stored, skip WITHOUT
    // hitting Avoma. Look up (don't create) the target folder and its file set.
    const preTeamId = await lookupFolder(drive, GDRIVE_FOLDER_ID, team);
    const preSubId = preTeamId ? await lookupFolder(drive, preTeamId, domain) : null;
    if (preSubId) {
      const have = await existingNames(drive, preSubId);
      if (have.has(`${uuid}.txt`) || have.has(`${uuid}.notes.txt`)) { skipped++; continue; }
    }

    // Not already stored — now fetch content. Only create folders if we get some,
    // so meetings with no transcript don't leave empty account folders behind.
    // A transient Avoma failure on one meeting must NOT abort the whole sync —
    // log it, count it, and move on.
    let content, suffix = "";
    try {
      content = await fetchTranscript(uuid);
      if (!content) { content = await fetchNotes(uuid, fromISO, toISO); suffix = ".notes"; }
    } catch (e) {
      fetchErrors++;
      console.log(`[avoma-drive] skip ${uuid}: Avoma fetch failed — ${e instanceof Error ? e.message : e}`);
      continue;
    }
    if (!content) { noContent++; continue; }

    const teamId = await ensureSubfolder(drive, GDRIVE_FOLDER_ID, team);
    const subId = await ensureSubfolder(drive, teamId, domain);
    const name = `${uuid}${suffix}.txt`;

    const header =
      `Team: ${team}\n` +
      `Account domain: ${domain}\n` +
      `Meeting: ${m.subject || "(no subject)"}\n` +
      `Meeting UUID: ${uuid}\n` +
      `Date: ${m.start_at || m.created || "unknown"}\n` +
      `Source: ${suffix ? "notes" : "transcript"}\n` +
      `${"-".repeat(60)}\n\n`;
    await uploadText(drive, subId, name, header + content);
    uploaded++;
    byTeam[team] = (byTeam[team] || 0) + 1;
    if (uploaded % 10 === 0) console.log(`[avoma-drive] uploaded ${uploaded}...`);
    await sleep(150); // gentle pacing to stay under Drive's per-user write rate limit
  }

  console.log(`[avoma-drive] done. uploaded=${uploaded} skipped(existing)=${skipped} no-transcript=${noContent}${ONLY_CONFIGURED_TEAMS ? ` off-team=${offTeam}` : ""}${fetchErrors ? ` fetch-errors=${fetchErrors}` : ""}`);
  console.log(`[avoma-drive] uploaded by team: ${JSON.stringify(byTeam)}`);
}

main().catch((e) => { console.error("[avoma-drive] FAILED:", e); process.exit(1); });
