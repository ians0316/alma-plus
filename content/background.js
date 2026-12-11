// Sends your tasks to Alma Sync (tasks_bridge.py, a Chrome native messaging host)
// whenever they change, so they show up in Notion and Google Calendar.
// Setup on the Mac: alma_sync/install_task_bridge.sh (one time).

const HOST = "com.alma.sync.tasks";
const TASKS_KEY = "almaPlusCustomTasks";
const STATUS_KEY = "almaPlusSyncStatus";
const SETTINGS_KEY = "almaPlusSettings";

let timer = null;

async function syncEnabled() {
  const s = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
  return s.syncTasks !== false;
}

async function sendTasks() {
  if (!(await syncEnabled())) return;
  const tasks = (await chrome.storage.local.get(TASKS_KEY))[TASKS_KEY] || [];
  let status;
  try {
    const reply = await chrome.runtime.sendNativeMessage(HOST, { type: "tasks", tasks });
    status = reply?.ok
      ? { ok: true, time: Date.now(), count: reply.count }
      : { ok: false, time: Date.now(), error: reply?.error || "No reply from Alma Sync" };
  } catch (e) {
    const notInstalled = /not found|forbidden|Specified native messaging host/i.test(String(e?.message || e));
    status = { ok: false, time: Date.now(), error: notInstalled ? "not-installed" : String(e?.message || e) };
  }
  await chrome.storage.local.set({ [STATUS_KEY]: status });
}

function scheduleSend(delay = 1500) {
  clearTimeout(timer);
  timer = setTimeout(sendTasks, delay);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[TASKS_KEY]) scheduleSend();
  // Turning sync back on sends right away.
  if (changes[SETTINGS_KEY] && changes[SETTINGS_KEY].newValue?.syncTasks !== false &&
      changes[SETTINGS_KEY].oldValue?.syncTasks === false) scheduleSend(200);
});

chrome.runtime.onInstalled.addListener(() => scheduleSend(500));
chrome.runtime.onStartup.addListener(() => scheduleSend(3000));

// The settings menu's "Sync now" button.
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === "sync-tasks-now") {
    sendTasks().then(() => reply({ done: true }));
    return true;
  }
});

// ---- Night-before reminder ----
// A Chrome notification at the chosen time (8:00 PM by default) listing Alma
// assignments and your own tasks due tomorrow. Turned on and off in the settings menu.

const REMINDER_ALARM = "alma-plus-reminder";
const LAST_REMINDER_KEY = "almaPlusLastReminder";
const ORIGIN_KEY = "almaPlusOrigin";
const DEFAULT_ORIGIN = "https://seoulacademy.getalma.com";

async function reminderSettings() {
  const s = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
  return { on: s.reminder !== false, time: /^\d\d:\d\d$/.test(s.reminderTime || "") ? s.reminderTime : "20:00" };
}

function nextReminderTime(time) {
  const [h, m] = time.split(":").map(Number);
  const next = new Date();
  next.setHours(h, m, 0, 0);
  if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
  return next.getTime();
}

async function scheduleReminder() {
  await chrome.alarms.clear(REMINDER_ALARM);
  const { on, time } = await reminderSettings();
  if (on) chrome.alarms.create(REMINDER_ALARM, { when: nextReminderTime(time), periodInMinutes: 24 * 60 });
}

function localDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function decodeHtml(text) {
  return text
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ").trim();
}

// Alma assignments due on `day`, read from the To Do page. Service workers have
// no DOMParser, so the rows are read with simple patterns.
async function almaDueOn(day, origin) {
  const res = await fetch(`${origin}/home/assignments`, { credentials: "include" });
  const html = res.ok ? await res.text() : "";
  const start = html.indexOf("upcoming-assignments");
  if (start < 0) return null; // not signed in, or Alma changed
  const table = html.slice(start, html.indexOf("</table>", start));
  const items = [];
  for (const row of table.split(/<tr[\s>]/).slice(1)) {
    const ts = Number((row.match(/data-sortable-val="(\d+)"/) || [])[1]);
    if (!ts || localDay(new Date(ts * 1000)) !== day) continue;
    const names = [...row.matchAll(/href="\/home\/assignment\/[^"]*"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => decodeHtml(m[1].replace(/<[^>]+>/g, ""))).filter(Boolean);
    const cls = decodeHtml(((row.match(/href="\/home\/class\/[^"]*"[^>]*>([\s\S]*?)<\/a>/) || [])[1] || "").replace(/<[^>]+>/g, ""));
    if (names[0]) items.push({ name: names[0], className: cls });
  }
  return items;
}

async function tasksDueOn(day) {
  const tasks = (await chrome.storage.local.get(TASKS_KEY))[TASKS_KEY] || [];
  return tasks
    .filter((t) => !t.completed && t.due && t.due <= day && (t.end && t.end > t.due ? t.end : t.due) >= day)
    .map((t) => ({ name: t.name, className: t.category || "My task" }));
}

// test = from the settings menu's "Test" button: always shows something, even if nothing is due.
async function sendReminder({ test = false } = {}) {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const day = localDay(tomorrow);
  if (!test && (await chrome.storage.local.get(LAST_REMINDER_KEY))[LAST_REMINDER_KEY] === day) return;

  const origin = (await chrome.storage.local.get(ORIGIN_KEY))[ORIGIN_KEY] || DEFAULT_ORIGIN;
  const alma = await almaDueOn(day, origin).catch(() => null);
  const items = [...(alma || []), ...(await tasksDueOn(day))];
  if (!test) await chrome.storage.local.set({ [LAST_REMINDER_KEY]: day });
  if (!items.length && !test) return;

  const when = tomorrow.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  const lines = items.slice(0, 6).map((i) => `• ${i.name}${i.className ? ` (${i.className})` : ""}`);
  if (items.length > 6) lines.push(`and ${items.length - 6} more`);
  if (!items.length) lines.push("Nothing due tomorrow. Enjoy your night!");
  if (alma === null) lines.push("Sign in to Alma to include Alma assignments.");
  chrome.notifications.create(`alma-plus-reminder-${Date.now()}`, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("layout/icons/icon128.png"),
    title: items.length ? `${items.length} due tomorrow (${when})` : `Due tomorrow (${when})`,
    message: lines.join("\n"),
    priority: 1,
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== REMINDER_ALARM) return;
  // If the computer was asleep at reminder time, only remind if it's still the same evening.
  if (Date.now() - alarm.scheduledTime > 3 * 60 * 60 * 1000) return;
  sendReminder();
});

chrome.notifications.onClicked.addListener(async (id) => {
  if (!id.startsWith("alma-plus-reminder")) return;
  const origin = (await chrome.storage.local.get(ORIGIN_KEY))[ORIGIN_KEY] || DEFAULT_ORIGIN;
  chrome.tabs.create({ url: `${origin}/home/assignments` });
  chrome.notifications.clear(id);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[SETTINGS_KEY]) return;
  const before = changes[SETTINGS_KEY].oldValue || {};
  const after = changes[SETTINGS_KEY].newValue || {};
  if (before.reminder !== after.reminder || before.reminderTime !== after.reminderTime) scheduleReminder();
});

chrome.runtime.onInstalled.addListener(scheduleReminder);
chrome.runtime.onStartup.addListener(scheduleReminder);

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === "test-reminder") {
    sendReminder({ test: true }).then(() => reply({ done: true }), (e) => reply({ error: String(e) }));
    return true;
  }
});

// ---- New grade alerts ----
// Every 30 minutes, reads each class page and shows a notification when Alma posts
// a new grade (or changes one). Turned on and off in the settings menu.

const GRADES_ALARM = "alma-plus-grades";
const SEEN_GRADES_KEY = "almaPlusSeenGrades"; // { assignmentId: "updated|grade" }

async function gradeAlertsOn() {
  const s = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
  return s.gradeAlerts !== false;
}

async function scheduleGradeCheck() {
  await chrome.alarms.clear(GRADES_ALARM);
  if (await gradeAlertsOn()) chrome.alarms.create(GRADES_ALARM, { delayInMinutes: 1, periodInMinutes: 30 });
}

function cellText(html) {
  return decodeHtml(html.replace(/<[^>]+>/g, " "));
}

// Classes from Alma's schedule page: [{ name, url }]. Null if not signed in.
async function almaClasses(origin) {
  const res = await fetch(`${origin}/home/schedule`, { credentials: "include" });
  const html = res.ok ? await res.text() : "";
  const start = html.indexOf("current-classes");
  if (start < 0) return null;
  const table = html.slice(start, html.indexOf("</table>", start));
  const classes = [];
  for (const m of table.matchAll(/href="(\/home\/class\/[^"?]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g)) {
    if (!classes.some((c) => c.url === m[1])) classes.push({ url: m[1], name: cellText(m[2]) });
  }
  return classes;
}

// Graded assignments on one class page. Null if the page couldn't be read.
async function gradedOnClassPage(origin, cls) {
  const res = await fetch(origin + cls.url, { credentials: "include" });
  const html = res.ok ? await res.text() : "";
  const start = html.indexOf("assignment-grades");
  if (start < 0) return null;
  const tbody = html.indexOf("<tbody", start);
  const table = html.slice(tbody, html.indexOf("</table>", tbody));
  const items = [];
  for (const row of table.split(/<tr[\s>]/).slice(1)) {
    // The name link is in the name cell; classes with a Submit column also have an
    // empty cloud-button link to the same assignment earlier in the row.
    const nameCell = (row.match(/<td class="name"[\s\S]*?<\/td>/) || [])[0] || "";
    const link = nameCell.match(/href="\/home\/assignment\/([^"?]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/);
    const grade = row.match(/<td class="grade"[^>]*>([\s\S]*?)<\/td>/);
    const updated = (row.match(/<td class="updated" data-sortable-val="(\d+)"/) || [])[1];
    if (!link || !grade || !updated || updated === "0") continue;
    const points = cellText((row.match(/<td class="points"[^>]*>([\s\S]*?)<\/td>/) || [])[1] || "");
    items.push({ id: link[1], name: cellText(link[2]), grade: cellText(grade[1]), points, updated, className: cls.name, classUrl: cls.url });
  }
  return items;
}

// test = from the settings menu's "Test" button: shows your latest grade even if it isn't new.
async function checkGrades({ test = false } = {}) {
  if (!test && !(await gradeAlertsOn())) return;
  const origin = (await chrome.storage.local.get(ORIGIN_KEY))[ORIGIN_KEY] || DEFAULT_ORIGIN;
  const classes = await almaClasses(origin).catch(() => null);
  if (!classes) {
    if (test) notifyGrades([], origin, "Sign in to Alma, then try again.");
    return;
  }
  const pages = await Promise.all(classes.map((c) => gradedOnClassPage(origin, c).catch(() => null)));
  const graded = pages.filter(Boolean).flat();

  const stored = (await chrome.storage.local.get(SEEN_GRADES_KEY))[SEEN_GRADES_KEY];
  const firstRun = !stored;
  const seen = stored || {};
  const fresh = graded.filter((g) => seen[g.id] !== `${g.updated}|${g.grade}`);
  for (const g of graded) seen[g.id] = `${g.updated}|${g.grade}`;
  await chrome.storage.local.set({ [SEEN_GRADES_KEY]: seen });

  if (test) {
    const latest = [...graded].sort((a, b) => b.updated - a.updated).slice(0, 1);
    notifyGrades(latest, origin, latest.length ? "" : "No grades yet.", "Latest grade");
    return;
  }
  // The first check only remembers what's already graded, so you don't get every old grade at once.
  if (firstRun || !fresh.length) return;
  fresh.sort((a, b) => b.updated - a.updated);
  notifyGrades(fresh, origin);
}

function gradeLine(g) {
  return `${g.grade}${g.points ? ` · ${g.points}` : ""}`;
}

function notifyGrades(items, origin, note = "", label = "New grade") {
  const one = items.length === 1 ? items[0] : null;
  const lines = one
    ? [gradeLine(one), one.className]
    : items.slice(0, 6).map((g) => `• ${g.name}: ${g.grade} (${g.className})`);
  if (items.length > 6) lines.push(`and ${items.length - 6} more`);
  if (note) lines.push(note);
  const target = one ? origin + one.classUrl : `${origin}/home`;
  chrome.notifications.create(`alma-plus-grade-${Date.now()}|${target}`, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("layout/icons/icon128.png"),
    title: one ? `${label}: ${one.name}` : items.length ? `${items.length} new grades` : "New grade alerts",
    message: lines.join("\n"),
    priority: 1,
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === GRADES_ALARM) checkGrades();
});

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith("alma-plus-grade-")) return;
  chrome.tabs.create({ url: id.split("|")[1] });
  chrome.notifications.clear(id);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[SETTINGS_KEY]) return;
  if ((changes[SETTINGS_KEY].oldValue || {}).gradeAlerts !== (changes[SETTINGS_KEY].newValue || {}).gradeAlerts) scheduleGradeCheck();
});

chrome.runtime.onInstalled.addListener(scheduleGradeCheck);
chrome.runtime.onStartup.addListener(scheduleGradeCheck);

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === "test-grades") {
    checkGrades({ test: true }).then(() => reply({ done: true }), (e) => reply({ error: String(e) }));
    return true;
  }
});

// ---- Sync with iPad (GitHub) ----
// Keeps your tasks, notes and attached files the same on every device with
// Alma+ (Chrome on a computer, Safari on an iPad). They're kept in one secret
// gist on your GitHub account, reached with a GitHub token you paste into the
// settings menu on each device. Each attached file is its own file in the gist.
// Changes on two devices are merged item by item: an item edited on one device
// and untouched on the other keeps the edit; deleted on one keeps the delete;
// edited on both keeps the newer edit.

const CLOUD_TOKEN_KEY = "almaPlusCloudToken";   // this device only
const CLOUD_STATE_KEY = "almaPlusCloudState";   // { gistId, etag, remote, base, tooBig } this device only
const CLOUD_STATUS_KEY = "almaPlusCloudStatus";
const CLOUD_ALARM = "alma-plus-cloud";
const CLOUD_DESC = "Alma+ sync (used by the Alma+ extension, don't delete)";
const CLOUD_MAIN = "alma-plus.json";
const CLOUD_API = "https://api.github.com";
const CLOUD_TASKS = "almaPlusCustomTasks";
const CLOUD_NOTES = "almaPlusNotes";
const CLOUD_FILES = "almaPlusMaterials";
const CLOUD_KEPT = "almaPlusKept"; // teacher assignments you clicked Keep on
const CLOUD_SEP = "|"; // bucket|id; neither contains "|"

const cloudBlobName = (id) => `file-${id}.txt`;
const cloudSame = (a, b) => JSON.stringify(a) === JSON.stringify(b);

class CloudError extends Error {}

async function cloudFetch(token, path, opts = {}) {
  let res;
  try {
    res = await fetch(CLOUD_API + path, {
      ...opts,
      cache: "no-store",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        ...(opts.body ? { "Content-Type": "application/json" } : {}),
        ...(opts.headers || {}),
      },
    });
  } catch {
    throw new CloudError("no internet connection");
  }
  if (res.status === 401) throw new CloudError("the GitHub token is wrong or expired. Make a new one.");
  if (res.status === 403 || (res.status === 404 && path === "/gists")) {
    throw new CloudError('the GitHub token needs the "gist" box ticked.');
  }
  return res;
}

async function cloudRaw(url) {
  const res = await fetch(url, { cache: "no-store" }).catch(() => null);
  if (!res?.ok) throw new CloudError("couldn't download from GitHub");
  return res.text();
}

// Finds the Alma+ gist (or makes it the first time). Returns { gist, notModified }.
async function cloudGetGist(token, state) {
  if (state.gistId) {
    const res = await cloudFetch(token, `/gists/${state.gistId}`, state.etag && state.remote ? { headers: { "If-None-Match": state.etag } } : {});
    if (res.status === 304) return { gist: null, notModified: true };
    if (res.ok) {
      state.etag = res.headers.get("ETag");
      return { gist: await res.json() };
    }
    if (res.status !== 404) throw new CloudError(`GitHub said ${res.status}`);
    // The gist was deleted: start over below.
    Object.assign(state, { gistId: null, etag: null, remote: null, base: null });
  }
  for (let page = 1; page <= 10; page++) {
    const res = await cloudFetch(token, `/gists?per_page=100&page=${page}`);
    if (!res.ok) throw new CloudError(`GitHub said ${res.status}`);
    const list = await res.json();
    const found = list.find((g) => g.description === CLOUD_DESC);
    if (found) {
      state.gistId = found.id;
      return cloudGetGist(token, state);
    }
    if (list.length < 100) break;
  }
  const res = await cloudFetch(token, "/gists", {
    method: "POST",
    body: JSON.stringify({ description: CLOUD_DESC, public: false, files: { [CLOUD_MAIN]: { content: JSON.stringify({ tasks: {}, notes: {}, files: {}, kept: {} }) } } }),
  });
  if (!res.ok) throw new CloudError(`GitHub said ${res.status}`);
  const gist = await res.json();
  state.gistId = gist.id;
  state.etag = null;
  return { gist };
}

async function cloudFileText(file) {
  return file.truncated ? cloudRaw(file.raw_url) : file.content;
}

// Local data as maps: { tasks: {id: task}, notes: {id: note}, files: {"bucket|id": item without data} }
function cloudLocalView(tasks, notes, materials) {
  const files = {};
  const data = {};
  for (const [bucket, items] of Object.entries(materials)) {
    for (const item of items || []) {
      const { data: d, ...rest } = item;
      files[bucket + CLOUD_SEP + item.id] = rest;
      if (d) data[item.id] = d;
    }
  }
  return { tasks: Object.fromEntries(tasks.map((t) => [t.id, t])), notes: { ...notes }, files, data };
}

function cloudNewer(l, r) {
  return (r.updated || r.added || "") > (l.updated || l.added || "") ? r : l;
}

function cloudMerge(base = {}, local = {}, remote = {}) {
  const out = {};
  for (const id of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])) {
    const b = base[id], l = local[id], r = remote[id];
    let pick;
    if (b !== undefined) {
      if (l === undefined && r === undefined) continue;
      else if (l === undefined) pick = cloudSame(r, b) ? undefined : r; // deleted here
      else if (r === undefined) pick = cloudSame(l, b) ? undefined : l; // deleted there
      else if (cloudSame(l, b)) pick = r;
      else if (cloudSame(r, b)) pick = l;
      else pick = cloudNewer(l, r);
    } else {
      pick = l === undefined ? r : r === undefined ? l : cloudNewer(l, r);
    }
    if (pick !== undefined) out[id] = pick;
  }
  return out;
}

// Keeps this device's order, then adds new ones in the other device's order.
function cloudOrdered(merged, ...orders) {
  const ids = [];
  for (const order of orders) for (const id of order) if (id in merged && !ids.includes(id)) ids.push(id);
  return ids;
}

let cloudRunning = null;
let cloudWriting = false;
let cloudLast = 0;

async function cloudSetStatus(status) {
  await chrome.storage.local.set({ [CLOUD_STATUS_KEY]: { time: Date.now(), ...status } });
}

async function cloudSyncOnce() {
  const token = (await chrome.storage.local.get(CLOUD_TOKEN_KEY))[CLOUD_TOKEN_KEY];
  if (!token) return;
  const state = (await chrome.storage.local.get(CLOUD_STATE_KEY))[CLOUD_STATE_KEY] || {};
  state.tooBig = state.tooBig || {};

  // 1. What's on GitHub now.
  const { gist, notModified } = await cloudGetGist(token, state);
  let remote = state.remote;
  let blobs = state.blobs || {}; // blob file name -> raw_url
  if (!notModified) {
    const main = gist.files[CLOUD_MAIN];
    remote = main ? JSON.parse(await cloudFileText(main)) : {};
    blobs = Object.fromEntries(Object.entries(gist.files).filter(([n]) => n !== CLOUD_MAIN).map(([n, f]) => [n, f.raw_url]));
  }
  remote = { tasks: {}, notes: {}, files: {}, kept: {}, ...(remote || {}) };

  // 2. What's on this device.
  const got = await chrome.storage.local.get([CLOUD_TASKS, CLOUD_NOTES, CLOUD_FILES, CLOUD_KEPT]);
  const local = cloudLocalView(got[CLOUD_TASKS] || [], got[CLOUD_NOTES] || {}, got[CLOUD_FILES] || {});
  // Files GitHub wouldn't take stay on this device only.
  const tooBigKeys = Object.keys(local.files).filter((k) => state.tooBig[local.files[k].id]);
  const localShared = { ...local.files };
  tooBigKeys.forEach((k) => delete localShared[k]);

  // 3. Merge.
  const base = { kept: {}, ...(state.base || { tasks: {}, notes: {}, files: {} }) };
  const merged = {
    tasks: cloudMerge(base.tasks, local.tasks, remote.tasks),
    notes: cloudMerge(base.notes, local.notes, remote.notes),
    files: cloudMerge(base.files, localShared, remote.files),
    kept: cloudMerge(base.kept, got[CLOUD_KEPT] || {}, remote.kept),
  };

  // 4. Download files that are new to this device.
  const data = { ...local.data };
  for (const item of Object.values(merged.files)) {
    if (item.kind === "link" || data[item.id]) continue;
    const url = blobs[cloudBlobName(item.id)];
    if (url) data[item.id] = await cloudRaw(url);
  }

  // 5. Save on this device if anything changed.
  const tasks = cloudOrdered(merged.tasks, (got[CLOUD_TASKS] || []).map((t) => t.id), Object.keys(remote.tasks)).map((id) => merged.tasks[id]);
  const fileKeys = cloudOrdered(merged.files, Object.keys(local.files), Object.keys(remote.files));
  const materials = Object.fromEntries(Object.keys(got[CLOUD_FILES] || {}).map((b) => [b, []]));
  for (const key of [...fileKeys, ...tooBigKeys]) {
    const [bucket] = key.split(CLOUD_SEP);
    const item = merged.files[key] || local.files[key];
    (materials[bucket] = materials[bucket] || []).push(data[item.id] ? { ...item, data: data[item.id] } : item);
  }
  const writes = {};
  if (!cloudSame(tasks, got[CLOUD_TASKS] || [])) writes[CLOUD_TASKS] = tasks;
  if (!cloudSame(merged.notes, got[CLOUD_NOTES] || {})) writes[CLOUD_NOTES] = merged.notes;
  if (!cloudSame(materials, got[CLOUD_FILES] || {})) writes[CLOUD_FILES] = materials;
  if (!cloudSame(merged.kept, got[CLOUD_KEPT] || {})) writes[CLOUD_KEPT] = merged.kept;
  if (Object.keys(writes).length) {
    // Something changed here while syncing: try again in a moment instead of overwriting it.
    const now = await chrome.storage.local.get([CLOUD_TASKS, CLOUD_NOTES, CLOUD_FILES, CLOUD_KEPT]);
    if (!cloudSame(now, got)) return "again";
    cloudWriting = true;
    try {
      await chrome.storage.local.set(writes);
    } finally {
      cloudWriting = false;
    }
  }

  // 6. Send to GitHub if it's different there.
  let pushed = false;
  for (const item of Object.values(merged.files)) {
    const name = cloudBlobName(item.id);
    if (item.kind === "link" || blobs[name] || !data[item.id]) continue;
    const res = await cloudFetch(token, `/gists/${state.gistId}`, { method: "PATCH", body: JSON.stringify({ files: { [name]: { content: data[item.id] } } }) });
    pushed = true;
    if (res.ok) {
      blobs[name] = "pending";
    } else {
      // Too big for GitHub: keep it on this device only.
      state.tooBig[item.id] = true;
      const key = Object.keys(merged.files).find((k) => merged.files[k] === item);
      delete merged.files[key];
    }
  }
  const wanted = new Set(Object.values(merged.files).filter((i) => i.kind !== "link").map((i) => cloudBlobName(i.id)));
  const gone = Object.keys(blobs).filter((n) => !wanted.has(n));
  const doc = { tasks: merged.tasks, notes: merged.notes, files: merged.files, kept: merged.kept };
  if (gone.length || !cloudSame(doc, remote)) {
    const files = { [CLOUD_MAIN]: { content: JSON.stringify(doc) } };
    gone.forEach((n) => { files[n] = null; });
    const res = await cloudFetch(token, `/gists/${state.gistId}`, { method: "PATCH", body: JSON.stringify({ files }) });
    if (!res.ok) throw new CloudError(`GitHub said ${res.status}`);
    pushed = true;
  }
  if (pushed) {
    // Read it back next time (new raw links, new ETag).
    state.etag = null;
    state.remote = null;
    state.blobs = null;
  } else if (!notModified) {
    state.remote = remote;
    state.blobs = blobs;
  }

  state.base = doc;
  await chrome.storage.local.set({ [CLOUD_STATE_KEY]: state });
  const nFiles = Object.keys(doc.files).length;
  await cloudSetStatus({
    ok: true,
    tasks: Object.keys(doc.tasks).length,
    notes: Object.keys(doc.notes).length,
    files: nFiles,
    tooBig: Object.keys(state.tooBig).length,
  });
  return "done";
}

// One sync at a time; force skips the "synced less than 20 seconds ago" check.
function cloudSync(force = false) {
  if (cloudRunning) return cloudRunning;
  if (!force && Date.now() - cloudLast < 20000) return Promise.resolve();
  const run = async () => {
    for (let i = 0; i < 3; i++) if ((await cloudSyncOnce()) !== "again") break;
  };
  const locked = () => (typeof navigator !== "undefined" && navigator.locks ? navigator.locks.request("alma-plus-cloud", run) : run());
  cloudRunning = locked()
    .catch((e) => cloudSetStatus({ ok: false, error: e instanceof CloudError ? e.message : String(e?.message || e) }))
    .finally(() => {
      cloudRunning = null;
      cloudLast = Date.now();
    });
  return cloudRunning;
}

let cloudTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || cloudWriting) return;
  if (changes[CLOUD_TOKEN_KEY]) {
    chrome.storage.local.remove([CLOUD_STATE_KEY, CLOUD_STATUS_KEY]).then(() => cloudSync(true));
    return;
  }
  if (!changes[CLOUD_TASKS] && !changes[CLOUD_NOTES] && !changes[CLOUD_FILES] && !changes[CLOUD_KEPT]) return;
  clearTimeout(cloudTimer);
  cloudTimer = setTimeout(() => cloudSync(true), 2000);
});

async function cloudStart() {
  const alarms = await chrome.alarms.getAll();
  if (!alarms.some((a) => a.name === CLOUD_ALARM)) chrome.alarms.create(CLOUD_ALARM, { delayInMinutes: 3, periodInMinutes: 3 });
  cloudSync();
}
chrome.runtime.onInstalled.addListener(cloudStart);
chrome.runtime.onStartup.addListener(cloudStart);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CLOUD_ALARM) cloudSync();
});
// Safari: coming back to the Alma tab checks for changes from your other devices.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") cloudSync();
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === "cloud-sync-now" || msg?.type === "cloud-sync-soon") {
    cloudSync(msg.type === "cloud-sync-now").then(() => reply({ done: true }));
    return true;
  }
});
