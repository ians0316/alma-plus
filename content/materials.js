// Attached files for Alma+: links, files, and photos attached to Alma assignments
// and to your own tasks. Everything happens in the assignment/task popup, in an
// "Attached files" section built like Alma's own "Submitted work" section. Rows
// with attachments get a paperclip with a count, everywhere in Alma.
// Stored in chrome.storage.local, in this browser only.

const MATERIALS_KEY = "almaPlusMaterials";
const TASKS_BUCKET = "__tasks__"; // attachments of custom tasks; other buckets are Alma class ids
const MAX_FILE_MB = 25;

function mEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function mIcon(name) {
  const i = mEl("i", `fa ${name}`);
  i.setAttribute("aria-hidden", "true");
  return i;
}

function classIdFromUrl() {
  return location.pathname.match(/^\/home\/class\/([0-9a-f]+)/)?.[1] || null;
}

// ---- Storage (read once, kept in memory) ----

let allMaterialsCache = null;
async function loadAllMaterials() {
  if (!allMaterialsCache) {
    const result = await chrome.storage.local.get(MATERIALS_KEY);
    allMaterialsCache = result[MATERIALS_KEY] || {};
  }
  return allMaterialsCache;
}

async function loadMaterials(bucket) {
  return (await loadAllMaterials())[bucket] || [];
}

async function saveMaterials(bucket, items) {
  const all = { ...(await loadAllMaterials()), [bucket]: items };
  await chrome.storage.local.set({ [MATERIALS_KEY]: all });
  allMaterialsCache = all;
}

// A task has two kinds of files: Resources (added in the Add/Edit Task window,
// shown under Due) and Attached files (added in the task's popup). Files saved
// before they were split count as Resources if added once the Resources field
// existed (2.19.0), and as Attached files if older.
const RESOURCES_SINCE = Date.parse("2026-12-10T11:50:47+09:00");
function isTaskResource(item) {
  return typeof item.resource === "boolean" ? item.resource : Date.parse(item.added || 0) >= RESOURCES_SINCE;
}

async function attachmentsFor(bucket, ownerId) {
  return (await loadMaterials(bucket)).filter((i) => i.assignmentId === ownerId);
}

// Link shortcut files uploaded before shortcuts were recognized: turn them into
// links (keeping their name), so clicking opens the website instead of downloading.
async function convertSavedShortcuts(bucket) {
  const items = await loadMaterials(bucket);
  let changed = false;
  const fixed = items.map((i) => {
    if (i.kind !== "file" || !i.data) return i;
    const looksLikeShortcut = SHORTCUT_FILE.test(i.fileName || "") || (!i.mime && (i.size || 0) < 4096);
    const url = looksLikeShortcut && urlInsideShortcut(i.data, i.fileName || "");
    if (!url) return i;
    changed = true;
    const { data, mime, size, fileName, ...rest } = i;
    return { ...rest, kind: "link", url, title: i.title === fileName ? shortcutTitle(fileName) : i.title };
  });
  if (changed) await saveMaterials(bucket, fixed);
}

// Called when a custom task is deleted, so its files don't linger.
async function removeOwnerAttachments(bucket, ownerId) {
  const items = await loadMaterials(bucket);
  if (items.some((i) => i.assignmentId === ownerId)) {
    await saveMaterials(bucket, items.filter((i) => i.assignmentId !== ownerId));
  }
}

// ---- My notes on Alma assignments: { [assignmentId]: { text, updated } } ----

const NOTES_KEY = "almaPlusNotes";
let notesCache = null;
async function loadNotes() {
  if (!notesCache) {
    const result = await chrome.storage.local.get(NOTES_KEY);
    notesCache = result[NOTES_KEY] || {};
  }
  return notesCache;
}

async function saveNote(assignmentId, text) {
  const notes = { ...(await loadNotes()) };
  if (text) notes[assignmentId] = { text, updated: new Date().toISOString() };
  else delete notes[assignmentId];
  await chrome.storage.local.set({ [NOTES_KEY]: notes });
  notesCache = notes;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[NOTES_KEY]) {
    notesCache = changes[NOTES_KEY].newValue || {};
    refreshAttachmentClips();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[MATERIALS_KEY]) {
    allMaterialsCache = changes[MATERIALS_KEY].newValue || {};
    refreshAttachmentClips();
  }
});

// ---- Small helpers ----

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function normalizeLink(text) {
  let url = text.trim();
  if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url.replace(/^\/+/, "")}`;
  return /^https?:\/\//i.test(url) && hostOf(url).includes(".") ? url : null;
}

// Link shortcut files (.webloc from dragging a link on a Mac, .url on Windows,
// .desktop on Linux) hold just a web address. Find it so they can be saved as links.
const SHORTCUT_FILE = /\.(webloc|url|desktop|inetloc)$/i;

function urlInsideShortcut(dataUrl, fileName = "") {
  if (!dataUrl?.startsWith("data:")) return null;
  const [meta, body] = dataUrl.split(",");
  let text;
  try {
    text = /;base64/.test(meta) ? atob(body) : decodeURIComponent(body);
  } catch {
    return null;
  }
  if (text.length > 20000) return null;
  // XML .webloc: <string>URL</string>; .url / .desktop: URL=...; binary plist: the URL bytes as text.
  const match = text.match(/<string>\s*(https?:\/\/[^<\s]+)\s*<\/string>/i) ||
    text.match(/^\s*URL\s*=\s*(https?:\/\/\S+)/im) ||
    (SHORTCUT_FILE.test(fileName) && text.match(/https?:\/\/[\x21-\x7e]+/));
  return match ? match[1] || match[0] : null;
}

function shortcutTitle(fileName) {
  return fileName.replace(SHORTCUT_FILE, "");
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function dataUrlToBlobUrl(dataUrl) {
  const [meta, b64] = dataUrl.split(",");
  const mime = meta.match(/data:([^;]+)/)?.[1] || "application/octet-stream";
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

let mScrollLocks = 0;
let mSavedOverflow = "";
function mLockScroll() {
  if (mScrollLocks++ === 0) {
    mSavedOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
}
function mUnlockScroll() {
  if (mScrollLocks > 0 && --mScrollLocks === 0) document.body.style.overflow = mSavedOverflow;
}

// ---- Alma's "Files Saved" message box ----
// Same markup and classes as Alma's own message (Y.Alma.Dialog.message), so the
// thumbs-up icon, size, and green Ok button come from Alma's stylesheet.
function showAlmaMessage(text) {
  document.getElementById("alma-plus-message")?.remove();
  document.getElementById("alma-plus-message-mask")?.remove();
  const mask = mEl("div");
  mask.id = "alma-plus-message-mask";
  const panel = mEl("div", "yui3-widget yui3-panel yui3-widget-modal alma-dialog alma-message");
  panel.id = "alma-plus-message";
  panel.setAttribute("role", "alertdialog");
  panel.setAttribute("aria-label", text);
  const content = mEl("div", "yui3-panel-content yui3-widget-stdmod");
  const bd = mEl("div", "yui3-widget-bd", text);
  const ft = mEl("div", "yui3-widget-ft");
  const buttons = mEl("span", "yui3-widget-buttons");
  const ok = mEl("button", "pure-button pure-button-primary", "Ok");
  ok.type = "button";
  buttons.appendChild(ok);
  ft.appendChild(buttons);
  content.append(bd, ft);
  panel.appendChild(content);
  document.body.append(mask, panel);
  const close = () => {
    panel.remove();
    mask.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (e) => {
    if (e.key === "Escape" || e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation(); // don't also close the popup underneath
      close();
    }
  };
  ok.addEventListener("click", close);
  mask.addEventListener("click", close);
  document.addEventListener("keydown", onKey, true);
  ok.focus();
}

// ---- Opening an attachment ----

function openMaterial(item) {
  if (item.kind === "link") {
    window.open(item.url, "_blank", "noopener");
    return;
  }
  const mime = item.mime || (item.kind === "photo" ? "image/jpeg" : "");
  const url = dataUrlToBlobUrl(item.data);
  const name = item.fileName || item.title;
  if (item.kind === "photo" || /^(application\/pdf|text\/|image\/|video\/|audio\/)/.test(mime)) {
    // iPad/iPhone Safari shows only a PDF's first page inside a page, so use a tab.
    const isIOS = /iPad|iPhone/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (isIOS && mime === "application/pdf") {
      window.open(url, "_blank", "noopener");
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } else {
      openFileViewer(url, name, mime);
    }
    return;
  }
  const a = mEl("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// The same file viewer Alma opens for a teacher's Resources (its own
// .preview-file-panel markup and classes): download and close buttons at the
// top right, the file below. Shown above any popup.
function openFileViewer(url, name, mime) {
  closeFileViewer();
  const panel = mEl("div", "preview-file-panel");
  panel.id = "alma-plus-file-viewer";
  panel.dataset.url = url;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", name);
  const bar = mEl("div");
  const download = mEl("a", "pure-button pure-button-link");
  download.href = url;
  download.download = name;
  download.title = "Download";
  download.appendChild(mEl("i", "fas fa-cloud-download-alt fa-2x"));
  const close = mEl("button", "pure-button pure-button-link");
  close.type = "button";
  close.title = "Close";
  close.setAttribute("aria-label", "Close");
  close.appendChild(mEl("i", "fas fa-times-circle fa-2x"));
  close.addEventListener("click", closeFileViewer);
  bar.append(download, close);
  const isImage = mime.startsWith("image/");
  const frame = mEl(isImage ? "img" : "iframe");
  if (isImage) frame.alt = name;
  else frame.title = name;
  if (mime.startsWith("text/")) frame.setAttribute("sandbox", ""); // a saved web page can't run scripts in Alma
  frame.src = url;
  panel.append(bar, frame);
  document.body.appendChild(panel);
  mLockScroll();
  document.addEventListener("keydown", closeFileViewerOnEscape, true);
  close.focus();
}

function closeFileViewer() {
  const panel = document.getElementById("alma-plus-file-viewer");
  if (!panel) return;
  panel.remove();
  URL.revokeObjectURL(panel.dataset.url);
  mUnlockScroll();
  document.removeEventListener("keydown", closeFileViewerOnEscape, true);
}

function closeFileViewerOnEscape(e) {
  if (e.key === "Escape") {
    e.stopPropagation(); // close only the file, not the popup under it
    closeFileViewer();
  }
}

// ---- "Attached files" section (used in Alma's popup and in the task popup) ----

// Heading, then each file as a chip like the teacher's "Resources" (Alma's own
// ul.resources / li.attachments markup), then Alma-style "Upload File" /
// "Add from Drive" / "Add Link" buttons.
// With heading (the Add/Edit Task form), it's a "Resources:" field of that form
// instead, labeled like the form's other fields.
function buildAttachedSection(bucket, ownerId, ownerName = "", heading = "") {
  const section = mEl("div", heading ? "section alma-plus-attached alma-plus-attached-form" : "pure-form submitted-files alma-plus-attached");
  section.dataset.owner = `${bucket}:${ownerId}`;

  const fileInput = mEl("input");
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.hidden = true;
  const kindTag = bucket === TASKS_BUCKET ? { resource: Boolean(heading) } : {};

  async function render(editing = null) {
    await convertSavedShortcuts(bucket);
    // Tasks: the form shows Resources, the popup shows Attached files.
    const items = (await attachmentsFor(bucket, ownerId))
      .filter((i) => bucket !== TASKS_BUCKET || isTaskResource(i) === Boolean(heading));
    section.replaceChildren(heading ? mEl("div", "section-label", heading) : mEl("h3", "", "Attached files"), fileInput);
    const chips = mEl("ul", "resources alma-plus-chips");
    if (items.length) section.appendChild(chips);

    for (const item of items) {
      if (editing?.id === item.id) {
        section.appendChild(linkEditor(item));
        continue;
      }
      const line = mEl("li", "attachments");
      const a = mEl("a");
      a.href = item.kind === "link" ? item.url : "#";
      if (item.kind === "link") {
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      } else {
        a.addEventListener("click", (e) => {
          e.preventDefault();
          openMaterial(item);
        });
      }
      a.append(mIcon(item.kind === "link" ? "fa-link" : "fa-paperclip"), ` ${item.title}`);
      const tools = mEl("span", "alma-plus-attached-tools");
      const edit = mEl("button");
      edit.type = "button";
      edit.setAttribute("aria-label", item.kind === "link" ? "Edit link" : "Rename");
      edit.title = item.kind === "link" ? "Edit link" : "Rename";
      edit.appendChild(mIcon("fa-pencil-alt"));
      edit.addEventListener("click", () => render(item));
      const del = mEl("button", "delete");
      del.type = "button";
      del.setAttribute("aria-label", "Remove Item");
      del.title = "Remove";
      del.appendChild(mIcon("fa-trash"));
      del.addEventListener("click", async () => {
        const all = await loadMaterials(bucket);
        await saveMaterials(bucket, all.filter((i) => i.id !== item.id));
        render();
        refreshAttachmentClips();
      });
      tools.append(edit, del);
      line.append(a, tools);
      chips.appendChild(line);
    }

    if (editing === "new-link" || editing === "new-drive") section.appendChild(linkEditor(null, editing === "new-drive"));

    const add = mEl("div", "add");
    const upload = mEl("button", "pure-button upload");
    upload.type = "button";
    upload.append(mIcon("fa-upload"), " Upload File");
    upload.addEventListener("click", () => fileInput.click());
    // Same three options and icons as Alma's "Submit your work here".
    const drive = mEl("button", "pure-button gdrive");
    drive.type = "button";
    const driveIcon = mEl("img");
    driveIcon.src = "/images/google-drive-16.png"; // Alma's own Drive icon
    driveIcon.alt = "";
    drive.append(driveIcon, " Add from Drive");
    drive.addEventListener("click", () => {
      window.open("https://drive.google.com/drive/my-drive", "_blank", "noopener");
      render("new-drive");
    });
    const link = mEl("button", "pure-button link");
    link.type = "button";
    link.append(mIcon("fa-link"), " Add Link");
    link.addEventListener("click", () => render("new-link"));
    add.append(upload, " ", drive, " ", link);
    section.appendChild(add);
  }

  // Inline row for adding a link, or editing a link / renaming a file.
  function linkEditor(item, fromDrive = false) {
    const row = mEl("div", "new-file alma-plus-link-editor");
    const isFile = item && item.kind !== "link";
    let urlInput = null;
    if (!isFile) {
      urlInput = mEl("input", "pure-input-1");
      urlInput.type = "text";
      urlInput.placeholder = fromDrive
        ? "Paste the Google Drive link (Share → Copy link)"
        : "Link, e.g. docs.google.com/...";
      urlInput.value = item?.url || "";
      row.appendChild(urlInput);
    }
    const nameInput = mEl("input", "pure-input-1");
    nameInput.type = "text";
    nameInput.placeholder = isFile ? "Name" : "Name (optional)";
    nameInput.value = item?.title || "";
    row.appendChild(nameInput);

    const buttons = mEl("div", "buttons");
    const cancel = mEl("button", "pure-button pure-button-link", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => render());
    const save = mEl("button", "pure-button pure-button-primary", item ? "Save" : "Add");
    save.type = "button";
    const submit = async () => {
      const all = await loadMaterials(bucket);
      const name = nameInput.value.trim();
      if (isFile) {
        if (!name) return;
        await saveMaterials(bucket, all.map((i) => (i.id === item.id ? { ...i, title: name, updated: new Date().toISOString() } : i)));
      } else {
        const url = normalizeLink(urlInput.value);
        if (!url) {
          alert("That doesn't look like a web link. Try something like docs.google.com/...");
          return;
        }
        const entry = { kind: "link", url, title: name || hostOf(url), updated: new Date().toISOString() };
        await saveMaterials(bucket, item
          ? all.map((i) => (i.id === item.id ? { ...i, ...entry } : i))
          : [...all, { ...entry, id: crypto.randomUUID(), assignmentId: ownerId, assignmentName: ownerName, added: entry.updated, ...kindTag }]);
      }
      render();
      refreshAttachmentClips();
      if (!heading) showAlmaMessage("Files Saved");
    };
    save.addEventListener("click", submit);
    for (const input of [urlInput, nameInput].filter(Boolean)) {
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          submit();
        }
      });
    }
    buttons.append(cancel, save);
    row.appendChild(buttons);
    setTimeout(() => (urlInput || nameInput).focus(), 0);
    return row;
  }

  fileInput.addEventListener("change", async () => {
    const files = [...fileInput.files];
    fileInput.value = "";
    const tooBig = files.find((f) => f.size > MAX_FILE_MB * 1024 * 1024);
    if (tooBig) {
      alert(`"${tooBig.name}" is bigger than ${MAX_FILE_MB} MB. Try a smaller file, or save it to Google Drive and add the link.`);
      return;
    }
    if (!files.length) return;
    const now = new Date().toISOString();
    const added = [];
    for (const file of files) {
      const data = await readFileAsDataUrl(file);
      // A link shortcut becomes a real link that opens the website.
      const shortcutUrl = (SHORTCUT_FILE.test(file.name) || file.size < 4096) && urlInsideShortcut(data, file.name);
      if (shortcutUrl && (SHORTCUT_FILE.test(file.name) || !file.type)) {
        added.push({
          id: crypto.randomUUID(),
          kind: "link",
          url: shortcutUrl,
          title: shortcutTitle(file.name) || hostOf(shortcutUrl),
          assignmentId: ownerId,
          assignmentName: ownerName,
          added: now,
          ...kindTag,
        });
        continue;
      }
      added.push({
        id: crypto.randomUUID(),
        kind: file.type.startsWith("image/") ? "photo" : "file",
        title: file.name,
        fileName: file.name,
        mime: file.type,
        size: file.size,
        data,
        assignmentId: ownerId,
        assignmentName: ownerName,
        added: now,
        ...kindTag,
      });
    }
    try {
      await saveMaterials(bucket, [...(await loadMaterials(bucket)), ...added]);
    } catch (error) {
      alert(`Couldn't save: ${error.message}`);
      return;
    }
    render();
    refreshAttachmentClips();
    if (!heading) showAlmaMessage("Files Saved");
  });

  render();
  return section;
}

// "Resources:" chips for a task's details popup, like the teacher's Resources in
// Alma's popup. Only for looking and opening; you change them in Edit Task.
function buildResourceChips(items) {
  const chips = mEl("ul", "resources alma-plus-resource-chips");
  for (const item of items) {
    const line = mEl("li", "attachments");
    const a = mEl("a");
    a.href = item.kind === "link" ? item.url : "#";
    if (item.kind === "link") {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    } else {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        openMaterial(item);
      });
    }
    a.append(mIcon(item.kind === "link" ? "fa-link" : "fa-paperclip"), ` ${item.title}`);
    line.appendChild(a);
    chips.appendChild(line);
  }
  return chips;
}

// ---- Alma's Assignment Details popup ----

let lastClickedAssignmentId = null;

function assignmentLinkIn(row) {
  // the name link, not the Submit (cloud) button, which opens the same popup
  return row?.querySelector("a[data-alma-modal='StudentAssignmentDetailsModal']:not(.pure-button)") ||
    row?.querySelector("a[data-alma-modal='StudentAssignmentDetailsModal']") || null;
}

function assignmentIdOf(link) {
  return link?.getAttribute("href")?.match(/\/home\/assignment\/([0-9a-f]+)/)?.[1] || null;
}

function attachSettings() {
  return typeof settings === "object" ? settings : { attachments: true, clips: true };
}

function addAttachedFilesToPopup() {
  if (!attachSettings().attachments) return;
  const bd = document.querySelector(".alma-student-assignment-details-modal:not(.alma-plus-details) .yui3-widget-bd");
  const header = bd?.querySelector(":scope > header");
  if (!header || !lastClickedAssignmentId) return;
  const classId = header.querySelector(".class a[href*='/home/class/']")
    ?.getAttribute("href").match(/\/home\/class\/([0-9a-f]+)/)?.[1];
  if (!classId) return;
  const owner = `${classId}:${lastClickedAssignmentId}`;
  const existing = bd.querySelector(".alma-plus-attached");
  if (existing?.dataset.owner === owner) return;
  existing?.remove();
  const name = header.querySelector(".assignment-name")?.textContent.trim() || "";
  bd.appendChild(buildAttachedSection(classId, lastClickedAssignmentId, name));
}

// "Last Updated: 11/23/26" in Alma's popup has no time. The class page's Updated
// column has the exact time, so read it from there and add it ("11/23/26, 3:00 PM").
const classUpdatedTimes = {}; // classId -> Promise<{ assignmentId: seconds }>

function updatedTimesFor(classId) {
  if (!classUpdatedTimes[classId]) {
    classUpdatedTimes[classId] = fetch(`/home/class/${classId}`, { credentials: "same-origin" })
      .then((r) => (r.ok ? r.text() : ""))
      .then((html) => {
        const doc = new DOMParser().parseFromString(html, "text/html");
        const times = {};
        doc.querySelectorAll("table.assignment-grades tbody tr").forEach((tr) => {
          const id = assignmentIdOf(tr.querySelector("a[href*='/home/assignment/']"));
          const sec = Number(tr.querySelector("td.updated")?.dataset.sortableVal);
          if (id && sec) times[id] = sec;
        });
        return times;
      })
      .catch(() => ({}));
  }
  return classUpdatedTimes[classId];
}

async function addUpdatedTimeToPopup() {
  const bd = document.querySelector(".alma-student-assignment-details-modal:not(.alma-plus-details) .yui3-widget-bd");
  const em = bd?.querySelector(".grade .meta em.updated");
  const id = lastClickedAssignmentId;
  if (!em || !id || em.dataset.almaPlusTime === id) return;
  em.dataset.almaPlusTime = id;
  em.querySelector(".alma-plus-popup-time")?.remove();
  // On a class page the row is right here; otherwise read the class page.
  const cell = [...document.querySelectorAll(`table.assignment-grades a[href*='/home/assignment/${id}']`)]
    .map((a) => a.closest("tr")?.querySelector("td.updated")).find(Boolean);
  let sec = Number(cell?.dataset.sortableVal) || 0;
  if (!sec) {
    const classId = bd.querySelector("header .class a[href*='/home/class/']")
      ?.getAttribute("href").match(/\/home\/class\/([0-9a-f]+)/)?.[1];
    if (classId) sec = (await updatedTimesFor(classId))[id] || 0;
  }
  if (!sec || !em.isConnected || em.dataset.almaPlusTime !== id) return;
  const t = document.createElement("span");
  t.className = "alma-plus-popup-time";
  t.textContent = `, ${new Date(sec * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
  em.appendChild(t);
}

// "My notes" section: same look as "Attached files" (divider, heading, Alma
// buttons). The saved note shows as a paragraph with line breaks and clickable links.
function linkifiedParagraph(text) {
  const p = mEl("p", "alma-plus-note-text");
  const urlPattern = /https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]]/g;
  let last = 0;
  for (const match of text.matchAll(urlPattern)) {
    p.append(text.slice(last, match.index));
    const a = mEl("a", "", match[0]);
    a.href = match[0];
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    p.appendChild(a);
    last = match.index + match[0].length;
  }
  p.append(text.slice(last));
  return p;
}

function buildNotesSection(assignmentId) {
  const section = mEl("div", "pure-form submitted-files alma-plus-notes");
  section.dataset.owner = assignmentId;

  async function render(editing = false) {
    const note = (await loadNotes())[assignmentId];
    section.replaceChildren(mEl("h3", "", "My notes"));

    if (editing) {
      const box = mEl("div", "new-file alma-plus-note-editor");
      const textarea = mEl("textarea", "pure-input-1");
      textarea.rows = 5;
      textarea.placeholder = "Anything you want to remember about this assignment…";
      textarea.value = note?.text || "";
      const buttons = mEl("div", "buttons");
      const cancel = mEl("button", "pure-button pure-button-link", "Cancel");
      cancel.type = "button";
      cancel.addEventListener("click", () => render());
      const save = mEl("button", "pure-button pure-button-primary", "Save");
      save.type = "button";
      save.addEventListener("click", async () => {
        const text = textarea.value.trim();
        await saveNote(assignmentId, text);
        render();
        refreshAttachmentClips();
        if (text) showAlmaMessage("Note Saved");
      });
      buttons.append(cancel, " ", save);
      box.append(textarea, buttons);
      section.appendChild(box);
      setTimeout(() => textarea.focus(), 0);
      return;
    }

    if (note) {
      const line = mEl("div", "submitted-file split-flex alma-plus-note-line");
      line.appendChild(linkifiedParagraph(note.text));
      const tools = mEl("span", "alma-plus-attached-tools");
      const edit = mEl("button");
      edit.type = "button";
      edit.title = "Edit note";
      edit.setAttribute("aria-label", "Edit note");
      edit.appendChild(mIcon("fa-pencil-alt"));
      edit.addEventListener("click", () => render(true));
      const del = mEl("button", "delete");
      del.type = "button";
      del.title = "Delete note";
      del.setAttribute("aria-label", "Delete note");
      del.appendChild(mIcon("fa-trash"));
      del.addEventListener("click", async () => {
        await saveNote(assignmentId, "");
        render();
        refreshAttachmentClips();
      });
      tools.append(edit, " ", del);
      line.appendChild(tools);
      section.appendChild(line);
    } else {
      const add = mEl("div", "add");
      const btn = mEl("button", "pure-button");
      btn.type = "button";
      btn.append(mIcon("fa-sticky-note"), " Add Note");
      btn.addEventListener("click", () => render(true));
      add.appendChild(btn);
      section.appendChild(add);
    }
  }

  render();
  return section;
}

function addNotesToPopup() {
  if (attachSettings().notes === false) return;
  const bd = document.querySelector(".alma-student-assignment-details-modal:not(.alma-plus-details) .yui3-widget-bd");
  if (!bd?.querySelector(":scope > header") || !lastClickedAssignmentId) return;
  const existing = bd.querySelector(".alma-plus-notes");
  if (existing?.dataset.owner === lastClickedAssignmentId) return;
  existing?.remove();
  const section = buildNotesSection(lastClickedAssignmentId);
  const attached = bd.querySelector(".alma-plus-attached");
  if (attached) attached.before(section);
  else bd.appendChild(section);
}

// Small sticky-note icon on rows of assignments you've written a note for.
function setNoteIcon(container, hasNote, onClick) {
  const existing = container.querySelector(":scope > .alma-plus-note-icon");
  if (!hasNote) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const icon = mEl("button", "alma-plus-clip alma-plus-note-icon");
  icon.type = "button";
  icon.title = "You have a note on this assignment";
  icon.appendChild(mIcon("fa-sticky-note"));
  icon.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  container.appendChild(icon);
}

// ---- Paperclips on rows (Alma assignments and custom tasks), everywhere ----

function setClip(container, count, onClick) {
  const existing = container.querySelector(":scope > .alma-plus-clip:not(.alma-plus-note-icon)");
  if (!count) {
    existing?.remove();
    return;
  }
  if (existing?.dataset.count === String(count)) return;
  existing?.remove();
  const clip = mEl("button", "alma-plus-clip");
  clip.type = "button";
  clip.dataset.count = String(count);
  clip.title = `${count} attached file${count === 1 ? "" : "s"}`;
  clip.append(mIcon("fa-paperclip"), ` ${count}`);
  clip.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  container.appendChild(clip);
}

let refreshing = false;
async function refreshAttachmentClips() {
  if (refreshing) return;
  const showClips = attachSettings().clips !== false;
  const showNotes = attachSettings().notes !== false;
  if (!showClips) document.querySelectorAll(".alma-plus-clip:not(.alma-plus-note-icon)").forEach((c) => c.remove());
  if (!showNotes) document.querySelectorAll(".alma-plus-note-icon").forEach((c) => c.remove());
  if (!showClips && !showNotes) return;
  refreshing = true;
  try {
    const all = await loadAllMaterials();
    const notes = await loadNotes();
    const pageClass = classIdFromUrl();

    // Alma's assignment rows (class pages and the To Do page).
    for (const row of document.querySelectorAll("table tbody tr:not([data-alma-plus-row])")) {
      const link = assignmentLinkIn(row);
      const id = assignmentIdOf(link);
      if (!id) continue;
      const cell = link.closest("td");
      const classLink = cell.querySelector("small a[href*='/home/class/']");
      const classId = pageClass || classLink?.getAttribute("href").match(/\/home\/class\/([0-9a-f]+)/)?.[1];
      if (!classId) continue;
      const count = (all[classId] || []).filter((i) => i.assignmentId === id).length;
      const line = cell.querySelector("small");
      if (line) {
        const open = () => {
          lastClickedAssignmentId = id;
          link.click();
        };
        if (showNotes) setNoteIcon(line, Boolean(notes[id]), open);
        if (showClips) setClip(line, count, open);
      }
    }

    // Custom task rows.
    const taskItems = all[TASKS_BUCKET] || [];
    for (const row of document.querySelectorAll("tr[data-alma-plus-row]")) {
      const id = row.dataset.almaPlusId;
      const line = row.querySelector("small.alma-plus-class");
      if (!id || !line) continue;
      const count = showClips ? taskItems.filter((i) => i.assignmentId === id).length : 0;
      const open = () => {
        if (typeof openDetails === "function" && row._almaPlusTask) openDetails(row._almaPlusTask);
      };
      if (showNotes) setNoteIcon(line, Boolean(notes[id]), open);
      setClip(line, count, open);
    }
  } finally {
    refreshing = false;
  }
}

// ---- Start ----

async function startAttachments() {
  if (typeof loadSettings === "function") await loadSettings();
  // Remember which assignment was clicked (its name or anywhere on its row).
  document.addEventListener("click", (e) => {
    if (e.target.closest?.(".alma-plus-clip")) return;
    const link = e.target.closest?.("a[data-alma-modal='StudentAssignmentDetailsModal']") ||
      assignmentLinkIn(e.target.closest?.("tr"));
    const id = assignmentIdOf(link);
    if (id) lastClickedAssignmentId = id;
  }, true);

  refreshAttachmentClips();
  const OURS = "#alma-plus-assignments-heading, #alma-plus-message, #alma-plus-message-mask, .alma-plus-clip, .alma-plus-notes, .alma-plus-attached, #alma-plus-file-viewer, .alma-plus-popup-time";
  let popupPending = false;
  let clipTimer = null;
  new MutationObserver((mutations) => {
    const ours = mutations.every((m) => m.target.closest?.(OURS) ||
      ([...m.addedNodes, ...m.removedNodes].length > 0 &&
        [...m.addedNodes, ...m.removedNodes].every((n) => n.nodeType === 1 && n.matches?.(OURS))));
    if (ours) return;
    if (!popupPending) {
      popupPending = true;
      requestAnimationFrame(() => {
        popupPending = false;
        addNotesToPopup();
        addAttachedFilesToPopup();
        addUpdatedTimeToPopup();
      });
    }
    clearTimeout(clipTimer);
    clipTimer = setTimeout(refreshAttachmentClips, 150);
  }).observe(document.body, { childList: true, subtree: true });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", startAttachments);
} else {
  startAttachments();
}
