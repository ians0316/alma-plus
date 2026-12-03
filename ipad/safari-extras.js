// Safari-only parts of Alma+ (see safari-shim.js):
// - an Alma+ button in Alma's top bar that opens the settings menu as a panel
//   (Chrome has a toolbar icon for it; Safari userscripts don't)
// - running background jobs (reminder, grade alerts) when an Alma page opens
// - keeping Alma's left menu collapsed after logging in again or reloading

function __apSettingsPanel() {
  if (document.getElementById("alma-plus-settings-panel")) return;
  const overlay = document.createElement("div");
  overlay.id = "alma-plus-settings-panel";
  const host = document.createElement("div");
  host.className = "alma-plus-settings-host";
  overlay.appendChild(host);
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${__AP_POPUP_CSS}</style><div class="ap-body">${__AP_POPUP_HTML}</div>`;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "ap-close";
  close.setAttribute("aria-label", "Close");
  close.textContent = "×";
  root.querySelector("header")?.appendChild(close);
  const shut = () => {
    overlay.remove();
    document.documentElement.classList.remove("alma-plus-panel-open");
  };
  close.addEventListener("click", shut);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) shut(); });
  document.addEventListener("keydown", function esc(e) {
    if (e.key === "Escape") { shut(); document.removeEventListener("keydown", esc); }
  });
  document.body.appendChild(overlay);
  document.documentElement.classList.add("alma-plus-panel-open");
  __AP_POPUP_JS(root);
}

function __apSettingsButton() {
  const menu = document.querySelector("#user-menu > ul.pure-menu-list");
  const bell = menu?.querySelector('a[href="/home/announcements"]')?.closest("li");
  if (!menu || menu.querySelector(".alma-plus-settings-btn")) return;
  const li = document.createElement("li");
  li.className = "pure-menu-item button alma-plus-settings-btn";
  const a = document.createElement("a");
  a.className = "pure-menu-link";
  a.href = "#";
  a.title = "Alma+ settings";
  a.setAttribute("aria-label", "Alma+ settings");
  const img = document.createElement("img");
  img.src = __AP_ASSETS["layout/icons/icon32.png"];
  img.alt = "";
  a.appendChild(img);
  a.addEventListener("click", (e) => {
    e.preventDefault();
    __apSettingsPanel();
  });
  li.appendChild(a);
  if (bell) bell.before(li);
  else menu.prepend(li);
}

async function __apStartBackground() {
  // background.js schedules its alarms on install/startup; then catch up on due ones.
  for (const fn of __apStartListeners) { try { await fn(); } catch (e) { console.error(e); } }
  await new Promise((r) => setTimeout(r, 1500));
  __apRunDueAlarms();
  for (const alarm of Object.values(__apStore[ALARMS_KEY] || {})) __apAlarmTimer(alarm);
}

// Alma remembers a collapsed left menu only in a cookie ("nc=1") that ends with
// the browser session, and Safari on iPad clears it often (and on log out).
// Save the choice in Alma+ storage, but only when you tap Alma's « / » button
// (Alma itself may reset the menu to open right after logging in, and that must
// not count). Put the saved choice back on every page, again a few times while
// the page finishes loading, and keep the cookie for a year so Alma draws the
// page collapsed from the start.
const NAV_KEY = "iPadNavCollapsed";
const NAV_BTN = '#nav button[aria-label="collapse nav bar"]';
async function __apKeepNavCollapsed() {
  if (!document.getElementById("nav")) return;
  const setCookie = (on) => {
    document.cookie = on ? "nc=1; path=/; max-age=31536000; secure; samesite=lax" : "nc=; path=/; max-age=0";
  };
  let saved = (await chrome.storage.local.get(NAV_KEY))[NAV_KEY];
  const apply = () => {
    if (typeof saved !== "boolean") return;
    setCookie(saved);
    if (document.body.classList.contains("nav-collapsed") !== saved) {
      document.body.classList.toggle("nav-collapsed", saved);
      document.querySelector(NAV_BTN)?.setAttribute("aria-pressed", String(saved));
    }
  };
  apply();
  window.addEventListener("load", apply, { once: true });
  [300, 1000, 2500, 5000].forEach((ms) => setTimeout(apply, ms));
  document.addEventListener("click", (e) => {
    if (!e.target.closest?.(NAV_BTN)) return;
    setTimeout(() => {
      saved = document.body.classList.contains("nav-collapsed");
      setCookie(saved);
      chrome.storage.local.set({ [NAV_KEY]: saved });
    }, 50);
  }, true);
}
