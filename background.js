// Lädt Käufe, Verkäufe und eigene Angebote im Hintergrund – ohne Fenster.
//
// Die Abfragen gehen direkt aus diesem Service Worker an vinted.de. Die
// Erweiterung hat Host-Rechte für vinted.de, dadurch gehen deine Login-Cookies
// mit. Ein abgelaufener Login wird unsichtbar erneuert (Abruf der Startseite).
// Nur wenn Vinted eine Sicherheitsprüfung verlangt, wird ein bereits offener
// vinted.de-Tab mitbenutzt. Automatisch wird nie ein Fenster oder Tab geöffnet;
// nach einem Klick auf „Jetzt aktualisieren“ höchstens ein normaler Tab für die Prüfung.
//
// Zwei Arten von Abgleich:
//   quick – nur Seite 1 jeder Liste, wird mit dem gespeicherten Stand zusammengeführt
//   full  – alle Seiten, ersetzt den Stand
// Seit 2.9.0 stößt nichts mehr einen eigenen Abgleich an (Dashboard entfernt, kein Alarm). Aufgabe der
// Erweiterung ist die Brücke zur Web-App: Zugangs-Token weitergeben, Sitzung im vinted.de-Tab erneuern,
// Antworten senden. Der Abgleich-Code darunter bleibt nur erhalten (Tests, mögliche Wiederverwendung).

const ORIGIN = "https://www.vinted.de";
const ORDERS_PATH = (type, page) => `/api/v2/my_orders?type=${type}&status=all&per_page=20&page=${page}`;
const FULL_EVERY_MS = { dashboard: 15 * 60 * 1000, alarm: 60 * 60 * 1000 }; // automatischer Voll-Abgleich
const MIN_AUTO_GAP_MS = 45 * 1000;      // nie öfter als das automatisch (mehrere Tabs, Alarm)
const BACKOFF_MS = [2, 4, 8, 16, 30].map((m) => m * 60 * 1000);
const CHALLENGE_WAIT_MS = 180000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const REFRESH_GAP_MS = 5 * 60 * 1000;   // Login höchstens alle 5 min erneuern
const MAX_LISTING_PAGES = 30;
const ALARM = "vinted-sync";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pagePause = () => sleep(1000 + Math.random() * 600);

class AuthError extends Error {}
class RateLimitError extends Error { constructor(retryAfterMs) { super("Vinted bremst gerade (zu viele Anfragen)."); this.retryAfterMs = retryAfterMs; } }
class ChallengeError extends Error {}

// ---------- Zustand (überlebt einen Neustart des Service Workers) ----------

let running = false;

async function getSync() {
  const { sync } = await chrome.storage.session.get("sync");
  return sync || {};
}
async function patchSync(patch) {
  const sync = { ...(await getSync()), ...patch };
  await chrome.storage.session.set({ sync });
  return sync;
}

function setState(text, kind, isRunning) {
  return chrome.storage.session.set({ loadState: { text, kind, running: isRunning, at: Date.now() } });
}
function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

chrome.storage.session.get(["loadState", "sync", "vintedWin"]).then(({ loadState, sync, vintedWin }) => {
  if (loadState?.running && !running) {
    setState("Das Laden wurde unterbrochen. Klicke erneut auf „Jetzt aktualisieren“.", "error", false);
  }
  if (sync?.lockAt && !running) patchSync({ lockAt: null, phase: "idle" });
  // Aufräumen: Das minimierte Vinted-Fenster älterer Versionen wird nicht mehr gebraucht.
  if (vintedWin) {
    chrome.windows.remove(vintedWin).catch(() => {});
    chrome.storage.session.remove("vintedWin");
  }
});

// ---------- Start: Header-Regel und Hintergrund-Alarm ----------

// Anfragen dieser Erweiterung an vinted.de tragen sonst „Origin: chrome-extension://…“.
// Die Regel setzt Origin/Referer auf vinted.de, damit sie aussehen wie von der Seite selbst.
async function setupHeaderRule() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [1],
      addRules: [{
        id: 1,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "origin", operation: "set", value: ORIGIN },
            { header: "referer", operation: "set", value: `${ORIGIN}/` },
          ],
        },
        condition: { requestDomains: ["www.vinted.de"], tabIds: [chrome.tabs.TAB_ID_NONE], resourceTypes: ["xmlhttprequest", "other"] },
      }],
    });
  } catch (e) {
    console.warn("Header-Regel konnte nicht gesetzt werden:", e);
  }
}

// 2.9.0: Kein eigener Abgleich mehr. Das große Dashboard der Erweiterung ist entfallen; die Web-App gleicht
// serverseitig ab. Ein Alarm aus älteren Versionen wird entfernt (die Berechtigung „alarms“ ist gestrichen,
// dann gibt es chrome.alarms nicht – daher die Prüfung). runSync/autoSync bleiben als Code erhalten (Tests),
// werden aber von nichts mehr angestoßen.
function dropOldAlarm() { try { chrome.alarms?.clear?.(ALARM); } catch { /* ohne Berechtigung nichts zu tun */ } }

setupHeaderRule();
dropOldAlarm();
chrome.runtime.onInstalled.addListener(() => { setupHeaderRule(); dropOldAlarm(); });
chrome.runtime.onStartup.addListener(() => { setupHeaderRule(); });

// ---------- Nachrichten ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg?.type) {
    // 2.9.0: load/sync/loadDetail/inbox/thread/send gehörten zum entfernten Dashboard – nur noch die Web-App-Brücke.
    case "webappToken": webappToken(sender, msg.fresh).then(sendResponse); return true;
    case "webappStatus": webappStatus(sender).then(sendResponse); return true;
    case "webappTokenMatch": webappTokenMatch(sender, msg.hash).then(sendResponse); return true;
    case "webappSend": webappSend(sender, msg).then(sendResponse); return true;
    case "webappOffer": webappOffer(sender, msg).then(sendResponse); return true;
    case "webappRelist":
      Promise.resolve().then(() => webappRelist(sender, msg)).then(sendResponse).catch((e) => {
        const detail = String(e?.message || e).replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]").slice(0, 160);
        console.warn("[relist] Hintergrundfehler:", detail);
        try { sendResponse({ status: "unclear", error: `background-error: ${detail}` }); } catch { /* Nachrichtenkanal bereits geschlossen */ }
      });
      return true;
    case "webappRelistStatus": relistStatus(sender, msg).then(sendResponse); return true;
    case "webappSession": webappSession(sender, msg.session).then(sendResponse); return true;
  }
});

// Web-App (vinted-webapp) fragt über das Content-Script webapp-bridge.js nach einem frischen
// Zugangs-Token (access_token_web, HttpOnly – für die Seite unsichtbar). Den Refresh-Token gibt es
// bewusst NICHT mehr heraus: Vinted rotiert ihn bei jeder Erneuerung, teilen sich Browser und Server
// denselben, loggen sie sich gegenseitig aus. So erneuert nur der Browser seine eigene Sitzung.
//   fresh = false: nur erneuern, wenn der Zugangs-Token fehlt oder in < 30 min abläuft
//   fresh = true:  der Server hat den Token abgelehnt → Browser-Sitzung jetzt erneuern
const WEBAPP_ORIGINS = ["http://localhost:3000", "https://jucreative.de", "https://www.jucreative.de"];
const ACCESS_MIN_LEFT_MS = 15 * 60 * 1000;
function jwtExpiry(token) {
  try {
    const part = String(token || "").split(".")[1];
    const json = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof json.exp === "number" ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}
function webappAllowed(sender) {
  let origin = "";
  try { origin = new URL(sender?.url || "").origin; } catch { /* leer */ }
  return sender?.id === chrome.runtime.id && WEBAPP_ORIGINS.includes(origin);
}
// Cookies von vinted.de – auch partitionierte (CHIPS): die liefert chrome.cookies nur mit partitionKey.
async function vintedCookies(filter = {}) {
  const plain = await chrome.cookies.getAll({ ...filter, domain: "vinted.de" });
  let partitioned = [];
  try { partitioned = await chrome.cookies.getAll({ ...filter, domain: "vinted.de", partitionKey: {} }); } catch { /* ältere Chrome-Version */ }
  const seen = new Set(plain.map((c) => `${c.name}|${c.domain}|${c.path}`));
  return [...plain, ...partitioned.filter((c) => !seen.has(`${c.name}|${c.domain}|${c.path}`))];
}
// Bei mehreren gleichnamigen Cookies den mit der spätesten Ablaufzeit nehmen (nicht einen alten Rest).
const cookieValue = async (name) => {
  const list = (await vintedCookies({ name })).filter((c) => c.value);
  list.sort((a, b) => (b.expirationDate || Infinity) - (a.expirationDate || Infinity));
  return list[0]?.value || null;
};
// Zugangs-Token, den Vinted im Antwort-Text der Erneuerung statt als Cookie liefert (falls so).
let bodyAccessToken = null;
const TOKEN_KEYS = ["access_token", "accessToken", "access_token_web", "token"];
function tokenFromJson(json) {
  if (!json || typeof json !== "object") return null;
  for (const k of TOKEN_KEYS) if (typeof json[k] === "string" && json[k].length > 20) return json[k];
  for (const inner of ["data", "auth", "session"]) {
    const o = json[inner];
    if (o && typeof o === "object") for (const k of TOKEN_KEYS) if (typeof o[k] === "string" && o[k].length > 20) return o[k];
  }
  return null;
}
// Diagnose: nur Namen und Eigenschaften der vinted.de-Cookies, nie Werte.
async function cookieInventory() {
  try {
    return (await vintedCookies()).map((c) => {
      const flags = [c.domain, c.httpOnly ? "httpOnly" : "", c.partitionKey ? "partitioniert" : "", c.sameSite && c.sameSite !== "unspecified" ? c.sameSite : "",
        c.expirationDate ? `${Math.round((c.expirationDate * 1000 - Date.now()) / 60000)} min` : "Sitzung"].filter(Boolean).join(", ");
      return `${c.name} (${flags})`;
    }).sort();
  } catch (e) {
    return [`Cookies nicht lesbar: ${String(e?.message || e).slice(0, 80)}`];
  }
}

// Nur der Zustand für die Checkliste der Web-App – ohne Token.
async function webappStatus(sender) {
  if (!webappAllowed(sender)) return { error: "not-allowed" };
  try {
    let accessMin = null;
    try { accessMin = minutesLeft(await accessLeftMs()); } catch { /* leer */ }
    return { version: chrome.runtime.getManifest().version, loggedIn: !!(await cookieValue("refresh_token_web")), accessMin, lastRefresh: lastRefreshDiag, cookies: await cookieInventory(), offerCaps: offerCaps(), sendCaps: sendCaps() };
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

// Sperre gegen „eigene Sitzung“ mit dem Token des normalen Browsers: Die Web-App schickt nur den
// SHA-256-Fingerabdruck des eingefügten Tokens, wir vergleichen mit dem des Browsers.
async function webappTokenMatch(sender, hash) {
  if (!webappAllowed(sender)) return { error: "not-allowed" };
  try {
    const token = await cookieValue("refresh_token_web");
    if (!token || typeof hash !== "string") return { match: false };
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return { match: hex === hash.toLowerCase() };
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

async function webappToken(sender, fresh) {
  if (!webappAllowed(sender)) return { error: "not-allowed" };
  try {
    const value = cookieValue;
    if (!(await value("refresh_token_web"))) return { error: "not-logged-in" };
    let access = await value("access_token_web");
    const exp = jwtExpiry(access);
    if (fresh) bodyAccessToken = null;
    if (fresh && access) await chrome.cookies.remove({ url: ORIGIN, name: "access_token_web" }).catch(() => {});
    if (fresh || !access || (exp && exp - Date.now() < ACCESS_MIN_LEFT_MS)) {
      // Erst im Hintergrund versuchen, dann (für die Web-App erlaubt) in einem vinted.de-Tab.
      await refreshSession(true, ACCESS_MIN_LEFT_MS, { tab: true });
      access = (await value("access_token_web")) || bodyAccessToken;
    }
    // Angemeldet (Refresh-Token da), aber die Erneuerung hat nicht geklappt – nicht „nicht angemeldet“ melden.
    // 2.9.0: Zeitpunkt der letzten Weitergabe fürs Popup merken (nur die Zeit, nie den Token).
    if (access) chrome.storage.session.set({ lastHandoffAt: Date.now() }).catch(() => {});
    return access ? { accessToken: access } : { error: "refresh-failed", diag: lastRefreshDiag };
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

// ---------- Anmeldung von der Website übernehmen (2.9.1) ----------
// Die Seite /erweiterung-verbinden der Web-App holt (angemeldet, auch per Google) eine eingeschränkte Erweiterungs-
// Sitzung und reicht sie hierher. Wir vertrauen ihr nicht blind: Absender muss die Web-App sein, und die Sitzung wird
// beim Server (/api/extension/me) bestätigt – erst dann wird sie gespeichert. Schlüssel wie in account.js.
const EXT_AUTH_KEY = "extAuth";
const EXT_ID_KEY = "extIdToken";
const webBaseFor = (origin) => (origin === "https://www.jucreative.de" ? "https://jucreative.de" : origin);
async function webappSession(sender, session) {
  if (!webappAllowed(sender)) return { error: "not-allowed" };
  const s = session || {};
  const valid = typeof s.idToken === "string" && s.idToken.length < 8192 && typeof s.refreshToken === "string" && s.refreshToken.length < 8192
    && Number.isFinite(s.expiresAt) && typeof s.user?.uid === "string";
  if (!valid) return { error: "invalid" };
  const base = webBaseFor(new URL(sender.url).origin);
  try {
    const r = await fetch(`${base}/api/extension/me`, { headers: { authorization: `Bearer ${s.idToken}` }, credentials: "omit", cache: "no-store" });
    const json = await r.json().catch(() => ({}));
    if (!r.ok || !json.ok || json.extension !== true || json.user?.uid !== s.user.uid) return { error: "rejected" };
    const user = { uid: json.user.uid, email: json.user.email ?? null };
    await chrome.storage.local.set({ webBase: base, [EXT_AUTH_KEY]: { refreshToken: s.refreshToken, user, base } });
    await chrome.storage.session.set({ [EXT_ID_KEY]: { idToken: s.idToken, expiresAt: s.expiresAt } });
    return { ok: true, email: user.email };
  } catch {
    return { error: "rejected" };
  }
}

// ---------- Senden für die Web-App (2.8.8) ----------
// Vinted nimmt Antworten nur mit der echten Browser-Sitzung an (der Server der Web-App bekommt sonst
// „Login erforderlich“). Deshalb sendet die Erweiterung – nur auf ausdrückliche Anfrage der Web-App (Klick +
// Bestätigung dort), nie automatisch, und nur, wenn im Browser genau das erwartete Vinted-Konto angemeldet ist.
const SEND_TIMEOUT_MS = 25000;
const MAX_SEND_BODY = 4000;

/** Ergebnis einordnen wie der Server der Web-App: sent | failed (sicher nicht angekommen) | unclear (unbekannt). */
function classifySend(r) {
  if (!r) return { status: "unclear", httpStatus: 0, error: "keine Antwort" };
  if (r.ok) return { status: "sent", httpStatus: r.status };
  if (!r.status) return { status: "unclear", httpStatus: 0, error: r.error || "Verbindung abgebrochen" };
  if (r.status >= 500) return { status: "unclear", httpStatus: r.status, error: `Vinted-Fehler ${r.status}` };
  const msg = r.json && typeof r.json.message === "string" ? r.json.message.slice(0, 200) : "";
  return { status: "failed", httpStatus: r.status, error: msg ? `Fehler ${r.status}: ${msg}` : `Fehler ${r.status}` };
}
/** Nutzer-ID aus einem Vinted-JWT (sub, user_id oder uid – wie tokenSubject im Server der Web-App). */
function jwtSub(token) {
  try {
    const part = String(token || "").split(".")[1];
    const json = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    const v = json.sub ?? json.user_id ?? json.uid;
    return v != null && /^\d+$/.test(String(v)) ? String(v) : null;
  } catch {
    return null;
  }
}
/**
 * Vinted-Nutzer-ID des im Browser angemeldeten Kontos. Reihenfolge: Cookie v_uid → Zugangs-Token → Refresh-Token
 * (nur lokal gelesen, nie weitergegeben) → /api/v2/users/current im vinted.de-Tab. null = unbekannt (dann nicht senden).
 */
async function browserUserId(tab) {
  const v = await cookieValue("v_uid");
  if (v && /^\d+$/.test(v)) return v;
  const fromToken = jwtSub(await cookieValue("access_token_web")) || jwtSub(bodyAccessToken) || jwtSub(await cookieValue("refresh_token_web"));
  if (fromToken) return fromToken;
  if (!tab) return null;
  const r = await pageFetch(tab.id, "/api/v2/users/current").catch(() => null);
  const id = r && r.ok && r.json && r.json.user && r.json.user.id;
  return id != null && /^\d+$/.test(String(id)) ? String(id) : null;
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((res) => setTimeout(() => res({ ok: false, status: 0, error: "Zeitüberschreitung" }), ms))]);

// 2.9.3: Vinted sendet Antworten seit 2026-10 über den Messaging-Dienst auf api.vinted.de. Er kennt Unterhaltungen nur
// unter ihrer UUID; unser Postfach (/api/v2/inbox) liefert die alte Zahlen-ID (= core_id_deprecated der Detailansicht).
// 2.9.4: UUID aus der Liste messaging/main/inbox (Cursor), nicht aus dem HTML (die Liste lädt per XHR nach).
const MESSAGING_BASE = "https://api.vinted.de/messaging/main/conversations/";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESOLVE_TIMEOUT_MS = 20000;
/** Zahlen-ID → UUID, nur nach erfolgreicher Prüfung gemerkt (Service Worker: lebt bis zum Neustart). */
const convUuids = new Map();

/**
 * Anfrage an den Messaging-Dienst aus dem vinted.de-Tab – mit den Kopfzeilen, die Vinteds eigene Seite mitschickt
 * (CSRF-Token, Anon-ID, platform, locale). Beides wird im Tab gesucht und nie zurückgegeben, nur ob es gefunden wurde.
 */
async function messagingFetch(tabId, url, options) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [url, options || null],
    func: async (u, opt) => {
      const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
      const html = () => document.documentElement ? document.documentElement.innerHTML : "";
      const fromHtml = (keys) => {
        const m = new RegExp(`(?:${keys})\\\\?"\\s*:\\s*\\\\?"(${UUID})`, "i").exec(html());
        return m ? m[1] : null;
      };
      const meta = document.querySelector('meta[name="csrf-token"]');
      const csrf = (meta && meta.content) || window.__vinted_csrf_token || fromHtml("CSRF_TOKEN|csrf_token|csrfToken");
      const cookie = /(?:^|;\s*)anon_id=([^;]+)/.exec(document.cookie || "");
      const anon = (cookie && decodeURIComponent(cookie[1])) || fromHtml("anon_id|anonId");
      const headers = { "Accept": "application/json, text/plain, */*", "platform": "web", "locale": document.documentElement.lang || "de-DE" };
      if (csrf) headers["X-CSRF-Token"] = csrf;
      if (anon) headers["X-Anon-Id"] = anon;
      let body;
      if (opt && opt.body != null) { headers["Content-Type"] = "application/json"; body = JSON.stringify(opt.body); }
      try {
        const r = await fetch(u, { method: (opt && opt.method) || "GET", headers, body, credentials: "include" });
        let json = null; let text = "";
        try { json = await r.clone().json(); } catch { text = await r.text().catch(() => ""); }
        return { ok: r.ok, status: r.status, json, text: text.slice(0, 2000), csrf: !!csrf, anon: !!anon };
      } catch (e) { return { ok: false, status: 0, error: String(e), csrf: !!csrf, anon: !!anon }; }
    },
  });
  return result;
}

const MESSAGING_INBOX = "https://api.vinted.de/messaging/main/inbox";
/** Höchstens so viele Listenseiten (à 20) und Detailprüfungen je Sendung – danach „nicht gefunden“, nie raten. */
const MAX_INBOX_PAGES = 10;
const MAX_DETAIL_CHECKS = 6;
const pageGap = () => new Promise((r) => setTimeout(r, 300 + Math.random() * 300));

/** Nutzer-ID des Gegenübers in einem Eintrag der Messaging-Liste (opposite_users[].data.id). */
const oppositeIds = (c) => (Array.isArray(c && c.opposite_users) ? c.opposite_users : [])
  .map((u) => String((u && u.data && u.data.id) ?? (u && u.id) ?? "")).filter(Boolean);

/**
 * UUID der Unterhaltung ermitteln und prüfen. Die Liste (messaging/main/inbox) kennt nur UUIDs, keine Zahlen-ID –
 * Vorauswahl über das Gegenüber, dann muss die Detailansicht core_id_deprecated = Zahlen-ID liefern.
 * Ohne bestätigte UUID wird nie gesendet. diag enthält nur Zähler/Status, keine Namen oder Inhalte.
 */
async function resolveConversation(tabId, conv, otherUserId) {
  const diag = { pages: 0, entries: 0, candidates: 0, checks: 0, listStatus: null, detailStatus: null };
  const check = async (uuid) => {
    diag.checks++;
    const r = await messagingFetch(tabId, MESSAGING_BASE + encodeURIComponent(uuid));
    diag.detailStatus = r ? r.status : 0;
    const c = r && r.ok && r.json && (r.json.conversation || r.json);
    if (!c || String(c.id || "").toLowerCase() !== uuid.toLowerCase()) return null;
    if (!UUID_RE.test(conv) && String(c.core_id_deprecated ?? "") !== conv) return null;
    return { uuid: c.id, allowReply: c.allow_reply !== false };
  };
  if (UUID_RE.test(conv)) return { ...(await check(conv)), diag };
  const known = convUuids.get(conv);
  if (known) { const ok = await check(known); if (ok) return { ...ok, diag }; convUuids.delete(conv); }
  const other = /^\d{1,20}$/.test(String(otherUserId || "")) ? String(otherUserId) : null;
  const tried = new Set();
  let cursor = null;
  for (let page = 0; page < MAX_INBOX_PAGES; page++) {
    if (page) await pageGap();
    const url = cursor ? `${MESSAGING_INBOX}?next_cursor=${encodeURIComponent(cursor)}` : MESSAGING_INBOX;
    const r = await messagingFetch(tabId, url);
    diag.listStatus = r ? r.status : 0;
    if (!r || !r.ok || !r.json) break;
    diag.pages++;
    const list = Array.isArray(r.json.conversations) ? r.json.conversations : [];
    diag.entries += list.length;
    // Mit bekanntem Gegenüber nur dessen Unterhaltungen prüfen, sonst der Reihe nach (neueste zuerst).
    const picks = list.filter((c) => c && UUID_RE.test(String(c.id || "")) && (!other || oppositeIds(c).includes(other)));
    diag.candidates += picks.length;
    for (const c of picks) {
      if (diag.checks >= MAX_DETAIL_CHECKS) return { diag };
      if (tried.has(c.id)) continue;
      tried.add(c.id);
      const ok = await check(c.id);
      if (ok) { convUuids.set(conv, ok.uuid); return { ...ok, diag }; }
    }
    const pg = r.json.pagination || {};
    if (!pg.has_next || !pg.next_cursor) break;
    cursor = String(pg.next_cursor);
  }
  return { diag };
}

/**
 * Gemeinsamer Vorspann für Senden und Angebote: angemeldet, Zugang frisch, im Browser genau das erwartete Konto,
 * vinted.de-Tab offen. Liefert { tab, me } oder { fail } – alles, was hier scheitert, hat Vinted nichts geschickt.
 */
async function prepareTab(msg) {
  try {
    if (!(await cookieValue("refresh_token_web"))) return { fail: { status: "failed", error: "not-logged-in" } };
    // Abgelaufener Zugang im Browser: zuerst erneuern (wie für den Token der Web-App, notfalls im vinted.de-Tab) –
    // sonst lehnt Vinted die Anfrage mit 401 ab und das Konto ist nicht erkennbar.
    if ((await accessLeftMs()) < ACCESS_FRESH_MS) await refreshSession(true, ACCESS_FRESH_MS, { tab: true });
    const tab = await findVintedTab();
    const me = await browserUserId(tab);
    if (!me) return { fail: { status: "failed", error: "unknown-account", diag: lastRefreshDiag } };
    if (String(msg?.expectUserId || "") !== me) return { fail: { status: "failed", error: "wrong-account" } };
    // Messaging-Dienst und schreibende /api/v2-Aufrufe gehen nur aus der Vinted-Seite (CORS + CSRF der Seite).
    if (!tab) return { fail: { status: "failed", error: "no-tab" } };
    return { tab, me };
  } catch (e) {
    return { fail: { status: "failed", error: String(e?.message || e) } };
  }
}

/** Wie prepareTab, zusätzlich die Unterhaltung im Messaging-Dienst per GET bestätigt (UUID für das Senden). */
async function prepareConversation(conv, msg) {
  const prep = await prepareTab(msg);
  if (prep.fail) return prep;
  try {
    const target = await withTimeout(resolveConversation(prep.tab.id, conv, msg?.otherUserId), RESOLVE_TIMEOUT_MS);
    if (!target || !target.uuid) return { fail: { status: "failed", error: "conversation-not-found", diag: target && target.diag ? target.diag : { timeout: true } } };
    return { ...prep, target };
  } catch (e) {
    return { fail: { status: "failed", error: String(e?.message || e) } };
  }
}

// ---------- Bildanhang (2.9.6, Web-App 057/058) ----------
// Ein Bild in eine Antwort – so, wie Vinteds Website es macht (Mitschnitt des Nutzers, 2026-10-22):
//   1. POST https://www.vinted.de/api/v2/photos, multipart photo[type]=user_msg + photo[file] (KEINE eigene temp_uuid) ⇒ 200,
//      Antwort u. a. mit id, temp_uuid, photo_temp_uuid, code;
//   2. POST …/messaging/main/conversations/<uuid>/replies mit { content: Text | null, …, photo_temp_uuids: [eine ID] } ⇒ 201.
// Offen (O1): ob temp_uuid oder photo_temp_uuid aus der Upload-Antwort in photo_temp_uuids gehört ⇒ idField bleibt null und
// der Versand gesperrt, bis ein weiterer Mitschnitt das zeigt. Dann idField eintragen und enabled auf true setzen – nur mit
// ausdrücklicher Zustimmung des Nutzers (Marker FREISCHALTEN (057)). 5xx beim Senden nach erfolgreichem Upload ⇒ unklar (041).
const IMAGE_SEND = { enabled: false /* FREISCHALTEN (057) */, photoType: "user_msg", idField: null };
const MAX_PHOTO_DATAURL = Math.ceil((2 * 1024 * 1024 * 4) / 3) + 64;
const PHOTO_RE = /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/;
const ID_FIELDS = ["temp_uuid", "photo_temp_uuid"];
const sendCaps = () => ({ image: IMAGE_SEND.enabled === true && !!IMAGE_SEND.photoType && ID_FIELDS.includes(IMAGE_SEND.idField) });

/**
 * Bild im Tab hochladen (nur freigeschaltet). Liefert { id } (aus genau dem Feld idField der Antwort) oder
 * { fail: { httpStatus, code } } – dann ist nichts gesendet. IDs verlassen die Funktion nur als Rückgabewert, nie im Log.
 */
async function uploadChatPhoto(tabId, dataUrl) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [`${ORIGIN}/api/v2/photos`, dataUrl, IMAGE_SEND.photoType],
    func: async (url, data, type) => {
      const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
      const html = document.documentElement ? document.documentElement.innerHTML : "";
      const m = new RegExp(`CSRF_TOKEN\\\\?"\\s*:\\s*\\\\?"(${UUID})`, "i").exec(html);
      const meta = document.querySelector('meta[name="csrf-token"]');
      const csrf = (meta && meta.content) || (m && m[1]) || null;
      const anon = /(?:^|;\s*)anon_id=([^;]+)/.exec(document.cookie || "");
      const blob = await (await fetch(data)).blob();
      const form = new FormData();
      form.append("photo[type]", type);
      form.append("photo[file]", blob, blob.type === "image/png" ? "karte.png" : "karte.jpg");
      const headers = { Accept: "application/json, text/plain, */*" };
      if (csrf) headers["X-CSRF-Token"] = csrf;
      if (anon) headers["X-Anon-Id"] = decodeURIComponent(anon[1]);
      try {
        const r = await fetch(url, { method: "POST", body: form, headers, credentials: "include" });
        let json = null;
        try { json = await r.json(); } catch { /* keine JSON-Antwort */ }
        return { ok: r.ok, status: r.status, json };
      } catch (e) { return { ok: false, status: 0, error: String(e) }; }
    },
  });
  return pickPhotoId(result);
}
/** Upload-Antwort prüfen: 2xx, JSON, ID genau aus idField (auch unter json.photo) – sonst Fehler, nie geraten. */
function pickPhotoId(r) {
  const code = r && r.json && typeof r.json.code === "number" ? r.json.code : null;
  if (!r || !r.ok || !r.json || typeof r.json !== "object") return { fail: { httpStatus: r ? r.status : 0, code } };
  const field = IMAGE_SEND.idField;
  const from = (o) => (o && typeof o === "object" && typeof o[field] === "string" && o[field].trim() ? o[field].trim() : null);
  const id = ID_FIELDS.includes(field) ? from(r.json) || from(r.json.photo) : null;
  return id ? { id } : { fail: { httpStatus: r.status, code } };
}

async function webappSend(sender, msg) {
  if (!webappAllowed(sender)) return { status: "failed", error: "not-allowed" };
  const conv = String(msg?.conv ?? "");
  const body = typeof msg?.body === "string" ? msg.body.trim() : "";
  const photo = typeof msg?.photo === "string" && msg.photo ? msg.photo : null;
  if (!/^\d{1,20}$/.test(conv) && !UUID_RE.test(conv)) return { status: "failed", error: "bad-conversation" };
  // (057) Bildanhang: gesperrt ⇒ nichts geht raus, auch der Text nicht (der Nutzer wollte beides zusammen senden).
  if (photo && !sendCaps().image) return { status: "failed", error: "image-not-enabled" };
  if (photo && (photo.length > MAX_PHOTO_DATAURL || !PHOTO_RE.test(photo))) return { status: "failed", error: "bad-photo" };
  if ((!body && !photo) || body.length > MAX_SEND_BODY) return { status: "failed", error: "bad-body" };
  // Vor dem Absenden: alles, was hier scheitert, ist sicher nicht gesendet.
  const prep = await prepareConversation(conv, msg);
  if (prep.fail) return prep.fail;
  const { tab, target } = prep;
  if (!target.allowReply) return { status: "failed", error: "reply-not-allowed" };
  let photoId = null;
  if (photo) {
    const up = await uploadChatPhoto(tab.id, photo).catch(() => ({ fail: { httpStatus: 0, code: null } }));
    // Ohne Bild-ID wird nichts gesendet (auch der Text nicht) – sicher nicht angekommen.
    if (!up.id) return { status: "failed", error: "photo-upload-failed", stage: "upload", httpStatus: up.fail.httpStatus, code: up.fail.code };
    photoId = up.id;
  }
  // Reine Bildnachricht: content null (wie Vinteds Website).
  const opts = { method: "POST", body: { content: photo ? body || null : body, is_personal_data_sharing_check_skipped: false, photo_temp_uuids: photoId ? [photoId] : null } };
  const stage = photo ? { stage: "reply" } : {};
  try {
    const r = await withTimeout(messagingFetch(tab.id, `${MESSAGING_BASE}${encodeURIComponent(target.uuid)}/replies`, opts), SEND_TIMEOUT_MS);
    return { ...classifySend(r), via: "tab", ...stage };
  } catch (e) {
    // z. B. Tab während des Sendens geschlossen – ob Vinted die Anfrage bekam, ist unbekannt.
    return { status: "unclear", httpStatus: 0, error: String(e?.message || e), via: "tab", ...stage };
  }
}

// ---------- Angebote für die Web-App (2.9.5, 055) ----------
// Preisanfragen im refold-Postfach beantworten (Annehmen, Ablehnen, Gegenangebot) und eigene Preisangebote senden – nur auf
// ausdrückliche Anfrage der Web-App (Klick + Bestätigung mit Betrag), nie automatisch, nie ein zweiter Versuch.
// Stand vor jeder Aktion: GET /api/v2/conversations/<id> im vinted.de-Tab – derselbe Aufbau, den der Server der Web-App seit
// 040 liest: Nachrichten { entity_type: "offer_request_message" | "offer_message", entity: { offer_request_id, status, price,
// original_price, current, user_id, transaction_id } }, transaction { id, item_id, item_ids, user_side | current_user_side,
// seller_id }. Statuscodes 10 offen, 20 angenommen, 30 abgelehnt, 40 storniert.
// Belege je Aufruf (Mitschnitt des Nutzers, Vinteds Website-Code, Open-Source-Projekte vinted-cli und Velo) stehen an
// OFFER_ENDPOINTS und in vinted-webapp/claude-anleitung/055-angebote-im-chat.md. enabled: false sperrt eine Aktion,
// BEVOR irgendetwas an Vinted geht. Die bindenden Aktionen (counter, offer, reject, accept) hat der Nutzer am 2026-10-22
// ausdrücklich freigegeben (Marker FREISCHALTEN (055)); zum Abschalten (z. B. wenn Vinted das Format ändert) auf false setzen.
const OFFER_ENDPOINTS = {
  // lesend
  state: { enabled: true, binding: false },
  // Methode/URL: Mitschnitt (GET, 200). Antwort { seller_options: { min_price, max_price } } laut Velo.
  options: { enabled: true, binding: false, method: "GET", url: (p) => `${ORIGIN}/api/v2/transactions/${p.tx}/offers/seller_options` },
  // Methode/URL: Mitschnitt (POST bei jeder Eingabe, 200). Body wie Vinteds eigener Website-Code (Preis anbieten, 2026-10-22),
  // Antwort mit total_price (Gesamtpreis des Käufers). Nur Vorschau, nicht bindend.
  estimate: { enabled: true, binding: false, method: "POST", url: () => `${ORIGIN}/api/v2/offer/estimate_with_fees`,
    body: (p) => ({ item_ids: p.itemIds.map(Number), offer_price: { amount: p.price, currency_code: p.currency }, fees: ["buyer_protection"] }) },
  // bindend. Methode/URL: Mitschnitt (POST, 200). Body laut vinted-cli; analog zu Vinteds { offer_request: { price, currency } }.
  counter: { enabled: true /* FREISCHALTEN (055) */, binding: true, needsRequest: true, method: "POST", url: (p) => `${ORIGIN}/api/v2/transactions/${p.tx}/offers`,
    body: (p) => ({ offer: { price: p.price, currency: p.currency } }) },
  offer: { enabled: true /* FREISCHALTEN (055) */, binding: true, needsRequest: false, method: "POST", url: (p) => `${ORIGIN}/api/v2/transactions/${p.tx}/offers`,
    body: (p) => ({ offer: { price: p.price, currency: p.currency } }) },
  // Methode/URL: Mitschnitt (PUT, 200) und vinted-cli; ohne Body.
  reject: { enabled: true /* FREISCHALTEN (055) */, binding: true, needsRequest: true, method: "PUT", url: (p) => `${ORIGIN}/api/v2/transactions/${p.tx}/offer_requests/${p.req}/reject`, body: null },
  // vinted-cli und Velo (unabhängig voneinander), Muster wie reject; ohne Body. In refold noch nicht live ausgeführt.
  accept: { enabled: true /* FREISCHALTEN (055) */, binding: true, needsRequest: true, method: "PUT", url: (p) => `${ORIGIN}/api/v2/transactions/${p.tx}/offer_requests/${p.req}/accept`, body: null },
};
/** Freigeschaltete Aktionen (die Web-App zeigt gesperrte Knöpfe als solche). */
const offerCaps = () => Object.keys(OFFER_ENDPOINTS).filter((k) => OFFER_ENDPOINTS[k].enabled === true);

const OFFER_STATUS = { 10: "pending", 20: "accepted", 30: "rejected", 40: "cancelled" };
const OFFER_PRICE_RE = /^\d{1,5}(\.\d{1,2})?$/;
const ID_RE = /^\d{1,20}$/;
const REQUEST_KEY_RE = /^[A-Za-z0-9-]{8,64}$/;
const OFFER_TIMEOUT_MS = 25000;
const OFFER_RESULT_TTL_MS = 30 * 60 * 1000;

const idStr = (v) => (v == null || v === "" ? null : ID_RE.test(String(v)) ? String(v) : null);
const shortStr = (v, n) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : v == null ? "" : String(v).slice(0, n));
const cents = (v) => Math.round(Number(v) * 100);
/** "12.0" | 12 | { amount, currency_code } → { amount, currency } (Währung notfalls aus dem Nachbarfeld currency). */
function money(p, currency) {
  if (p && typeof p === "object") {
    const a = String(p.amount ?? "");
    return a && Number.isFinite(Number(a)) ? { amount: a, currency: shortStr(p.currency_code ?? p.currency ?? currency, 3) } : null;
  }
  return p != null && p !== "" && Number.isFinite(Number(p)) ? { amount: String(p), currency: shortStr(currency, 3) } : null;
}
/** Statuscode → pending | accepted | rejected | cancelled | unknown (Wörter werden auch verstanden). */
function offerState(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (OFFER_STATUS[s]) return OFFER_STATUS[s];
  return Object.values(OFFER_STATUS).includes(s) ? s : "unknown";
}

/**
 * Angebote und Transaktion einer Unterhaltung – nur Zahlen, Status und Ja/Nein, keine Namen oder Texte.
 * Versteht den Aufbau von /api/v2/conversations (entity_type + entity) und des Messaging-Dienstes (message_type + data.entity).
 */
function extractDeal(json, me) {
  const root = json && typeof json === "object" ? json : {};
  const c = root.conversation && typeof root.conversation === "object" ? root.conversation : root;
  const tx = c.transaction && typeof c.transaction === "object" ? c.transaction : {};
  const list = Array.isArray(c.messages) ? c.messages : Array.isArray(c.thread?.messages) ? c.thread.messages : Array.isArray(root.messages) ? root.messages : [];
  const offers = [];
  const types = {};
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const type = shortStr(m.entity_type || m.message_type || "", 40);
    types[type] = (types[type] || 0) + 1;
    if (!/offer/i.test(type)) continue;
    const e = (m.entity && typeof m.entity === "object" && m.entity) || (m.data && typeof m.data === "object" && (m.data.entity || m.data)) || {};
    const kind = /request/i.test(type) ? "offer_request" : "offer";
    const user = idStr(e.user_id);
    offers.push({
      kind, type,
      offerRequestId: idStr(e.offer_request_id ?? (kind === "offer_request" ? e.id : null)),
      offerId: kind === "offer" ? idStr(e.offer_id ?? e.id) : null,
      transactionId: idStr(e.transaction_id),
      status: shortStr(String(e.status ?? ""), 20), state: offerState(e.status),
      statusTitle: shortStr(e.status_title, 80), priceLabel: shortStr(e.price_label, 40),
      price: money(e.price, e.currency), originalPrice: money(e.original_price, e.currency),
      current: e.current === true ? true : e.current === false ? false : null,
      priceFixed: e.price_fixed === true,
      mine: me && user ? user === me : null,
      createdAt: m.created_at_ts ?? m.created_at ?? e.created_at ?? null,
    });
  }
  const itemIds = (Array.isArray(tx.item_ids) && tx.item_ids.length ? tx.item_ids : [tx.item_id]).map(idStr).filter(Boolean).slice(0, 20);
  const userSide = shortStr(tx.user_side ?? tx.current_user_side ?? "", 20).toLowerCase();
  const sellerId = idStr(tx.seller_id);
  // Rolle: laut Vinted (user_side / seller_id); sonst gilt: Preisanfragen schickt nur der Käufer an den Verkäufer.
  const seller = userSide ? userSide === "seller" : sellerId && me ? sellerId === me : offers.some((o) => o.kind === "offer_request" && o.mine === false) ? true : null;
  const currency = offers.map((o) => o.price && o.price.currency).find(Boolean) || (money(tx.offer_price) || {}).currency || null;
  return {
    id: idStr(c.id), offers, transactionId: idStr(tx.id) || offers.map((o) => o.transactionId).find(Boolean) || null,
    itemIds, seller, currency, allowReply: c.allow_reply !== false, types,
  };
}
/** Was die Web-App bekommt (ohne die Typen-Zählung). */
const dealSnapshot = (d) => (d ? { offers: d.offers, transactionId: d.transactionId, itemIds: d.itemIds, seller: d.seller, currency: d.currency, allowReply: d.allowReply } : null);

/** Antwort auf Zahlen/Ja-Nein/kurze Codes reduziert (seller_options, estimate_with_fees) – keine Namen, Texte, URLs. */
function numbersOnly(v, key = "", depth = 0) {
  if (depth > 5) return undefined;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => numbersOnly(x, key, depth + 1)).filter((x) => x !== undefined);
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) { const r = numbersOnly(x, k, depth + 1); if (r !== undefined) o[k] = r; }
    return o;
  }
  if (typeof v === "number" || typeof v === "boolean" || v == null) return v;
  const s = String(v);
  if (/^-?\d+(\.\d+)?$/.test(s)) return s;
  if (/currency|code|status|type|kind|label|title|message|error/i.test(key) && !/https?:|@/.test(s)) return s.slice(0, 120);
  return undefined;
}

/** HTTP-Ergebnis einer Vinted-Anfrage → Fehlercode für die Web-App (sicher nichts passiert). */
function vintedFail(r) {
  if (!r || !r.status) return "network";
  if (r.status === 401) return "not-logged-in";
  if (r.status === 403) return "blocked";
  if (r.status === 404) return "conversation-not-found";
  if (r.status === 429) return "rate-limited";
  return `vinted-${r.status}`;
}

/** Unterhaltung frisch laden (GET /api/v2/conversations/<id> im Tab) und prüfen, dass es genau diese ist. */
async function loadDeal(tabId, conv, me) {
  const r = await withTimeout(messagingFetch(tabId, `${ORIGIN}/api/v2/conversations/${encodeURIComponent(conv)}`), RESOLVE_TIMEOUT_MS);
  if (!r || !r.ok || !r.json) return { fail: { status: "failed", error: vintedFail(r), httpStatus: r ? r.status : 0 } };
  const deal = extractDeal(r.json, me);
  if (deal.id !== conv) return { fail: { status: "failed", error: "conversation-not-found" } };
  return { deal };
}

/** Eine bindende Aktion nur für den Verkäufer, auf die richtige Transaktion und ein offenes Angebot mit unverändertem Preis. */
function offerGuard(action, deal, msg) {
  const ep = OFFER_ENDPOINTS[action];
  if (!deal.transactionId) return "no-transaction";
  const expectTx = idStr(msg?.transactionId);
  if (expectTx && expectTx !== deal.transactionId) return "conversation-changed";
  if (deal.seller !== true) return "not-seller";
  if (!deal.allowReply) return "reply-not-allowed";
  if (!ep.needsRequest) return null;
  const req = idStr(msg?.offerRequestId);
  const o = req && deal.offers.find((x) => x.kind === "offer_request" && x.offerRequestId === req);
  if (!o) return "offer-not-found";
  if (o.state !== "pending" || o.current === false) return "offer-not-open";
  if (o.mine !== false) return "offer-is-mine";
  if (!o.price || cents(o.price.amount) !== cents(msg?.expectedPrice)) return "price-changed";
  return null;
}

/**
 * Ist die Aktion im neu geladenen Stand zu sehen? ok | not-visible | other | price-mismatch | unavailable.
 * Annehmen ⇒ Anfrage angenommen; Ablehnen ⇒ abgelehnt/storniert; Angebot ⇒ neues eigenes Angebot mit genau diesem Preis.
 */
function offerAfterCheck(action, before, after, p) {
  if (!after) return "unavailable";
  if (action === "accept" || action === "reject") {
    const o = after.offers.find((x) => x.kind === "offer_request" && x.offerRequestId === p.req);
    if (!o || o.state === "pending" || o.state === "unknown") return "not-visible";
    if (action === "accept") return o.state === "accepted" ? "ok" : "other";
    return o.state === "rejected" || o.state === "cancelled" ? "ok" : "other";
  }
  const key = (x) => x.offerId || `${x.createdAt}|${x.price ? x.price.amount : ""}`;
  const known = new Set(before.offers.filter((x) => x.kind === "offer").map(key));
  const fresh = after.offers.filter((x) => x.kind === "offer" && x.mine !== false && !known.has(key(x)));
  if (!fresh.length) return "not-visible";
  return fresh.some((x) => x.price && cents(x.price.amount) === cents(p.price)) ? "ok" : "price-mismatch";
}

// Doppelschutz: dieselbe Anfrage (requestKey der Web-App) wird nie zweimal an Vinted geschickt – das gespeicherte Ergebnis
// kommt zurück. Dazu je Unterhaltung höchstens eine Aktion gleichzeitig. Gemerkt im Speicher und in chrome.storage.session
// (überlebt einen Neustart des Service Workers, nicht des Browsers).
const offerResults = new Map();
const offerBusy = new Set();
async function rememberedOffer(key) {
  const now = Date.now();
  for (const [k, v] of offerResults) if (now - v.at > OFFER_RESULT_TTL_MS) offerResults.delete(k);
  if (offerResults.has(key)) return offerResults.get(key).result;
  try {
    const { offerResults: stored } = await chrome.storage.session.get("offerResults");
    const hit = stored && stored[key];
    if (hit && now - hit.at <= OFFER_RESULT_TTL_MS) return hit.result;
  } catch { /* ohne Speicher nur im Speicher gemerkt */ }
  return null;
}
async function rememberOffer(key, result) {
  const now = Date.now();
  offerResults.set(key, { at: now, result });
  try {
    const { offerResults: stored } = await chrome.storage.session.get("offerResults");
    const next = Object.fromEntries(Object.entries(stored || {}).filter(([, v]) => v && now - v.at <= OFFER_RESULT_TTL_MS));
    next[key] = { at: now, result };
    await chrome.storage.session.set({ offerResults: next });
  } catch { /* leer */ }
}

async function webappOffer(sender, msg) {
  if (!webappAllowed(sender)) return { status: "failed", error: "not-allowed" };
  const action = String(msg?.action || "");
  const ep = OFFER_ENDPOINTS[action];
  if (!ep) return { status: "failed", error: "bad-action" };
  if (ep.enabled !== true) return { status: "failed", error: "not-enabled", caps: offerCaps() };
  const conv = String(msg?.conv ?? "");
  if (!ID_RE.test(conv)) return { status: "failed", error: "bad-conversation" };
  const price = msg?.price == null ? null : String(msg.price);
  if ((action === "counter" || action === "offer" || action === "estimate") && (!price || !OFFER_PRICE_RE.test(price) || cents(price) <= 0)) return { status: "failed", error: "bad-price" };
  const currency = /^[A-Z]{3}$/.test(String(msg?.currency || "")) ? String(msg.currency) : null;

  // ---- lesend: Zustand, Verkäufer-Optionen, Gebührenvorschau
  if (!ep.binding) {
    const prep = await prepareTab(msg);
    if (prep.fail) return prep.fail;
    if (action === "state") {
      const loaded = await loadDeal(prep.tab.id, conv, prep.me);
      if (loaded.fail) return loaded.fail;
      const d = loaded.deal;
      // Angebotsnachrichten da, aber nichts lesbar ⇒ nur die Typen (keine Inhalte) als Hinweis auf ein geändertes Format.
      const diag = !d.offers.length && Object.keys(d.types).some((t) => /offer/i.test(t)) ? { messageTypes: d.types } : undefined;
      return { status: "ok", ...dealSnapshot(d), caps: offerCaps(), diag };
    }
    const tx = idStr(msg?.transactionId);
    if (!tx) return { status: "failed", error: "no-transaction" };
    const itemIds = (Array.isArray(msg?.itemIds) ? msg.itemIds : []).map(idStr).filter(Boolean).slice(0, 20);
    if (action === "estimate" && !itemIds.length) return { status: "failed", error: "no-item" };
    const p = { tx, price, itemIds, currency: currency || "EUR" };
    const r = await withTimeout(messagingFetch(prep.tab.id, ep.url(p), ep.method === "GET" ? null : { method: ep.method, body: ep.body(p) }), OFFER_TIMEOUT_MS);
    if (!r || !r.ok) return { status: "failed", error: vintedFail(r), httpStatus: r ? r.status : 0 };
    return { status: "ok", data: numbersOnly(r.json) };
  }

  // ---- bindend
  const requestKey = String(msg?.requestKey || "");
  if (!REQUEST_KEY_RE.test(requestKey)) return { status: "failed", error: "bad-request-key" };
  const earlier = await rememberedOffer(requestKey);
  if (earlier) return { ...earlier, repeated: true };
  if (offerBusy.has(conv)) return { status: "failed", error: "busy" };
  offerBusy.add(conv);
  try {
    // Vor der Aktion: alles, was hier scheitert, hat Vinted nichts geschickt.
    const prep = await prepareTab(msg);
    if (prep.fail) return prep.fail;
    const { tab, me } = prep;
    const loaded = await loadDeal(tab.id, conv, me);
    if (loaded.fail) return loaded.fail;
    const before = loaded.deal;
    const why = offerGuard(action, before, msg);
    if (why) return { status: "failed", error: why, ...dealSnapshot(before) };
    const req = ep.needsRequest ? before.offers.find((x) => x.kind === "offer_request" && x.offerRequestId === idStr(msg.offerRequestId)) : null;
    const p = { tx: before.transactionId, req: req ? req.offerRequestId : null, price: price ? (cents(price) / 100).toFixed(2) : null,
      currency: (req && req.price && req.price.currency) || before.currency || currency || "EUR" };

    let res;
    try {
      const r = await withTimeout(messagingFetch(tab.id, ep.url(p), { method: ep.method, body: ep.body ? ep.body(p) : undefined }), OFFER_TIMEOUT_MS);
      res = classifySend(r);
      if (r && r.status === 403) res = { status: "failed", httpStatus: 403, error: "blocked" };
      // 2xx mit HTML statt JSON (z. B. eine Prüfseite): nicht als Erfolg werten, der Abgleich unten entscheidet.
      if (res.status === "sent" && r && r.json == null && /<html/i.test(r.text || "")) res = { status: "unclear", httpStatus: r.status, error: "unerwartete Antwort von Vinted" };
    } catch (e) {
      res = { status: "unclear", httpStatus: 0, error: String(e?.message || e) };
    }
    // Neuen Stand laden (wie die Website) und prüfen, ob die Aktion dort zu sehen ist. Nur lesend – nie ein zweiter Versuch.
    let after = null;
    try { const again = await loadDeal(tab.id, conv, me); after = again.deal || null; } catch { /* leer */ }
    const afterCheck = offerAfterCheck(action, before, after, p);
    let result;
    if (res.status === "sent") result = { status: "confirmed", httpStatus: res.httpStatus, afterCheck, after: dealSnapshot(after) };
    else if (res.status === "unclear" && afterCheck === "ok") result = { status: "confirmed", httpStatus: res.httpStatus, afterCheck, resolvedBy: "after-check", after: dealSnapshot(after) };
    else result = { ...res, afterCheck, after: dealSnapshot(after) };
    await rememberOffer(requestKey, result);
    return result;
  } finally {
    offerBusy.delete(conv);
  }
}

// ---------- Relisten für die Web-App (2.9.8, Web-App 070) ----------
// Vinted nimmt das Anlegen einer Anzeige vom Server der Web-App nicht an (403 Sicherheitsprüfung, Test 2026-11-16) – wie
// Antworten (041) und Angebote (055). Deshalb macht die Erweiterung die drei schreibenden Aufrufe im vinted.de-Tab, so wie
// Vinteds eigene Seite (Mitschnitt des Nutzers 2026-11-16, vinted-webapp/claude-anleitung/068 + 070):
//   upload: POST /api/v2/photos, multipart photo[type]=item, photo[file], photo[temp_uuid] ⇒ { id }
//   create: POST /api/v2/item_upload/items, JSON { item: {…}, push_up, parcel, upload_session_id } ⇒ { item: { id } }
//   delete: POST /api/v2/items/<id>/delete, ohne Body ⇒ { code: 0 }
// Nur auf ausdrückliche Anfrage der Web-App (Klick + Bestätigung), nur für genau das erwartete Vinted-Konto, jeder Aufruf
// höchstens einmal je requestKey. Die Zustandsmaschine (Checkpoints, Vergleich vor dem Löschen) liegt in der Web-App.
// enabled: false sperrt eine Aktion, BEVOR etwas an Vinted geht. Relisten hat der Nutzer am 2026-11-16 zum Testen
// freigegeben (Marker FREISCHALTEN (070)).
const RELIST_ENDPOINTS = {
  upload: { enabled: true /* FREISCHALTEN (070) */, timeout: 45000, url: () => `${ORIGIN}/api/v2/photos` },
  create: { enabled: true /* FREISCHALTEN (070) */, timeout: 45000, url: () => `${ORIGIN}/api/v2/item_upload/items` },
  delete: { enabled: true /* FREISCHALTEN (070) */, timeout: 30000, url: (p) => `${ORIGIN}/api/v2/items/${p.itemId}/delete` },
};
const relistCaps = () => Object.keys(RELIST_ENDPOINTS).filter((k) => RELIST_ENDPOINTS[k].enabled === true);
const RELIST_KEY_RE = /^[A-Za-z0-9:._-]{8,160}$/;
const RELIST_PHOTO_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+=*$/;
const MAX_RELIST_PHOTO = Math.ceil((9 * 1024 * 1024 * 4) / 3) + 64;
const MAX_RELIST_BODY = 60000;
const relistBusy = new Set();
// 2.10.0 (Web-App 077): Zeitbudget unter den 90 s der Web-App – Vorbereitung höchstens 20 s (bis dahin ging nichts an
// Vinted), der Aufruf selbst höchstens 45 s. Sonst antwortete die Erweiterung zu spät und alles galt als „unklar“.
const RELIST_PREPARE_MS = 20000;
const RELIST_KEEPALIVE_MS = 20000;

/** Ablauf je requestKey (nur Stufe, Zeiten, Ergebnis – nie Token oder Bild): received → prepared → sent → done. */
async function relistJournal(requestKey, patch) {
  const key = `relistLog:${requestKey}`;
  const now = Date.now();
  try {
    const { relistLog: stored } = await chrome.storage.session.get("relistLog");
    const next = Object.fromEntries(Object.entries(stored || {}).filter(([, v]) => v && now - v.at <= OFFER_RESULT_TTL_MS));
    next[key] = { ...(next[key] || { startedAt: now }), ...patch, at: now };
    await chrome.storage.session.set({ relistLog: next });
  } catch { /* ohne Speicher keine Auskunft – die Web-App bleibt dann bei „unklar“ */ }
}
async function relistStatus(sender, msg) {
  if (!webappAllowed(sender)) return { error: "not-allowed" };
  const requestKey = String(msg?.requestKey || "");
  if (!RELIST_KEY_RE.test(requestKey)) return { error: "bad-request-key" };
  try {
    const { relistLog: stored } = await chrome.storage.session.get("relistLog");
    const hit = stored && stored[`relistLog:${requestKey}`];
    if (!hit || Date.now() - hit.at > OFFER_RESULT_TTL_MS) return { stage: "unknown" };
    return { stage: hit.stage, result: hit.result || null, ms: hit.ms || null };
  } catch { return { stage: "unknown" }; }
}

// Ein offenes sendResponse hält den Service Worker nicht wach; ein langer Aufruf im Tab ohne weitere Ereignisse endete
// nach ~30 s Leerlauf mit „message port closed“. Solange ein Relist-Aufruf läuft, alle 20 s eine Erweiterungs-API rufen.
let relistKeepalive = null;
function keepRelistAlive() {
  if (relistKeepalive || !relistBusy.size) return;
  relistKeepalive = setTimeout(async () => {
    relistKeepalive = null;
    if (!relistBusy.size) return;
    try { await chrome.runtime.getPlatformInfo(); } catch { /* nur zum Wachhalten */ }
    keepRelistAlive();
  }, RELIST_KEEPALIVE_MS);
}

/** Tab für Schreibaufrufe: geladen, nicht verworfen, nicht eingefroren (dort wartet executeScript, bis er wieder aktiv ist). */
async function findRelistTab() {
  const tabs = await chrome.tabs.query({ url: "https://www.vinted.de/*" }).catch(() => []);
  const usable = tabs.filter((t) => t.status === "complete" && !t.discarded && !t.frozen);
  return usable.find((t) => t.active) || usable[0] || null;
}

/** Schreibender Aufruf im vinted.de-Tab mit CSRF/Anon-ID der Seite; Foto als multipart, sonst JSON oder ohne Body. */
async function relistTabFetch(tabId, url, opt) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [url, opt],
    func: async (u, o) => {
      const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
      const html = document.documentElement ? document.documentElement.innerHTML : "";
      const m = new RegExp(`CSRF_TOKEN\\\\?"\\s*:\\s*\\\\?"(${UUID})`, "i").exec(html);
      const meta = document.querySelector('meta[name="csrf-token"]');
      const csrf = (meta && meta.content) || window.__vinted_csrf_token || (m && m[1]) || null;
      const anon = /(?:^|;\s*)anon_id=([^;]+)/.exec(document.cookie || "");
      const headers = { Accept: "application/json, text/plain, */*", platform: "web", locale: document.documentElement.lang || "de-DE" };
      if (csrf) headers["X-CSRF-Token"] = csrf;
      if (anon) headers["X-Anon-Id"] = decodeURIComponent(anon[1]);
      let body;
      // 2.10.0: Bild ohne fetch(data:) umwandeln (die CSP der Seite kann das verbieten); Fehler hier ⇒ nichts gesendet.
      try {
        if (o.photo) {
          const comma = o.photo.dataUrl.indexOf(",");
          const type = o.photo.dataUrl.slice(5, o.photo.dataUrl.indexOf(";"));
          const bin = atob(o.photo.dataUrl.slice(comma + 1));
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const blob = new Blob([bytes], { type });
          const ext = { "image/png": "png", "image/webp": "webp", "image/gif": "gif" }[type] || "jpg";
          body = new FormData();
          body.append("photo[type]", "item");
          body.append("photo[file]", blob, `photo.${ext}`);
          body.append("photo[temp_uuid]", o.photo.tempUuid);
        } else if (o.json != null) {
          headers["Content-Type"] = "application/json";
          body = JSON.stringify(o.json);
        }
      } catch (e) { return { notSent: true, error: String(e).slice(0, 120) }; }
      try {
        const r = await fetch(u, { method: "POST", headers, body, credentials: "include" });
        let json = null; let text = "";
        try { json = await r.clone().json(); } catch { text = await r.text().catch(() => ""); }
        return { ok: r.ok, status: r.status, json, text: text.slice(0, 500) };
      } catch (e) { return { ok: false, status: 0, error: String(e) }; }
    },
  });
  return result;
}

/** ok | failed (Vinted hat sicher nicht ausgeführt: 4xx mit Antwort) | unclear (0, 5xx, HTML statt JSON). */
function classifyRelist(r) {
  if (!r || !r.status) return { status: "unclear", httpStatus: 0, error: (r && r.error) || "keine Antwort" };
  if (r.status >= 500) return { status: "unclear", httpStatus: r.status, error: `Vinted-Fehler ${r.status}` };
  if (r.ok && r.json == null) return { status: "unclear", httpStatus: r.status, error: "unerwartete Antwort von Vinted" };
  if (r.ok) return { status: "ok", httpStatus: r.status };
  if (r.status === 403) return { status: "failed", httpStatus: 403, error: "blocked" };
  if (r.status === 429) return { status: "failed", httpStatus: 429, error: "rate-limited" };
  const j = r.json || {};
  const detail = Array.isArray(j.errors) ? j.errors.map((e) => (e && (e.value || e.field)) || "").filter(Boolean).join(", ") : "";
  const msg = [typeof j.message === "string" ? j.message : "", detail].filter(Boolean).join(" – ").slice(0, 200);
  return { status: "failed", httpStatus: r.status, error: msg || `Fehler ${r.status}` };
}

/** Grobe Prüfung des Anlege-Bodys (Aufbau wie der Mitschnitt); die genaue Prüfung macht die Web-App vor dem Senden. */
function relistBodyOk(b) {
  const it = b && b.item;
  return !!(it && it.id === null && UUID_RE.test(String(it.temp_uuid || "")) && UUID_RE.test(String(b.upload_session_id || ""))
    && typeof it.title === "string" && it.title.trim() && Array.isArray(it.assigned_photos)
    && it.assigned_photos.length >= 1 && it.assigned_photos.length <= 20
    && it.assigned_photos.every((p) => p && Number.isSafeInteger(p.id) && p.id > 0)
    && JSON.stringify(b).length <= MAX_RELIST_BODY);
}

async function webappRelist(sender, msg) {
  if (!webappAllowed(sender)) return { status: "failed", error: "not-allowed" };
  const op = String(msg?.op || "");
  const ep = RELIST_ENDPOINTS[op];
  if (!ep) return { status: "failed", error: "bad-action" };
  if (ep.enabled !== true) return { status: "failed", error: "not-enabled", caps: relistCaps() };
  const requestKey = String(msg?.requestKey || "");
  const job = String(msg?.job || "");
  if (!RELIST_KEY_RE.test(requestKey) || !UUID_RE.test(job)) return { status: "failed", error: "bad-request-key" };
  // Eingaben prüfen, bevor irgendetwas an Vinted geht.
  let opt;
  const p = {};
  if (op === "upload") {
    const photo = typeof msg?.photo === "string" ? msg.photo : "";
    if (!photo || photo.length > MAX_RELIST_PHOTO || !RELIST_PHOTO_RE.test(photo)) return { status: "failed", error: "bad-photo" };
    if (!UUID_RE.test(String(msg?.tempUuid || ""))) return { status: "failed", error: "bad-temp-uuid" };
    opt = { photo: { dataUrl: photo, tempUuid: String(msg.tempUuid) } };
  } else if (op === "create") {
    if (!relistBodyOk(msg?.body)) return { status: "failed", error: "bad-body" };
    opt = { json: msg.body };
  } else {
    p.itemId = idStr(msg?.itemId);
    if (!p.itemId) return { status: "failed", error: "bad-item" };
    opt = {};
  }
  const key = `relist:${requestKey}`;
  const earlier = await rememberedOffer(key);
  if (earlier) return { ...earlier, repeated: true };
  if (relistBusy.has(job)) return { status: "failed", error: "busy" };
  relistBusy.add(job);
  keepRelistAlive();
  const t0 = Date.now();
  const ms = { prepare: null, fetch: null };
  // Endergebnis ohne Vinted-Aufruf: im Ablauf vermerken (die Web-App fragt nach einem Timeout danach).
  const notSent = async (fail) => {
    ms.prepare = Date.now() - t0;
    const out = { ...fail, stage: "prepare", ms };
    await relistJournal(requestKey, { stage: "done", result: out, ms });
    return out;
  };
  try {
    await relistJournal(requestKey, { stage: "received", op });
    // Vor dem Aufruf: alles, was hier scheitert, hat Vinted nichts geschickt.
    const prep = await withTimeout(prepareTab(msg).then((x) => ({ prep: x })), RELIST_PREPARE_MS);
    if (!prep.prep) return await notSent({ status: "failed", error: "prepare-timeout" });
    if (prep.prep.fail) return await notSent(prep.prep.fail);
    const tab = await findRelistTab();
    if (!tab) return await notSent({ status: "failed", error: "no-tab" });
    ms.prepare = Date.now() - t0;
    await relistJournal(requestKey, { stage: "prepared", ms });
    let result;
    try {
      await relistJournal(requestKey, { stage: "sent", ms });
      const t1 = Date.now();
      const r = await withTimeout(relistTabFetch(tab.id, ep.url(p), opt), ep.timeout);
      ms.fetch = Date.now() - t1;
      if (r && r.notSent) return await notSent({ status: "failed", error: `photo-decode: ${r.error || ""}`.slice(0, 160) });
      result = classifyRelist(r);
      if (result.status === "ok") {
        const j = r.json || {};
        const id = op === "upload" ? j.id : op === "create" ? j.item && j.item.id : null;
        if (op === "delete") {
          if (j.code != null && j.code !== 0) result = { status: "unclear", httpStatus: r.status, error: `Vinted-Code ${j.code}` };
        } else if (id == null || !ID_RE.test(String(id))) {
          result = { status: "unclear", httpStatus: r.status, error: "keine ID in der Antwort" };
        } else result.id = String(id);
      }
    } catch (e) {
      // z. B. Tab während des Aufrufs geschlossen – ob Vinted ihn bekam, ist unbekannt.
      result = { status: "unclear", httpStatus: 0, error: String(e?.message || e) };
    }
    result = { ...result, stage: "fetch", ms };
    await rememberOffer(key, result);
    await relistJournal(requestKey, { stage: "done", result, ms });
    if (result.status !== "ok") console.warn("[relist]", op, result.status, result.httpStatus || 0, result.error || "", JSON.stringify(ms));
    return result;
  } finally {
    relistBusy.delete(job);
  }
}

// ---------- Verbindung zu Vinted (ohne Fenster) ----------

let lastTransport = "direct";
let csrfToken = null;

function looksLikeChallenge(text) {
  return /just a moment|cf-|challenge|attention required|captcha/i.test(String(text || "").slice(0, 2000));
}

// fetch direkt aus dem Service Worker. Ergebnis wie pageFetch: {ok,status,json,text,retryAfter}.
async function directFetch(path, options) {
  try {
    const headers = { "Accept": "application/json" };
    let body;
    if (options && options.body != null) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
      if (options.csrf) headers["X-CSRF-Token"] = options.csrf;
    }
    const r = await fetch(ORIGIN + path, {
      method: (options && options.method) || "GET",
      headers, body, credentials: "include", cache: "no-store",
    });
    const raw = await r.text().catch(() => "");
    let json = null, text = "";
    try { json = JSON.parse(raw); } catch { text = raw.slice(0, 2000); }
    return { ok: r.ok, status: r.status, json, text, retryAfter: r.headers.get("retry-after") };
  } catch (e) {
    return { ok: false, status: 0, error: String(e) };
  }
}

// Erneuert die Vinted-Anmeldung des Browsers – so wie vinted.de selbst:
//   1. GET /  (liefert die CSRF-Token; früher setzte Vinted hier schon den neuen Zugangs-Token)
//   2. Seit 2026-10 leitet „/“ aber auf /session-refresh um, eine Seite, deren JavaScript
//      POST /web/api/auth/refresh aufruft. Fehlt danach ein frischer access_token_web, machen wir
//      diesen Aufruf selbst. Origin/Referer setzt die Header-Regel (setupHeaderRule) auf vinted.de.
// Rotiert wird dabei nur der Token im Cookie-Speicher des Browsers – derselbe, den die vinted.de-Tabs nutzen.
// Ergebnis: true, wenn danach ein gültiger Zugangs-Token da ist (bzw. die Seite ok war, falls Cookies nicht lesbar).
let refreshPromise = null;
let lastRefresh = 0;
const ACCESS_FRESH_MS = 2 * 60 * 1000;
// Diagnose des letzten Erneuerungsversuchs – nur Status-Codes, Pfade und Ja/Nein, nie Token-Werte.
let lastRefreshDiag = null;
const minutesLeft = (ms) => (ms === Infinity ? null : Math.round(ms / 60000));
function parseCsrf(html) {
  const m = /<meta[^>]+name="csrf-token"[^>]+content="([^"]+)"/i.exec(html)
    || /<meta[^>]+content="([^"]+)"[^>]+name="csrf-token"/i.exec(html)
    || /"csrf_?token"\s*:\s*"([^"]+)"/i.exec(html)
    || /CSRF_TOKEN\\?"\s*:\s*\\?"([^"\\]+)/.exec(html);
  return m ? m[1] : null;
}
async function accessLeftMs() {
  const token = (await cookieValue("access_token_web")) || bodyAccessToken;
  if (!token) return 0;
  const exp = jwtExpiry(token);
  return exp == null ? Infinity : exp - Date.now();
}
// opts.tab: Klappt es im Hintergrund nicht, in einem vinted.de-Tab erneuern (siehe refreshInTab).
function refreshSession(force = false, minLeftMs = ACCESS_FRESH_MS, opts = {}) {
  if (refreshPromise) return refreshPromise;
  if (!force && Date.now() - lastRefresh < REFRESH_GAP_MS) return Promise.resolve(false);
  const diag = { at: new Date().toISOString(), home: null, homePath: null, csrf: false, accessBefore: null, post: null, postKeys: null, accessAfter: null, tab: null, tabPost: null, tabKeys: null, bodyToken: false, cookies: null, error: null };
  lastRefreshDiag = diag;
  refreshPromise = (async () => {
    try {
      try { diag.accessBefore = minutesLeft(await accessLeftMs()); } catch { /* Cookies nicht lesbar */ }
      const r = await fetch(`${ORIGIN}/`, { credentials: "include", cache: "no-store", headers: { "Accept": "text/html" } });
      diag.home = r.status;
      try { diag.homePath = new URL(r.url).pathname; } catch { /* leer */ }
      const csrf = parseCsrf(await r.text().catch(() => ""));
      if (csrf) csrfToken = csrf;
      diag.csrf = !!csrfToken;
      let left;
      try { left = await accessLeftMs(); } catch { return r.ok; } // Cookies nicht lesbar → wie früher
      diag.accessAfter = minutesLeft(left);
      if (left >= minLeftMs) return true;
      const headers = { "Accept": "application/json, text/plain, */*", "Content-Type": "application/json" };
      if (csrfToken) headers["X-CSRF-Token"] = csrfToken;
      const p = await fetch(`${ORIGIN}/web/api/auth/refresh`, { method: "POST", credentials: "include", cache: "no-store", headers, body: "{}" });
      diag.post = p.status;
      try {
        const json = JSON.parse(await p.text());
        diag.postKeys = Object.keys(json || {}).slice(0, 12);
        const t = tokenFromJson(json);
        if (t) { bodyAccessToken = t; diag.bodyToken = true; }
      } catch { diag.postKeys = null; }
      left = await accessLeftMs();
      diag.accessAfter = minutesLeft(left);
      if (left >= minLeftMs) return true;
      // Aus dem Hintergrund schickt Chrome die Login-Cookies von vinted.de nicht immer mit (Anfrage gilt als
      // „fremde Seite“) – dann bleibt GET / auf „/“ statt nach /session-refresh. Im vinted.de-Tab klappt es.
      if (!opts.tab) return false;
      left = await refreshInTab(minLeftMs, diag);
      diag.accessAfter = minutesLeft(left);
      return left >= minLeftMs;
    } catch (e) {
      diag.error = String(e?.message || e).slice(0, 120);
      return false;
    } finally {
      diag.cookies = await cookieInventory();
      lastRefresh = Date.now();
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

// Erneuern im Kontext von vinted.de selbst (Cookies werden dort immer mitgeschickt):
//   offener vinted.de-Tab → dort POST /web/api/auth/refresh (mit CSRF aus der Seite)
//   kein Tab → einen Tab im Hintergrund öffnen (nicht aktiv). Vinted erneuert beim Laden selbst
//   (/session-refresh); erst wenn das nicht reicht, der POST. Danach wird der Tab wieder geschlossen.
// Nie zwei Erneuerungen gleichzeitig: beim neuen Tab zuerst abwarten, ob Vinted selbst erneuert.
const TAB_LOAD_MS = 15000;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitForAccess(minLeftMs, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if ((await accessLeftMs()) >= minLeftMs) return true;
    await sleepMs(500);
  }
  return false;
}
async function waitTabComplete(tabId, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return false;
    if (t.status === "complete") return true;
    await sleepMs(300);
  }
  return false;
}
async function refreshInTab(minLeftMs, diag) {
  let tab = await findVintedTab();
  let opened = false;
  try {
    if (!tab) {
      tab = await chrome.tabs.create({ url: `${ORIGIN}/`, active: false });
      opened = true;
      diag.tab = "opened";
      await waitTabComplete(tab.id, TAB_LOAD_MS);
      if (await waitForAccess(minLeftMs, 6000)) return accessLeftMs(); // Vinted hat selbst erneuert
    } else {
      diag.tab = "existing";
    }
    const r = await pageFetch(tab.id, "/web/api/auth/refresh", { method: "POST", body: {} });
    diag.tabPost = r?.status ?? null;
    diag.tabKeys = r?.json ? Object.keys(r.json).slice(0, 12) : null;
    const t = tokenFromJson(r?.json);
    if (t) { bodyAccessToken = t; diag.bodyToken = true; }
    await waitForAccess(minLeftMs, 3000);
    return accessLeftMs();
  } catch (e) {
    diag.error = String(e?.message || e).slice(0, 120);
    return accessLeftMs().catch(() => 0);
  } finally {
    if (opened && tab?.id != null) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

const isAuthFail = (r) => r.status === 401 || r.json?.message_code === "invalid_authentication_token";
// 403 (Cloudflare/DataDome) oder eine HTML-Seite, wo JSON erwartet wurde.
const isBlocked = (r) => r.status === 403 || (r.status !== 0 && !r.json && (r.ok || looksLikeChallenge(r.text)));

// Ein bereits offener vinted.de-Tab des Nutzers – wird nur mitbenutzt, nie geöffnet oder umgeleitet.
async function findVintedTab() {
  const tabs = await chrome.tabs.query({ url: "https://www.vinted.de/*" }).catch(() => []);
  return tabs.find((t) => t.status === "complete" && !t.discarded) || null;
}

// Führt fetch in einem vinted.de-Tab aus (GET oder POST) und gibt {ok,status,json,text,retryAfter} zurück.
async function pageFetch(tabId, path, options) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [path, options || null],
    func: async (p, opt) => {
      try {
        const headers = { "Accept": "application/json" };
        let body;
        if (opt && opt.body != null) {
          headers["Content-Type"] = "application/json";
          body = JSON.stringify(opt.body);
          // CSRF-Token, das Vinted im <meta> oder window ablegt, mitsenden.
          const meta = document.querySelector('meta[name="csrf-token"]');
          const token = (meta && meta.content) || (window.__vinted_csrf_token) || null;
          if (token) headers["X-CSRF-Token"] = token;
        }
        const r = await fetch(p, {
          method: (opt && opt.method) || "GET",
          headers, body, credentials: "include",
        });
        let json = null; let text = "";
        try { json = await r.clone().json(); } catch { text = await r.text().catch(() => ""); }
        return { ok: r.ok, status: r.status, json, text: text.slice(0, 2000), retryAfter: r.headers.get("retry-after") };
      } catch (e) { return { ok: false, status: 0, error: String(e) }; }
    },
  });
  return result;
}

// Eine Anfrage an vinted.de: direkt → bei abgelaufenem Login erneuern und wiederholen
// → bei Sicherheitsprüfung über einen offenen vinted.de-Tab.
async function vintedFetch(path, options) {
  let r = await directFetch(path, options);
  if (isAuthFail(r) && await refreshSession()) r = await directFetch(path, options);
  if (isBlocked(r)) {
    const tab = await findVintedTab();
    if (tab) {
      const viaTab = await pageFetch(tab.id, path, options).catch(() => null);
      if (viaTab) { lastTransport = "tab"; return viaTab; }
    }
    return r;
  }
  lastTransport = "direct";
  return r;
}

// GET auf eine API-Adresse; wirft je nach Antwort einen passenden Fehler.
async function apiGet(path) {
  const r = await vintedFetch(path);
  if (r.ok && r.json) return r.json;
  if (isAuthFail(r)) {
    throw new AuthError("Du bist bei vinted.de nicht angemeldet. Melde dich an und klicke auf „Jetzt aktualisieren“.");
  }
  if (r.status === 429) {
    const sec = parseInt(r.retryAfter, 10);
    throw new RateLimitError(Number.isFinite(sec) ? sec * 1000 : null);
  }
  if (isBlocked(r)) throw new ChallengeError("Vinted möchte eine Sicherheitsprüfung.");
  if (r.status === 0) throw new Error(`Netzwerkfehler (${r.error || "keine Verbindung"}).`);
  throw Object.assign(new Error(`Vinted antwortet mit Fehler ${r.status}.`), { status: r.status });
}

// Nur nach Klick auf „Jetzt aktualisieren“: Bei einer Sicherheitsprüfung einen
// normalen vinted.de-Tab zeigen (vorhandenen nach vorn holen oder einen neuen
// im aktuellen Fenster öffnen) und warten, bis die Prüfung erledigt ist.
async function apiGetInteractive(path) {
  const start = Date.now();
  let shown = false;
  for (;;) {
    try {
      return await apiGet(path);
    } catch (e) {
      if (!(e instanceof ChallengeError) || Date.now() - start > CHALLENGE_WAIT_MS) throw e;
      if (!shown) {
        shown = true;
        await setState("Vinted möchte eine Sicherheitsprüfung – bitte im Vinted-Tab abschließen, danach geht es automatisch weiter.", "warn", true);
        const tab = await findVintedTab();
        if (tab) {
          await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        } else {
          await chrome.tabs.create({ url: `${ORIGIN}/`, active: true }).catch(() => {});
        }
      }
      await sleep(3000);
    }
  }
}

// ---------- Listen laden ----------

function slim(o) {
  return {
    id: o.transaction_id,
    title: String(o.title || "").replace(/\s+/g, " ").trim(),
    amount: parseFloat(o.price?.amount) || 0,
    status: String(o.status || "").trim(),
    userStatus: o.transaction_user_status || "",
    date: o.date,
    photo: o.photo_url || o.photo?.url || "",
    conv: o.conversation_id || "",
  };
}

function slimListing(it) {
  const p = it.price;
  const amount = p && typeof p === "object" ? parseFloat(p.amount) : parseFloat(p);
  return {
    id: it.id,
    title: String(it.title || "").replace(/\s+/g, " ").trim(),
    brand: it.brand_title || it.brand?.title || "",
    size: it.size_title || it.size || "",
    price: Number.isFinite(amount) ? amount : 0,
    currency: (p && p.currency_code) || it.currency || "EUR",
    views: it.view_count ?? it.stats?.view_count ?? 0,
    favourites: it.favourite_count ?? it.favorite_count ?? 0,
    photo: it.photo?.url || (Array.isArray(it.photos) && it.photos[0]?.url) || "",
    login: it.user?.login || "",
    date: it.created_at_ts || it.updated_at_ts || it.created_at || null,
    reserved: !!it.is_reserved,
    draft: !!it.is_draft,
    hidden: it.is_visible === false,
    url: it.url || `${ORIGIN}/items/${it.id}`,
  };
}

// Blättert durch eine Liste. get(path) holt eine Seite, pick(data) liefert die Einträge.
async function fetchPages(get, pathFor, pick, maxPages, onPage) {
  const raw = [];
  let page = 1, totalPages = 1;
  do {
    if (onPage) await onPage(page, totalPages);
    const data = await get(pathFor(page));
    const arr = pick(data);
    if (!Array.isArray(arr)) {
      if (page === 1) throw new Error(`Vinted hat keine Liste geliefert (${data?.message || "unbekannte Antwort"}).`);
      break;
    }
    raw.push(...arr);
    totalPages = data.pagination?.total_pages || 1;
    page += 1;
    if (page <= Math.min(totalPages, maxPages)) await pagePause();
  } while (page <= Math.min(totalPages, maxPages));
  return raw;
}

const dedupe = (list) => {
  const seen = new Set();
  return list.filter((o) => !seen.has(o.id) && seen.add(o.id));
};

async function getUserId(get) {
  try {
    const c = await chrome.cookies.get({ url: ORIGIN, name: "v_uid" });
    if (c && /^\d+$/.test(c.value)) return c.value;
  } catch { /* cookies evtl. nicht verfügbar */ }
  const me = await get("/api/v2/users/current");
  return me?.user?.id ? String(me.user.id) : null;
}

// Neue/aktualisierte Einträge (Seite 1) in den gespeicherten Stand einarbeiten.
function mergeById(stored, fresh) {
  const map = new Map((Array.isArray(stored) ? stored : []).map((o) => [o.id, o]));
  for (const o of fresh) map.set(o.id, o);
  return [...map.values()];
}
const byDateDesc = (a, b) => new Date(b.date) - new Date(a.date);

// ---------- Abgleich ----------

async function autoSync(source = "dashboard") {
  const sync = await getSync();
  const now = Date.now();
  if (sync.paused) return { ok: false, skipped: "paused", sync };
  if (sync.backoffUntil && now < sync.backoffUntil) return { ok: false, skipped: "backoff", sync };
  if (sync.lastAttempt && now - sync.lastAttempt < MIN_AUTO_GAP_MS) return { ok: true, skipped: "recent", sync };
  const fullEvery = FULL_EVERY_MS[source] || FULL_EVERY_MS.dashboard;
  const mode = !sync.lastFull || now - sync.lastFull > fullEvery ? "full" : "quick";
  return runSync(mode, { interactive: false });
}

async function runSync(mode, { interactive }) {
  if (running) return { ok: false, skipped: "running", sync: await getSync() };
  const lock = (await getSync()).lockAt;
  if (lock && Date.now() - lock < LOCK_STALE_MS) return { ok: false, skipped: "running", sync: await getSync() };
  running = true;
  const sync0 = await patchSync({ lockAt: Date.now(), phase: "running", mode, lastAttempt: Date.now() });

  if (interactive) {
    setBadge("…", "#23325a");
    await setState("Verbinde mit Vinted …", "info", true);
  }

  try {
    const get = interactive ? apiGetInteractive : apiGet;
    const full = mode === "full";
    const maxPages = full ? 1000 : 1;
    const progress = (label) => interactive
      ? (page, total) => setState(`Lade ${label}${total > 1 ? ` – Seite ${page} von ${total}` : ""} …`, "info", true)
      : null;

    const ordersRaw = await fetchPages(get, (p) => ORDERS_PATH("purchased", p), (d) => d?.my_orders, maxPages, progress("Käufe"));

    // Verkäufe und Angebote sind optional – ein Fehler dort verwirft die Käufe nicht.
    // Nur Anmelde-, Bremse- und Prüfungsfehler brechen ab, die betreffen alles.
    const optional = async (fn, label) => {
      try { return await fn(); } catch (e) {
        if (e instanceof AuthError || e instanceof RateLimitError || e instanceof ChallengeError) throw e;
        console.warn(`${label} konnten nicht geladen werden:`, e);
        return null;
      }
    };
    await pagePause();
    const salesRaw = await optional(
      () => fetchPages(get, (p) => ORDERS_PATH("sold", p), (d) => d?.my_orders, maxPages, progress("Verkäufe")), "Verkäufe");
    await pagePause();
    const listingsRaw = await optional(async () => {
      const uid = await getUserId(get);
      if (!uid) throw new Error("Benutzer-ID nicht gefunden.");
      // Vinted hat den Pfad geändert (alt /users/<id>/items → 404, 2026-10): zuerst der Kleiderschrank, bei 404 der alte.
      // Der Kleiderschrank liefert auch geschlossene („als verkauft markiert“ zum Relisten) – die zeigt das Plugin nicht.
      let last = null;
      for (const base of [`/api/v2/wardrobe/${uid}/items`, `/api/v2/users/${uid}/items`]) {
        try {
          const items = await fetchPages(get, (p) => `${base}?page=${p}&per_page=20&order=relevance`,
            (d) => d?.items, full ? MAX_LISTING_PAGES : 1, progress("Angebote"));
          return items.filter((it) => it?.is_closed !== true);
        } catch (e) {
          if (e?.status === 404) { last = e; continue; }
          throw e;
        }
      }
      throw last;
    }, "Angebote");

    const stored = await chrome.storage.local.get(["orders", "sales", "listings"]);
    const fresh = {
      orders: dedupe(ordersRaw.map(slim)),
      sales: salesRaw ? dedupe(salesRaw.map(slim)) : null,
      listings: listingsRaw ? dedupe(listingsRaw.map(slimListing)) : null,
    };
    const next = {};
    for (const key of ["orders", "sales", "listings"]) {
      if (!fresh[key]) continue; // nicht geladen → alten Stand behalten
      let list = full ? fresh[key] : mergeById(stored[key], fresh[key]);
      if (key !== "listings") list = list.sort(byDateDesc);
      // Nur schreiben, wenn sich etwas geändert hat – sonst zeichnet die Übersicht jede Minute neu.
      if (JSON.stringify(list) !== JSON.stringify(stored[key] || [])) next[key] = list;
    }
    await chrome.storage.local.set({ ...next, updatedAt: Date.now() });

    await patchSync({
      phase: "idle", lockAt: null, lastOk: Date.now(), transport: lastTransport, ...(full ? { lastFull: Date.now() } : {}),
      error: null, errorKind: null, paused: null, backoffStep: 0, backoffUntil: null,
    });
    if (interactive) {
      const counts = await chrome.storage.local.get(["orders", "sales", "listings"]);
      await setState(`${counts.orders?.length || 0} Käufe, ${counts.sales?.length || 0} Verkäufe und ${counts.listings?.length || 0} Angebote geladen.`, "ok", false);
    } else if (sync0.paused || sync0.errorKind) {
      // Ein vorheriger Hinweis (Bremse, Prüfung) ist erledigt.
      await setState("Verbindung zu Vinted wieder ok.", "ok", false);
    }
    setBadge("");
    return { ok: true, mode, changed: Object.keys(next), sync: await getSync() };
  } catch (err) {
    const sync = await handleSyncError(err, interactive);
    return { ok: false, error: err.message, sync };
  } finally {
    running = false;
    const s = await getSync();
    if (s.lockAt) await patchSync({ lockAt: null, phase: "idle" });
  }
}

async function handleSyncError(err, interactive) {
  const base = { phase: "idle", lockAt: null, error: err.message };
  let sync;
  if (err instanceof RateLimitError) {
    // Exponentiell länger warten; einen Retry-After-Header von Vinted respektieren.
    const step = Math.min(((await getSync()).backoffStep || 0), BACKOFF_MS.length - 1);
    const wait = Math.max(BACKOFF_MS[step], err.retryAfterMs || 0);
    const until = Date.now() + wait;
    sync = await patchSync({ ...base, errorKind: "ratelimit", backoffStep: step + 1, backoffUntil: until });
    const at = new Date(until).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    await setState(`Vinted bremst gerade (zu viele Anfragen). Nächster automatischer Versuch um ${at}.`, "warn", false);
  } else if (err instanceof AuthError) {
    sync = await patchSync({ ...base, errorKind: "auth", paused: "auth" });
    await setState(err.message, "error", false);
  } else if (err instanceof ChallengeError) {
    sync = await patchSync({ ...base, errorKind: "challenge", paused: "challenge" });
    await setState("Vinted möchte eine Sicherheitsprüfung. Klicke auf „Jetzt aktualisieren“ – vinted.de öffnet sich als normaler Tab, dort kurz bestätigen, danach läuft die automatische Aktualisierung weiter.", "warn", false);
  } else {
    sync = await patchSync({ ...base, errorKind: "other" });
    // Einzelne Aussetzer beim automatischen Abgleich nicht groß melden, der nächste Takt versucht es erneut.
    if (interactive) await setState(err.message, "error", false);
  }
  if (interactive || err instanceof AuthError) setBadge("!", "#c9746b");
  return sync;
}

// ---------- Postfach (Chat) ----------
// Gesendet wird ausschließlich nach deinem Klick, nie automatisch.

async function msgRequest(msg) {
  try {
    if (msg.type === "inbox") {
      const page = msg.page || 1;
      const r = await vintedFetch(`/api/v2/inbox?page=${page}&per_page=20`);
      if (!r.ok) return { ok: false, error: r.status === 401 ? "nicht angemeldet" : r.status === 429 ? "zu viele Anfragen, bitte kurz warten" : `Fehler ${r.status}` };
      return { ok: true, data: r.json };
    }
    if (msg.type === "thread") {
      const r = await vintedFetch(`/api/v2/conversations/${encodeURIComponent(msg.id)}`);
      if (!r.ok) return { ok: false, error: `Fehler ${r.status}` };
      return { ok: true, data: r.json };
    }
    if (msg.type === "send") {
      // Senden am liebsten über einen offenen vinted.de-Tab (dort liegt das CSRF-Token),
      // sonst direkt mit dem Token aus der Startseite.
      const path = `/api/v2/conversations/${encodeURIComponent(msg.id)}/replies`;
      const opts = { method: "POST", body: { reply: { body: msg.body } } };
      const tab = await findVintedTab();
      let r;
      if (tab) {
        r = await pageFetch(tab.id, path, opts);
      } else {
        if (!csrfToken) await refreshSession(true);
        r = await directFetch(path, { ...opts, csrf: csrfToken });
      }
      if (!r.ok) {
        if (r.status === 0) return { ok: false, error: r.error || "Netzwerkfehler" };
        return { ok: false, error: tab ? `Fehler ${r.status}` : `Fehler ${r.status} – öffne vinted.de in einem Tab und sende dann erneut` };
      }
      return { ok: true, data: r.json };
    }
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// ---------- Einzelne Bestellung: Versand & Details ----------
// Vinted liefert Tracking, Versanddienstleister, Ziel und weitere Fotos nicht in
// der Liste, sondern erst beim Öffnen einer Bestellung. Der genaue Endpunkt ist
// nicht dokumentiert, daher werden ein paar plausible Adressen nacheinander
// probiert und die erste brauchbare JSON-Antwort verwendet.

async function loadDetail(id, conv) {
  const key = `detail:${id}`;
  await chrome.storage.session.set({ [key]: { status: "loading", at: Date.now() } });
  try {
    const candidates = [
      `/api/v2/my_orders/${encodeURIComponent(id)}`,
      `/api/v2/transactions/${encodeURIComponent(id)}`,
      conv ? `/api/v2/conversations/${encodeURIComponent(conv)}` : null,
    ].filter(Boolean);

    let data = null, source = null, listOnly = false;
    for (const [idx, path] of candidates.entries()) {
      if (idx > 0) await pagePause();
      let json;
      try {
        json = await apiGet(path);
      } catch (e) {
        if (e instanceof ChallengeError) throw new Error("Vinted möchte eine Sicherheitsprüfung. Klicke links auf „Jetzt aktualisieren“, schließe sie ab und lade die Details dann erneut.");
        if (e instanceof AuthError || e instanceof RateLimitError) throw e;
        continue; // 404 o. ä. → nächsten Endpunkt probieren
      }
      if (!json || typeof json !== "object") continue;
      if (json.my_orders) { listOnly = true; continue; }
      data = json; source = ORIGIN + path; break;
    }
    if (!data && listOnly) {
      await chrome.storage.session.set({ [key]: { status: "error", message: "Dieser Endpunkt liefert nur die Bestellliste. Bitte sende mir die Antwort beim Öffnen einer Bestellung, dann ergänze ich den richtigen Endpunkt.", at: Date.now() } });
      return;
    }
    if (!data) throw new Error("Keine Detaildaten erhalten. Prüfe, ob du bei vinted.de angemeldet bist.");
    await chrome.storage.session.set({ [key]: { status: "ok", data, source, at: Date.now() } });
  } catch (e) {
    await chrome.storage.session.set({ [key]: { status: "error", message: e.message, at: Date.now() } });
  }
}
