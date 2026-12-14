# ChatGPT Auto-Send for Chrome

Submit prompts from Raycast Quicklinks or Chrome custom site-search shortcuts using your existing signed-in ChatGPT session. For an authorized launch, the extension turns on ChatGPT's own `q` auto-submit, so ChatGPT sends the prompt as soon as the page is ready, without a confirmation popup.

## Install

1. Clone this fork into a permanent folder:

   ```sh
   git clone https://github.com/ElliotDrel/chrome-chatgpt-autosend.git
   ```

   Or download and extract [the ZIP](https://github.com/ElliotDrel/chrome-chatgpt-autosend/archive/refs/heads/main.zip).
2. In the Chrome profile where you are signed in to ChatGPT, open `chrome://extensions`.
3. Turn on **Developer mode**, click **Load unpacked**, and select the `chrome-chatgpt-autosend` folder containing `manifest.json`.
4. Setup opens automatically with separate **Raycast Quicklink** and **site-search** URLs. The Raycast URL contains a cryptographically random 128-bit secret generated for this installation. Chrome address-bar searches do not require a token. No source editing or API key is required.

Reopen Setup through **Details → Extension options**. To update, run `git pull --ff-only` in the extension folder and click **Reload** on `chrome://extensions`. Reloading the same installation preserves its secret. Clearing extension storage or reinstalling generates a new secret; copy the Raycast URL again afterward. Old `autosend=1` URLs are rejected for external launches; existing address-bar shortcuts continue to work.

## Configure Raycast

1. In Setup, click **Copy Raycast URL**.
2. In Raycast, run **Create Quicklink** and enter:

   - **Name:** `Ask ChatGPT`
   - **Link:** the copied URL, keeping `{argument}` literally as written.
   - **Open With:** `Google Chrome`.

3. Run **Ask ChatGPT**, enter a prompt, and press Enter. Raycast encodes the argument into the URL. Use the signed-in Chrome profile with this extension installed as the profile that handles external links.

The Link looks like this; `<your-random-secret>` below is an explanatory placeholder. Copy the actual value from Setup:

```text
https://chatgpt.com/?q={argument}&autosend=<your-random-secret>
```

Use a direct HTTPS link opened into Chrome by the native application. Do not wrap it in a redirect or a `google-chrome://` URL. Chrome exposes native launches as `start_page` but does not identify the calling app. Other native applications with your secret URL can also launch an authorized prompt.

## Preserve Chrome site search

Open `chrome://settings/searchEngines`. Under **Site search**, add or edit:

- **Name:** `ChatGPT`
- **Shortcut:** `c`
- **URL with %s in place of query:** `https://chatgpt.com/?q=%s` (also available through **Copy URL** in Setup).

Then type `c` + Space or Tab, your prompt, and Enter. All direct address-bar searches to `https://chatgpt.com/?q=...` auto-send, including older shortcuts with `autosend=1` or a stale secret. The same workflow continues to work in Dia with its equivalent extension and search settings.

## Authorization and submission

- Every submission requires an allowed browser navigation: address-bar `typed` with `from_address_bar`, `keyword` or `generated`, or a native `start_page` launch with no qualifiers. Browser metadata authorizes address-bar searches, so their `autosend` value is ignored. Native launches such as Raycast additionally require the private, locally generated secret.
- Website links, `window.open`, redirects, reloads, back/forward traversals and unknown transition metadata are rejected, even with the secret. The extension only authorizes `https://chatgpt.com/` with exactly one nonblank `q` and no duplicate `autosend` parameters. Native launches require one matching `autosend`.
- Approval belongs to one browser document, expires after 30 seconds, and can be consumed once. Later navigations cannot inherit it. The authorized query survives ChatGPT stripping `q` from the URL.
- The stored secret is restricted to trusted extension contexts. The generated Raycast URL contains it, so ChatGPT can see it in the initial URL, and it may appear in browser history, sync, Raycast exports or screenshots. Keep the URLs private. This does not protect against a compromised computer, browser extension or ChatGPT origin.
- Permissions remain `webNavigation` and `storage`; the content script runs only on `https://chatgpt.com/*`. No native helper, server, broad host permissions or extra dependencies are required.
- The composer must contain the authorized query; an unrelated existing draft is never submitted. If a Chat / Work selector appears, the extension switches to Chat and requires confirmation of that mode before sending. If there is no selector, it sends normally.
- ChatGPT auto-submits `q` itself when `<html data-search-extension="1">` is set (the flag OpenAI's search extension uses). The extension sets it only after the worker approves the navigation. ChatGPT's own submit leaves no draft behind; clicking Send ourselves left the sent prompt in every new chat.
- If ChatGPT takes `q` without submitting it (for example in Work mode), the extension clicks Send 1 second later. If ChatGPT never removes `q`, it fills and sends after 6 seconds.
- ChatGPT's web UI can change. Submission waits up to 20 seconds, with multiple send-button selectors and an Enter-key fallback.

## Troubleshooting

An ordinary ChatGPT home visit without a query stays quiet. It still checks the worker because ChatGPT may remove `q` before the content script starts. Failed send attempts that need a fix report a specific reason in the extension's Errors view. Chrome keeps those entries, without dates, until you click **Clear all**, so clear them after fixing a problem:

- **Native launch secret missing or outdated:** copy the Raycast URL from Extension options into the Quicklink again.
- **Navigation blocked:** start a fresh site search or Quicklink. Links, reloads, redirects, history navigation and URLs opened by automation tools intentionally do not auto-send. Because this is expected, it is logged only in the ChatGPT tab's DevTools console, not the Errors view.
- **No approval recorded / approval expired:** start a fresh search or Quicklink. If it repeats, reload the extension.
- **Could not contact the background worker:** reload the extension and retry from a fresh search or Quicklink.
- **Query mismatch / invalid launch URL:** check the shortcut template; it needs exactly one nonblank `q` and no duplicate `autosend` parameters.

Diagnostics do not include prompt text, URLs or secret values. These messages explain why a send was refused; they do not change which navigations are authorized.

## Tests

Run with Node.js; no dependency installation or build step is needed:

```sh
node --test tests/*.test.cjs
node --check background.js
node --check content.js
node --check options.js
```

The tests cover native/Raycast navigation, existing address-bar behavior, unauthorized submissions, duplicate parameters, redirect and history replay, document-bound one-time authorization, setup copying, delayed composer rendering, mode switching, ChatGPT's native `q` submit with its click fallback, and unrelated drafts. They mock Chrome APIs and DOMs; they do not prove a live ChatGPT submission. There is no separate lint, typecheck or build configuration.

### Why `start_page` is allowed

In [Chromium 158's macOS application controller](https://github.com/chromium/chromium/blob/158.0.8127.91/chrome/browser/app_controller_mac.mm), `application:openURLs:` routes native URL launches through `OpenStartupTabsInBrowserWithProfile` to `OpenTabsInBrowser`. The [startup implementation](https://github.com/chromium/chromium/blob/158.0.8127.91/chrome/browser/ui/startup/startup_browser_creator_impl.cc) uses `PAGE_TRANSITION_AUTO_TOPLEVEL`. Chrome's [webNavigation conversion](https://github.com/chromium/chromium/blob/158.0.8127.91/chrome/browser/extensions/api/web_navigation/web_navigation_api_helpers.cc) exposes this as `start_page`. The [documented qualifiers](https://developer.chrome.com/docs/extensions/reference/api/webNavigation#transition_types_and_qualifiers) do not include the native `FROM_API` flag. Accepting generic `link` transitions would weaken the intended boundary.

### Live Chrome verification

After loading or reloading the extension in your signed-in profile:

1. Launch a harmless unique prompt from Raycast, such as `Reply only with: raycast test 123`. Check that it sends once after the composer becomes ready, then open a new ChatGPT tab and check that the composer is empty.
2. Repeat with spaces, `&`, `?`, `#` and Unicode. Check that the entire prompt is preserved.
3. Confirm the existing Chrome `c` site-search shortcut still sends once.
4. From Raycast, try `autosend=1` and an incorrect 32-character token. The extension must not click Send.
5. Test a website link, `window.open`, redirects, reload and Back/Forward with the valid URL. The extension must not grant a new approval. ChatGPT itself may independently process some URL queries; the extension's authorization tests distinguish its behavior from the site's behavior.

The implementation was checked against the installed Chrome 158 source and existing local navigation records. A live Raycast/ChatGPT submission was not verified because Chrome UI access was denied in the development session.
