const STORAGE_KEY = "almaPlusCustomTasks";

// Settings from the toolbar menu (popup.html). materials.js uses these too.
const SETTINGS_KEY = "almaPlusSettings";
const DEFAULT_SETTINGS = {
  tasksTodo: true,        // your tasks on the To Do page
  tasksClass: true,       // your tasks on class pages
  toolbarExtras: true,    // Export / Back up / Restore / Show next to "+ Add my own task"
  calendarButtons: true,  // Google Calendar button on assignments
  attachments: true,      // "Attached files" in assignment and task popups
  clips: true,            // paperclip counts on rows
  notes: true,            // "My notes" on Alma assignments
  dashboard: true,        // Due Today / Due Tomorrow / New Grades on Overview
  calendar: true,         // assignments and tasks on Alma's Academic Calendar
  sidebarTabs: true,       // extra tabs in Alma's left menu (sidebar.js)
  syncTasks: true,        // send tasks to Alma Sync -> Notion + Google Calendar (background.js)
  reminder: true,         // night-before notification (background.js)
  reminderTime: "20:00",
  gradeAlerts: true,      // new grade notification (background.js)
};
let settings = { ...DEFAULT_SETTINGS };
async function loadSettings() {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  settings = { ...DEFAULT_SETTINGS, ...(result[SETTINGS_KEY] || {}) };
  return settings;
}
function tasksOnThisPage() {
  return isClassPage() ? settings.tasksClass : settings.tasksTodo;
}
const BACKUP_FORMAT = "alma-plus-task-backup";

let bodyObserver = null;
let debounceTimer = null;
let activeFilter = "all";

async function loadTasks() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  // A score of 0 is always not done with the red Missing mark (also for tasks
  // saved before that rule).
  return (result[STORAGE_KEY] || []).map((t) => (isPoints(t.points) && Number(t.points) === 0
    ? { ...t, completed: false, missing: true } : t));
}

async function saveTasks(tasks) {
  // A score of 0 is always not done, with the red Missing mark.
  const fixed = tasks.map((t) => (isPoints(t.points) && Number(t.points) === 0 && (t.completed || !t.missing)
    ? { ...t, completed: false, missing: true } : t));
  await chrome.storage.local.set({ [STORAGE_KEY]: fixed });
}

// Every write is read-modify-write, so hold a lock: two Alma tabs saving at
// the same moment could otherwise drop a task.
function withTasksLock(fn) {
  return navigator.locks ? navigator.locks.request("alma-plus-tasks", fn) : fn();
}

function addTask(task) {
  return withTasksLock(async () => {
    const tasks = await loadTasks();
    tasks.push({ id: crypto.randomUUID(), completed: false, priority: "normal", ...task, updated: new Date().toISOString() });
    await saveTasks(tasks);
  });
}

function updateTask(updatedTask) {
  return withTasksLock(async () => {
    const tasks = await loadTasks();
    const stamped = { ...updatedTask, updated: new Date().toISOString() };
    await saveTasks(tasks.map((task) => task.id === updatedTask.id ? stamped : task));
  });
}

async function deleteTask(id) {
  await withTasksLock(async () => {
    const tasks = await loadTasks();
    await saveTasks(tasks.filter((t) => t.id !== id));
  });
  // Its attached files and note go too (materials.js).
  if (typeof removeOwnerAttachments === "function") await removeOwnerAttachments("__tasks__", id);
  if (typeof loadNotes === "function" && (await loadNotes())[id]) await saveNote(id, "");
}

function setTaskCompleted(id, completed) {
  return withTasksLock(async () => {
    const tasks = await loadTasks();
    await saveTasks(tasks.map((task) => task.id === id ? { ...task, completed, missing: completed ? false : task.missing, updated: new Date().toISOString() } : task));
  });
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(0);
  date.setHours(0, 0, 0, 0);
  date.setFullYear(year, month - 1, day);
  return date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day;
}

function isPoints(v) {
  return v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0;
}

// Alma's letters: A 90+, B 80+, C 70+, D 60+, F below.
function letterFor(percent) {
  return percent >= 90 ? "A" : percent >= 80 ? "B" : percent >= 70 ? "C" : percent >= 60 ? "D" : "F";
}
function percentText(p) {
  return `${Math.round(p * 10) / 10}%`;
}
// A task counts as graded once it has both numbers.
function taskScore(task) {
  if (!isPoints(task.points) || !(task.outOf > 0)) return null;
  const percent = (100 * task.points) / task.outOf;
  return { earned: task.points, possible: task.outOf, percent, letter: letterFor(percent) };
}

function normalizeTask(task) {
  if (!task || typeof task !== "object" || Array.isArray(task)) return null;
  if (typeof task.id !== "string" || !task.id.trim()) return null;
  if (typeof task.name !== "string" || !task.name.trim()) return null;
  if (typeof task.due !== "string" || !isValidDate(task.due)) return null;
  if (task.category !== undefined && typeof task.category !== "string") return null;
  if (task.type !== undefined && typeof task.type !== "string") return null;
  if (task.notes !== undefined && typeof task.notes !== "string") return null;
  if (task.completed !== undefined && typeof task.completed !== "boolean") return null;
  if (task.priority !== undefined && !["low", "normal", "high"].includes(task.priority)) return null;
  if (task.end !== undefined && task.end !== "" && (typeof task.end !== "string" || !isValidDate(task.end) || task.end < task.due)) return null;
  return {
    id: task.id,
    name: task.name.trim(),
    category: task.category?.trim() || "",
    type: task.type?.trim() || "",
    due: task.due,
    notes: task.notes?.trim() || "",
    // A score of 0 always means not done, with the red Missing mark.
    completed: Number(task.points) === 0 && isPoints(task.points) ? false : task.completed ?? false,
    // Marked Missing (Alma's red mark): goes under Missing or Revision Needed.
    ...((task.missing === true && !task.completed) || (isPoints(task.points) && Number(task.points) === 0) ? { missing: true } : {}),
    priority: task.priority || "normal",
    end: task.end || "",
    // Your score: points you got out of points possible (both optional).
    ...(isPoints(task.points) ? { points: Number(task.points) } : {}),
    ...(isPoints(task.outOf) && Number(task.outOf) > 0 ? { outOf: Number(task.outOf) } : {}),
    ...(typeof task.updated === "string" ? { updated: task.updated } : {}),
  };
}

function findAssignmentsTable() {
  const byClass = document.querySelector("table.upcoming-assignments");
  if (byClass) return byClass;
  // On class pages, tasks only go in the Upcoming list, never in Past.
  if (isClassPage()) return null;

  // Never the Missing list: when Alma has no Upcoming list, tasks and kept
  // assignments would land there (ensureUpcomingSection adds one instead).
  const tables = document.querySelectorAll("table:not(.missing-assignments)");
  for (const table of tables) {
    const headerText = (
      table.querySelector("thead")?.textContent ||
      table.rows[0]?.textContent ||
      ""
    ).toLowerCase();
    if (headerText.includes("due") && headerText.includes("assignment")) {
      return table;
    }
  }
  return null;
}

function getTbody(table) {
  return table.tBodies[0] || table;
}

// alma sorts rows client-side and marks the active th with sort-asc/sort-desc.
// follow that so custom rows land in the right spot when sorted by name.
function getActiveSort(table) {
  const sortableThs = [...table.querySelectorAll("thead th[data-sortable]")];
  const activeIndex = sortableThs.findIndex(
    (th) => th.classList.contains("sort-asc") || th.classList.contains("sort-desc")
  );
  if (activeIndex === -1) {
    return { columnIndex: 0, numeric: true, direction: 1 };
  }
  const th = sortableThs[activeIndex];
  return {
    columnIndex: [...th.parentElement.children].indexOf(th),
    numeric: th.dataset.sortable === "numeric",
    direction: th.classList.contains("sort-desc") ? -1 : 1,
  };
}

function getCellSortValue(row, columnIndex) {
  const cell = row.cells[columnIndex];
  return cell?.getAttribute("data-sortable-val") ?? cell?.textContent.trim() ?? "";
}

function compareSortValues(a, b, numeric) {
  if (numeric) return parseFloat(a) - parseFloat(b);
  return String(a).localeCompare(String(b), undefined, { sensitivity: "base" });
}

// due cells have a unix timestamp in data-sortable-val; the visible text
// ("Sep 17") has no year, so the fallback picks the closest one
function parseAlmaDueCellDate(cell) {
  const ts = parseInt(cell?.getAttribute("data-sortable-val"), 10);
  if (!Number.isNaN(ts)) return new Date(ts * 1000);

  const text = cell?.textContent.trim();
  if (!text) return null;
  const now = new Date();
  const candidates = [-1, 0, 1]
    .map((offset) => new Date(`${text} ${now.getFullYear() + offset}`))
    .filter((d) => !Number.isNaN(d.getTime()));
  if (!candidates.length) return null;
  return candidates.reduce((best, d) =>
    Math.abs(d - now) < Math.abs(best - now) ? d : best
  );
}

// YYYYMMDD in local time
function toCalendarDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function nextDay(date) {
  const d = new Date(date);
  d.setDate(d.getDate() + 1);
  return d;
}

// the name is in the last column; alma adds a submit column before it
// The name column is last on the To Do page but second on class pages
// (which add Status, Grade, Points... after it), so find it by its header.
function getNameColumnIndex(table) {
  const ths = [...(table?.querySelectorAll("thead th") || [])];
  return ths.findIndex((th) => th.classList.contains("name") || /assignment name/i.test(th.textContent));
}

function getNameCell(row) {
  const index = getNameColumnIndex(row.closest("table"));
  if (index > 0 && row.cells[index]) return row.cells[index];
  return row.cells.length > 1 ? row.cells[row.cells.length - 1] : null;
}

// Class pages show only that class's own tasks.
function isClassPage() {
  return /^\/home\/class\//.test(location.pathname);
}

function currentClassName() {
  return document.querySelector("header.class-header h3")?.textContent.trim() || "";
}

function taskBelongsHere(task) {
  if (!isClassPage()) return true;
  const here = currentClassName().toLowerCase();
  return Boolean(here) && (task.category || "").trim().toLowerCase() === here;
}

// name cell is <small>Class</small> Assignment name in alma's rows; custom rows keep their task
function getRowAssignment(row) {
  const dueCell = row.cells[0];
  const nameCell = getNameCell(row);
  if (!dueCell || !nameCell) return null;

  const due = parseAlmaDueCellDate(dueCell);
  if (!due) return null;

  const custom = row.dataset.almaPlusRow === "true";
  const task = custom ? row._almaPlusTask : null;

  let name, category;
  if (task) {
    name = task.name;
    category = task.category || "";
  } else {
    category = nameCell.querySelector("small")?.textContent.trim() || "";
    name = [...nameCell.childNodes]
      .filter((n) => !(n.nodeType === Node.ELEMENT_NODE && n.matches("small, button")))
      .map((n) => n.textContent)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim() || category;
  }
  if (!name) return null;

  const link = nameCell.querySelector("a[href*='/home/assignment/']")?.href || "";
  return {
    uid: row.dataset.almaPlusId || `${toCalendarDate(due)}-${category}-${name}`,
    name,
    category,
    due,
    link,
    end: task?.end && task.end > task.due ? new Date(task.end + "T00:00:00") : due,
    custom,
    notes: task?.notes || "",
  };
}

function getAllAssignments(table) {
  return [...getTbody(table).rows].map(getRowAssignment).filter(Boolean);
}

function buildEventTitle(a) {
  return a.category ? `${a.name} (${a.category})` : a.name;
}

function buildEventDetails(a) {
  const source = a.custom ? "Personal task added via Alma+" : "Assignment from Alma";
  const details = [source, a.notes, a.link].filter(Boolean);
  return details.join("\n");
}

function buildGoogleCalendarUrl(a) {
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: buildEventTitle(a),
    dates: `${toCalendarDate(a.due)}/${toCalendarDate(nextDay(a.end))}`,
    details: buildEventDetails(a),
  });
  return `https://calendar.google.com/calendar/render?${params}`;
}

function buildCalendarButton(row) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "alma-plus-cal-btn";
  const icon = document.createElement("img");
  icon.src = chrome.runtime.getURL("layout/icons/google-calendar.svg");
  icon.alt = "";
  icon.width = 18;
  icon.height = 18;
  btn.appendChild(icon);
  btn.title = "Add to Google Calendar";
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const assignment = getRowAssignment(row);
    if (assignment) window.open(buildGoogleCalendarUrl(assignment), "_blank", "noopener");
  });
  return btn;
}

function ensureCalendarButtons(tbody) {
  if (!settings.calendarButtons) return;
  for (const row of tbody.rows) {
    const nameCell = getNameCell(row);
    if (!nameCell || nameCell.querySelector(".alma-plus-cal-btn")) continue;
    if (!getRowAssignment(row)) continue;
    // In custom rows the icon goes right after the name, as in Alma's rows.
    const title = nameCell.querySelector(".alma-plus-title");
    if (title) title.after(buildCalendarButton(row));
    else nameCell.appendChild(buildCalendarButton(row));
  }
}

function escapeIcsText(text) {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

// ics lines max out at 75 octets, continuations start with a space
function foldIcsLine(line) {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const parts = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of line) {
    const chBytes = new TextEncoder().encode(ch).length;
    const limit = parts.length === 0 ? 75 : 74;
    if (currentBytes + chBytes > limit) {
      parts.push(current);
      current = "";
      currentBytes = 0;
    }
    current += ch;
    currentBytes += chBytes;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

function buildIcs(assignments) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Alma+//Custom Tasks//EN",
    "CALSCALE:GREGORIAN",
    "X-WR-CALNAME:Alma",
  ];
  for (const a of assignments) {
    // stable uid so re-importing updates instead of duplicating
    const uid = `${a.uid}`.replace(/[^\w.-]+/g, "-") + "@alma-plus";
    lines.push(
      "BEGIN:VEVENT",
      `UID:${uid}`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${toCalendarDate(a.due)}`,
      `DTEND;VALUE=DATE:${toCalendarDate(nextDay(a.end))}`,
      `SUMMARY:${escapeIcsText(buildEventTitle(a))}`,
      `DESCRIPTION:${escapeIcsText(buildEventDetails(a))}`,
      ...(a.link ? [`URL:${a.link}`] : []),
      "TRANSP:TRANSPARENT",
      "END:VEVENT"
    );
  }
  lines.push("END:VCALENDAR");
  return lines.map(foldIcsLine).join("\r\n") + "\r\n";
}

function exportIcs() {
  const table = findAssignmentsTable();
  if (!table) return;
  const assignments = getAllAssignments(table);
  if (!assignments.length) {
    alert("No assignments found to export.");
    return;
  }

  const blob = new Blob([buildIcs(assignments)], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `alma-assignments-${toCalendarDate(new Date())}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Built the same way as Alma's own rows: "Nov / 09" in the shaded due cell, a small
// bold class line, and the name at normal size. Alma's stylesheet does the rest.
function buildCustomRow(task, columnCount, nameIndex = -1, templateRow = null, statusIndex = -1, updatedIndex = -1) {
  const row = document.createElement("tr");
  row.dataset.almaPlusRow = "true";
  row.dataset.almaPlusId = task.id;
  const completed = Boolean(task.completed);
  const priorityValue = ["low", "high"].includes(task.priority) ? task.priority : "normal";
  row._almaPlusTask = { ...task, completed, priority: priorityValue };

  const dueDate = new Date(task.due + "T00:00:00");

  const dueCell = document.createElement("td");
  dueCell.dataset.sortableVal = String(Math.floor(dueDate.getTime() / 1000));
  const month = (d) => d.toLocaleDateString("en-US", { month: "short" });
  const day = (d) => String(d.getDate()).padStart(2, "0");
  const endDate = task.end && task.end > task.due ? new Date(task.end + "T00:00:00") : null;
  if (!endDate) {
    dueCell.append(month(dueDate), document.createElement("br"), day(dueDate));
  } else if (month(endDate) === month(dueDate) && endDate.getFullYear() === dueDate.getFullYear()) {
    dueCell.append(month(dueDate), document.createElement("br"), `${day(dueDate)}–${day(endDate)}`);
  } else {
    dueCell.append(`${month(dueDate)} ${day(dueDate)} –`, document.createElement("br"), `${month(endDate)} ${day(endDate)}`);
  }

  const nameCell = document.createElement("td");
  nameCell.className = "alma-plus-name-cell";
  nameCell.dataset.sortableVal = task.name;

  const classLine = document.createElement("small");
  classLine.className = "alma-plus-class";
  // On a class page the class is the whole page, so say "My task" (Alma shows the category there).
  classLine.textContent = isClassPage() ? "My task" : task.category || "My task";

  const title = document.createElement("a");
  title.href = "#";
  title.className = "alma-plus-title";
  if (completed) title.classList.add("alma-plus-completed-title");
  title.textContent = task.name;
  title.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openDetails(row._almaPlusTask);
  });

  nameCell.append(classLine, title);
  // Filled in below; sits on the right of the class line so the row stays Alma's height.

  // Like Alma's rows, the description only shows in the details popup.
  if (priorityValue !== "normal") {
    const metadata = document.createElement("small");
    metadata.className = "alma-plus-metadata";
    if (priorityValue === "high") metadata.classList.add("alma-plus-priority-high");
    metadata.textContent = `${priorityValue[0].toUpperCase()}${priorityValue.slice(1)} priority`;
    nameCell.appendChild(metadata);
  }

  const actions = document.createElement("small");
  actions.className = "alma-plus-task-actions";

  const actionLink = (text, label, onClick) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = text;
    btn.setAttribute("aria-label", label);
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await onClick();
    });
    return btn;
  };

  actions.append(
    actionLink(completed ? "Undo" : "Done", `Mark ${task.name} ${completed ? "not done" : "done"}`, async () => {
      await setTaskCompleted(task.id, !completed);
      renderCustomRows();
    }),
    actionLink("Remove", `Remove ${task.name}`, async () => {
      await deleteTask(task.id);
      renderCustomRows();
    })
  );
  nameCell.prepend(actions);
  if (completed) row.classList.add("alma-plus-completed-row");
  // Like Alma's rows: clicking anywhere on the row opens the task (not the buttons).
  row.classList.add("alma-plus-clickable");
  row.addEventListener("click", (e) => {
    if (e.target.closest("a, button, input, label, .alma-plus-clip")) return;
    openDetails(row._almaPlusTask);
  });

  // Same cell classes as Alma's rows in this table (class pages use "due" and "name").
  const nameAt = nameIndex > 0 ? nameIndex : columnCount - 1;
  if (templateRow?.cells[0]?.classList.contains("due")) dueCell.classList.add("due");
  if (templateRow?.cells[nameAt]?.classList.contains("name")) nameCell.classList.add("name");
  const headerCells = [...(templateRow?.closest("table")?.querySelectorAll("thead th") || [])];
  for (let i = 0; i < columnCount; i++) {
    const cell = i === 0 ? dueCell : i === nameAt ? nameCell : document.createElement("td");
    // The column's own class (weight, points, feedback, ...): on narrow screens like
    // an iPad, Alma hides some columns by class, and the task's cells must hide too.
    // Taken from the table's header (th.grade, th.points, ...), which every class
    // page has; Alma's row cells don't always have the same classes.
    const known = ["status", "grade", "weight", "points", "feedback", "updated"];
    const th = headerCells[i];
    const column = (th && known.find((k) => th.classList.contains(k))) || templateRow?.cells[i]?.classList[0];
    if (column && i !== 0 && i !== nameAt) cell.classList.add(column);
    row.appendChild(cell);
  }
  // The Past table has an Updated column: the day the task last changed.
  // Tasks saved before dates were tracked use their own (last) date instead.
  const changed = task.updated || `${task.end && task.end > task.due ? task.end : task.due}T00:00:00`;
  if (updatedIndex > 0 && row.cells[updatedIndex] && changed) {
    const cell = row.cells[updatedIndex];
    const d = new Date(changed);
    if (templateRow?.cells[updatedIndex]?.classList.contains("updated")) cell.classList.add("updated");
    cell.dataset.sortableVal = String(Math.floor(d.getTime() / 1000));
    cell.textContent = `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(-2)}`;
  }
  // Grade and Points columns (class pages), written like Alma's: "A (95%)" and "19/20".
  const score = taskScore(task);
  for (const cell of row.cells) {
    if (cell.classList.contains("grade") && score) {
      cell.dataset.sortableVal = String(score.percent);
      const small = document.createElement("small");
      small.className = "dimmed percent";
      small.textContent = `(${percentText(score.percent)})`;
      cell.append(`${score.letter} `, small);
    } else if (cell.classList.contains("points") && (score || task.outOf > 0)) {
      cell.textContent = score ? `${score.earned}/${score.possible}` : `–/${task.outOf}`;
    }
  }
  // The Past table has a Status column: Alma's green check if you marked the task
  // done, otherwise left empty (never "Missing").
  if (statusIndex > 0 && row.cells[statusIndex]) {
    const statusCell = row.cells[statusIndex];
    if (templateRow?.cells[statusIndex]?.classList.contains("status")) statusCell.classList.add("status");
    statusCell.style.textAlign = "center";
    statusCell.dataset.sortableVal = completed ? "0" : task.missing ? "2" : "1";
    if (completed || task.missing) {
      const icon = document.createElement("i");
      icon.className = completed ? "fa fa-check green" : "fa fa-ban red-orange";
      icon.title = completed ? "Done" : "Missing";
      statusCell.appendChild(icon);
    }
  }

  return row;
}

// A task is past once its last day (end date, or due date) is before today.
function todayString() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function isPastTask(task) {
  const last = task.end && task.end > task.due ? task.end : task.due;
  return last < todayString();
}

function getUpdatedColumnIndex(table) {
  const ths = [...(table?.querySelectorAll("thead th") || [])];
  return ths.findIndex((th) => th.classList.contains("updated") || /^updated$/i.test(th.textContent.trim()));
}

function getStatusColumnIndex(table) {
  const ths = [...(table?.querySelectorAll("thead th") || [])];
  return ths.findIndex((th) => th.classList.contains("status") || /^status$/i.test(th.textContent.trim()));
}

// Where tasks show:
//   To Do page: not done -> Upcoming Assignments. Missing -> Missing or Revision
//     Needed. Done, graded, or past its date -> off the To Do page (if it has a class page).
//   Class page: not done -> Upcoming list. Done, Missing or graded -> Past Assignments,
//     with Alma's green check or red mark, and its grade, % of grade and points.
function taskPlacements(tasks, classes = []) {
  const upcomingTable = findAssignmentsTable();
  const placements = [];
  if (isClassPage()) {
    const pastTable = document.querySelector(".student-assignments table.assignment-grades");
    const toPast = (t) => (t.completed || t.missing || taskScore(t)) && pastTable;
    if (upcomingTable) placements.push({ table: upcomingTable, tasks: tasks.filter((t) => !toPast(t)) });
    if (pastTable) placements.push({ table: pastTable, tasks: tasks.filter(toPast) });
    return placements;
  }
  // A done/past task needs a class page to move to. Tasks with no class (or a
  // class name that isn't one of yours) stay on the To Do page so they never vanish.
  const hasClassPage = (t) => Boolean(findClass(classes, t.category));
  const missingTable = document.querySelector("table.missing-assignments");
  const missing = (t) => t.missing && !t.completed && missingTable;
  const finished = (t) => (t.completed || taskScore(t) || isPastTask(t)) && hasClassPage(t);
  if (missingTable) placements.push({ table: missingTable, tasks: tasks.filter(missing) });
  if (upcomingTable) placements.push({ table: upcomingTable, tasks: tasks.filter((t) => !missing(t) && !finished(t)) });
  return placements;
}

function placeRows(table, tasks, withCalendar) {
  const tbody = getTbody(table);
  const sort = getActiveSort(table);
  const nameIndex = getNameColumnIndex(table);
  const statusIndex = getStatusColumnIndex(table);
  const updatedIndex = getUpdatedColumnIndex(table);
  const existingRows = [...tbody.querySelectorAll("tr:not([data-alma-plus-row])")];
  const columnCount =
    existingRows[0]?.cells.length ||
    table.querySelector("thead tr")?.cells.length ||
    2;

  // Order your own rows among themselves first, or two that land between the
  // same pair of Alma rows show up in the order they were added.
  const customRows = tasks
    .map((task) => {
      // With no Alma row to copy cell classes from, the header row has the same ones.
      const row = buildCustomRow(task, columnCount, nameIndex, existingRows[0] || table.querySelector("thead tr"), statusIndex, updatedIndex);
      return { row, value: getCellSortValue(row, sort.columnIndex) };
    })
    .sort((a, b) => compareSortValues(a.value, b.value, sort.numeric) * sort.direction);

  for (const { row, value: rowValue } of customRows) {
    const target = existingRows.find((r) => {
      const cmp = compareSortValues(rowValue, getCellSortValue(r, sort.columnIndex), sort.numeric);
      return cmp * sort.direction < 0;
    });
    if (target) target.before(row);
    else tbody.appendChild(row);
  }
  // Calendar buttons only in Upcoming lists, as before (not in Past or Missing).
  if (withCalendar) ensureCalendarButtons(tbody);
}

// ---- Teacher assignments: Keep on the To Do page ----
// Alma drops an assignment from Upcoming once its due date passes. Click "Keep"
// and Alma+ saves it, so it stays in the list (as its own row) after that. Once
// kept, the link says "Remove", which stops keeping it.
// { [assignmentId]: { name, className, due, href } }
// Synced with your other devices (Sync with iPad, background.js).
const KEPT_KEY = "almaPlusKept";
// Before 2.21.6 (not synced). Only kept if this device ran 2.21.2+, where you
// clicked Keep yourself (2.21.1 kept everything by itself).
const OLD_KEPT_KEY = "almaPlusKeptAssignments";
const OLD_KEPT_VERSION_KEY = "almaPlusKeptVersion";

async function loadKept() {
  const r = await chrome.storage.local.get([KEPT_KEY, OLD_KEPT_KEY, OLD_KEPT_VERSION_KEY]);
  let kept = r[KEPT_KEY] || {};
  if (r[OLD_KEPT_KEY] !== undefined || r[OLD_KEPT_VERSION_KEY] !== undefined) {
    if (r[OLD_KEPT_VERSION_KEY] === 2) {
      const now = new Date().toISOString();
      for (const [id, info] of Object.entries(r[OLD_KEPT_KEY] || {})) if (!kept[id]) kept[id] = { ...info, updated: now };
      await chrome.storage.local.set({ [KEPT_KEY]: kept });
    }
    await chrome.storage.local.remove([OLD_KEPT_KEY, OLD_KEPT_VERSION_KEY, "almaPlusHiddenAssignments"]);
  }
  return { kept };
}

function almaAssignmentId(row) {
  return row.querySelector("a[href*='/home/assignment/']")?.getAttribute("href").match(/\/home\/assignment\/([0-9a-f]+)/)?.[1] || null;
}

function keepActionLink(text, label, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = text;
  btn.setAttribute("aria-label", label);
  btn.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    await onClick();
  });
  return btn;
}

async function setKept(id, info) {
  const { kept } = await loadKept();
  if (info) kept[id] = { ...info, updated: new Date().toISOString() };
  else delete kept[id];
  await chrome.storage.local.set({ [KEPT_KEY]: kept });
}

// A small "Keep" (or "Remove" once kept) on the right of each of Alma's rows. It
// goes after Alma's class line, so that line stays bold and the paperclip stays put.
function ensureKeepActions(table, kept) {
  for (const row of getTbody(table).querySelectorAll("tr:not([data-alma-plus-row])")) {
    const id = almaAssignmentId(row);
    // The cell holding the assignment's name link (class pages have Grade etc. after it).
    // Alma's name cell (td.name); the Submit cell's upload button links to the assignment too.
    const links = [...row.querySelectorAll("a[href*='/home/assignment/']")];
    const cell = id && (row.querySelector("td.name") || links[links.length - 1]?.closest("td"));
    if (!cell) continue;
    const state = kept[id] ? "kept" : "not";
    const existing = cell.querySelector(":scope > .alma-plus-keep-actions");
    if (existing?.dataset.state === state) continue;
    existing?.remove();
    const actions = document.createElement("small");
    actions.className = "alma-plus-task-actions alma-plus-keep-actions";
    actions.dataset.state = state;
    actions.append(kept[id]
      ? keepActionLink("Remove", "Stop keeping this assignment", async () => {
        await setKept(id, null);
        renderCustomRows();
      })
      : keepActionLink("Keep", "Keep this assignment in the list after its due date", async () => {
        const a = getRowAssignment(row);
        // On a class page the small line is the category, so use the page's class.
        const className = isClassPage() ? currentClassName() : a?.category || "";
        await setKept(id, { name: a?.name || "", className, due: a ? toCalendarDate(a.due) : "", href: `/home/assignment/${id}` });
        renderCustomRows();
      }));
    const classLine = cell.querySelector(":scope > small:not(.alma-plus-keep-actions)");
    if (classLine) classLine.after(actions);
    else cell.appendChild(actions);
  }
}

// A kept assignment Alma no longer lists: its own row, built like Alma's, whose
// name opens Alma's assignment popup.
function buildKeptRow(id, info, columnCount, nameIndex) {
  const row = document.createElement("tr");
  row.dataset.almaPlusRow = "true";
  row.dataset.almaPlusKept = id;
  const due = info.due ? new Date(`${info.due.slice(0, 4)}-${info.due.slice(4, 6)}-${info.due.slice(6, 8)}T00:00:00`) : new Date();
  const dueCell = document.createElement("td");
  dueCell.className = "due";
  dueCell.dataset.sortableVal = String(Math.floor(due.getTime() / 1000));
  dueCell.append(due.toLocaleDateString("en-US", { month: "short" }), document.createElement("br"), String(due.getDate()).padStart(2, "0"));
  const nameCell = document.createElement("td");
  nameCell.className = "name";
  nameCell.dataset.sortableVal = info.name;
  const classLine = document.createElement("small");
  classLine.textContent = info.className || "";
  const link = document.createElement("a");
  link.href = info.href;
  link.dataset.almaModal = "StudentAssignmentDetailsModal";
  link.textContent = info.name;
  const actions = document.createElement("small");
  actions.className = "alma-plus-task-actions";
  actions.className = "alma-plus-task-actions alma-plus-keep-actions";
  actions.append(keepActionLink("Remove", `Stop keeping ${info.name}`, async () => {
    await setKept(id, null);
    renderCustomRows();
  }));
  nameCell.append(classLine, actions, " ", link);
  row.classList.add("alma-plus-clickable");
  row.addEventListener("click", (e) => {
    if (!e.target.closest("a, button")) link.click();
  });
  const nameAt = nameIndex > 0 ? nameIndex : columnCount - 1;
  for (let i = 0; i < columnCount; i++) row.appendChild(i === 0 ? dueCell : i === nameAt ? nameCell : document.createElement("td"));
  return row;
}

function placeKeptRows(table, kept) {
  const tbody = getTbody(table);
  // Not when Alma still lists it anywhere on the page (Upcoming or Missing).
  const listed = new Set([...document.querySelectorAll("tr:not([data-alma-plus-row])")].map(almaAssignmentId).filter(Boolean));
  const nameIndex = getNameColumnIndex(table);
  const columnCount = tbody.querySelector("tr:not([data-alma-plus-row])")?.cells.length || table.querySelector("thead tr")?.cells.length || 2;
  const rows = Object.entries(kept)
    .filter(([id]) => !listed.has(id))
    .map(([id, info]) => buildKeptRow(id, info, columnCount, nameIndex))
    .sort((a, b) => Number(a.cells[0].dataset.sortableVal) - Number(b.cells[0].dataset.sortableVal));
  // Past ones go at the top, the way the list is sorted by due date.
  tbody.prepend(...rows);
  return rows.length;
}

// Class page "Category Totals": your graded tasks count toward their category,
// the same way Alma counts (points earned / points possible in the category).
// Alma's own numbers come from its Past Assignments rows; with no graded tasks
// a box shows exactly what Alma shows.
function updateCategoryTotals(tasks) {
  const box = document.querySelector(".category-totals");
  if (!box) return;
  const key = (t) => t.replace(/\s+/g, " ").trim().toLowerCase();
  const alma = {};
  for (const r of document.querySelectorAll("table.assignment-grades tbody tr:not([data-alma-plus-row])")) {
    const cat = r.querySelector("td.name small")?.textContent;
    const m = r.querySelector("td.points")?.textContent.match(/([\d.]+)\s*\/\s*([\d.]+)/);
    if (!cat || !m) continue;
    const a = (alma[key(cat)] = alma[key(cat)] || [0, 0]);
    a[0] += Number(m[1]);
    a[1] += Number(m[2]);
  }
  const mine = {};
  for (const t of tasks) {
    const sc = taskScore(t);
    if (!sc || !t.type) continue;
    const a = (mine[key(t.type)] = mine[key(t.type)] || [0, 0]);
    a[0] += sc.earned;
    a[1] += sc.possible;
  }
  // A category Alma doesn't list yet (no assignments in it) gets the weight the
  // listed ones leave over (e.g. they add up to 90% -> 10%), if it's the only one.
  const realBoxes = [...box.querySelectorAll(".category-total:not(.alma-plus-category-total)")];
  const listedWeight = realBoxes.reduce((n, c) => n + (parseFloat(c.querySelector(".weight")?.textContent) || 0), 0);
  const newCats = Object.keys(mine).filter((c) => !realBoxes.some((b) => key(b.querySelector(".name")?.textContent || "") === c));
  const leftover = newCats.length === 1 && listedWeight > 0 && listedWeight < 100 ? Math.round((100 - listedWeight) * 10) / 10 : null;
  // "% of Grade" on task rows, worked out like Alma: the category's weight
  // (e.g. "15% of Final Grade") × the task's points ÷ all points in the category.
  for (const row of document.querySelectorAll("tr[data-alma-plus-row]")) {
    const t = row._almaPlusTask;
    const cell = row.querySelector("td.weight");
    if (!t || !cell) continue;
    cell.textContent = "";
    const cat = t.type && key(t.type);
    const el = cat && [...box.querySelectorAll(".category-total:not(.alma-plus-category-total)")].find((c) => key(c.querySelector(".name")?.textContent || "") === cat);
    const weight = el ? parseFloat(el.querySelector(".weight")?.textContent) : newCats.includes(cat) ? leftover : NaN;
    const total = (alma[cat]?.[1] || 0) + (mine[cat]?.[1] || 0) + (taskScore(t) ? 0 : t.outOf || 0);
    if (!(weight >= 0) || !(t.outOf > 0) || !total) continue;
    cell.textContent = `${Math.round((weight * t.outOf / total) * 10) / 10}%`;
  }
  // Put every box back the way Alma had it, then add your tasks in.
  box.querySelectorAll(".alma-plus-category-total").forEach((el) => el.remove());
  for (const el of box.querySelectorAll(".category-total")) {
    const score = el.querySelector(".score");
    if (score && el.dataset.almaPlusOriginal !== undefined) score.innerHTML = el.dataset.almaPlusOriginal;
    delete el.dataset.almaPlusOriginal;
  }
  const setScore = (score, earned, possible) => {
    const p = (100 * earned) / possible;
    const small = document.createElement("small");
    small.className = "dimmed percent";
    small.textContent = `(${percentText(p)})`;
    score.replaceChildren(`${letterFor(p)} `, small);
    score.title = "Includes your own tasks (Alma+)";
  };
  for (const [cat, [earned, possible]] of Object.entries(mine)) {
    const el = [...box.querySelectorAll(".category-total")].find((c) => key(c.querySelector(".name")?.textContent || "") === cat);
    if (el) {
      const score = el.querySelector(".score");
      if (!score) continue;
      el.dataset.almaPlusOriginal = score.innerHTML;
      const [ae, ap] = alma[cat] || [0, 0];
      setScore(score, ae + earned, ap + possible);
    } else {
      // A category Alma doesn't list yet: its own box, built like Alma's.
      const div = document.createElement("div");
      div.className = "category-total alma-plus-category-total";
      const name = document.createElement("h5");
      name.className = "name";
      name.textContent = tasks.find((t) => t.type && key(t.type) === cat).type.toUpperCase();
      const score = document.createElement("span");
      score.className = "score";
      setScore(score, earned, possible);
      if (leftover !== null) {
        const w = document.createElement("span");
        w.className = "weight dimmed";
        w.textContent = `${leftover}% of Final Grade`;
        w.title = "The part of your grade the other categories leave over (Alma+)";
        div.append(w, " ");
      }
      div.append(name, " ", score);
      box.appendChild(div);
    }
  }
}

let lastRenderKey = "";

async function renderCustomRows() {
  const upcomingTable = findAssignmentsTable();
  const tasks = tasksOnThisPage() ? (await loadTasks()).filter(taskBelongsHere) : [];
  const classes = isClassPage() ? [] : await getClasses();
  const placements = taskPlacements(tasks, classes);
  // Keep / Remove on teacher assignments. To Do page: Upcoming, plus rows for kept
  // ones Alma dropped. Class pages: Upcoming and Past, so an assignment that's
  // already gone from the To Do page can be kept and brought back there.
  const keepHere = !isClassPage() && upcomingTable;
  const keepTables = isClassPage()
    ? [upcomingTable, document.querySelector(".student-assignments table.assignment-grades")].filter(Boolean)
    : keepHere ? [upcomingTable] : [];
  const { kept } = keepTables.length ? await loadKept() : { kept: {} };
  for (const t of keepTables) ensureKeepActions(t, kept);

  // Nothing about the tasks or tables changed and every row is still on the
  // page: leave the rows alone (rebuilding them on every page change was the lag).
  const tables = [...document.querySelectorAll("table")];
  const key = JSON.stringify([
    activeFilter,
    kept,
    placements.map(({ table, tasks: here }) => [tables.indexOf(table), getActiveSort(table), here]),
  ]);
  const listedIds = keepHere
    ? new Set([...document.querySelectorAll("tr:not([data-alma-plus-row])")].map(almaAssignmentId))
    : new Set();
  const expectedRows = placements.reduce((n, pl) => n + pl.tasks.length, 0) +
    Object.keys(kept).filter((id) => !listedIds.has(id)).length;
  const presentRows = [...document.querySelectorAll("tr[data-alma-plus-row]")]
    .filter((r) => placements.some((pl) => pl.table.contains(r))).length;
  if (key === lastRenderKey && presentRows === expectedRows &&
      document.querySelectorAll("tr[data-alma-plus-row]").length === expectedRows) {
    return;
  }
  lastRenderKey = key;

  bodyObserver?.disconnect();
  try {
    document.querySelectorAll("tr[data-alma-plus-row]").forEach((el) => el.remove());
    for (const { table, tasks: here } of placements) placeRows(table, here, table === upcomingTable);
    if (keepHere) placeKeptRows(upcomingTable, kept);
    if (upcomingTable) applyAssignmentFilter(getTbody(upcomingTable));
    if (isClassPage()) updateCategoryTotals(tasks);
    // Paperclip counts on task rows (materials.js).
    if (typeof refreshAttachmentClips === "function") refreshAttachmentClips();
  } finally {
    bodyObserver?.observe(document.body, { childList: true, subtree: true });
  }
}

function buildAddButton() {
  const btn = document.createElement("button");
  btn.id = "alma-plus-add-btn";
  btn.type = "button";
  btn.textContent = "+ Add my own task";
  btn.addEventListener("click", () => openModal());
  return btn;
}

function buildExportButton() {
  const btn = document.createElement("button");
  btn.id = "alma-plus-export-btn";
  btn.type = "button";
  btn.textContent = "Export to calendar (.ics)";
  btn.title = "Download all assignments as a calendar file you can import into Google Calendar";
  btn.addEventListener("click", exportIcs);
  return btn;
}

function buildBackupButton() {
  const btn = document.createElement("button");
  btn.id = "alma-plus-backup-btn";
  btn.type = "button";
  btn.textContent = "Back up tasks";
  btn.title = "Download your custom tasks as a JSON backup";
  btn.addEventListener("click", exportTaskBackup);
  return btn;
}

function buildImportButton() {
  const btn = document.createElement("button");
  btn.id = "alma-plus-import-btn";
  btn.type = "button";
  btn.textContent = "Restore tasks";
  btn.title = "Import custom tasks from a JSON backup";
  btn.addEventListener("click", () => document.getElementById("alma-plus-import-input").click());
  return btn;
}

function buildFilter() {
  const label = document.createElement("label");
  label.id = "alma-plus-filter-label";
  label.textContent = "Show: ";
  const select = document.createElement("select");
  select.id = "alma-plus-filter";
  for (const [value, text] of [
    ["all", "All assignments"],
    ["today", "Due today"],
    ["week", "Due this week"],
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    select.appendChild(option);
  }
  select.value = activeFilter;
  select.addEventListener("change", () => {
    activeFilter = select.value;
    const table = findAssignmentsTable();
    if (table) applyAssignmentFilter(getTbody(table));
  });
  label.appendChild(select);
  return label;
}

function applyAssignmentFilter(tbody) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekStart = new Date(today);
  weekStart.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekStart.getDate() + 7);

  for (const row of tbody.rows) {
    const assignment = getRowAssignment(row);
    if (!assignment) continue;
    const dayOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const start = dayOf(assignment.due);
    const end = dayOf(assignment.end);
    const show = activeFilter === "all" ||
      (activeFilter === "today" && start <= today && end >= today) ||
      (activeFilter === "week" && start < weekEnd && end >= weekStart) ||
      (activeFilter === "overdue" && end < today);
    row.hidden = !show;
  }
}

async function exportTaskBackup() {
  const tasks = await loadTasks();
  const backup = {
    format: BACKUP_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    tasks,
  };
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `alma-plus-tasks-${toCalendarDate(new Date())}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importTaskBackup(file) {
  let backup;
  try {
    backup = JSON.parse(await file.text());
  } catch (error) {
    alert(`Could not read the backup file: ${error.message}`);
    return;
  }

  if (!backup || backup.format !== BACKUP_FORMAT || backup.version !== 1 || !Array.isArray(backup.tasks)) {
    alert("This is not a supported Alma+ task backup.");
    return;
  }

  const importedTasks = backup.tasks.map(normalizeTask);
  if (importedTasks.some((task) => !task)) {
    alert("The backup contains an invalid task. No tasks were imported.");
    return;
  }

  await withTasksLock(async () => {
    const currentTasks = await loadTasks();
    const ids = new Set(currentTasks.map((task) => task.id));
    const mergedTasks = [...currentTasks];
    for (const task of importedTasks) {
      const id = ids.has(task.id) ? crypto.randomUUID() : task.id;
      ids.add(id);
      mergedTasks.push({ ...task, id });
    }
    await saveTasks(mergedTasks);
  });
  alert(`Restored ${importedTasks.length} task${importedTasks.length === 1 ? "" : "s"}. Existing tasks were kept.`);
  renderCustomRows();
}

function buildImportInput() {
  const input = document.createElement("input");
  input.id = "alma-plus-import-input";
  input.type = "file";
  input.accept = "application/json,.json";
  input.hidden = true;
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (file) await importTaskBackup(file);
    input.value = "";
  });
  return input;
}

function ensureAddButton() {
  if (!tasksOnThisPage()) return;
  const table = findAssignmentsTable();
  if (table && !document.getElementById("alma-plus-add-btn")) {
    const toolbar = document.createElement("div");
    toolbar.id = "alma-plus-toolbar";
    toolbar.appendChild(buildAddButton());
    if (!settings.toolbarExtras) {
      table.before(toolbar);
      return;
    }
    toolbar.appendChild(buildExportButton());
    toolbar.appendChild(buildBackupButton());
    toolbar.appendChild(buildImportButton());
    toolbar.appendChild(buildFilter());
    table.before(toolbar);
    table.before(buildImportInput());
  }
}

// While one of our windows is open the page behind it stays still, as with
// Alma's own popups (they set overflow: hidden on the body the same way).
let scrollLocks = 0;
let savedBodyOverflow = "";
function lockPageScroll() {
  if (scrollLocks++ === 0) {
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
}
function unlockPageScroll() {
  if (scrollLocks > 0 && --scrollLocks === 0) {
    document.body.style.overflow = savedBodyOverflow;
  }
}

// Alma's Classes page lists every class with its teacher ("Bai, Samuel").
// Fetched once per page load and used for the popup's "Class • Teacher" line
// and for class name suggestions in the add-task window.
let classesPromise = null;
function getClasses() {
  if (!classesPromise) {
    classesPromise = fetch("/home/schedule", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.text() : ""))
      .then((html) => {
        const doc = new DOMParser().parseFromString(html, "text/html");
        return [...doc.querySelectorAll("table.current-classes tr.result-set-item")].map((tr) => {
          const link = tr.querySelector("th.name a");
          const raw = tr.querySelector("td.teacher")?.textContent.replace(/\s+/g, " ").trim() || "";
          // "Bai, Samuel" -> "Samuel Bai", the way Alma's popup shows it
          const [last, first] = raw.split(", ");
          return {
            name: link?.textContent.trim() || "",
            url: (link?.getAttribute("href") || "").split("?")[0],
            teacher: first ? `${first} ${last}` : raw,
            messageUrl: tr.querySelector("td.teacher a.send-msg")?.getAttribute("href") || "",
          };
        }).filter((c) => c.name);
      })
      .catch(() => []);
  }
  return classesPromise;
}

// A class's grade categories ("Homework", "Participation and Behavior"...), read
// from its class page: the category totals, plus any category an assignment uses.
// How much of the final grade a task is worth, like Alma's "% of grade": the
// category's weight × the task's points ÷ all points in the category (Alma's
// graded assignments plus your graded tasks). null if it can't be worked out.
const classGradeInfo = {};
async function taskPercentOfGrade(task) {
  if (!task.type || !(task.outOf > 0)) return null;
  const match = findClass(await getClasses(), task.category);
  if (!match?.url) return null;
  if (!classGradeInfo[match.url]) {
    classGradeInfo[match.url] = fetch(match.url, { credentials: "same-origin" })
      .then((r) => (r.ok ? r.text() : ""))
      .then((html) => {
        const doc = new DOMParser().parseFromString(html, "text/html");
        const key = (t) => t.replace(/\s+/g, " ").trim().toLowerCase();
        const weights = {};
        for (const c of doc.querySelectorAll(".category-total")) {
          const w = parseFloat(c.querySelector(".weight")?.textContent);
          if (w >= 0) weights[key(c.querySelector(".name")?.textContent || "")] = w;
        }
        const possible = {};
        for (const r of doc.querySelectorAll("table.assignment-grades tbody tr")) {
          const cat = r.querySelector("td.name small")?.textContent;
          const m = r.querySelector("td.points")?.textContent.match(/([\d.]+)\s*\/\s*([\d.]+)/);
          if (cat && m) possible[key(cat)] = (possible[key(cat)] || 0) + Number(m[2]);
        }
        return { weights, possible, key };
      })
      .catch(() => null);
  }
  const info = await classGradeInfo[match.url];
  if (!info) return null;
  const cat = info.key(task.type);
  if (!(cat in info.weights)) {
    // Not listed yet: the weight the listed categories leave over.
    const listed = Object.values(info.weights).reduce((n, w) => n + w, 0);
    if (!(listed > 0 && listed < 100)) return null;
    info.weights[cat] = Math.round((100 - listed) * 10) / 10;
  }
  const sameClass = (t) => (t.category || "").trim().toLowerCase() === (task.category || "").trim().toLowerCase();
  const mine = (await loadTasks()).filter((t) => sameClass(t) && t.type && info.key(t.type) === cat && taskScore(t))
    .reduce((n, t) => n + t.outOf, 0);
  const total = (info.possible[cat] || 0) + mine + (taskScore(task) ? 0 : task.outOf);
  return total ? Math.round((info.weights[cat] * task.outOf / total) * 10) / 10 : null;
}

const classCategories = {}; // class url -> Promise<string[]>
async function getClassCategories(className) {
  const match = findClass(await getClasses(), className);
  if (!match?.url) return [];
  if (!classCategories[match.url]) {
    classCategories[match.url] = fetch(match.url, { credentials: "same-origin" })
      .then((r) => (r.ok ? r.text() : ""))
      .then((html) => {
        const doc = new DOMParser().parseFromString(html, "text/html");
        const names = [
          ...[...doc.querySelectorAll(".category-totals .category-total .name")].map((n) => n.textContent),
          ...[...doc.querySelectorAll("td.name small")].map((n) => n.textContent),
        ].map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean);
        return [...new Set(names)];
      })
      .catch(() => []);
  }
  return classCategories[match.url];
}

function findClass(classes, name) {
  const key = (name || "").trim().toLowerCase();
  return key ? classes.find((c) => c.name.toLowerCase() === key) : undefined;
}

function openModal(existingTask = null, preset = {}) {
  if (document.getElementById("alma-plus-modal-overlay")) return;

  // Built like Alma's own form windows (New Message): dark header bar with a
  // close button, gray rounded boxes with bold field labels, Cancel + green button.
  const overlay = document.createElement("div");
  overlay.id = "alma-plus-modal-overlay";

  const modal = document.createElement("div");
  modal.id = "alma-plus-modal";
  modal.className = "alma-message-modal alma-modal alma-modal-base yui3-widget yui3-panel alma-plus-form";
  modal.setAttribute("role", "dialog");
  modal.innerHTML = `
    <div class="yui3-panel-content yui3-widget-stdmod">
      <div class="yui3-widget-hd"><span class="alma-plus-form-title">Add Task</span><span class="yui3-widget-buttons"><button type="button" class="yui3-button yui3-button-close" id="alma-plus-close">Close</button></span></div>
      <div class="yui3-widget-bd">
        <form class="pure-form" novalidate>
          <section class="container pure-form-stacked">
            <div class="section">
              <label class="section-label" for="alma-plus-input-name">Task Name:</label>
              <input type="text" class="pure-input-1" id="alma-plus-input-name" placeholder="e.g. Study for chem quiz">
            </div>
            <div class="section">
              <label class="section-label" for="alma-plus-input-category">Class:</label>
              <input type="text" class="pure-input-1" id="alma-plus-input-category" list="alma-plus-class-list" autocomplete="off" placeholder="e.g. P4 Algebra 1">
              <datalist id="alma-plus-class-list"></datalist>
            </div>
            <div class="section">
              <label class="section-label" for="alma-plus-input-type">Category:</label>
              <input type="text" class="pure-input-1" id="alma-plus-input-type" list="alma-plus-type-list" autocomplete="off" placeholder="e.g. Homework (optional)">
              <datalist id="alma-plus-type-list"></datalist>
            </div>
            <div class="section">
              <label class="section-label" for="alma-plus-input-points">Points:</label>
              <span class="alma-plus-points-inputs">
                <input type="number" min="0" step="any" inputmode="decimal" id="alma-plus-input-points" placeholder="Score" aria-label="Points you got">
                <span>out of</span>
                <input type="number" min="0" step="any" inputmode="decimal" id="alma-plus-input-outof" placeholder="Total" aria-label="Points possible">
              </span>
            </div>
          </section>
          <section class="container pure-form-stacked message-container">
            <div class="section">
              <label class="section-label" for="alma-plus-input-notes">Description:</label>
              <textarea class="pure-input-1" id="alma-plus-input-notes" rows="5" placeholder="Details, instructions, links..."></textarea>
            </div>
            <div class="section">
              <label class="section-label" for="alma-plus-input-status">Status:</label>
              <select class="pure-input-1" id="alma-plus-input-status">
                <option value="todo">Not done</option>
                <option value="done">Done (green check)</option>
                <option value="missing">Missing (red mark)</option>
              </select>
            </div>
            <div class="section">
              <label class="section-label" for="alma-plus-input-priority">Priority:</label>
              <select class="pure-input-1" id="alma-plus-input-priority">
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
              </select>
            </div>
            <div class="section">
              <label class="section-label" for="alma-plus-input-date">Due Date:</label>
              <input type="date" class="pure-input-1" id="alma-plus-input-date">
            </div>
            <div class="section">
              <label class="section-label" for="alma-plus-input-end">End Date:</label>
              <p class="helper">Only for tasks that last more than one day.</p>
              <input type="date" class="pure-input-1" id="alma-plus-input-end">
            </div>
          </section>
          <div class="buttons">
            <button type="button" id="alma-plus-cancel" class="pure-button pure-button-link">Cancel</button>
            <button type="submit" id="alma-plus-save" class="pure-button pure-button-primary">Add</button>
          </div>
        </form>
      </div>
    </div>
  `;

  document.body.append(overlay, modal);
  lockPageScroll();
  const closeOnEscape = (e) => {
    if (e.key === "Escape") closeModal();
  };
  const closeModal = () => {
    if (!existingTask && !saved && typeof removeOwnerAttachments === "function") removeOwnerAttachments("__tasks__", taskId);
    overlay.remove();
    modal.remove();
    document.removeEventListener("keydown", closeOnEscape);
    unlockPageScroll();
  };
  document.addEventListener("keydown", closeOnEscape);
  modal.querySelector("#alma-plus-close").addEventListener("click", closeModal);

  modal.querySelector(".alma-plus-form-title").textContent = existingTask ? "Edit Task" : "Add Task";
  modal.querySelector("#alma-plus-save").textContent = existingTask ? "Save" : "Add";
  modal.querySelector("#alma-plus-input-name").value = existingTask?.name || "";
  modal.querySelector("#alma-plus-input-category").value =
    existingTask?.category || (isClassPage() ? currentClassName() : "");
  getClasses().then((classes) => {
    const list = modal.querySelector("#alma-plus-class-list");
    for (const c of classes) {
      const option = document.createElement("option");
      option.value = c.name;
      list.appendChild(option);
    }
  });
  // Category: type anything. Suggestions are the class's categories Alma shows
  // (Alma only lists ones that already have assignments or grades) plus ones
  // you used before on tasks of that class. They change with the class.
  const typeInput = modal.querySelector("#alma-plus-input-type");
  const typeList = modal.querySelector("#alma-plus-type-list");
  const classInput = modal.querySelector("#alma-plus-input-category");
  typeInput.value = existingTask?.type || "";
  modal.querySelector("#alma-plus-input-points").value = existingTask?.points ?? "";
  modal.querySelector("#alma-plus-input-outof").value = existingTask?.outOf ?? "";
  // A score of 0 is always Missing (red mark).
  modal.querySelector("#alma-plus-input-points").addEventListener("input", (e) => {
    if (e.target.value.trim() !== "" && Number(e.target.value) === 0) modal.querySelector("#alma-plus-input-status").value = "missing";
  });
  const fillTypes = async () => {
    const className = classInput.value;
    const key = className.trim().toLowerCase();
    const [fromAlma, tasks] = await Promise.all([getClassCategories(className), loadTasks()]);
    if (classInput.value !== className) return; // class changed meanwhile
    const used = tasks.filter((t) => t.type && (t.category || "").trim().toLowerCase() === key).map((t) => t.type);
    const names = [...new Set([...fromAlma, ...used])];
    typeList.replaceChildren(...names.map((n) => new Option(n, n)));
  };
  classInput.addEventListener("change", fillTypes);
  classInput.addEventListener("input", fillTypes);
  fillTypes();
  modal.querySelector("#alma-plus-input-notes").value = existingTask?.notes || "";
  modal.querySelector("#alma-plus-input-priority").value = existingTask?.priority || "normal";
  modal.querySelector("#alma-plus-input-status").value = existingTask?.completed ? "done" : existingTask?.missing ? "missing" : "todo";
  modal.querySelector("#alma-plus-input-date").value = existingTask?.due || preset.due || "";
  modal.querySelector("#alma-plus-input-end").value = existingTask?.end || "";

  // "Resources:" right under the description, like the teacher's assignment form:
  // Upload File / Add from Drive / Add Link (materials.js). A new task gets its id
  // now so files can be added before it's saved; Cancel throws those files away.
  const taskId = existingTask?.id || crypto.randomUUID();
  let saved = false;
  if (settings.attachments && typeof buildAttachedSection === "function") {
    const resources = buildAttachedSection("__tasks__", taskId, existingTask?.name || "", "Resources:");
    modal.querySelector("#alma-plus-input-notes").closest(".section").after(resources);
  }

  overlay.addEventListener("click", closeModal);
  modal.querySelector("#alma-plus-cancel").addEventListener("click", closeModal);
  modal.querySelector("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = modal.querySelector("#alma-plus-input-name").value.trim();
    const category = modal.querySelector("#alma-plus-input-category").value.trim();
    const type = modal.querySelector("#alma-plus-input-type").value.trim();
    const notes = modal.querySelector("#alma-plus-input-notes").value.trim();
    const priority = modal.querySelector("#alma-plus-input-priority").value;
    const due = modal.querySelector("#alma-plus-input-date").value;
    let end = modal.querySelector("#alma-plus-input-end").value;

    if (!name || !due || !isValidDate(due)) {
      alert("Please enter a task name and a valid due date.");
      return;
    }
    if (end && (!isValidDate(end) || end < due)) {
      alert("The end date has to be on or after the due date.");
      return;
    }
    if (end === due) end = "";
    const pointsText = modal.querySelector("#alma-plus-input-points").value.trim();
    const outOfText = modal.querySelector("#alma-plus-input-outof").value.trim();
    if ((pointsText && !isPoints(pointsText)) || (outOfText && !(isPoints(outOfText) && Number(outOfText) > 0))) {
      alert("Points have to be numbers, and \"out of\" has to be more than 0.");
      return;
    }

    const task = {
      ...(existingTask || {}),
      name,
      category,
      type,
      notes,
      priority,
      due,
      end,
      completed: modal.querySelector("#alma-plus-input-status").value === "done",
      missing: modal.querySelector("#alma-plus-input-status").value === "missing",
      points: pointsText === "" ? undefined : Number(pointsText),
      outOf: outOfText === "" ? undefined : Number(outOfText),
    };
    if (task.points === undefined) delete task.points;
    if (task.outOf === undefined) delete task.outOf;
    if (existingTask) await updateTask(task);
    else await addTask({ ...task, id: taskId });
    saved = true;
    closeModal();
    renderCustomRows();
  });

  modal.querySelector("#alma-plus-input-name").focus();
}

// The details popup reuses the classes of Alma's own "Assignment Details" popup,
// so Alma's stylesheet gives it the same header bar, fonts and spacing.
function formatShortDate(value) {
  const d = new Date(value + "T00:00:00");
  return `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(-2)}`;
}

function closeDetails() {
  const panel = document.getElementById("alma-plus-details");
  if (!panel) return;
  document.getElementById("alma-plus-details-overlay")?.remove();
  panel.remove();
  unlockPageScroll();
  document.removeEventListener("keydown", closeDetailsOnEscape);
}

function closeDetailsOnEscape(e) {
  if (e.key === "Escape") closeDetails();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Description paragraph like Alma's: keeps line breaks and makes web links clickable.
function buildDescription(text) {
  const p = el("p", "alma-plus-details-notes");
  const urlPattern = /https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]]/g;
  let last = 0;
  for (const match of text.matchAll(urlPattern)) {
    p.append(text.slice(last, match.index));
    const a = el("a", "", match[0]);
    a.href = match[0];
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    p.appendChild(a);
    last = match.index + match[0].length;
  }
  p.append(text.slice(last));
  return p;
}

function openDetails(task) {
  closeDetails();
  const completed = Boolean(task.completed);
  const priority = ["low", "high"].includes(task.priority) ? task.priority : "normal";

  const overlay = el("div");
  overlay.id = "alma-plus-details-overlay";
  overlay.addEventListener("click", closeDetails);

  const panel = el("div", "alma-student-assignment-details-modal alma-modal-base yui3-widget yui3-panel alma-plus-details");
  panel.id = "alma-plus-details";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Task Details");

  const content = el("div", "yui3-panel-content yui3-widget-stdmod");
  // Starts as Alma's loading state ("One moment please…" and a spinning wheel),
  // then switches to the details, the way Alma's own popup does.
  const hd = el("div", "yui3-widget-hd");
  const hdText = document.createTextNode("One moment please…");
  hd.appendChild(hdText);
  const buttons = el("span", "yui3-widget-buttons");
  const close = el("button", "yui3-button yui3-button-close", "Close");
  close.type = "button";
  close.addEventListener("click", closeDetails);
  buttons.appendChild(close);
  hd.appendChild(buttons);

  const bd = el("div", "yui3-widget-bd");
  const loading = el("div", "alma-plus-details-loading");
  const spinner = el("i", "fa fa-spinner fa-spin fa-4x");
  spinner.setAttribute("aria-hidden", "true");
  loading.appendChild(spinner);
  const header = el("header");
  const classDiv = el("div", "class");
  const assignment = el("div", "assignment");
  assignment.appendChild(el("h3", "assignment-name", task.name));
  // "My task" already shows on the class line when there's no class.
  const typeText = [
    task.type || "",
    task.category ? "My task" : "",
    priority === "normal" ? "" : `${priority[0].toUpperCase()}${priority.slice(1)} priority`,
  ].filter(Boolean).join(" · ");
  if (typeText) assignment.appendChild(el("span", "assignment-type", typeText));
  header.append(classDiv, assignment);

  const dl = el("dl", "simple");
  const addRow = (label, value) => {
    dl.appendChild(el("dt", "", label));
    dl.appendChild(document.createTextNode(" "));
    const dd = el("dd");
    dd.appendChild(el("strong", "", value));
    dl.appendChild(dd);
  };
  // Status like Alma's: green check / red mark before the word.
  {
    dl.appendChild(el("dt", "", "Status:"));
    dl.appendChild(document.createTextNode(" "));
    const strong = el("strong");
    if (completed || task.missing) {
      const icon = el("i", completed ? "fa fa-check green" : "fa fa-ban red-orange");
      icon.setAttribute("aria-hidden", "true");
      strong.append(icon, " ");
    }
    strong.append(completed ? "Done" : task.missing ? "Missing" : "Not done");
    const dd = el("dd");
    dd.appendChild(strong);
    dl.appendChild(dd);
  }
  const hasRange = task.end && task.end > task.due;
  addRow(hasRange ? "Dates:" : "Due:",
    hasRange ? `${formatShortDate(task.due)} – ${formatShortDate(task.end)}` : formatShortDate(task.due));
  const score = taskScore(task);
  // "Points: 18/20 (7.5% of grade)", like Alma's popup (score in bold).
  if (task.outOf > 0) {
    dl.appendChild(el("dt", "", "Points:"));
    dl.appendChild(document.createTextNode(" "));
    const dd = el("dd");
    dd.append(el("strong", "", isPoints(task.points) ? String(task.points) : "–"), `/${task.outOf}`);
    dl.appendChild(dd);
    // On the class page the row already shows it; elsewhere, work it out.
    const shown = document.querySelector(`tr[data-alma-plus-id="${CSS.escape(task.id)}"] td.weight`)?.textContent.trim();
    (shown ? Promise.resolve(parseFloat(shown)) : taskPercentOfGrade(task))
      .then((pct) => { if (pct !== null && !Number.isNaN(pct)) dd.append(` (${pct}% of grade)`); });
  }

  // Graded: Alma's grade box above the details ("A (90%)", Last Updated).
  const gradeBox = score ? (() => {
    const box = el("div", "grade");
    const sc = el("div", "score", `${score.letter} `);
    sc.appendChild(el("small", "dimmed percent", `(${percentText(score.percent)})`));
    const meta = el("div", "meta");
    if (task.updated) {
      const d = new Date(task.updated);
      meta.appendChild(el("em", "updated", `Last Updated: ${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(-2)}, ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`));
    }
    box.append(sc, meta);
    return box;
  })() : null;
  const details = gradeBox ? [header, gradeBox, dl] : [header, dl];
  if (task.notes) details.push(buildDescription(task.notes));
  // The task's files show as "Resources:" under Due, like a teacher's Resources
  // (materials.js). You add or remove them in Edit Task.
  const resources = settings.attachments && typeof attachmentsFor === "function"
    ? attachmentsFor("__tasks__", task.id).then((all) => {
      const items = all.filter(isTaskResource);
      if (!items.length) return;
      dl.appendChild(el("dt", "", "Resources:"));
      dl.appendChild(document.createTextNode(" "));
      const dd = el("dd", "alma-plus-resources");
      dd.appendChild(buildResourceChips(items));
      dl.appendChild(dd);
    }).catch(() => {})
    : null;
  // "My notes" with Add Note, like Alma assignments get (materials.js).
  if (settings.notes && typeof buildNotesSection === "function") details.push(buildNotesSection(task.id));
  // Attached files with Upload File / Add from Drive / Add Link, like Alma assignments.
  if (settings.attachments && typeof buildAttachedSection === "function") details.push(buildAttachedSection("__tasks__", task.id, task.name));
  // Edit sits at the right of the gray title area, next to the task name.
  const editBtn = el("button", "pure-button alma-plus-task-edit");
  editBtn.type = "button";
  const pencil = el("i", "fa fa-pencil-alt");
  pencil.setAttribute("aria-hidden", "true");
  editBtn.append(pencil, " Edit");
  editBtn.addEventListener("click", () => {
    closeDetails();
    openModal(task);
  });
  header.appendChild(editBtn);
  bd.appendChild(loading);
  // Like Alma's popup: "P4 Algebra 1 • Simon Pei", the class name linking to the class.
  const minimumWait = new Promise((resolve) => setTimeout(resolve, 500));
  const classesOrGiveUp = Promise.race([getClasses(), new Promise((resolve) => setTimeout(() => resolve([]), 3000))]);
  Promise.all([classesOrGiveUp, minimumWait, resources]).then(([classes]) => {
    if (!panel.isConnected) return;
    const h3 = el("h3");
    const match = findClass(classes, task.category);
    if (match) {
      const a = el("a", "", match.name);
      a.href = match.url;
      h3.appendChild(a);
      classDiv.appendChild(h3);
      if (match.teacher) {
        classDiv.append(" • ");
        const teacher = el("span", "teacher");
        teacher.appendChild(el("span", "fn", match.teacher));
        classDiv.appendChild(teacher);
        if (match.messageUrl.startsWith("/message/person/")) {
          // Same envelope link as Alma's popup; Alma opens its own Send Message window for it.
          const msg = el("a", "send-msg");
          msg.href = match.messageUrl;
          msg.dataset.almaModal = "Message";
          msg.setAttribute("aria-label", "Send Message");
          const icon = el("i", "fa fa-envelope");
          icon.setAttribute("aria-hidden", "true");
          msg.appendChild(icon);
          // Close after Alma's own click handler has seen the link.
          msg.addEventListener("click", () => setTimeout(closeDetails, 0));
          classDiv.append(" ", msg);
        }
      }
    } else {
      h3.textContent = task.category || "My task";
      classDiv.appendChild(h3);
    }
    hdText.nodeValue = "Task Details";
    bd.replaceChildren(...details);
  });


  content.append(hd, bd);
  panel.appendChild(content);
  document.body.append(overlay, panel);
  lockPageScroll();
  document.addEventListener("keydown", closeDetailsOnEscape);
  close.focus();
}

// Alma hides the "Past Assignments" heading when a class only has a Past list.
// Your past tasks live in that table, so show the same heading Alma uses on
// classes that have both lists.
function ensureAssignmentsHeading() {
  if (!isClassPage()) return;
  const block = document.querySelector(".student-assignments");
  if (!block) return;
  const almaHeadings = [...block.querySelectorAll(".segment-content > h4.module-heading")];
  const ours = document.getElementById("alma-plus-assignments-heading");
  if (almaHeadings.some((h) => h.offsetParent !== null)) {
    ours?.remove();
    return;
  }
  if (ours) return;
  const heading = document.createElement("h4");
  heading.className = "module-heading";
  heading.id = "alma-plus-assignments-heading";
  heading.textContent = almaHeadings[0]?.textContent.trim() || "Past Assignments";
  block.querySelector(".segmented-control, table")?.before(heading);
}

// Alma only draws "Upcoming Assignments" (on a class page, or on the To Do page)
// when the teacher has upcoming work. Without it your tasks, kept assignments and
// the Add button have nowhere to go, so build the same block Alma uses: heading +
// table on the right, and the "Past Assignments" heading on the left (class pages).
function ensureUpcomingSection() {
  if (!tasksOnThisPage()) return;
  const control = document.querySelector(isClassPage()
    ? ".student-assignments .segmented-control"
    : ".segmented-control:has(table.missing-assignments)");
  if (!control || document.querySelector("table.upcoming-assignments")) return;

  const past = isClassPage() && control.querySelector(".segment-content");
  if (past && !past.querySelector("h4.module-heading")) {
    const h = document.createElement("h4");
    h.className = "module-heading";
    h.textContent = "Past Assignments";
    past.prepend(h);
  }

  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = "assignment-segments";
  radio.id = "tab-assignments-upcoming";
  const label = document.createElement("label");
  label.htmlFor = radio.id;
  label.textContent = "Upcoming";
  const segment = document.createElement("div");
  segment.className = "segment-content";
  // Class pages hide it while empty; on the To Do page it holds the Add button.
  if (isClassPage()) segment.dataset.almaPlusUpcoming = "1";
  const heading = document.createElement("h4");
  heading.className = "module-heading";
  heading.textContent = "Upcoming Assignments";
  const table = document.createElement("table");
  table.className = "pure-table pure-table-horizontal upcoming-assignments";
  table.innerHTML = `<thead><tr>
      <th class="due snug sort-asc" data-sortable="numeric">Due</th>
      <th class="snug">Submit</th>
      <th class="name" data-sortable="ialpha">Assignment Name</th>
    </tr></thead><tbody></tbody>`;
  segment.append(heading, table);
  control.append(radio, label, segment);
}

function scheduleRender() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    if (!isTaskPage()) {
      document.querySelectorAll("[data-alma-plus-row], #alma-plus-toolbar").forEach((el) => el.remove());
      return;
    }
    ensureUpcomingSection();
    ensureAddButton();
    renderCustomRows();
    ensureAssignmentsHeading();
  }, 80);
}

// Changes made by the class materials section don't need a re-render.
function onlyMaterialsChanges(mutations) {
  return mutations.every((m) =>
    m.target.closest?.(".alma-plus-clip, .alma-plus-notes, .alma-plus-attached, #alma-plus-file-viewer") ||
    ([...m.addedNodes, ...m.removedNodes].length > 0 &&
      [...m.addedNodes, ...m.removedNodes].every((n) => n.nodeType === 1 && n.matches?.(".alma-plus-clip, .alma-plus-notes, .alma-plus-attached, #alma-plus-file-viewer, #alma-plus-message, #alma-plus-message-mask, #alma-plus-assignments-heading"))));
}

// Only Alma's assignment tables (or the page area holding them) matter for task
// rows. Popups opening and closing, typing, and our own rows are ignored.
const OWN_ROW_PARTS = "tr[data-alma-plus-row], .alma-plus-cal-btn, .alma-plus-clip, .alma-plus-keep-actions, #alma-plus-toolbar, #alma-plus-import-input";
function touchesAlmaTables(mutations) {
  return mutations.some((m) => {
    const nodes = [...m.addedNodes, ...m.removedNodes].filter((n) => n.nodeType === 1);
    if (nodes.length && nodes.every((n) => n.matches?.(OWN_ROW_PARTS))) return false;
    if (m.target.closest?.("tr[data-alma-plus-row], .yui3-panel, #alma-plus-modal, #alma-plus-details")) return false;
    if (m.target.closest?.("table")) return true;
    // Alma (re)building a table or the area around it, or our toolbar going away.
    return nodes.some((n) => n.matches?.("table, #alma-plus-toolbar") || n.querySelector?.("table"));
  });
}

function startObserving() {
  bodyObserver = new MutationObserver((mutations) => {
    if (!onlyMaterialsChanges(mutations) && touchesAlmaTables(mutations)) scheduleRender();
  });
  bodyObserver.observe(document.body, { childList: true, subtree: true });
}

// Tasks show on the To Do page (all of them) and on class pages (only that
// class's tasks, in its Upcoming list). Nowhere else.
function isTaskPage() {
  return location.pathname.startsWith("/home/assignments") || isClassPage();
}

// ---- Moving copy for Alma+ 3.0 ----
// Alma+ 3.0 gets a fixed extension ID so it can sync between computers. Chrome
// treats a new ID as a new extension with empty storage, so this version keeps
// a copy of your Alma+ data in this Alma site's page storage, on this computer
// only. 3.0 reads it on its first run, then deletes it.
const MOVE_KEY = "almaPlusMoveToV3";
const MOVE_KEYS = [
  "almaPlusCustomTasks", "almaPlusNotes", "almaPlusMaterials", "almaPlusSettings",
  "almaPlusGpaIncluded", "almaPlusSeenAssignments", "almaPlusAssignmentChanges",
  "almaPlusSeenGrades", "almaPlusLastReminder", "almaPlusKept",
];
async function saveMovingCopy() {
  const data = await chrome.storage.local.get(MOVE_KEYS);
  const write = (d, filesLeftOut) => localStorage.setItem(MOVE_KEY, JSON.stringify({ at: Date.now(), filesLeftOut, data: d }));
  try {
    write(data, false);
  } catch {
    // Too big for page storage (big files): keep everything except file contents.
    const lite = { ...data, almaPlusMaterials: Object.fromEntries(Object.entries(data.almaPlusMaterials || {})
      .map(([bucket, items]) => [bucket, items.filter((i) => i.kind === "link")])) };
    try { write(lite, true); } catch { /* page storage full; nothing to do */ }
  }
}
let moveTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !MOVE_KEYS.some((k) => k in changes)) return;
  clearTimeout(moveTimer);
  moveTimer = setTimeout(saveMovingCopy, 1000);
});

// Tasks changed somewhere else (another tab, or Sync with iPad): show them.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes[STORAGE_KEY] || changes[KEPT_KEY]) && isTaskPage()) renderCustomRows();
});

async function init() {
  // Remember which Alma site this is, for the night-before reminder (background.js).
  chrome.storage.local.set({ almaPlusOrigin: location.origin });
  // Check for changes from your other devices (Sync with iPad, background.js).
  chrome.runtime.sendMessage({ type: "cloud-sync-soon" }).catch(() => {});
  saveMovingCopy();
  if (!isTaskPage()) return;
  await loadSettings();
  getClasses(); // start loading so suggestions and teacher names are ready
  ensureUpcomingSection();
  ensureAddButton();
  renderCustomRows();
  ensureAssignmentsHeading();
  startObserving();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
