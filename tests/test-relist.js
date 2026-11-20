// Relisten für die Web-App (2.9.8, Web-App 070). Geprüft mit nachgebauten Antworten (Vertrag aus dem Mitschnitt 068):
// - gesperrt (Not-Aus) ⇒ kein Aufruf im Tab; falsches Konto/ungültige Eingaben ⇒ nichts an Vinted
// - je Aktion genau ein Aufruf an die belegte Adresse, Foto als multipart-Angabe mit temp_uuid, Anlegen mit JSON-Body
// - Ergebnis ok (nur ID), failed (4xx, 403 = blocked), unclear (0/5xx/HTML, Tab weg); requestKey nie zweimal an Vinted
const fs = require("fs"), vm = require("vm"), assert = require("assert");
const src = fs.readFileSync(require("path").join(__dirname, "..", "background.js"), "utf8");
const jwt = (sub) => "h." + Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url") + ".s";
const JOB = "11111111-1111-4111-8111-111111111111", TEMP = "22222222-2222-4222-8222-222222222222", SESSION = "33333333-3333-4333-8333-333333333333";
const PHOTO = "data:image/jpeg;base64,/9j/4AAQ";

function makeEnv(reply) {
  const jar = { refresh_token_web: "R", v_uid: "100", access_token_web: jwt(100) };
  const calls = { writes: [] };
  let messageListener = null;
  const ev = () => ({ addListener() {} });
  const session = {};
  const chrome = {
    storage: { session: { get: async (k) => ({ [k]: session[k] }), set: async (o) => Object.assign(session, o), remove: async () => {} }, local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    runtime: { id: "ext", onMessage: { addListener(fn) { messageListener = fn; } }, onInstalled: ev(), onStartup: ev(), getURL: (p) => p, getManifest: () => ({ version: "2.10.0" }) },
    alarms: { get: async () => null, create() {}, onAlarm: ev() },
    declarativeNetRequest: { updateSessionRules: async () => {} },
    tabs: { query: async () => [{ id: 5, status: "complete", url: "https://www.vinted.de/" }], get: async (id) => ({ id, status: "complete" }), create: async () => ({ id: 9 }), remove: async () => {} },
    scripting: { executeScript: async ({ args }) => {
      calls.writes.push({ url: String(args[0]), opt: args[1] });
      const r = typeof reply === "function" ? reply(String(args[0])) : reply;
      if (r === "throw") throw new Error("Tab geschlossen");
      if (r === "hang") return new Promise(() => {});
      return [{ result: r }];
    } },
    cookies: {
      get: async ({ name }) => (jar[name] ? { value: jar[name] } : null),
      getAll: async ({ name, partitionKey }) => (partitionKey ? [] : jar[name] ? [{ name, value: jar[name], domain: ".vinted.de", path: "/" }] : []),
      remove: async () => {},
    },
  };
  const fetch = async () => ({ ok: true, status: 200, text: async () => "", headers: { get: () => null } });
  const fast = (f, ms) => setTimeout(f, (ms || 0) >= 10000 ? 150 : 1);
  const ctx = { chrome, fetch, crypto: globalThis.crypto, TextEncoder, Uint8Array, atob: (s) => Buffer.from(s, "base64").toString("binary"), console: { warn() {}, log() {} }, setTimeout: fast, Date, Math, JSON, Promise, Map, Set, URL, RegExp, parseInt, parseFloat, Number, String, Error, Object, Array, Infinity, isNaN };
  vm.createContext(ctx);
  vm.runInContext(src + "\n;globalThis.__api = { webappRelist, relistStatus, RELIST_ENDPOINTS, relistCaps };", ctx);
  return { calls, api: ctx.__api, messageListener, chrome, run: (code) => vm.runInContext(code, ctx), rejectRelist: () => vm.runInContext("webappRelist = async () => { throw new Error(\"diagnose\") }", ctx) };
}
const sender = { id: "ext", url: "http://localhost:3000/dashboard/angebote" };
let n = 0;
const msg = (o = {}) => ({ job: JOB, expectUserId: "100", requestKey: `${JOB}:x:${++n}:2026-11-16T13:00:00.000Z`, ...o });
const body = (o = {}) => ({ item: { id: null, temp_uuid: TEMP, title: "Jacke", assigned_photos: [{ id: 501, orientation: 0 }], ...o }, push_up: false, parcel: null, upload_session_id: SESSION });
const ok = (json) => ({ ok: true, status: 200, json });

(async () => {
  // 1) Auslieferung: alles an; Not-Aus ⇒ not-enabled ohne Aufruf
  let e = makeEnv(ok({ id: 501 }));
  assert.deepStrictEqual([...e.api.relistCaps()], ["upload", "create", "delete"]);
  e.api.RELIST_ENDPOINTS.create.enabled = false;
  let r = await e.api.webappRelist(sender, msg({ op: "create", body: body() }));
  assert.deepStrictEqual([r.status, r.error], ["failed", "not-enabled"]);
  assert.strictEqual(e.calls.writes.length, 0);

  // 2) Fremde Seite, falsches Konto, ungültige Eingaben ⇒ nichts an Vinted
  e = makeEnv(ok({ id: 501 }));
  r = await e.api.webappRelist({ id: "ext", url: "https://boese.example/" }, msg({ op: "upload", photo: PHOTO, tempUuid: TEMP }));
  assert.strictEqual(r.error, "not-allowed");
  r = await e.api.webappRelist(sender, msg({ op: "upload", photo: PHOTO, tempUuid: TEMP, expectUserId: "999" }));
  assert.strictEqual(r.error, "wrong-account");
  for (const [m, err] of [[{ op: "upload", photo: "data:text/html;base64,AAAA", tempUuid: TEMP }, "bad-photo"], [{ op: "upload", photo: PHOTO, tempUuid: "x" }, "bad-temp-uuid"],
    [{ op: "create", body: body({ id: 5 }) }, "bad-body"], [{ op: "create", body: body({ assigned_photos: [] }) }, "bad-body"], [{ op: "delete", itemId: "abc" }, "bad-item"], [{ op: "upload", requestKey: "x" }, "bad-request-key"]]) {
    r = await e.api.webappRelist(sender, msg(m));
    assert.strictEqual(r.error, err, JSON.stringify(m));
  }
  assert.strictEqual(e.calls.writes.length, 0);

  // 3) Foto: multipart mit temp_uuid an /api/v2/photos ⇒ nur die ID zurück
  r = await e.api.webappRelist(sender, msg({ op: "upload", photo: PHOTO, tempUuid: TEMP }));
  assert.deepStrictEqual([r.status, r.id], ["ok", "501"]);
  assert.strictEqual(e.calls.writes[0].url, "https://www.vinted.de/api/v2/photos");
  assert.strictEqual(JSON.stringify(e.calls.writes[0].opt), JSON.stringify({ photo: { dataUrl: PHOTO, tempUuid: TEMP } }));

  // 4) Anlegen: JSON-Body unverändert an item_upload/items ⇒ item.id; derselbe requestKey nie zweimal an Vinted
  e = makeEnv(ok({ item: { id: 200 }, code: 0 }));
  const create = msg({ op: "create", body: body() });
  r = await e.api.webappRelist(sender, create);
  assert.deepStrictEqual([r.status, r.id], ["ok", "200"]);
  assert.strictEqual(e.calls.writes[0].url, "https://www.vinted.de/api/v2/item_upload/items");
  assert.strictEqual(JSON.stringify(e.calls.writes[0].opt), JSON.stringify({ json: body() }));
  r = await e.api.webappRelist(sender, create);
  assert.deepStrictEqual([r.status, r.id, r.repeated], ["ok", "200", true]);
  assert.strictEqual(e.calls.writes.length, 1);

  // 5) Löschen: ohne Body an items/<id>/delete; code ≠ 0 ⇒ unklar
  e = makeEnv(ok({ code: 0 }));
  r = await e.api.webappRelist(sender, msg({ op: "delete", itemId: "100" }));
  assert.strictEqual(r.status, "ok");
  assert.strictEqual(JSON.stringify([e.calls.writes[0].url, e.calls.writes[0].opt]), JSON.stringify(["https://www.vinted.de/api/v2/items/100/delete", {}]));
  e = makeEnv(ok({ code: 99 }));
  assert.strictEqual((await e.api.webappRelist(sender, msg({ op: "delete", itemId: "100" }))).status, "unclear");

  // 6) Einordnung: 403 ⇒ blocked, 400 ⇒ failed mit Vinteds Text, 500/0/HTML/Tab weg/keine ID ⇒ unklar
  const cases = [
    [{ ok: false, status: 403, json: null }, "failed", "blocked"],
    [{ ok: false, status: 429, json: null }, "failed", "rate-limited"],
    [{ ok: false, status: 400, json: { message: "Titel fehlt" } }, "failed", "Titel fehlt"],
    [{ ok: false, status: 502, json: null }, "unclear"],
    [{ ok: false, status: 0, error: "abgebrochen" }, "unclear"],
    [{ ok: true, status: 200, json: null, text: "<html>" }, "unclear"],
    ["throw", "unclear"],
    [ok({ item: {} }), "unclear"],
  ];
  for (const [reply, status, error] of cases) {
    e = makeEnv(reply);
    r = await e.api.webappRelist(sender, msg({ op: "create", body: body() }));
    assert.strictEqual(r.status, status, JSON.stringify(reply));
    if (error) assert.strictEqual(r.error, error);
    assert.strictEqual(e.calls.writes.length, 1);
  }
  // 7) Unerwartete Promise-Ablehnung im Service Worker antwortet als unklar statt den Port zu schließen.
  e = makeEnv(ok({ id: 501 }));
  e.rejectRelist();
  r = await new Promise((resolve) => {
    assert.strictEqual(e.messageListener({ type: "webappRelist" }, sender, resolve), true);
  });
  assert.strictEqual(r.status, "unclear");
  assert.match(r.error, /background-error: diagnose/);

  // 8) (2.10.0) Ablauf je requestKey: received → prepared → sent → done; Auskunft nur Stufe/Ergebnis/Zeiten
  e = makeEnv(ok({ id: 501 }));
  const up = msg({ op: "upload", photo: PHOTO, tempUuid: TEMP });
  r = await e.api.webappRelist(sender, up);
  assert.deepStrictEqual([r.status, r.id, r.stage], ["ok", "501", "fetch"]);
  let st = await e.api.relistStatus(sender, { requestKey: up.requestKey });
  assert.deepStrictEqual([st.stage, st.result.status, st.result.id], ["done", "ok", "501"]);
  assert.ok(!JSON.stringify(st).includes("base64"));
  assert.strictEqual((await e.api.relistStatus(sender, { requestKey: `${JOB}:upload:9:unbekannt` })).stage, "unknown");
  assert.strictEqual((await e.api.relistStatus({ id: "ext", url: "https://boese.example/" }, { requestKey: up.requestKey })).error, "not-allowed");

  // 9) Vorbereitung hängt ⇒ nach dem Budget „failed: prepare-timeout“ (nichts an Vinted), im Ablauf als done vermerkt
  e = makeEnv(ok({ id: 501 }));
  e.run("prepareTab = () => new Promise(() => {})");
  const hung = msg({ op: "upload", photo: PHOTO, tempUuid: TEMP });
  r = await e.api.webappRelist(sender, hung);
  assert.deepStrictEqual([r.status, r.error, r.stage], ["failed", "prepare-timeout", "prepare"]);
  assert.strictEqual(e.calls.writes.length, 0);
  st = await e.api.relistStatus(sender, { requestKey: hung.requestKey });
  assert.deepStrictEqual([st.stage, st.result.error], ["done", "prepare-timeout"]);

  // 10) Nur eingefrorene/verworfene vinted.de-Tabs ⇒ no-tab ohne Aufruf; sonst der aktive, nicht eingefrorene Tab
  e = makeEnv(ok({ id: 501 }));
  e.chrome.tabs.query = async () => [{ id: 5, status: "complete", frozen: true }, { id: 6, status: "complete", discarded: true }];
  r = await e.api.webappRelist(sender, msg({ op: "upload", photo: PHOTO, tempUuid: TEMP }));
  assert.deepStrictEqual([r.status, r.error], ["failed", "no-tab"]);
  assert.strictEqual(e.calls.writes.length, 0);
  let usedTab = null;
  e = makeEnv(ok({ id: 501 }));
  e.chrome.tabs.query = async () => [{ id: 5, status: "complete", frozen: true }, { id: 7, status: "complete" }, { id: 8, status: "complete", active: true }];
  const exec = e.chrome.scripting.executeScript;
  e.chrome.scripting.executeScript = async (o) => { usedTab = o.target.tabId; return exec(o); };
  r = await e.api.webappRelist(sender, msg({ op: "upload", photo: PHOTO, tempUuid: TEMP }));
  assert.deepStrictEqual([r.status, usedTab], ["ok", 8]);

  // 11) Aufruf im Tab hängt ⇒ unklar mit Stufe fetch; im Ablauf „done“ mit unklarem Ergebnis
  e = makeEnv("hang");
  const slow = msg({ op: "create", body: body() });
  r = await e.api.webappRelist(sender, slow);
  assert.deepStrictEqual([r.status, r.stage], ["unclear", "fetch"]);
  st = await e.api.relistStatus(sender, { requestKey: slow.requestKey });
  assert.deepStrictEqual([st.stage, st.result.status], ["done", "unclear"]);

  // 12) Bild im Tab nicht umwandelbar ⇒ sicher nicht gesendet (failed)
  e = makeEnv({ notSent: true, error: "InvalidCharacterError" });
  r = await e.api.webappRelist(sender, msg({ op: "upload", photo: PHOTO, tempUuid: TEMP }));
  assert.strictEqual(r.status, "failed");
  assert.match(r.error, /^photo-decode/);
  console.log("test-relist: ok");
})().catch((err) => { console.error(err); process.exit(1); });
