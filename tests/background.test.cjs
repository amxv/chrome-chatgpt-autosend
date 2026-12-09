const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const SECRET = "abcdef0123456789abcdef0123456789";
const source = readFileSync(join(__dirname, "..", "background.js"), "utf8");

function makeWorker({ secret = SECRET } = {}) {
  const local = new Map(secret ? [["autosendSecret", secret]] : []);
  const session = new Map();
  const listeners = {};
  let now = 50000;
  let optionsOpened = 0;
  let localAccessLevel;
  const id = "extension-test";

  function getEntries(store, keys) {
    if (keys === null) return Object.fromEntries(store);
    if (typeof keys === "string") return store.has(keys) ? { [keys]: store.get(keys) } : {};
    return Object.fromEntries(keys.filter((key) => store.has(key)).map((key) => [key, store.get(key)]));
  }

  const chrome = {
    runtime: {
      id,
      getURL: (name) => `chrome-extension://${id}/${name}`,
      openOptionsPage: async () => { optionsOpened++; },
      onInstalled: { addListener: (fn) => { listeners.installed = fn; } },
      onMessage: { addListener: (fn) => { listeners.message = fn; } }
    },
    webNavigation: { onCommitted: { addListener: (fn) => { listeners.committed = fn; } } },
    tabs: { onRemoved: { addListener: (fn) => { listeners.tabRemoved = fn; } } },
    storage: {
      local: {
        setAccessLevel: async ({ accessLevel }) => { localAccessLevel = accessLevel; },
        get: async (keys) => getEntries(local, keys),
        set: async (entries) => { Object.entries(entries).forEach(([k, v]) => local.set(k, v)); }
      },
      session: {
        get: async (keys) => getEntries(session, keys),
        set: async (entries) => { Object.entries(entries).forEach(([k, v]) => session.set(k, v)); },
        remove: async (keys) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) session.delete(key);
        }
      }
    }
  };

  vm.runInNewContext(source, {
    chrome,
    crypto: webcrypto,
    URL,
    Uint8Array,
    console: { error() {} },
    Date: class extends Date { static now() { return now; } },
    setTimeout: (callback) => setImmediate(callback)
  });

  const target = ({ q = "test prompt", token = SECRET } = {}) =>
    `https://chatgpt.com/?q=${encodeURIComponent(q)}&autosend=${token}`;

  async function nav({
    tabId = 1,
    documentId = "document-a",
    frameId = 0,
    transitionType = "keyword",
    transitionQualifiers = [],
    q = "test prompt",
    token = SECRET,
    url = target({ q, token })
  } = {}) {
    await listeners.committed({ tabId, documentId, frameId, transitionType, transitionQualifiers, url });
  }

  function message({
    type = "autosend-approval",
    tabId = 1,
    documentId = "document-a",
    frameId = 0,
    senderId = id,
    senderUrl = target()
  } = {}) {
    return new Promise((resolve) => {
      const keepAlive = listeners.message(
        { type },
        { id: senderId, tab: { id: tabId }, documentId, frameId, url: senderUrl },
        resolve
      );
      if (!keepAlive) resolve({ approved: false });
    });
  }

  return {
    nav,
    message,
    install: (reason) => listeners.installed({ reason }),
    closeTab: (tabId) => listeners.tabRemoved(tabId),
    advance: (ms) => { now += ms; },
    getSecret: () => local.get("autosendSecret"),
    getOptionsOpened: () => optionsOpened,
    getLocalAccessLevel: () => localAccessLevel,
    getSessionKeys: () => [...session.keys()],
    getSetupUrl: () => message({ type: "autosend-get-setup", senderUrl: chrome.runtime.getURL("options.html") })
  };
}

test("generates a 128-bit secret automatically and opens one-time setup", async () => {
  const worker = makeWorker({ secret: null });
  await worker.install("install");
  assert.match(worker.getSecret(), /^[0-9a-f]{32}$/);
  assert.equal(worker.getOptionsOpened(), 1);
  assert.equal(worker.getLocalAccessLevel(), "TRUSTED_CONTEXTS");

  const setup = await worker.getSetupUrl();
  assert.equal(setup.url, "https://chatgpt.com/?q=%s");
  assert.equal(setup.raycastUrl, `https://chatgpt.com/?q={argument}&autosend=${worker.getSecret()}`);
});

test("upgrade from autosend=1 opens setup only when a new secret is needed", async () => {
  const worker = makeWorker({ secret: null });
  await worker.install("update");
  assert.equal(worker.getOptionsOpened(), 1);
  await worker.install("update");
  assert.equal(worker.getOptionsOpened(), 1);
});

test("an existing secret survives updates without reopening setup", async () => {
  const worker = makeWorker();
  await worker.install("update");
  assert.equal(worker.getSecret(), SECRET);
  assert.equal(worker.getOptionsOpened(), 0);
});

test("an omnibox keyword navigation is approved exactly once", async () => {
  const worker = makeWorker();
  await worker.nav({ q: "send this" });
  const first = await worker.message();
  const replay = await worker.message();
  assert.equal(first.approved, true);
  assert.equal(first.query, "send this");
  assert.equal(replay.approved, false);
});

test("allows generated omnibox navigations", async () => {
  const worker = makeWorker();
  await worker.nav({ transitionType: "generated" });
  assert.equal((await worker.message()).approved, true);
});

test("allows Dia's typed omnibox site-search navigation", async () => {
  // Dia's recorded history transition: typed + from_address_bar.
  const worker = makeWorker();
  await worker.nav({ transitionType: "typed", transitionQualifiers: ["from_address_bar"], q: "hi" });
  const approved = await worker.message();
  assert.equal(approved.approved, true);
  assert.equal(approved.query, "hi");
  assert.equal((await worker.message()).approved, false);
});

test("does not approve typed navigations without an address-bar qualifier", async () => {
  const worker = makeWorker();
  await worker.nav({ transitionType: "typed" });
  assert.equal((await worker.message()).approved, false);
});

test("rejects redirect navigations even if tagged as typed or keyword", async () => {
  for (const transitionType of ["typed", "keyword", "generated"]) {
    for (const qualifier of ["client_redirect", "server_redirect"]) {
      const worker = makeWorker();
      await worker.nav({
        transitionType,
        transitionQualifiers: transitionType === "typed" ? ["from_address_bar", qualifier] : [qualifier]
      });
      assert.equal((await worker.message()).approved, false, `${transitionType}: ${qualifier}`);
    }
  }
});

test("rejects links, redirects, reloads and non-omnibox navigations even with the secret", async () => {
  for (const transitionType of ["link", "reload", "form_submit", "auto_bookmark", "keyword_generated"]) {
    const worker = makeWorker();
    await worker.nav({ transitionType });
    assert.equal((await worker.message()).approved, false, transitionType);
  }
});

test("rejects blank queries, duplicate parameters and unsupported destinations", async () => {
  const cases = [
    { q: "   " },
    { url: `https://chatgpt.com/?q=hello&autosend=${SECRET}&autosend=${SECRET}` },
    { url: `https://chatgpt.com/?q=hello&q=override&autosend=${SECRET}` },
    { url: `https://chatgpt.com/c/old?q=hello&autosend=${SECRET}` },
    { url: `http://chatgpt.com/?q=hello&autosend=${SECRET}` }
  ];
  for (const config of cases) {
    const worker = makeWorker();
    await worker.nav(config);
    assert.equal((await worker.message()).approved, false, JSON.stringify(config));
  }
});

test("approval cannot be transferred to another document in the same tab", async () => {
  const worker = makeWorker();
  await worker.nav({ documentId: "approved-document" });
  assert.equal((await worker.message({ documentId: "attacker-document" })).approved, false);
  assert.equal((await worker.message({ documentId: "approved-document" })).approved, true);
});

test("approval is never available to subframes, other origins or missing document IDs", async () => {
  const worker = makeWorker();
  await worker.nav();
  assert.equal((await worker.message({ frameId: 1 })).approved, false);
  assert.equal((await worker.message({ senderUrl: "https://example.com/" })).approved, false);
  assert.equal((await worker.message({ senderId: "different-extension" })).approved, false);
  assert.equal((await worker.message({ documentId: null })).approved, false);
  assert.equal((await worker.message()).approved, true);
});

test("parallel requests cannot consume the same approval twice", async () => {
  const worker = makeWorker();
  await worker.nav();
  const results = await Promise.all([worker.message(), worker.message()]);
  assert.equal(results.filter((result) => result.approved).length, 1);
});

test("approvals expire and are removed after 30 seconds", async () => {
  const worker = makeWorker();
  await worker.nav();
  worker.advance(30001);
  assert.equal((await worker.message()).approved, false);
  assert.equal(worker.getSessionKeys().length, 0);
});

test("content script can request authorization before onCommitted finishes", async () => {
  const worker = makeWorker();
  const pending = worker.message();
  await worker.nav();
  assert.equal((await pending).approved, true);
});

test("closing a tab removes only that tab's pending approvals", async () => {
  const worker = makeWorker();
  await worker.nav({ tabId: 1 });
  await worker.nav({ tabId: 2 });
  await worker.closeTab(1);
  assert.equal(worker.getSessionKeys().length, 1);
  assert.equal((await worker.message({ tabId: 1 })).approved, false);
  assert.equal((await worker.message({ tabId: 2 })).approved, true);
});

test("setup secret is never returned to ordinary ChatGPT content scripts", async () => {
  const worker = makeWorker();
  const attempt = await worker.message({ type: "autosend-get-setup" });
  assert.equal(attempt.url, undefined);
});

// Chromium macOS Launch Services -> OpenStartupTabsInBrowserWithProfile ->
// OpenTabsInBrowser uses PAGE_TRANSITION_AUTO_TOPLEVEL. webNavigation exposes
// that core transition as start_page, with no qualifier for a direct launch.
test("Raycast native start_page navigation submits its exact query once", async () => {
  const worker = makeWorker();
  const query = "Explain C++ & Rust? #1 / café 🚀";
  await worker.nav({ transitionType: "start_page", q: query });
  const reply = await worker.message();
  assert.equal(reply.approved, true);
  assert.equal(reply.query, query);
  assert.equal((await worker.message()).approved, false);
});

test("native launches still require the local secret and one nonempty query", async () => {
  for (const url of [
    "https://chatgpt.com/?q=hello&autosend=1",
    "https://chatgpt.com/?q=hello",
    `https://chatgpt.com/?q=hello&autosend=${"0".repeat(32)}`,
    `https://chatgpt.com/?q=&autosend=${SECRET}`,
    `https://chatgpt.com/?q=hello&q=evil&autosend=${SECRET}`,
    `https://chatgpt.com/?q=hello&autosend=${SECRET}&autosend=${SECRET}`,
    `https://chatgpt.com/c/existing?q=hello&autosend=${SECRET}`,
    `https://chatgpt.com.evil.example/?q=hello&autosend=${SECRET}`
  ]) {
    const worker = makeWorker();
    await worker.nav({ transitionType: "start_page", url });
    assert.equal((await worker.message()).approved, false);
  }
});

test("native redirects, back/forward and unexpected qualifiers fail closed", async () => {
  for (const qualifier of ["server_redirect", "client_redirect", "forward_back", "from_address_bar", "unknown"]) {
    const worker = makeWorker();
    await worker.nav({ transitionType: "start_page", transitionQualifiers: [qualifier] });
    assert.equal((await worker.message()).approved, false, qualifier);
  }
  const worker = makeWorker();
  await worker.nav({ transitionType: "start_page", transitionQualifiers: null });
  assert.equal((await worker.message()).approved, false);
});

test("back/forward cannot replay an approved address-bar search", async () => {
  for (const transitionType of ["typed", "keyword", "generated"]) {
    const worker = makeWorker();
    await worker.nav({ transitionType, transitionQualifiers: ["from_address_bar", "forward_back"] });
    assert.equal((await worker.message()).approved, false, transitionType);
  }
});

test("website links and window.open cannot inherit native launch approval even with its secret", async () => {
  const worker = makeWorker();
  await worker.nav({ transitionType: "start_page", documentId: "native-document" });
  await worker.nav({ transitionType: "link", documentId: "website-document" });
  assert.equal((await worker.message({ documentId: "website-document" })).approved, false);
  assert.equal((await worker.message({ documentId: "native-document" })).approved, true);
});

test("native subframes and missing document IDs never grant approval", async () => {
  for (const config of [{ frameId: 1 }, { documentId: null }]) {
    const worker = makeWorker();
    await worker.nav({ transitionType: "start_page", ...config });
    assert.equal((await worker.message()).approved, false);
  }
});

test("native approval handles the content-script race and parallel consumption", async () => {
  const worker = makeWorker();
  const pending = worker.message();
  await worker.nav({ transitionType: "start_page" });
  assert.equal((await pending).approved, true);
  assert.equal((await worker.message()).approved, false);
  await worker.nav({ transitionType: "start_page", documentId: "next-launch" });
  const replies = await Promise.all([
    worker.message({ documentId: "next-launch" }),
    worker.message({ documentId: "next-launch" })
  ]);
  assert.equal(replies.filter((reply) => reply.approved).length, 1);
});

test("all direct address-bar searches work with plain URLs and old shortcut tokens", async () => {
  for (const transitionType of ["typed", "keyword", "generated"]) {
    for (const suffix of ["", "&autosend=1", "&autosend=old-token", `&autosend=${"0".repeat(32)}`]) {
      const worker = makeWorker();
      await worker.nav({
        transitionType,
        transitionQualifiers: transitionType === "typed" ? ["from_address_bar"] : [],
        url: `https://chatgpt.com/?q=hello%20from%20c${suffix}`
      });
      const reply = await worker.message();
      assert.equal(reply.approved, true, `${transitionType} ${suffix}`);
      assert.equal(reply.query, "hello from c");
      assert.equal((await worker.message()).approved, false);
    }
  }
});

test("tokenless searches from websites, redirects and history never auto-send", async () => {
  const url = "https://chatgpt.com/?q=unauthorized";
  for (const transitionType of ["link", "reload", "form_submit", "auto_bookmark", "start_page", "typed"]) {
    const worker = makeWorker();
    await worker.nav({ transitionType, url });
    assert.equal((await worker.message()).approved, false, transitionType);
  }
  for (const qualifier of ["client_redirect", "server_redirect", "forward_back"]) {
    const worker = makeWorker();
    await worker.nav({ transitionQualifiers: [qualifier], url });
    assert.equal((await worker.message()).approved, false, qualifier);
  }
});


test("denials explain the navigation failure without returning the prompt or secret", async () => {
  const cases = [
    [{ transitionType: "start_page", token: "old-secret" }, "invalid-secret"],
    [{ transitionType: "reload" }, "navigation-blocked"],
    [{ transitionQualifiers: ["server_redirect"] }, "navigation-blocked"],
    [{ url: `https://chatgpt.com/?q=private&q=other&autosend=${SECRET}` }, "invalid-query"]
  ];
  for (const [navigation, reason] of cases) {
    const worker = makeWorker();
    await worker.nav({ q: "private", ...navigation });
    const reply = await worker.message({ senderUrl: "https://chatgpt.com/" });
    assert.equal(reply.approved, false);
    assert.equal(reply.reason, reason);
    assert.equal(reply.query, undefined);
    assert.doesNotMatch(JSON.stringify(reply), /private|old-secret|abcdef0123456789/);
    assert.equal(worker.getSessionKeys().length, 0);
  }
});

test("missing and expired approvals have distinct reasons", async () => {
  const worker = makeWorker();
  assert.equal((await worker.message()).reason, "missing-approval");
  await worker.nav();
  worker.advance(30001);
  assert.equal((await worker.message()).reason, "expired");
});

test("ordinary home visits create no denial records", async () => {
  const worker = makeWorker();
  await worker.nav({ url: "https://chatgpt.com/" });
  assert.equal(worker.getSessionKeys().length, 0);
  assert.equal((await worker.message()).reason, "missing-approval");
});
