// Nightly website check (Kurt 2026-10-06).
// Opens every city page on eapickleball.com, elevationathletics.ca and eabadminton.com
// in a real browser, reads every program card, and compares it with the programs.json
// the page itself loaded. Writes checks/site-check.json (read by the app's Website Sync
// screen) and checks/site-check.md (the alert text). Never clicks Register.
//
// Runs in the PUBLIC ea-programs-json repo (free Actions minutes).
// Source copy: ea-operations/ops/site-check/.
import { chromium } from "playwright";
import fs from "node:fs";
import { extractCards, pageTextProblems, normUrl, expectedRows, comparePage } from "./site-check-core.mjs";

const FEED = "https://curtisbuilds.github.io/ea-programs-json/data/programs.json";
// Public (publishable) key — only used for website_publish_lag(), which returns timing facts.
const SB_URL = "https://qlaoilkioesmwqqhdxlr.supabase.co";
const SB_KEY = "sb_publishable_txUhNNXpEdH2OHGq5J6q4g_uJDKei52";
const OUT_DIR = process.env.OUT_DIR || "checks";
const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Toronto" });
const started = new Date();

const getJson = async (url) => {
  const r = await fetch(`${url}?nocache=${Date.now()}`, { headers: { "cache-control": "no-cache" } });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.json();
};

const feed = await getJson(FEED);
const rows = expectedRows(feed, today);
const pages = new Map();
for (const r of rows) {
  const u = normUrl(r.URL);
  if (!pages.has(u)) pages.set(u, []);
  pages.get(u).push(r);
}

const browser = await chromium.launch();
const newCtx = () => browser.newContext({ viewport: { width: 1280, height: 1000 }, userAgent: "EA-site-check (+nightly; read-only)" });
let ctx = await newCtx();
const results = [];
const problems = [];

// Retries (Kurt 2026-12-06, after false alarms on Dec 5-6: a bot-check page and a mid-load
// navigation on GitHub's runners). A page with any HIGH problem is re-read up to 2 more times,
// after a pause and in a fresh browser session; the best attempt is reported. Real problems
// persist across retries, so they are still reported. Budget: at most RETRY_BUDGET pages get
// retries per run, so a genuine site-wide outage is not slowed down 68 times over.
// Worst case: 8 pages × (40 s of waits + 2 extra reads of ≤ ~65 s) ≈ 23 min on top of the
// normal ~4 min run; the workflow allows 40 min.
const RETRY_WAITS_MS = [10000, 30000];
const RETRY_BUDGET = 8;
let retryPagesUsed = 0;
const CHALLENGE = /robot challenge|just a moment|attention required|verify you are human|access denied|captcha/i;

async function readPage(url, nExpected) {
  const page = await ctx.newPage();
  let pageFeed = null;
  page.on("response", async (res) => {
    if (/\/data\/programs\.json/.test(res.url()) && res.ok()) { try { pageFeed = await res.json(); } catch { /* ignore */ } }
  });
  try {
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    const status = resp ? resp.status() : 0;
    // Cards are drawn by the theme after it loads programs.json.
    const deadline = Date.now() + 20000;
    let cards = [];
    while (Date.now() < deadline) {
      await page.waitForTimeout(700);
      cards = await page.evaluate(extractCards);
      if (cards.length >= nExpected && nExpected > 0) break;
    }
    await page.waitForTimeout(800);
    cards = await page.evaluate(extractCards);
    const text = await page.evaluate(pageTextProblems);
    const title = await page.title().catch(() => "");
    return { status, finalUrl: page.url(), cards, text, pageFeed, title };
  } finally {
    await page.close();
  }
}

// One attempt at one page → its problems (never throws).
async function attemptPage(u, expected) {
  const url = `https://${u}/`;
  let res;
  try { res = await readPage(url, expected.length); }
  catch (e) {
    const err = String(e?.message || e);
    return { found: [{ severity: "high", page: u, program: null, title: null, field: "page", expected: "loads", shown: err }],
             row: { page: u, expected: expected.length, cards: 0, error: err } };
  }
  // A bot-check page answered instead of the site: say so plainly rather than listing every card as missing.
  if (CHALLENGE.test(res.title || "") && res.cards.length === 0 && expected.length > 0) {
    const shown = `checker was served a bot-check page ("${res.title}") instead of the site`;
    return { found: [{ severity: "high", page: u, program: null, title: null, field: "page", expected: "the real page", shown }],
             row: { page: u, expected: expected.length, cards: 0, error: shown } };
  }
  // Compare against the exact feed the page used, when we caught it (avoids
  // false alarms if a publish lands mid-run).
  const source = Array.isArray(res.pageFeed) ? expectedRows(res.pageFeed, today).filter((r) => normUrl(r.URL) === u) : expected;
  const found = comparePage(source, res.cards).map((p) => ({ ...p, page: u }));
  if (res.status >= 400) found.push({ severity: "high", page: u, program: null, title: null, field: "page", expected: "HTTP 200", shown: `HTTP ${res.status}` });
  for (const t of res.text) found.push({ severity: "medium", page: u, program: null, title: null, field: "page text", expected: "no broken text", shown: t });
  return { found, row: { page: u, expected: source.length, cards: res.cards.length, problems: found.length } };
}
const highCount = (a) => a.found.filter((p) => p.severity === "high").length;

let retriedPages = 0, clearedByRetry = 0;
for (const [u, expected] of pages) {
  let best = await attemptPage(u, expected);
  let attempts = 1;
  if (highCount(best) > 0 && retryPagesUsed < RETRY_BUDGET) {
    retryPagesUsed++; retriedPages++;
    for (const wait of RETRY_WAITS_MS) {
      if (highCount(best) === 0) break;
      await new Promise((r) => setTimeout(r, wait));
      await ctx.close().catch(() => {});
      ctx = await newCtx();                       // fresh session: no cookies from a challenge page
      const again = await attemptPage(u, expected);
      attempts++;
      if (highCount(again) < highCount(best)) best = again;
    }
    if (highCount(best) === 0) clearedByRetry++;
  }
  problems.push(...best.found);
  results.push({ ...best.row, attempts });
}
await browser.close();

// Publish health (2026-10-08). The feed only publishes when something changes, so a quiet
// day with no publish is normal. Flag only real failures:
//   1. the most recent build-feed run on GitHub failed;
//   2. the database has feed changes that have waited more than 2 hours to publish.
try {
  const runs = JSON.parse(process.env.FEED_RUNS || "[]")
    .filter((r) => r.conclusion)                                   // finished runs only
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const latest = runs[0];
  if (latest && latest.conclusion !== "success" && latest.conclusion !== "skipped") {
    problems.push({ severity: "high", page: null, program: null, title: null, field: "publishing",
      expected: "last feed publish succeeded", shown: `last publish ${latest.conclusion} at ${new Date(latest.createdAt).toISOString()}` });
  }
} catch { /* gh not available — skip */ }
try {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/website_publish_lag`, {
    method: "POST", headers: { "content-type": "application/json", apikey: SB_KEY, authorization: `Bearer ${SB_KEY}` }, body: "{}",
  });
  if (r.ok) {
    const lag = await r.json();
    if (lag && lag.pending && lag.pending_minutes > 120) {
      problems.push({ severity: "high", page: null, program: null, title: null, field: "publishing",
        expected: "feed changes published within 2 hours",
        shown: `changes waiting ${Math.round(lag.pending_minutes / 60 * 10) / 10} h (since ${lag.pending_since})` });
    }
  }
} catch { /* database not reachable — the card comparison above still ran */ }

const high = problems.filter((p) => p.severity === "high").length;
const medium = problems.length - high;
const summary = {
  ran_at: started.toISOString(),
  finished_at: new Date().toISOString(),
  feed_rows: feed.length,
  pages_checked: results.length,
  cards_expected: results.reduce((n, r) => n + r.expected, 0),
  cards_seen: results.reduce((n, r) => n + r.cards, 0),
  high, medium,
  retried_pages: retriedPages,
  cleared_by_retry: clearedByRetry,
  problems: problems.slice(0, 500),
  pages: results,
};
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(`${OUT_DIR}/site-check.json`, JSON.stringify(summary, null, 2));

const line = (p) => `| ${p.severity} | ${p.page ?? ""} | ${p.program ?? ""} | ${(p.title ?? "").replace(/\|/g, "/")} | ${p.field} | ${String(p.expected).replace(/\|/g, "/")} | ${String(p.shown).replace(/\|/g, "/")} |`;
const md = [
  `**Website check ${today}:** ${summary.pages_checked} pages, ${summary.cards_seen}/${summary.cards_expected} cards. ${high} high, ${medium} medium.` +
    (retriedPages ? ` Re-checked ${retriedPages} page(s) after a pause; ${clearedByRetry} were fine on re-check.` : ""),
  "",
  problems.length ? "| Severity | Page | Program | Title | Field | Should be | Website shows |\n|---|---|---|---|---|---|---|\n" + problems.slice(0, 60).map(line).join("\n") : "No problems found.",
  problems.length > 60 ? `\n…and ${problems.length - 60} more in checks/site-check.json.` : "",
].join("\n");
fs.writeFileSync(`${OUT_DIR}/site-check.md`, md);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `high=${high}\nmedium=${medium}\n`);
console.log(md);
