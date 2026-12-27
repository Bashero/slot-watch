// Slot watcher: opens the booking page, reads the open days, and sends an
// ntfy push when a day appears (or reopens) that wasn't open on the last run.
const fs = require("fs");

const URL = process.env.BOOKING_URL;
const TOPIC = process.env.NTFY_TOPIC;
const TARGETS = (process.env.TARGET_DATES || "").split(",").map(s => s.trim()).filter(Boolean);
const STOP_AFTER = process.env.STOP_AFTER || "";
const STATE_FILE = "state.json";
const MANUAL = process.env.GITHUB_EVENT_NAME === "workflow_dispatch";

const MONTHS = {
  "يناير": 1, "فبراير": 2, "مارس": 3, "أبريل": 4, "ابريل": 4, "إبريل": 4,
  "مايو": 5, "يونيو": 6, "يوليو": 7, "أغسطس": 8, "اغسطس": 8, "سبتمبر": 9,
  "أكتوبر": 10, "اكتوبر": 10, "نوفمبر": 11, "ديسمبر": 12,
};
const DAY_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON_EN = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Arabic-Indic and Persian digits -> 0-9
function westernDigits(s) {
  return s
    .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06f0));
}

function timeEn(t) {
  // "6:30 م" -> "6:30 PM", "11:30 ص" -> "11:30 AM"
  return t.replace(/\s*م\b|\s*م$/g, " PM").replace(/\s*ص\b|\s*ص$/g, " AM").replace(/\s+/g, " ").trim();
}

// Parses one day button's text, e.g.
// "الخميس ٣١ ديسمبر ٢٠٢٦ 12:00 م - 2:00 م الاماكن المتاحة: 18 من اصل 25"
function parseDay(raw) {
  const text = westernDigits(raw).replace(/\s+/g, " ").trim();
  const d = text.match(/(\d{1,2})\s+([^\s\d]+)\s+(\d{4})/);
  if (!d || !MONTHS[d[2]]) return null;
  const year = +d[3], month = MONTHS[d[2]], day = +d[1];
  const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const times = text.match(/(\d{1,2}:\d{2}\s*[مص])\s*-\s*(\d{1,2}:\d{2}\s*[مص])/);
  const spots = text.match(/(\d+)\s*من\s*[اأ]صل\s*(\d+)/);
  const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return {
    date: iso,
    label: `${DAY_EN[wd]} ${MON_EN[month]} ${day}`,
    time: times ? `${timeEn(times[1])} - ${timeEn(times[2])}` : "",
    open: spots ? +spots[1] : null,   // null = page didn't say; treat as open
    total: spots ? +spots[2] : null,
  };
}

function cairoToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { return null; }
}
function saveState(s) { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }

async function notify({ title, message, priority = 4, tags = [] }) {
  if (!TOPIC) { console.log("NTFY_TOPIC not set; skipping push"); return; }
  const res = await fetch("https://ntfy.sh/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic: TOPIC, title, message, priority, tags, click: URL }),
  });
  console.log("ntfy:", res.status);
}

function line(s) {
  const spots = s.open == null ? "" : `: ${s.open} of ${s.total} spots`;
  return `${s.label}${s.time ? ", " + s.time : ""}${spots}`;
}

async function readPage() {
  const { chromium } = require("playwright-core");
  let browser;
  try {
    browser = await chromium.launch({ channel: "chrome", headless: true }); // Chrome is preinstalled on GitHub runners
  } catch {
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true });
  }
  try {
    const page = await browser.newPage({ locale: "ar-EG", timezoneId: "Africa/Cairo" });
    await page.goto(URL, { waitUntil: "networkidle", timeout: 60000 });
    // Wait for the day list (buttons that show open spots) or give up after 30 s.
    const dayButtons = page.locator("button", { hasText: "المتاحة" });
    try { await dayButtons.first().waitFor({ timeout: 30000 }); } catch { /* maybe no days listed */ }
    const texts = await dayButtons.allInnerTexts();
    const bodyText = await page.locator("body").innerText();
    return { texts, bodyText };
  } finally {
    await browser.close();
  }
}

async function main() {
  if (!URL) throw new Error("BOOKING_URL secret is not set");
  const today = cairoToday();
  if (STOP_AFTER && today > STOP_AFTER) { console.log("Past stop date; nothing to do."); return; }

  const prev = loadState();
  const state = prev || { open: {}, misses: 0, warned: false };

  let texts, bodyText;
  try {
    ({ texts, bodyText } = await readPage());
  } catch (e) {
    console.log("Page load failed:", e.message);
    texts = [];
    bodyText = "";
  }

  const days = texts.map(parseDay).filter(Boolean);
  console.log(`Read ${texts.length} day buttons, parsed ${days.length}.`);

  // The page loaded but listed nothing we can read: count it, warn once after 6 misses (~30 min).
  if (days.length === 0) {
    state.misses = (state.misses || 0) + 1;
    if (state.misses >= 6 && !state.warned) {
      await notify({
        title: "Slot watch can't read the page",
        message: "It's found no days for about 30 minutes. The page may have changed or be down. Tap to check it yourself.",
        priority: 3, tags: ["warning"],
      });
      state.warned = true;
    }
    saveState(state);
    return;
  }
  state.misses = 0;
  state.warned = false;

  const openNow = {};
  for (const s of days) {
    if (s.date < today) continue;
    if (s.open === 0) continue;
    openNow[s.date] = s;
  }

  const fresh = Object.values(openNow).filter(s => !(s.date in (state.open || {})));
  const sortTargetsFirst = arr => arr.sort((a, b) =>
    (TARGETS.includes(b.date) - TARGETS.includes(a.date)) || a.date.localeCompare(b.date));

  if (!prev || MANUAL) {
    // First run or a manual test: confirm the alert works and show what's open now.
    const list = sortTargetsFirst(Object.values(openNow)).map(line).join("\n") || "Nothing open right now.";
    await notify({
      title: MANUAL ? "Slot watch test: it works" : "Slot watch is on",
      message: `Open now:\n${list}\n\nYou'll get a push when a new day opens.`,
      priority: 3, tags: ["white_check_mark"],
    });
  } else if (fresh.length) {
    sortTargetsFirst(fresh);
    const hit = fresh.some(s => TARGETS.includes(s.date));
    await notify({
      title: hit ? `Target day open: ${fresh.find(s => TARGETS.includes(s.date)).label}` : `New day open: ${fresh[0].label}`,
      message: fresh.map(line).join("\n") + "\n\nTap to book. Spots go fast.",
      priority: hit ? 5 : 4,
      tags: hit ? ["rotating_light"] : ["calendar"],
    });
  }

  console.log(`Open days now: ${Object.keys(openNow).length}, new since last run: ${prev ? fresh.length : "first run"}.`);
  state.open = Object.fromEntries(Object.entries(openNow).map(([k, v]) => [k, v.open]));
  state.lastRun = new Date().toISOString();
  saveState(state);
}

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}
module.exports = { parseDay, westernDigits };
