"use strict";

// Dia reports custom site searches as "typed" (confirmed in its History
// transition records). Other Chromium browsers may use "keyword" or
// "generated". All three mean a browser/omnibox-initiated navigation, not a
// website link or window.open.
const OMNIBOX_TRANSITIONS = new Set(["typed", "keyword", "generated"]);

// macOS Launch Services (used by Raycast's Open With: Google Chrome) opens
// URLs through Chromium's AUTO_TOPLEVEL path, exposed as "start_page" by
// webNavigation. It does not carry "from_address_bar". This is not an app
// identity check: the private secret is still required for every navigation.
function isAllowedNavigation(details) {
  const qualifiers = details.transitionQualifiers;
  if (!Array.isArray(qualifiers)) return false;
  if (details.transitionType === "start_page") return qualifiers.length === 0;
  if (!OMNIBOX_TRANSITIONS.has(details.transitionType)) return false;
  if (qualifiers.some((qualifier) => qualifier !== "from_address_bar")) return false;
  return details.transitionType !== "typed" || qualifiers.includes("from_address_bar");
}

const APPROVAL_TTL_MS = 30000;
const APPROVAL_WAIT_ATTEMPTS = 100;
const APPROVAL_WAIT_MS = 20;
const pendingApprovals = new Set();
let secretPromise;
let setupOpened = false;

function getSecret() {
  if (!secretPromise) {
    secretPromise = (async () => {
      // Content scripts must not be able to read the stored secret.
      await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
      const { autosendSecret } = await chrome.storage.local.get("autosendSecret");
      if (typeof autosendSecret === "string" && /^[0-9a-f]{32}$/.test(autosendSecret)) {
        return { secret: autosendSecret, created: false };
      }

      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const secret = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      await chrome.storage.local.set({ autosendSecret: secret });
      return { secret, created: true };
    })().catch((error) => {
      secretPromise = undefined;
      throw error;
    });
  }
  return secretPromise;
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  try {
    const { created } = await getSecret();
    // First installs and upgrades from autosend=1 require a one-time site-search
    // URL change. Never reopen setup for an ordinary update with a saved secret.
    if ((reason === "install" || created) && !setupOpened) {
      setupOpened = true;
      await chrome.runtime.openOptionsPage();
    }
  } catch (error) {
    console.error("[ChatGPT Auto-Send] Could not set up the secret:", error);
  }
});

const approvalKey = (tabId, documentId) => `approval:${tabId}:${documentId}`;

chrome.webNavigation.onCommitted.addListener(async (details) => {
  if (details.frameId !== 0 || !details.documentId) return;

  const url = new URL(details.url);
  if (url.origin !== "https://chatgpt.com" || url.pathname !== "/") return;

  const secrets = url.searchParams.getAll("autosend");
  const queries = url.searchParams.getAll("q");
  // Ordinary visits have no send attempt to diagnose. Still ask the worker
  // from every home document, because ChatGPT can remove q before injection.
  if (queries.length === 0) return;

  try {
    let reason;
    if (secrets.length > 1 || queries.length !== 1 || !queries[0].trim()) {
      reason = "invalid-query";
    } else if (!isAllowedNavigation(details)) {
      reason = "navigation-blocked";
    } else if (details.transitionType === "start_page") {
      const { secret } = await getSecret();
      if (secrets.length !== 1 || secrets[0] !== secret) reason = "invalid-secret";
    }
    // Denials carry only a fixed reason, never a query, URL or secret. Keeping
    // them document-bound also diagnoses attempts after ChatGPT removes q.
    await chrome.storage.session.set({
      [approvalKey(details.tabId, details.documentId)]: {
        at: Date.now(),
        ...(reason ? { reason } : { query: queries[0].trim() })
      }
    });
  } catch (error) {
    console.error("[ChatGPT Auto-Send] Could not record navigation:", error);
  }
}, { url: [{ schemes: ["https"], hostEquals: "chatgpt.com" }] });

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function consumeApproval(tabId, documentId) {
  const key = approvalKey(tabId, documentId);
  // Prevent simultaneous messages for one document from both consuming the
  // same pending storage entry before either remove finishes.
  if (pendingApprovals.has(key)) return { approved: false, reason: "already-processing" };
  pendingApprovals.add(key);

  try {
    // onCommitted and the document_start content script race. Wait briefly for
    // the navigation event's asynchronous storage write to complete.
    for (let attempt = 0; attempt < APPROVAL_WAIT_ATTEMPTS; attempt++) {
      const { [key]: approval } = await chrome.storage.session.get(key);
      if (approval !== undefined) {
        await chrome.storage.session.remove(key);
        const age = Date.now() - approval?.at;
        if (!(age >= 0 && age <= APPROVAL_TTL_MS)) {
          return { approved: false, reason: "expired" };
        }
        if (approval.reason) return { approved: false, reason: approval.reason };
        if (typeof approval.query === "string" && approval.query) {
          return { approved: true, query: approval.query };
        }
        return { approved: false, reason: "missing-approval" };
      }
      await delay(APPROVAL_WAIT_MS);
    }
    return { approved: false, reason: "missing-approval" };
  } finally {
    pendingApprovals.delete(key);
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === "autosend-get-setup" &&
      sender.id === chrome.runtime.id &&
      sender.url === chrome.runtime.getURL("options.html")) {
    getSecret()
      .then(({ secret }) => respond({
        url: "https://chatgpt.com/?q=%s",
        raycastUrl: `https://chatgpt.com/?q={argument}&autosend=${secret}`
      }))
      .catch(() => respond({ error: "Could not load the setup URL. Reload this page." }));
    return true;
  }

  if (message?.type !== "autosend-approval" || sender.id !== chrome.runtime.id ||
      sender.frameId !== 0 || !sender.tab || !sender.documentId ||
      !sender.url?.startsWith("https://chatgpt.com/")) return false;

  consumeApproval(sender.tab.id, sender.documentId)
    .then(respond)
    .catch(() => respond({ approved: false, reason: "storage-error" }));
  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const prefix = `approval:${tabId}:`;
  const entries = await chrome.storage.session.get(null);
  const keys = Object.keys(entries).filter((key) => key.startsWith(prefix));
  if (keys.length) await chrome.storage.session.remove(keys);
});
