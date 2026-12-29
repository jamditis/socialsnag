'use strict';

import {
  ALLOWED_DOMAINS,
  sanitizeFilename,
  renderTemplate,
  withItemMeta,
  classifyFailure,
  fetchWithRetry,
  platformLabel,
} from './platforms/common.js';
import {
  IG_APP_ID,
  shortcodeToMediaId,
  parsePostMedia,
  extractStoryRef,
  extractHighlightRef,
  parseStoryTray,
  mapIgStatusToMessage,
  mapIgStatusToCode,
  qualityPreferenceFromSetting,
} from './platforms/instagram-api.js';
import { getResolved, setResolved, clearResolveCache } from './platforms/resolve-cache.js';
import { createTracer } from './resolver-debug.js';

// Opt-in resolver tracing (#25). Off unless the user enables it in options; it
// reports which resolver path ran and the HTTP status bucket, never a media URL.
const traceResolver = createTracer({ storage: chrome.storage });
import { copyViaOffscreen, zipViaOffscreen, revokeViaOffscreen } from './offscreen-host.js';

const MENU_PARENT = 'socialsnag-parent';
const MENU_DOWNLOAD_SINGLE = 'socialsnag-download-single';
const MENU_DOWNLOAD_ALL = 'socialsnag-download-all';
const MENU_DOWNLOAD_ZIP = 'socialsnag-download-zip';
const MENU_COPY_URL = 'socialsnag-copy-url';

// Contexts every menu item must appear in. Chrome applies each item's own
// contexts (an omitted list defaults to ['page']), so children need this too or
// they vanish when you right-click directly on an image or video.
const MENU_CONTEXTS = ['page', 'image', 'video', 'link'];

// Supported platform URL patterns for context menu visibility
const SUPPORTED_URL_PATTERNS = [
  '*://*.instagram.com/*',
  '*://*.twitter.com/*',
  '*://*.x.com/*',
  '*://*.facebook.com/*',
  '*://*.bsky.app/*',
];

// Platforms the user opts into, which ship as optional_host_permissions rather
// than host_permissions. The grant is the real enable switch, so everything the
// platform needs follows it: the menu is rebuilt and the content script is
// registered when it arrives, and both are taken back when it is revoked.
//
// The content script is registered at runtime rather than declared in
// content_scripts. A static entry's match pattern is an install-time host
// permission -- Chrome warns on it at update, grants it, and injects without
// ever consulting the optional grant -- which is the opposite of opt-in.
//
// `origins` is what the options page requests; `menu` is the page pattern the
// menu appears on, and `matches` the pattern the script runs on (the CDN host
// is needed to fetch media, never to show a menu or run a resolver).
const OPTIONAL_PLATFORMS = {
  linkedin: {
    origins: ['*://*.linkedin.com/*', '*://*.media.licdn.com/*'],
    menu: ['*://*.linkedin.com/*'],
    matches: ['*://*.linkedin.com/*'],
    // Files as the PACKAGED extension has them, which is one bundle per
    // platform: esbuild inlines common.js into each resolver, and build.js
    // strips it back out of the static content_scripts entries for the same
    // reason. Naming it here as those entries do would register a path that
    // does not exist in dist, and the whole registration fails.
    js: ['platforms/linkedin.js'],
  },
};

// Prefix on every registration id this file owns, so the reconcile can drop a
// stale one of ours without touching a script something else registered.
const OPTIONAL_SCRIPT_PREFIX = 'optional-';

// CDN patterns for core platforms only (webRequest monitoring)
const CDN_PATTERNS = [
  '*://*.cdninstagram.com/*',
  '*://*.twimg.com/*',
  '*://*.fbcdn.net/*',
  '*://cdn.bsky.app/*',
  '*://video.bsky.app/*',
];

// --- Pure functions (exported for testing) ---

// Detect the platform from a tab URL. Optional platforms are recognised here
// unconditionally; whether anything happens for them is decided by the host
// permission, which gates both the content script and the menu.
export function detectPlatform(url) {
  if (!url) return null;
  if (url.includes('instagram.com')) return 'instagram';
  if (url.includes('twitter.com') || url.includes('x.com')) return 'twitter';
  if (url.includes('facebook.com')) return 'facebook';
  if (url.includes('bsky.app')) return 'bluesky';
  if (url.includes('linkedin.com')) return 'linkedin';
  return null;
}

// Is this platform switched on for the user?
//
// For an optional platform the host grant IS the switch, and no mirrored flag
// is kept in storage. Storing one lets the two drift: a user who grants or
// revokes LinkedIn from chrome://extensions never touches the options page, so
// a stored flag would go stale and silently no-op every download while the
// menu, driven by the same grant, says the platform is on.
export async function isPlatformEnabled(platform) {
  const optional = OPTIONAL_PLATFORMS[platform];
  if (optional) return chrome.permissions.contains({ origins: optional.origins });

  const key = `platform_${platform}`;
  const settings = await chrome.storage.sync.get({ [key]: true });
  return settings[key] !== false;
}

// URL patterns the context menu should appear on: the core platforms always,
// plus each optional platform whose origins the user has actually granted.
// Showing an optional platform's menu before the grant is the half-delivered
// state issue #13 exists to avoid, because the resolver behind it is not there.
export function menuUrlPatterns(grantedOrigins) {
  const granted = new Set(grantedOrigins || []);
  const patterns = [...SUPPORTED_URL_PATTERNS];
  for (const platform of Object.values(OPTIONAL_PLATFORMS)) {
    if (platform.origins.every((o) => granted.has(o))) patterns.push(...platform.menu);
  }
  return patterns;
}

// The content scripts that should be registered right now, given what the user
// has granted. Shaped for chrome.scripting.registerContentScripts.
//
// The id is derived from the platform name so the reconcile below can tell our
// registrations apart from anything else that ever registers a script here, and
// so a re-run recognises what it already registered instead of duplicating it.
export function contentScriptRegistrations(grantedOrigins) {
  const granted = new Set(grantedOrigins || []);
  return Object.entries(OPTIONAL_PLATFORMS)
    .filter(([, platform]) => platform.origins.every((o) => granted.has(o)))
    .map(([name, platform]) => ({
      id: `${OPTIONAL_SCRIPT_PREFIX}${name}`,
      matches: platform.matches,
      js: platform.js,
      runAt: 'document_idle',
    }));
}

// Guess file extension
export function guessExtension(url, type) {
  if (type === 'video') return '.mp4';
  try {
    const u = new URL(url);
    const format = u.searchParams.get('format');
    if (format) return `.${format}`;
    const path = u.pathname;
    const match = path.match(/\.(jpg|jpeg|png|webp|gif|mp4|mov)(\?|$)/i);
    if (match) return `.${match[1].toLowerCase()}`;
  } catch (e) { /* ignore */ }
  return '.jpg';
}

// Validate a download URL against HTTPS + domain allowlist
export function validateDownloadUrl(url) {
  if (!url) return { valid: false, reason: 'empty URL' };

  let parsed;
  try {
    parsed = new URL(url);
  } catch (e) {
    return { valid: false, reason: 'invalid URL' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, reason: 'non-HTTPS URL' };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_DOMAINS.some((d) => hostname === d || hostname.endsWith(`.${d}`))) {
    return { valid: false, reason: `untrusted domain: ${parsed.hostname}` };
  }

  return { valid: true };
}

const MAX_SUBMITTED_URL_LENGTH = 2048;
const BLUESKY_DID_PATTERN = /^did:plc:[A-Za-z0-9]+$/;
const BLUESKY_HANDLE_PATTERN = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const TWITTER_SUBMITTED_STATUS_PATTERN = /^\/(?:[A-Za-z0-9_]+\/status|i\/web\/status)\/(\d+)\/?$/;

function submittedHostMatches(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function isValidBlueskyHandle(handle) {
  return typeof handle === 'string' && BLUESKY_HANDLE_PATTERN.test(handle);
}

const FACEBOOK_RESERVED_ACCOUNTS = new Set([
  'events',
  'groups',
  'help',
  'login',
  'marketplace',
  'messages',
  'reel',
  'settings',
  'share',
  'watch',
]);

function isFacebookSubmittedPost(url) {
  const path = url.pathname;
  const postId = '(?:\\d+|pfbid[A-Za-z0-9]+)';
  if (new RegExp(`^/groups/[A-Za-z0-9._-]+/(?:posts|permalink)/${postId}/?$`).test(path)) {
    return true;
  }
  const account = path.match(/^\/([^/]+)\//)?.[1]?.toLowerCase();
  const hasAccount = /^[A-Za-z0-9.]+$/.test(account || '')
    && !FACEBOOK_RESERVED_ACCOUNTS.has(account);
  if (hasAccount && new RegExp(`^/[A-Za-z0-9.]+/posts/${postId}/?$`).test(path)) return true;
  if (hasAccount && /^\/[A-Za-z0-9.]+\/photos\/(?:(?:[A-Za-z0-9_-]+\.)?\d+\/)?\d+\/?$/.test(path)) {
    return true;
  }
  if (hasAccount && /^\/[A-Za-z0-9.]+\/videos\/\d+\/?$/.test(path)) return true;
  if (/^\/reel\/\d+\/?$/.test(path)) return true;
  if (/^\/share\/[prv]\/[A-Za-z0-9_-]+\/?$/.test(path)) return true;
  if (path === '/photo.php' || path === '/photo' || path === '/photo/') {
    return /^\d+$/.test(url.searchParams.get('fbid') || '');
  }
  if (/^\/(?:permalink|story)\.php$/.test(path)) {
    return new RegExp(`^${postId}$`).test(url.searchParams.get('story_fbid') || '')
      && /^\d+$/.test(url.searchParams.get('id') || '');
  }
  return /^\/watch\/?$/.test(path) && /^\d+$/.test(url.searchParams.get('v') || '');
}

// Parse a URL submitted by the public landing page without touching the network.
// A successful parse is exact enough to authorize opening the URL in a tab; a
// failure is deliberately small and stable enough to return across the external
// message boundary without echoing the submitted value.
export function parseSubmittedPageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0
      || rawUrl.length > MAX_SUBMITTED_URL_LENGTH || rawUrl !== rawUrl.trim()) {
    return { error: 'invalid_url' };
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { error: 'invalid_url' };
  }

  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    return { error: 'invalid_url' };
  }

  const host = url.hostname.toLowerCase();
  let platform = null;
  let validPath = false;

  if (submittedHostMatches(host, 'instagram.com')) {
    platform = 'instagram';
    validPath = /^\/(?:p|reel|tv)\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)
      || /^\/stories\/(?!highlights(?:\/|$))[A-Za-z0-9._]+\/\d+\/?$/i.test(url.pathname)
      // Case-sensitive on purpose: extractHighlightRef and extractStoryRef's guard
      // both compare lowercase "highlights" case-sensitively, so a mixed-case path
      // like /stories/HIGHLIGHTS/123/ would slip past here and then be mis-routed as
      // a story for a user named "HIGHLIGHTS". Only the canonical lowercase path is
      // a real Instagram highlight, so reject the rest here rather than downstream.
      || /^\/stories\/highlights\/\d+(?:\/\d+)?\/?$/.test(url.pathname);
  } else if (submittedHostMatches(host, 'twitter.com') || submittedHostMatches(host, 'x.com')) {
    platform = 'twitter';
    validPath = TWITTER_SUBMITTED_STATUS_PATTERN.test(url.pathname);
  } else if (submittedHostMatches(host, 'facebook.com')) {
    platform = 'facebook';
    validPath = isFacebookSubmittedPost(url);
  } else if (host === 'bsky.app') {
    platform = 'bluesky';
    const match = url.pathname.match(/^\/profile\/([^/]+)\/post\/[A-Za-z0-9]+\/?$/);
    const account = match?.[1] || '';
    validPath = isValidBlueskyHandle(account) || BLUESKY_DID_PATTERN.test(account);
  } else {
    return { error: 'unsupported_url' };
  }

  if (!validPath) return { error: 'invalid_url' };
  const fragmentStart = rawUrl.indexOf('#');
  const fragmentlessUrl = fragmentStart === -1 ? rawUrl : rawUrl.slice(0, fragmentStart);
  return { url: fragmentlessUrl, platform };
}

function facebookSubmittedIdentity(url) {
  const path = url.pathname;
  let match = path.match(/^\/groups\/[A-Za-z0-9._-]+\/(?:posts|permalink)\/([^/]+)\/?$/)
    || path.match(/^\/[A-Za-z0-9.]+\/posts\/([^/]+)\/?$/);
  if (match) return { platform: 'facebook', kind: 'post', id: match[1] };

  match = path.match(/^\/[A-Za-z0-9.]+\/photos\/(?:(?:[A-Za-z0-9_-]+\.)?\d+\/)?(\d+)\/?$/);
  if (match) return { platform: 'facebook', kind: 'photo', id: match[1] };

  match = path.match(/^\/[A-Za-z0-9.]+\/videos\/(\d+)\/?$/)
    || path.match(/^\/reel\/(\d+)\/?$/);
  if (match) return { platform: 'facebook', kind: 'video', id: match[1] };

  match = path.match(/^\/share\/([prv])\/[A-Za-z0-9_-]+\/?$/);
  if (match) return { platform: 'facebook', kind: 'share', shareType: match[1] };

  if (path === '/photo.php' || /^\/photo\/?$/.test(path)) {
    return { platform: 'facebook', kind: 'photo', id: url.searchParams.get('fbid') };
  }
  if (path === '/permalink.php' || path === '/story.php') {
    return { platform: 'facebook', kind: 'post', id: url.searchParams.get('story_fbid') };
  }
  if (/^\/watch\/?$/.test(path)) {
    return { platform: 'facebook', kind: 'video', id: url.searchParams.get('v') };
  }
  return null;
}

function submittedPageIdentity(parsed, blueskyDid = null) {
  const url = new URL(parsed.url);
  if (parsed.platform === 'twitter') {
    const id = url.pathname.match(TWITTER_SUBMITTED_STATUS_PATTERN)?.[1];
    return id ? { platform: 'twitter', kind: 'post', id } : null;
  }
  if (parsed.platform === 'facebook') return facebookSubmittedIdentity(url);
  if (parsed.platform === 'bluesky') {
    const match = url.pathname.match(/^\/profile\/([^/]+)\/post\/([A-Za-z0-9]+)\/?$/);
    if (!match) return null;
    const account = blueskyDid && match[1] === blueskyDid.did
      ? blueskyDid.handle
      : match[1].toLowerCase();
    return { platform: 'bluesky', kind: 'post', id: match[2], account };
  }
  return null;
}

function submittedIdentitiesMatch(submitted, final) {
  if (!submitted || !final || submitted.platform !== final.platform) return false;
  if (submitted.platform === 'facebook' && submitted.kind === 'share') {
    return submitted.shareType === 'p'
      ? final.kind === 'post'
      : final.kind === 'video';
  }
  return submitted.kind === final.kind
    && submitted.id === final.id
    && (submitted.platform !== 'bluesky' || submitted.account === final.account);
}

async function resolveBlueskyDidHandle(did, profileFetch, signal) {
  try {
    const endpoint = new URL('https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile');
    endpoint.searchParams.set('actor', did);
    const response = await profileFetch(endpoint.toString(), {
      credentials: 'omit',
      signal,
    });
    if (!response?.ok) return null;
    const data = await response.json();
    return isValidBlueskyHandle(data?.handle) ? data.handle.toLowerCase() : null;
  } catch {
    return null;
  }
}

// yyyy-mm-dd in the user's own timezone.
export function formatLocalDate(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// The token field bag for one item, shared by the filename and folder renderers so
// both read the same values instead of building the bag twice and drifting.
//
// {postId} and {username} come from the resolver via item.meta. A resolver that does
// not supply them yet leaves those fields absent, which the renderer drops along with
// their separators rather than writing "undefined" -- so a template written for a
// platform that has the data degrades to a shorter name elsewhere instead of a broken
// one.
// index defaults to 1 so {index} is genuinely always renderable, which is what lets
// validateTemplate accept `{index}` on its own. Both download paths pass a real
// position; the default is here so the promise holds even if one later forgets to.
// date is injectable so one download computes it once and every path part shares it:
// build the bag per operation, not per render, or a download that crosses local
// midnight files the folder under one day and the filename under the next.
export function buildTemplateFields(item, platform, index = 1, date = formatLocalDate(new Date())) {
  return {
    platform,
    type: item.type || 'file',
    postId: item.meta?.postId,
    username: item.meta?.username,
    index,
    // Local date, not toISOString(): that is UTC, so an evening download west of
    // UTC would be filed under tomorrow. The date a user wants in a name is the one
    // their calendar showed when they saved it.
    date,
  };
}

// Resolve the base filename for an item.
//
// An unset template keeps the name the platform resolver built. The template is
// opt-in because changing what every existing user's files are called is not a
// thing to do on their behalf during an update.
//
// fields defaults to a fresh bag, but a caller that also renders the folder for this
// item passes the bag it already built, so the filename and folder read one set of
// token values (one {date} in particular) instead of two.
export function resolveBaseFilename(
  item, platform, template, index = 1, fields = buildTemplateFields(item, platform, index),
) {
  const fallback = item.filename || `${platform}_${index}`;
  if (!template) return fallback;
  const rendered = renderTemplate(template, fields);
  // A template can render empty for an item carrying none of its tokens, which is
  // normal, and a file called nothing but its extension is not an acceptable result.
  // Say so rather than silently handing back the old name: "why is this one still
  // named the old way" is otherwise a puzzle with no clue in it.
  if (!rendered) {
    console.debug(
      `SocialSnag: template "${template}" rendered empty for this ${item.type || 'item'}; `
      + `using ${fallback}. The tokens it names are not available here.`,
    );
    return fallback;
  }
  return rendered;
}

// Build sanitized download path. `fields` is the item's token bag (buildTemplateFields);
// the folder template renders the full set from it, the same tokens the filename uses.
export function sanitizeDownloadPath(rawFilename, platform, ext, downloadPath, fields = {}) {
  const filename = rawFilename
    .replace(/^[A-Za-z]:/, '')
    .replace(/\.\.[/\\]/g, '')
    .replace(/(^|[/\\])\.\.[/\\]?/g, '$1')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  // Render the folder first, then sanitize. Order matters: a {username} or {postId}
  // scraped from the DOM could carry ../, a leading slash, or a drive prefix, and the
  // passes below run on the rendered result. Character pass first: strip a drive prefix,
  // map the reserved characters to '_'. Slashes survive it, so a token holding one still
  // nests. platform wins over fields.platform so the {platform} default resolves even
  // when a legacy caller passes no fields.
  const template = downloadPath || 'SocialSnag/{platform}';
  const rendered = renderTemplate(template, { ...fields, platform })
    .replace(/^[A-Za-z]:/, '')
    .replace(/[<>:"|?*\x00-\x1f]/g, '_');
  // Structural pass: split on any run of separators, then drop empty and dot segments.
  // Filtering whole segments blocks parent traversal outright -- no regex ordering to
  // reason about, so a value like `a/....//../b` cannot regenerate a `../` a strip pass
  // skipped. A segment is judged by its Windows form (trailing dots and spaces stripped,
  // as Win32 does at open time), so `.. ` and `...` -- which normalize back to `..` and
  // would traverse on Windows -- are dropped too, not just a bare `..`. This also closes
  // the empty segment a dropped middle token leaves (`posts/{username}/media` with no
  // username gives `posts//media`) and strips leading and trailing separators. Fall back
  // to the platform folder if nothing survives (a template that slipped past
  // validateTemplate) rather than return a leading-slash path chrome rejects.
  const normalizedFolder = rendered
    .split(/[/\\]+/)
    .filter((seg) => {
      const winForm = seg.replace(/[ .]+$/, '');
      return winForm !== '' && winForm !== '.' && winForm !== '..';
    })
    .join('/') || platform;
  return normalizedFolder + '/' + filename + ext;
}

// --- Browser wiring (not exported) ---

// Register the context menu on install. removeAll first so re-registering on an
// update never hits a duplicate-id error. The four actions nest under one
// SocialSnag parent; children inherit the parent's contexts and URL patterns.
async function rebuildContextMenu() {
  const { origins } = await chrome.permissions.getAll();
  const documentUrlPatterns = menuUrlPatterns(origins);
  await new Promise((resolve) => chrome.contextMenus.removeAll(resolve));
  const shared = { contexts: MENU_CONTEXTS, documentUrlPatterns };
  chrome.contextMenus.create({ id: MENU_PARENT, title: 'SocialSnag', ...shared });
  chrome.contextMenus.create({ id: MENU_DOWNLOAD_SINGLE, parentId: MENU_PARENT, title: 'Download this (HD)', ...shared });
  chrome.contextMenus.create({ id: MENU_DOWNLOAD_ALL, parentId: MENU_PARENT, title: 'Download all from post', ...shared });
  chrome.contextMenus.create({ id: MENU_DOWNLOAD_ZIP, parentId: MENU_PARENT, title: 'Download all as .zip', ...shared });
  chrome.contextMenus.create({ id: MENU_COPY_URL, parentId: MENU_PARENT, title: 'Copy media URL', ...shared });
}

// Serialise the rebuilds, for the reason syncOptionalContentScripts below is
// serialised. A grant and a revoke land as two permissions events close together, and
// removeAll is async: interleaved, both runs can clear and then both create, which
// fails the second create on a duplicate id and leaves the menu half built. The await
// on removeAll is what makes the chain hold -- the callback form returned before the
// creates ran, so chaining it would have serialised nothing.
let menuChain = Promise.resolve();
function buildContextMenu() {
  menuChain = menuChain.then(rebuildContextMenu, rebuildContextMenu);
  return menuChain;
}

chrome.runtime.onInstalled.addListener(buildContextMenu);

// Bring the registered content scripts back in line with what is granted.
//
// Written as a reconcile against what is actually registered, not as a
// register-on-grant / unregister-on-revoke pair, because the registration
// outlives the session that made it: registerContentScripts persists by
// default, so a plain register at startup would fail on a duplicate id, and a
// grant revoked while the extension was not running would leave a script
// registered with nothing to notice.
async function reconcileOptionalContentScripts() {
  const { origins } = await chrome.permissions.getAll();
  const wanted = contentScriptRegistrations(origins);
  const wantedIds = new Set(wanted.map((s) => s.id));

  const registered = await chrome.scripting.getRegisteredContentScripts();
  const registeredIds = new Set(registered.map((s) => s.id));

  const stale = registered
    .filter((s) => s.id.startsWith(OPTIONAL_SCRIPT_PREFIX) && !wantedIds.has(s.id))
    .map((s) => s.id);
  if (stale.length > 0) await chrome.scripting.unregisterContentScripts({ ids: stale });

  const missing = wanted.filter((s) => !registeredIds.has(s.id));
  if (missing.length > 0) {
    await chrome.scripting.registerContentScripts(missing);
    await injectIntoOpenTabs(missing);
  }
}

// A registration only reaches pages loaded after it. A tab that was already
// open when the grant landed would get the resolver from the on-demand fallback
// on its first right-click, which is too late: the resolver learns the clicked
// element from a contextmenu listener it installs at load, so that first click
// resolves nothing (issue #64). Inject into those tabs now instead.
//
// Per tab and best effort. A tab can close, navigate away, or be a page the
// extension may not script between the query and the injection, and one such
// tab must not stop the rest or fail the registration that already succeeded.
//
// Unregistering on revoke does not remove a copy that already runs in a page, so
// a tab that answers the ping keeps its copy and gets no second one (issue #98).
// A copy that an extension update disconnected cannot answer, so it is replaced.
async function hasLiveResolver(tabId) {
  try {
    return (await chrome.tabs.sendMessage(tabId, { action: 'ping' }))?.ready === true;
  } catch {
    return false;
  }
}

async function injectIntoOpenTabs(scripts) {
  for (const script of scripts) {
    const tabs = await chrome.tabs.query({ url: script.matches });
    await Promise.all(tabs.map(async (tab) => {
      if (await hasLiveResolver(tab.id)) return;
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: script.js });
      } catch (err) {
        console.warn(`SocialSnag: could not add ${script.id} to open tab ${tab.id}: ${err.message}. `
          + 'Reloading that tab adds it.');
      }
    }));
  }
}

// Serialise the reconciles. Two of them interleaved would both read the same
// "not registered yet" state and both try to register it, and the second call
// fails the whole batch on a duplicate id -- leaving the platform granted but
// silent, which is the failure this whole path exists to prevent.
let reconcileChain = Promise.resolve();
function syncOptionalContentScripts() {
  reconcileChain = reconcileChain.then(
    reconcileOptionalContentScripts,
    reconcileOptionalContentScripts,
  );
  // Nothing awaits this from an event listener, so an unreported failure lands
  // in the service worker console as an anonymous rejection. Say which feature
  // broke and that the platform still works, or the next reader reads a bare
  // stack trace as a dead platform. Caught on the returned promise, not inside
  // the chain, so the recovery above still runs for the next caller.
  return reconcileChain.catch((err) => {
    console.warn(`SocialSnag: could not sync optional content scripts: ${err.message}. `
      + 'Right-clicking the page falls back to injecting the resolver on demand.');
  });
}

chrome.runtime.onInstalled.addListener(syncOptionalContentScripts);
chrome.runtime.onStartup.addListener(syncOptionalContentScripts);

// An optional platform's menu and resolver both have to follow its grant, in
// both directions: a grant that arrives after install would otherwise never
// reach either, and a revoked grant would leave the menu advertising a resolver
// that is no longer injected.
chrome.permissions.onAdded.addListener(buildContextMenu);
chrome.permissions.onRemoved.addListener(buildContextMenu);
chrome.permissions.onAdded.addListener(syncOptionalContentScripts);
chrome.permissions.onRemoved.addListener(syncOptionalContentScripts);

// On startup, check if advanced mode is enabled and register webRequest if so
chrome.runtime.onStartup.addListener(initAdvancedMode);
chrome.runtime.onInstalled.addListener(initAdvancedMode);

async function initAdvancedMode() {
  const { advancedMode } = await chrome.storage.sync.get({ advancedMode: false });
  if (!advancedMode) return;

  const hasPermission = await chrome.permissions.contains({ permissions: ['webRequest'] });
  if (hasPermission) {
    registerWebRequestListener();
  }
}

function registerWebRequestListener() {
  if (!chrome.webRequest) return;
  try {
    if (!chrome.webRequest.onCompleted.hasListener(handleWebRequestCompleted)) {
      chrome.webRequest.onCompleted.addListener(
        handleWebRequestCompleted,
        { urls: CDN_PATTERNS, types: ['image', 'media', 'xmlhttprequest'] }
      );
    }
  } catch (e) {
    console.error('SocialSnag: failed to register webRequest listener:', e);
  }
}

function unregisterWebRequestListener() {
  if (!chrome.webRequest || !chrome.webRequest.onCompleted) return;
  try {
    if (chrome.webRequest.onCompleted.hasListener(handleWebRequestCompleted)) {
      chrome.webRequest.onCompleted.removeListener(handleWebRequestCompleted);
    }
  } catch (e) {
    console.error('SocialSnag: failed to unregister webRequest listener:', e);
  }
}

async function handleWebRequestCompleted(details) {
  if (details.tabId < 0) return;
  const key = `captured_${details.tabId}`;
  const { [key]: existing } = await chrome.storage.session.get(key);
  const urls = existing || [];
  urls.push({
    url: details.url,
    type: details.type,
    timestamp: Date.now(),
  });
  // Keep last 50 per tab
  if (urls.length > 50) urls.splice(0, urls.length - 50);
  await chrome.storage.session.set({ [key]: urls });
}

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const isCopy = info.menuItemId === MENU_COPY_URL;
  const isZipMenu = info.menuItemId === MENU_DOWNLOAD_ZIP;
  const type = (info.menuItemId === MENU_DOWNLOAD_ALL || isZipMenu) ? 'all' : 'single';

  const platform = detectPlatform(tab.url);
  if (!platform) {
    showNotification('SocialSnag does not support this site.');
    return;
  }

  if (isCopy && platform === 'instagram') {
    let ref = null;
    try {
      ref = extractHighlightRef(new URL(info.pageUrl || tab.url).pathname);
    } catch { /* The resolution path below handles invalid page URLs. */ }
    if (ref && !ref.itemId) {
      showNotification('Cannot identify the viewed highlight item. Open an individual item link to copy its media URL.');
      return;
    }
  }

  // Copy needs clipboardWrite (optional, so the 1.2 update installs silently for
  // users who never copy). Request it here, BEFORE the first await: a context-menu
  // click is a user gesture, but crossing an async boundary can drop that
  // activation and make Chrome reject the prompt. request() is a silent no-op
  // that resolves true when already granted.
  if (isCopy) {
    const granted = await chrome.permissions.request({ permissions: ['clipboardWrite'] });
    if (!granted) {
      showNotification('To copy the link, choose Allow when Chrome asks.');
      return;
    }
  }

  if (!await isPlatformEnabled(platform)) return;

  const platformSettings = await chrome.storage.sync.get({
    showNotifications: true,
    zipMultiPosts: false,
    downloadQuality: 'largest',
  });
  const resolveOptions = {
    preference: qualityPreferenceFromSetting(platformSettings.downloadQuality),
  };

  try {
    // Scoped to this click, so a concurrent click in another tab cannot
    // overwrite the reason before this one reaches its notification (#30).
    let apiError = null;
    const pageUrl = info.pageUrl || tab.url;
    let response;
    let triedIgPostApi = false;

    // Instagram: for "download all", enumerate the whole post via the API first.
    if (platform === 'instagram' && type === 'all') {
      const shortcode = pageUrl.match(/\/(p|reel|tv)\/([A-Za-z0-9_-]+)/)?.[2];
      if (shortcode) {
        triedIgPostApi = true;
        const post = await resolveInstagramPost(shortcode, resolveOptions);
        if (post.items) {
          response = { urls: post.items, platform };
        } else if (post.error) {
          apiError = post.error;
        }
      }
    }

    // Instagram stories and highlights: resolve via the reels_media API (no DOM
    // path exists). A highlight is checked only when the path is not an active
    // story, since extractStoryRef already returns null for /stories/highlights/.
    if (platform === 'instagram' && !response) {
      const pathname = new URL(pageUrl).pathname;
      const storyRef = extractStoryRef(pathname);
      const highlightRef = storyRef ? null : extractHighlightRef(pathname);
      if (storyRef) {
        // "single" grabs the viewed story; "all" grabs the whole tray.
        const ref = type === 'all' ? { ...storyRef, storyId: null } : storyRef;
        const stories = await resolveInstagramStories(ref, resolveOptions);
        if (stories.items) response = { urls: stories.items, platform };
        else if (stories.error) apiError = stories.error;
      } else if (highlightRef) {
        // "single" grabs the viewed item; "all" grabs the whole highlight.
        const ref = type === 'all' ? { ...highlightRef, itemId: null } : highlightRef;
        const highlights = await resolveInstagramHighlights(ref, resolveOptions);
        if (type === 'single' && !ref.itemId && highlights.items?.length) {
          showNotification('Cannot identify the viewed item. Downloading the whole highlight.');
        }
        if (highlights.items) response = { urls: highlights.items, platform };
        else if (highlights.error) apiError = highlights.error;
      }
    }

    // Fall back to the existing single-video API + content-script path.
    if (!response) {
      // Try API-based video resolution FIRST (works without content script).
      // Skip it if the post API already ran this click — resolveViaApi would
      // only repeat the identical i.instagram.com fetch for the same shortcode.
      const apiResult = triedIgPostApi
        ? null
        : await resolveViaApi(platform, pageUrl, resolveOptions);
      if (apiResult?.error) apiError = apiResult.error;
      if (apiResult?.item) {
        // API found a video — use it directly
        response = { urls: [apiResult.item], platform };
      } else {
        // No video via API — use content script for images
        try {
          response = await chrome.tabs.sendMessage(tab.id, {
            action: 'resolve',
            type: type,
            srcUrl: info.srcUrl || '',
            pageUrl: pageUrl,
            preference: resolveOptions.preference,
          });
          await traceResolver({
            platform,
            path: 'dom',
            outcome: response?.urls?.length ? 'ok' : 'empty',
            itemCount: response?.urls?.length || 0,
          });
        } catch (sendErr) {
          console.warn('SocialSnag: content script unavailable:', sendErr.message);
          await traceResolver({ platform, path: 'dom', outcome: 'unavailable', detail: 'content script not loaded' });
          // Try injecting content script on demand
          try {
            await chrome.scripting.executeScript({
              target: { tabId: tab.id },
              files: [`platforms/${platform}.js`],
            });
            await new Promise((r) => setTimeout(r, 150));
            response = await chrome.tabs.sendMessage(tab.id, {
              action: 'resolve',
              type: type,
              srcUrl: info.srcUrl || '',
              pageUrl: pageUrl,
              preference: resolveOptions.preference,
            });
            await traceResolver({
              platform,
              path: 'dom-injected',
              outcome: response?.urls?.length ? 'ok' : 'empty',
              itemCount: response?.urls?.length || 0,
            });
          } catch (injectErr) {
            await traceResolver({ platform, path: 'dom-injected', outcome: 'threw' });
            showNotification(classifyFailure({
              platform,
              outcome: { kind: 'reason', reason: 'unreadable' },
            }).message);
            return;
          }
        }
      }
    }

    // Feed and profile-grid carousels have no shortcode in the URL, so the
    // API-first enumeration above was skipped and the content script returned
    // only the ~2 slides Instagram lazy-renders in the DOM. If the content
    // script read the post's shortcode from its permalink, enumerate the whole
    // post via the API now and prefer that complete list; the DOM items remain
    // the fallback when the API comes up empty.
    if (platform === 'instagram' && type === 'all' && !triedIgPostApi
        && response && response.shortcode) {
      const post = await resolveInstagramPost(response.shortcode, resolveOptions);
      if (post.items) {
        response = { urls: post.items, platform };
      } else if (post.error) {
        apiError = post.error;
      }
    }

    if (!response || !response.urls || response.urls.length === 0) {
      showNotification(apiError || classifyFailure({
        platform,
        outcome: { kind: 'reason', reason: response?.reason || 'no-media' },
      }).message);
      return;
    }

    // Copy media URL: write the resolved best URL to the clipboard instead of downloading.
    if (isCopy) {
      // Resolve a lookup placeholder (e.g. a Twitter/X timeline video identified
      // only by id) to a real URL first, the same way the download path does.
      const { item, error } = await resolveItem(response.urls[0], resolveOptions);
      if (error) {
        showNotification(error);
        return;
      }
      const firstUrl = item?.url;
      const validation = validateDownloadUrl(firstUrl);
      if (!validation.valid) {
        console.warn(`SocialSnag: refused to copy ${validation.reason}`);
        showNotification('SocialSnag could not copy this link. Refresh the page and try again.');
        return;
      }
      const result = await copyViaOffscreen(firstUrl);
      if (result && result.ok) {
        if (platformSettings.showNotifications) showNotification('Copied media URL to clipboard.');
      } else {
        showNotification('SocialSnag could not copy the link. Try again.');
      }
      return;
    }

    // Zip: bundle multiple items into one archive when forced by the menu or by
    // the setting default. Only worth it for 2+ items.
    const shouldZip = (isZipMenu || (type === 'all' && platformSettings.zipMultiPosts))
      && response.urls.length >= 2;
    let zipFellBack = false;
    if (shouldZip) {
      const zippedCount = await downloadItemsAsZip(response.urls, response.platform, {
        notify: platformSettings.showNotifications,
      });
      if (zippedCount) return;
      // Zip failed (offscreen or all fetches failed) — fall through to per-file,
      // and tell the user why they got loose files instead of the archive.
      console.warn('SocialSnag: zip failed, downloading files individually.');
      zipFellBack = true;
    }

    const successLabel = response.urls.length === 1 ? '1 file' : `${response.urls.length} files`;
    const batchId = await createDownloadBatch({
      platform: response.platform,
      total: response.urls.length,
      notify: platformSettings.showNotifications,
      successLabel,
      zipFellBack,
    });
    let count = 0;
    let notifiedStarted = false;
    for (const [position, item] of response.urls.entries()) {
      let saved = null;
      try {
        saved = await downloadMedia(item, response.platform, position + 1, resolveOptions);
      } catch {
        // One resolver or settings failure must not strand the rest of the
        // batch. Keep the warning URL-free and account for this slot below.
        console.warn('SocialSnag: a download item failed before it could start.');
      }
      if (saved?.filename) {
        try {
          if (!notifiedStarted && platformSettings.showNotifications) {
            showNotification(`Download started from ${response.platform}.`);
            notifiedStarted = true;
          }
          await trackTerminalDownload({
            batchId,
            downloadId: saved.downloadId,
            item: { ...item, filename: saved.filename },
            platform: response.platform,
          });
          count++;
        } catch {
          await markDownloadStartFailed(batchId);
          console.warn('SocialSnag: could not track a started download.');
        }
      } else {
        await markDownloadStartFailed(batchId, saved?.error);
      }
    }
    await finishDownloadBatchRegistration(batchId);

    if (count === 0) {
      // Logs what failed without logging where it lives. The whole item carries a
      // CDN url, and this is the one console line a user is most likely to be
      // reading (and pasting into a bug report) when a download breaks -- which is
      // exactly when the no-url promise has to hold. Type and filename are what
      // actually help diagnose it.
      console.warn(
        `SocialSnag: all ${response.urls.length} download attempt(s) failed for ${response.platform}`,
        response.urls.map((item) => ({ type: item.type, filename: item.filename })),
      );
    }
  } catch (error) {
    // This is the unexpected-exception path (network failure, a bug) -- distinct
    // from the "resolved but found nothing" path above, which reports its own
    // specific message. Don't mislabel a thrown error as "no media found".
    console.error('SocialSnag error:', error);
    showNotification('Something went wrong. Refresh the page and try again.');
  }
});

// --- Background-only fallback resolver (no content script needed) ---

// Platforms this resolver has an API path for at all. Used only to tell a debug
// reader which kind of miss they are looking at.
const API_RESOLVED_PLATFORMS = new Set(['twitter', 'instagram']);

// Returns `{ item }` when the API resolved a video, otherwise `{ item: null }`
// plus any platform-specific reason for the miss. The reason rides the return
// value rather than shared state so it stays tied to this call (#30); it is null
// for platforms whose resolvers classify nothing.
export async function resolveViaApi(platform, pageUrl, options = {}) {
  // Whether the url actually carried an id this resolver understands. Without
  // this the miss below cannot tell "no id to look up" from "looked it up and
  // got nothing", and would report an image-only post as a url-parsing failure.
  let foundId = false;
  let error = null;

  if (platform === 'twitter') {
    const match = pageUrl.match(/\/status\/(\d+)/);
    if (match) {
      foundId = true;
      const tweetId = match[1];
      const video = await resolveTwitterVideo(tweetId, options);
      if (video.url) {
        let username = null;
        try {
          username = new URL(pageUrl).pathname
            .match(/^\/([A-Za-z0-9_]+)\/status\/\d+/)?.[1] || null;
        } catch { /* the post id remains useful when the caller supplied a relative url */ }
        await traceResolver({ platform, path: 'api-dispatch', outcome: 'ok', itemCount: 1 });
        return { item: withItemMeta(
          {
            url: video.url,
            type: 'video',
            filename: `tweet_${tweetId}`,
            needsVideoLookup: false,
          },
          { postId: tweetId, username },
        ) };
      }
      error = video.error;
    }
  }

  if (platform === 'instagram') {
    const match = pageUrl.match(/\/(p|reel|tv)\/([A-Za-z0-9_-]+)/);
    if (match) {
      foundId = true;
      const shortcode = match[2];
      const video = await resolveInstagramVideo(shortcode, options);
      if (video.url) {
        await traceResolver({ platform, path: 'api-dispatch', outcome: 'ok', itemCount: 1 });
        return { item: withItemMeta(
          {
            url: video.url,
            type: 'video',
            filename: `reel_${shortcode}`,
            needsVideoLookup: false,
          },
          video.meta || { postId: shortcode },
        ) };
      }
      error = video.error;
    }
  }

  // Three different misses that look identical from the outside and call for
  // three different responses: fix the url, accept that there is no video here,
  // or stop expecting an api path at all. Saying the wrong one sends the reader
  // hunting for a parsing bug that does not exist.
  let detail;
  if (!API_RESOLVED_PLATFORMS.has(platform)) detail = 'no api path for platform';
  else if (foundId) detail = 'id found, no video from api';
  else detail = 'no id in url';

  await traceResolver({ platform, path: 'api-dispatch', outcome: 'empty', detail });
  return { item: null, error };
}

// --- API-based video resolvers ---

// X exposes MP4 dimensions in the CDN path rather than as variant fields. Keep
// bitrate as the historical ranking and use the path width only when the user
// asked for a cap. If X changes that path shape, fall back to the largest bitrate
// instead of guessing which opaque URL fits the cap.
export function selectTwitterVideoVariant(variants, preference = 'largest') {
  const mp4s = (Array.isArray(variants) ? variants : [])
    .filter((variant) => variant?.content_type === 'video/mp4' && variant.url)
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  if (mp4s.length === 0) return null;

  const maxWidth = preference && typeof preference === 'object'
    && Number.isFinite(preference.maxWidth)
    ? preference.maxWidth
    : null;
  if (maxWidth === null) return mp4s[0];

  const sized = mp4s.flatMap((variant) => {
    try {
      const match = new URL(variant.url).pathname.match(/\/(\d+)x\d+\//);
      return match ? [{ variant, width: Number(match[1]) }] : [];
    } catch {
      return [];
    }
  });
  if (sized.length === 0) return mp4s[0];

  const underCap = sized.filter(({ width }) => width <= maxWidth);
  if (underCap.length === 0) {
    return sized.sort((a, b) => (
      a.width - b.width || (b.variant.bitrate || 0) - (a.variant.bitrate || 0)
    ))[0].variant;
  }
  return underCap.sort((a, b) => (
    b.width - a.width || (b.variant.bitrate || 0) - (a.variant.bitrate || 0)
  ))[0].variant;
}

// fetch rejects with a TypeError when no answer arrived. Any other fault, such as an
// answer that is not JSON, says nothing about the network.
function networkError(platform, error) {
  return error instanceof TypeError
    ? classifyFailure({ platform, outcome: { kind: 'reason', reason: 'network' } }).message
    : null;
}

// This lookup sends no account, so a refusal never means that the user is logged out.
function twitterVideoError(status) {
  const outcome = status === 429 || status >= 500
    ? { kind: 'http', status }
    : { kind: 'reason', reason: 'not-shared' };
  return classifyFailure({ platform: 'twitter', outcome }).message;
}

async function resolveTwitterVideo(
  tweetId,
  { fetchImpl = globalThis.fetch, signal, preference = 'largest' } = {},
) {
  const cacheId = qualityCacheId(tweetId, preference);
  const cached = getResolved('twitter_video', cacheId);
  if (cached) return { url: cached };
  try {
    const resp = await fetchWithRetry(
      fetchImpl,
      `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=0`,
      { signal },
    );
    if (!resp.ok) {
      console.warn('SocialSnag: syndication API returned', resp.status);
      await traceResolver({ platform: 'twitter', path: 'syndication', outcome: 'http-error', status: resp.status });
      return { error: twitterVideoError(resp.status) };
    }
    const data = await resp.json();

    // Find video media in mediaDetails
    const media = data.mediaDetails || [];
    const videoMedia = media.find((m) => m.type === 'video' || m.type === 'animated_gif');
    if (!videoMedia?.video_info?.variants) {
      await traceResolver({
        platform: 'twitter',
        path: 'syndication',
        outcome: 'empty',
        status: resp.status,
        detail: 'no video media',
      });
      // X answers 200 with a tombstone for a post it will not show. Any other answer
      // without a video is an ordinary miss, such as a post with only photos.
      return {
        error: data.__typename === 'TweetTombstone' ? twitterVideoError(404) : null,
      };
    }

    const selected = selectTwitterVideoVariant(videoMedia.video_info.variants, preference);
    if (selected) {
      await traceResolver({
        platform: 'twitter',
        path: 'syndication',
        outcome: 'ok',
        status: resp.status,
        itemCount: videoMedia.video_info.variants.filter((variant) => (
          variant?.content_type === 'video/mp4' && variant.url
        )).length,
      });
      setResolved('twitter_video', cacheId, selected.url);
      return { url: selected.url };
    }
    console.warn('SocialSnag: no MP4 variants in syndication response');
    await traceResolver({
      platform: 'twitter',
      path: 'syndication',
      outcome: 'empty',
      status: resp.status,
      itemCount: 0,
      detail: 'no mp4 variants',
    });
    return { error: null };
  } catch (e) {
    if (signal?.aborted) return { error: null };
    console.error('SocialSnag: Twitter video API failed:', e);
    await traceResolver({ platform: 'twitter', path: 'syndication', outcome: 'threw' });
    return { error: networkError('twitter', e) };
  }
}

// A failure reason rides the return value of the call that produced it, so a
// click reads only its own reason even when another tab is failing at the same
// moment for a different one (#30).
//
// The post and story resolvers return `{ items }` on success and `{ error }` on
// failure. Their helpers keep the same `error` field alongside their own success
// key: `fetchInstagramUserId` returns `{ userId }`, `resolveInstagramVideo`
// returns `{ url }`.
//
// `error` is a user-facing string when the failure is classified, and null when
// it is not (a malformed shortcode, a thrown fetch), in which case the handler
// falls back to its generic message.

// Fetch and enumerate every media item in an Instagram post (single image/video
// or full carousel) via the private web API.
function qualityCacheId(id, preference) {
  const maxWidth = preference && typeof preference === 'object'
    && Number.isFinite(preference.maxWidth)
    ? preference.maxWidth
    : null;
  // Encode both fields as a tuple. Instagram shortcodes allow `_` and `-`, so a
  // suffix such as `_max-720` can also be part of a real shortcode and would
  // otherwise let two different posts share one resolved-media entry.
  return JSON.stringify([id, maxWidth]);
}

export async function resolveInstagramPost(
  shortcode,
  { fetchImpl = globalThis.fetch, signal, preference = 'largest' } = {},
) {
  const cacheId = qualityCacheId(shortcode, preference);
  const cached = getResolved('instagram_post', cacheId);
  if (cached) return { items: cached };
  try {
    const mediaId = shortcodeToMediaId(shortcode);
    if (!mediaId) return { error: null };

    const resp = await fetchWithRetry(
      fetchImpl,
      `https://i.instagram.com/api/v1/media/${mediaId}/info/`,
      {
        headers: {
          'x-ig-app-id': IG_APP_ID,
        },
        credentials: 'include',
        signal,
      }
    );
    if (!resp.ok) {
      console.warn('SocialSnag: Instagram API returned', resp.status);
      await traceResolver({ platform: 'instagram', path: 'post-api', outcome: 'http-error', status: resp.status });
      return {
        error: mapIgStatusToMessage(resp.status),
        code: mapIgStatusToCode(resp.status),
      };
    }

    const data = await resp.json();
    const items = parsePostMedia(data, shortcode, preference);
    if (items.length === 0) {
      // The case #25 was filed for: a 200 that parses to nothing looks identical to
      // a network failure from the outside.
      await traceResolver({ platform: 'instagram', path: 'post-api', outcome: 'empty', status: resp.status, itemCount: 0 });
      return { error: mapIgStatusToMessage(0), code: mapIgStatusToCode(0) };
    }

    await traceResolver({ platform: 'instagram', path: 'post-api', outcome: 'ok', status: resp.status, itemCount: items.length });
    setResolved('instagram_post', cacheId, items);
    return { items };
  } catch (e) {
    console.error('SocialSnag: Instagram post API failed:', e);
    await traceResolver({ platform: 'instagram', path: 'post-api', outcome: 'threw' });
    return { error: networkError('instagram', e) };
  }
}

// Look up an Instagram username's numeric user id via the private web API.
// Returns `{ userId }` or `{ error }`, so a story lookup that fails at this step
// still carries its reason back to the click that asked for it.
async function fetchInstagramUserId(
  username,
  { fetchImpl = globalThis.fetch, signal } = {},
) {
  try {
    const resp = await fetchWithRetry(
      fetchImpl,
      `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
      { headers: { 'x-ig-app-id': IG_APP_ID }, credentials: 'include', signal },
    );
    if (!resp.ok) {
      await traceResolver({ platform: 'instagram', path: 'user-lookup', outcome: 'http-error', status: resp.status });
      return {
        error: mapIgStatusToMessage(resp.status),
        code: mapIgStatusToCode(resp.status),
      };
    }
    const data = await resp.json();
    const userId = data?.data?.user?.id || null;
    if (!userId) {
      await traceResolver({ platform: 'instagram', path: 'user-lookup', outcome: 'empty', status: resp.status });
      return { error: null };
    }
    return { userId };
  } catch (e) {
    console.error('SocialSnag: IG user lookup failed:', e);
    await traceResolver({ platform: 'instagram', path: 'user-lookup', outcome: 'threw' });
    return { error: networkError('instagram', e) };
  }
}

// Fetch and parse one reels_media tray by reel id, the half that is identical
// for active stories and highlights. The reel id is a numeric user id for a
// story tray or `highlight:<id>` for a highlight; storyId null returns the whole
// tray, a specific id returns just that item. Everything above this seam differs
// (a story looks the account's user id up first; a highlight carries its id in
// the URL and skips that call), everything from the fetch down is shared.
async function resolveReelsMedia(
  reelId,
  {
    storyId,
    username = null,
    detail,
    fetchImpl = globalThis.fetch,
    signal,
    preference = 'largest',
  } = {},
) {
  try {
    const resp = await fetchWithRetry(
      fetchImpl,
      `https://i.instagram.com/api/v1/feed/reels_media/?reel_ids=${reelId}`,
      { headers: { 'x-ig-app-id': IG_APP_ID }, credentials: 'include', signal },
    );
    if (!resp.ok) {
      await traceResolver({ platform: 'instagram', path: 'story-api', outcome: 'http-error', status: resp.status });
      return {
        error: mapIgStatusToMessage(resp.status),
        code: mapIgStatusToCode(resp.status),
      };
    }
    const data = await resp.json();
    const items = parseStoryTray(data, { storyId, username, preference });
    if (items.length === 0) {
      // Expected when a story has aged out of the 24h window, and indistinguishable
      // from a lookup bug without this line. Highlights are permanent, so an empty
      // highlight instead means a wrong or revoked id.
      await traceResolver({ platform: 'instagram', path: 'story-api', outcome: 'empty', status: resp.status, itemCount: 0, detail: detail ?? (storyId ? 'single story' : 'full tray') });
      return { error: mapIgStatusToMessage(0), code: mapIgStatusToCode(0) };
    }
    await traceResolver({ platform: 'instagram', path: 'story-api', outcome: 'ok', status: resp.status, itemCount: items.length });
    return { items };
  } catch (e) {
    console.error('SocialSnag: IG reels_media API failed:', e);
    await traceResolver({ platform: 'instagram', path: 'story-api', outcome: 'threw' });
    return { error: networkError('instagram', e) };
  }
}

// Resolve a story ref to its media via the reels_media API. storyId null means
// the whole active tray.
export async function resolveInstagramStories(
  { username, storyId },
  { fetchImpl = globalThis.fetch, signal, preference = 'largest' } = {},
) {
  // Checked before the user-id lookup, not after: that lookup is itself a request,
  // so testing the cache later would still spend one call per re-download.
  const storyKey = qualityCacheId(
    `${username}_${storyId ?? 'tray'}`,
    preference,
  );
  const cached = getResolved('instagram_story', storyKey);
  if (cached) return { items: cached };
  const lookup = await fetchInstagramUserId(username, { fetchImpl, signal });
  if (!lookup.userId) return { error: lookup.error, code: lookup.code };
  const result = await resolveReelsMedia(lookup.userId, {
    storyId,
    username,
    fetchImpl,
    signal,
    preference,
  });
  if (result.items) setResolved('instagram_story', storyKey, result.items);
  return result;
}

// Resolve a highlight ref to its media via the reels_media API. Highlights are
// addressed as reel_ids=highlight:<id> and carry the id in the URL, so unlike
// stories they skip the username -> user-id lookup entirely -- that lookup is the
// call most likely to 401 when logged out, and a highlight never needs it.
// itemId null means the whole highlight; a specific item id returns just that one.
export async function resolveInstagramHighlights(
  { highlightId, itemId = null },
  { fetchImpl = globalThis.fetch, signal, preference = 'largest' } = {},
) {
  const highlightKey = qualityCacheId(
    `highlight_${highlightId}_${itemId ?? 'all'}`,
    preference,
  );
  const cached = getResolved('instagram_highlight', highlightKey);
  if (cached) return { items: cached };
  const result = await resolveReelsMedia(`highlight:${highlightId}`, {
    storyId: itemId,
    detail: itemId ? 'single highlight item' : 'full highlight',
    fetchImpl,
    signal,
    preference,
  });
  if (result.items) setResolved('instagram_highlight', highlightKey, result.items);
  return result;
}

// Resolve the first video URL in an Instagram post (used by single-video flows).
// Returns `{ url }` or `{ error }`, carrying the post API's reason through so a
// single-video click reports "log in" rather than the generic miss message.
// No resolve-cache wrapper here on purpose: it inherits the cache through
// resolveInstagramPost, and caching again would store the same media twice.
async function resolveInstagramVideo(shortcode, options = {}) {
  const post = await resolveInstagramPost(shortcode, options);
  if (!post.items) return { error: post.error, code: post.code };
  const video = post.items.find((it) => it.type === 'video');
  // A post that resolved fine but holds no video is a miss, not a failure: the
  // caller falls through to the DOM path for images, so there is no reason here.
  return video ? { url: video.url, meta: video.meta } : { error: null };
}

// Bundle multiple resolved media items into one .zip via the offscreen document.
// Returns the count of files archived (a truthy number) once the download has
// started, or false to fall back to per-file.
export async function downloadItemsAsZip(items, platform, { notify = true } = {}) {
  // Zip bundles direct URLs only. If any item needs a video-API lookup (the
  // Instagram DOM fallback emits video slides with no url yet), fall back to
  // per-file so a slide is never silently dropped from the archive.
  if (items.some((it) => it.needsVideoLookup)) return false;

  const { downloadPath, filenameTemplate } = await chrome.storage.sync.get({
    downloadPath: 'SocialSnag/{platform}',
    filenameTemplate: '',
  });

  // One date for the whole archive: the entry names and the folder are built at
  // different points around an await, so a shared date keeps them on the same day
  // even if zipping crosses local midnight.
  const opDate = formatLocalDate(new Date());
  const files = [];
  const seen = new Set();
  for (const item of items) {
    const validation = validateDownloadUrl(item.url);
    if (!validation.valid) {
      console.warn(`SocialSnag: skipping ${validation.reason} in zip`);
      continue;
    }
    const ext = guessExtension(item.url, item.type);
    const index = files.length + 1;
    const base = sanitizeFilename(
      resolveBaseFilename(
        item, platform, filenameTemplate, index,
        buildTemplateFields(item, platform, index, opDate),
      ),
    );
    // Sanitize the whole entry name: guessExtension can echo a ?format= value
    // containing / or .., and client-zip writes entry names verbatim.
    let name = sanitizeFilename(`${base}${ext}`);
    let n = 2;
    while (seen.has(name)) { name = sanitizeFilename(`${base}_${n}${ext}`); n++; }
    seen.add(name);
    files.push({ name, url: item.url });
  }
  if (files.length === 0) return false;

  const zip = await zipViaOffscreen(files);
  if (!zip) return false;

  const stamp = Date.now();
  const zipBase = `${platform}_${stamp}`;
  // One archive for the whole post, so the folder tokens ({username}, {postId})
  // describe the post: the first item carries that shared meta, index 1. Same opDate
  // as the entry names above.
  const zipPath = sanitizeDownloadPath(
    zipBase, platform, '.zip', downloadPath, buildTemplateFields(items[0], platform, 1, opDate),
  );
  let downloadId = null;
  try {
    downloadId = await chrome.downloads.download({
      url: zip.url,
      filename: zipPath,
      conflictAction: 'uniquify',
    });
  } catch (e) {
    console.error('SocialSnag: zip download failed:', e);
    await revokeViaOffscreen(zip.url); // never started; safe to revoke now
    return false;
  }

  // Revoke only after the download finishes reading the blob (see below).
  await trackBlobForDownload(downloadId, zip.url);

  const count = zip.count ?? files.length;
  const batchId = await createDownloadBatch({
    platform,
    total: 1,
    notify,
    successLabel: `${count} files as a .zip`,
  });
  if (notify) showNotification(`Started a .zip with ${count} files from ${platform}.`);
  await trackTerminalDownload({
    batchId,
    downloadId,
    item: { type: 'zip', filename: `${zipBase}.zip` },
    platform,
  });
  await finishDownloadBatchRegistration(batchId);
  return count;
}

// A download() promise means Chrome accepted the transfer, not that the bytes
// reached disk. Keep only the non-URL metadata needed to finish history and a
// batch summary after Chrome reports a terminal state. Local storage lets a
// replacement MV3 worker or restarted browser reconcile an existing transfer.
const PENDING_DOWNLOADS_KEY = 'pendingDownloadStates';
const PENDING_DOWNLOAD_BATCHES_KEY = 'pendingDownloadBatches';
let pendingDownloadWrites = Promise.resolve();
let terminalLifecycleWrites = Promise.resolve();
const settlingDownloads = new Set();

function queueTerminalLifecycle(run) {
  const next = terminalLifecycleWrites.then(run);
  terminalLifecycleWrites = next.catch(() => {});
  return next;
}

function updatePendingDownloads(mutate) {
  const next = pendingDownloadWrites.then(async () => {
    const stored = await chrome.storage.local.get({
      [PENDING_DOWNLOADS_KEY]: {},
      [PENDING_DOWNLOAD_BATCHES_KEY]: {},
    });
    const pending = stored[PENDING_DOWNLOADS_KEY] || {};
    const batches = stored[PENDING_DOWNLOAD_BATCHES_KEY] || {};
    const result = mutate(pending, batches);
    await chrome.storage.local.set({
      [PENDING_DOWNLOADS_KEY]: pending,
      [PENDING_DOWNLOAD_BATCHES_KEY]: batches,
    });
    return result;
  });
  pendingDownloadWrites = next.catch(() => {});
  return next;
}

function newDownloadBatchId() {
  return globalThis.crypto?.randomUUID?.()
    || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export async function createDownloadBatch({
  platform, total, notify, successLabel, zipFellBack = false,
}) {
  const batchId = newDownloadBatchId();
  try {
    await updatePendingDownloads((_pending, batches) => {
      batches[batchId] = {
        platform,
        expectedTotal: total,
        total: 0,
        completed: 0,
        failed: 0,
        registrationComplete: false,
        notify: Boolean(notify),
        successLabel,
        zipFellBack,
      };
    });
    return batchId;
  } catch (error) {
    console.warn('SocialSnag: could not initialize download tracking:', error);
    return null;
  }
}

function notifyDownloadBatch(batch) {
  if (!batch?.notify) return;
  const label = platformLabel(batch.platform);
  if (batch.failed === 0) {
    const message = batch.zipFellBack
      ? `Zip failed; saved ${batch.successLabel} individually from ${label}.`
      : `Downloaded ${batch.successLabel} from ${label}.`;
    showNotification(message);
  } else if (batch.completed === 0) {
    showNotification(batch.failureMessage || `The ${label} download failed. Refresh the page and try again.`);
  } else {
    const completedLabel = batch.completed === 1 ? 'download' : 'downloads';
    showNotification(
      [`${batch.completed} ${completedLabel} completed; ${batch.failed} failed from ${label}.`,
        batch.failureMessage].filter(Boolean).join(' '),
    );
  }
}

function applyDownloadBatchOutcome(batches, batchId, outcome, failure = null) {
  const batch = batches[batchId];
  if (!batch) return null;
  batch[outcome === 'complete' || outcome === 'history_failed' ? 'completed' : 'failed'] += 1;
  if (outcome === 'failed' && failure?.message && !batch.failureMessage) {
    batch.failureMessage = failure.message;
  }
  if (!batch.registrationComplete || batch.completed + batch.failed < batch.total) return null;
  delete batches[batchId];
  return { ...batch };
}

export async function markDownloadStartFailed(batchId, message = null) {
  if (!batchId) return;
  try {
    const settledBatch = await updatePendingDownloads((_pending, batches) => {
      const batch = batches[batchId];
      if (!batch) return null;
      batch.total += 1;
      return applyDownloadBatchOutcome(batches, batchId, 'failed', { message });
    });
    notifyDownloadBatch(settledBatch);
  } catch (error) {
    console.warn('SocialSnag: could not update download tracking:', error);
  }
}

function finishBatchRegistration(batches, batchId) {
  const batch = batches[batchId];
  if (!batch) return null;
  const missing = Math.max(0, batch.expectedTotal - batch.total);
  batch.total += missing;
  batch.failed += missing;
  batch.registrationComplete = true;
  if (batch.completed + batch.failed < batch.total) return null;
  delete batches[batchId];
  return { ...batch };
}

export async function finishDownloadBatchRegistration(batchId) {
  if (!batchId) return;
  try {
    const settledBatch = await updatePendingDownloads(
      (_pending, batches) => finishBatchRegistration(batches, batchId),
    );
    notifyDownloadBatch(settledBatch);
  } catch (error) {
    console.warn('SocialSnag: could not finish download tracking:', error);
  }
}

async function pendingDownload(downloadId) {
  await pendingDownloadWrites;
  const { [PENDING_DOWNLOADS_KEY]: pending = {} } = await chrome.storage.local.get({
    [PENDING_DOWNLOADS_KEY]: {},
  });
  return pending[String(downloadId)] || null;
}

function classifyInterruption(platform, reason) {
  return classifyFailure({ platform, phase: 'download', outcome: { kind: 'download', reason } });
}

async function performTerminalSettlement(downloadId, outcome, interruptReason) {
  const key = String(downloadId);
  const historyDownloadId = Number.isFinite(Number(downloadId)) ? Number(downloadId) : downloadId;
  const tracked = await pendingDownload(downloadId);
  if (!tracked) return null;

  const failure = outcome === 'failed' && interruptReason
    ? classifyInterruption(tracked.platform, interruptReason)
    : null;

  let finalOutcome = outcome;
  if (outcome === 'complete') {
    try {
      await recordDownload(tracked.item, tracked.platform, historyDownloadId);
    } catch (error) {
      console.warn('SocialSnag: could not record completed download:', error);
      finalOutcome = 'history_failed';
    }
  }

  // Removing the item and accounting for its batch are one persisted write.
  // A worker restart can replay the whole operation before this write, but it
  // cannot lose the item in between two separate lifecycle updates.
  const settledBatch = await updatePendingDownloads((pending, batches) => {
    const current = pending[key];
    if (!current) return null;
    delete pending[key];
    return applyDownloadBatchOutcome(batches, current.batchId, finalOutcome, failure);
  });
  notifyDownloadBatch(settledBatch);
  return finalOutcome;
}

async function settleTerminalDownload(downloadId, outcome, interruptReason = null) {
  const key = String(downloadId);
  if (settlingDownloads.has(key)) return null;
  settlingDownloads.add(key);
  try {
    return await queueTerminalLifecycle(
      () => performTerminalSettlement(downloadId, outcome, interruptReason),
    );
  } catch (error) {
    // The download was already staged. Leave it pending for reconciliation
    // instead of throwing to a caller that would count the same slot as failed.
    console.warn('SocialSnag: could not settle terminal download:', error);
    return 'history_failed';
  } finally {
    settlingDownloads.delete(key);
  }
}

// Chrome keeps a failed transfer resumable after most temporary faults, a server
// error included, and then does nothing more with it. Resume it once, then report
// the reason: a download that only waits for a manual resume tells the user nothing.
//
// The lifecycle queue makes this safe against two reports of one interruption. The
// second one reads the state again and finds the transfer running.
async function resumeOrFail(downloadId, interruptReason) {
  const key = String(downloadId);
  let reason = interruptReason;
  let running;
  try {
    running = await queueTerminalLifecycle(async () => {
      const current = await findDownload(downloadId);
      if (current?.state !== 'interrupted') return true;
      reason = current.error || reason;
      const tracked = await pendingDownload(downloadId);
      if (!tracked) return true;
      if (!current.canResume || tracked.resumed
          || classifyInterruption(tracked.platform, reason).retry !== 'transient') return false;
      await updatePendingDownloads((pending) => {
        if (pending[key]) pending[key].resumed = true;
      });
      await chrome.downloads.resume(downloadId);
      // Chrome can accept the call and leave a transfer interrupted, with no event.
      return (await findDownload(downloadId))?.state !== 'interrupted';
    });
  } catch (error) {
    console.warn('SocialSnag: could not resume a download:', error);
    running = false;
  }
  return running ? 'pending' : settleTerminalDownload(downloadId, 'failed', reason);
}

export async function trackTerminalDownload({ batchId, downloadId, item, platform }) {
  // Never persist the media URL. The filename is the actual basename Chrome
  // selected, and the remaining fields are the same bounded history metadata.
  const trackedItem = {
    filename: item.filename,
    type: item.type || 'image',
  };
  if (!batchId) return 'history_failed';
  try {
    await updatePendingDownloads((pending, batches) => {
      const key = String(downloadId);
      if (pending[key]) return;
      const batch = batches[batchId];
      if (!batch) throw new Error('Download batch is missing');
      pending[key] = { batchId, item: trackedItem, platform };
      batch.total += 1;
    });
  } catch (error) {
    console.warn('SocialSnag: could not persist download tracking:', error);
    return 'history_failed';
  }

  // A small transfer can finish before the session write. Search after storing
  // so that an event which raced the write is caught up instead of lost.
  const current = await findDownload(downloadId);
  if (current?.state === 'complete') {
    return settleTerminalDownload(downloadId, 'complete');
  } else if (current?.state === 'interrupted') {
    return resumeOrFail(downloadId, current.error);
  }
  return 'pending';
}

export async function reconcilePendingDownloads() {
  await pendingDownloadWrites;
  const {
    [PENDING_DOWNLOADS_KEY]: pending = {},
    [PENDING_DOWNLOAD_BATCHES_KEY]: batchesAtStart = {},
  } = await chrome.storage.local.get({
    [PENDING_DOWNLOADS_KEY]: {},
    [PENDING_DOWNLOAD_BATCHES_KEY]: {},
  });
  const interruptedBatchIds = Object.entries(batchesAtStart)
    .filter(([, batch]) => !batch.registrationComplete)
    .map(([batchId]) => batchId);
  for (const downloadId of Object.keys(pending)) {
    const current = await findDownload(Number(downloadId));
    if (current?.state === 'complete') {
      await settleTerminalDownload(downloadId, 'complete');
    } else if (isTerminalDownload(current)) {
      await settleTerminalDownload(downloadId, 'failed', current?.error);
    } else if (current?.state === 'interrupted') {
      await resumeOrFail(Number(downloadId), current.error);
    }
  }
  const settledBatches = await updatePendingDownloads((_pending, batches) => {
    const settled = [];
    for (const batchId of interruptedBatchIds) {
      const batch = batches[batchId];
      if (!batch || batch.registrationComplete) continue;
      const result = finishBatchRegistration(batches, batchId);
      if (result) settled.push(result);
    }
    return settled;
  });
  settledBatches.forEach(notifyDownloadBatch);
}

// Blob URLs whose download has not finished reading them yet, as
// { [downloadId]: blobUrl }. Revoking earlier truncates the file, because
// chrome.downloads.download resolves when the download STARTS, not when it
// finishes reading the blob.
//
// This lives in session storage rather than a module variable, and the listener
// below is registered at top level rather than per-download, because an MV3
// service worker can be torn down while a large zip is still downloading. The
// download itself survives (the blob belongs to the offscreen document, which
// outlives the worker), so a per-download listener would die with the worker and
// leave the blob to accumulate in an offscreen document that is never closed.
const PENDING_BLOBS_KEY = 'pendingBlobRevokes';

// Read-modify-write of the map above, serialized. Two zip downloads started
// close together would otherwise both read the same object and each write back
// its own copy, and the later write would drop the earlier download's entry --
// leaking exactly the blob this map exists to revoke.
let pendingBlobWrites = Promise.resolve();

function updatePendingBlobs(mutate) {
  const next = pendingBlobWrites.then(async () => {
    const { [PENDING_BLOBS_KEY]: stored } = await chrome.storage.session.get(PENDING_BLOBS_KEY);
    const pending = stored || {};
    const result = mutate(pending);
    await chrome.storage.session.set({ [PENDING_BLOBS_KEY]: pending });
    return result;
  });
  // Keep the chain alive even if one update throws, or every later write stalls.
  pendingBlobWrites = next.catch(() => {});
  return next;
}

export async function trackBlobForDownload(downloadId, blobUrl) {
  await updatePendingBlobs((pending) => {
    pending[downloadId] = blobUrl;
  });
  // A short download can reach its terminal state before the write above lands,
  // and the listener would have found nothing to revoke. Catch that up here.
  const item = await findDownload(downloadId);
  if (isTerminalDownload(item)) {
    await revokePendingBlob(downloadId);
  }
}

async function revokePendingBlob(downloadId) {
  // Claim the entry inside the serialized update so a duplicate event cannot
  // revoke the same URL twice.
  const blobUrl = await updatePendingBlobs((pending) => {
    const url = pending[downloadId];
    delete pending[downloadId];
    return url;
  });
  if (!blobUrl) return;
  await revokeViaOffscreen(blobUrl);
}

async function findDownload(downloadId) {
  try {
    const [item] = await chrome.downloads.search({ id: downloadId });
    return item || null;
  } catch (e) {
    console.warn('SocialSnag: could not query download state:', e);
    return undefined;
  }
}

function isTerminalDownload(item) {
  return item === null
    || item?.state === 'complete'
    || (item?.state === 'interrupted' && !item.canResume);
}

chrome.downloads.onChanged.addListener(async (delta) => {
  const state = delta.state?.current;
  if (state === 'complete') {
    await Promise.all([
      revokePendingBlob(delta.id),
      settleTerminalDownload(delta.id, 'complete'),
    ]);
    return;
  }
  const stoppedBeingResumable = delta.canResume && delta.canResume.current !== true;
  if (state !== 'interrupted' && !stoppedBeingResumable) return;
  // Both a plain interruption and one that merely stopped being resumable reach
  // here, and either can mean the signed URL died early. Chrome fetches that URL
  // itself, so this listener is the only report of it. Clearing is deliberately
  // wider than the failed download: see clearResolveCache for why that is cheap.
  clearResolveCache();
  // An interrupted download may still be resumable, and resuming reads the blob
  // again -- revoking here would make the resume fail with the source gone. Only
  // an interruption it cannot come back from is really terminal. If the download
  // cannot be found at all, its record is gone and no resume is possible. Query
  // failures stay distinct from a missing record so transient errors keep the blob.
  const item = await findDownload(delta.id);
  // A resume can finish before this lookup; the event for that state settles it.
  if (item?.state === 'complete') return;
  if (isTerminalDownload(item)) {
    await Promise.all([
      revokePendingBlob(delta.id),
      settleTerminalDownload(delta.id, 'failed', item?.error || delta.error?.current),
    ]);
  } else if (item?.state === 'interrupted') {
    await resumeOrFail(delta.id, item.error || delta.error?.current);
  }
});

chrome.downloads.onErased.addListener(async (downloadId) => {
  await Promise.all([
    revokePendingBlob(downloadId),
    settleTerminalDownload(downloadId, 'failed'),
  ]);
});

// A service worker can start for an event other than browser startup, so do the
// reconciliation at module load rather than relying only on runtime.onStartup.
void reconcilePendingDownloads().catch((error) => {
  console.warn('SocialSnag: could not reconcile pending downloads:', error);
});

// Validate and download a single media item
// Resolve a lookup-placeholder item — a Twitter/X or Instagram video the content
// script could only identify by id — to a concrete download item. The Instagram
// lookup can add a verified author, so the whole item has to cross this boundary;
// reducing it to its URL here would discard metadata before filename templates run.
//
// Returns `{ item }`, or `{ error }` with a user-facing string, or null when the miss
// has no known reason.
export async function resolveItem(item, options = {}) {
  if (!item.needsVideoLookup) return { item };

  let resolved;
  if (item.tweetId) resolved = await resolveTwitterVideo(item.tweetId, options);
  else if (item.shortcode) resolved = await resolveInstagramVideo(item.shortcode, options);
  if (!resolved?.url) return { error: resolved?.error ?? null };

  return { item: withItemMeta(
    { ...item, url: resolved.url, needsVideoLookup: false },
    { ...(item.meta || {}), ...(resolved.meta || {}) },
  ) };
}

// How long to wait for Chrome to report the name it chose. Assignment is normally
// immediate, so this is the ceiling on a download that errors before ever being
// named, not a typical wait -- nothing is named after that and no delta is coming.
const FILENAME_ASSIGN_TIMEOUT_MS = 2000;

// Resolves with the filename Chrome assigns to this download, or null if none
// arrives before the timeout. Returns a cancel alongside it: the caller has to call
// it on every exit, or the listener and its timer outlive the download.
function awaitFilenameDelta(downloadId, timeoutMs) {
  let cancel;
  const promise = new Promise((resolve) => {
    const finish = (value) => { cancel(); resolve(value); };
    const listener = (delta) => {
      if (delta.id === downloadId && delta.filename?.current) finish(delta.filename.current);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    cancel = () => {
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(listener);
    };
    chrome.downloads.onChanged.addListener(listener);
  });
  return { promise, cancel };
}

// The basename Chrome actually wrote, which is not always the one it was handed:
// conflictAction:'uniquify' is applied after download() takes the path, so a second
// `facebook.jpg` lands as `facebook (1).jpg` and the requested path never learns it.
// Asking the download item is the only way to see that counter.
//
// Chrome names the file asynchronously, so the lookup can land in the window before
// it has one -- and that window is likeliest on exactly the downloads this function
// exists for. A template without {index} renders the same path for every item in an
// album, so a ten-photo post fires ten collisions at once, which is both the case
// where the requested name is wrong and the case where the queue is deepest. Waiting
// for the name is therefore the whole point rather than a refinement of it.
//
// Only a download that fails before being named leaves nothing to wait for. Then the
// requested basename is the closest thing available: it differs from the real one
// only where Chrome changed it, and Chrome never got that far.
async function savedBasename(downloadId, requestedPath) {
  // Only folder separators survive sanitizing in a path, so the last one ends the
  // folder. A DownloadItem filename is an absolute local path from the OS, so it can
  // carry either separator regardless of what we asked for.
  const fallback = requestedPath.slice(requestedPath.lastIndexOf('/') + 1);
  // Listen before looking. Chrome can assign the name in the gap between a search
  // that comes back empty and a listener attaching, and onChanged does not replay
  // what it already fired -- so searching first would drop exactly the delta we are
  // waiting for and sit here until the timeout.
  const waiter = awaitFilenameDelta(downloadId, FILENAME_ASSIGN_TIMEOUT_MS);
  try {
    const [saved] = await chrome.downloads.search({ id: downloadId });
    // Wait only on positive evidence that a name is still coming. An item Chrome has
    // already finished with, or one it does not know about, will never fire a filename
    // delta, and the album loop downloads sequentially -- so blocking on a name that
    // is not coming stalls every item behind it for the full timeout.
    const stillNaming = saved?.state === 'in_progress';
    const p = saved?.filename || (stillNaming ? await waiter.promise : null);
    if (!p) return fallback;
    return p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);
  } catch (e) {
    console.debug('SocialSnag: could not read the saved filename; using the requested one', e);
    return fallback;
  } finally {
    waiter.cancel();
  }
}

// `index` is this item's position in the batch the user asked for, counting from 1.
// downloadMedia runs in a loop over an album, so defaulting it to 1 would name every
// file in a ten-photo post identically and leave conflictAction:'uniquify' to tell
// them apart -- which is how a duplicate gets to look like a numbered set.
//
// Returns {downloadId, filename} on success. A failure gives null, or {error} with a
// user-facing string when a lookup named its reason. On success,
// `filename` is the basename on disk. The caller needs it for history and has no way
// to work it out: the template, the folder setting, and the sanitizer all live in
// here, so a second derivation out there would be a second answer.
async function downloadMedia(item, platform, index = 1, resolveOptions = {}) {
  // Resolve API-based video lookups to a concrete URL before downloading.
  if (item.needsVideoLookup) {
    const resolved = await resolveItem(item, resolveOptions);
    if (!resolved.item) {
      console.warn('SocialSnag: video API lookup returned no URL');
      return { error: resolved.error };
    }
    item = resolved.item;
  }

  const validation = validateDownloadUrl(item.url);
  if (!validation.valid) {
    console.warn(`SocialSnag: rejected ${validation.reason}`);
    return null;
  }

  const { downloadPath, filenameTemplate } = await chrome.storage.sync.get({
    downloadPath: 'SocialSnag/{platform}',
    filenameTemplate: '',
  });
  const ext = guessExtension(item.url, item.type);
  // resolveBaseFilename always returns something: it falls back to the resolver's
  // name, then to platform and index.
  // One bag for this file, shared by the filename and the folder so both read the
  // same token values (one {date}).
  const fields = buildTemplateFields(item, platform, index);
  const rawFilename = resolveBaseFilename(item, platform, filenameTemplate, index, fields);
  const path = sanitizeDownloadPath(rawFilename, platform, ext, downloadPath, fields);

  const downloadUrl = item.url;

  try {
    const downloadId = await chrome.downloads.download({
      url: downloadUrl,
      filename: path,
      conflictAction: 'uniquify',
    });
    return { downloadId, filename: await savedBasename(downloadId, path) };
  } catch (e) {
    console.error('SocialSnag: download failed:', e);
    return null;
  }
}

// Record a successful download to history. Terminal events for two files can
// arrive together, so serialize the local-storage read-modify-write or the last
// writer can replace the other file's entry.
let downloadHistoryWrites = Promise.resolve();

export function clearDownloadHistory() {
  return queueTerminalLifecycle(() => {
    const next = downloadHistoryWrites.then(() => (
      chrome.storage.local.set({ downloadHistory: [] })
    ));
    downloadHistoryWrites = next.catch(() => {});
    return next;
  });
}

async function recordDownload(item, platform, downloadId) {
  const rawFilename = item.filename || `${Date.now()}`;
  const filename = rawFilename
    .replace(/\.\.[/\\]/g, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  const entry = {
    filename: filename,
    platform: platform,
    type: item.type || 'image',
    timestamp: Date.now(),
    downloadId: downloadId,
  };

  const next = downloadHistoryWrites.then(async () => {
    const { downloadHistory } = await chrome.storage.local.get({ downloadHistory: [] });
    // Reconciliation can retry a completion after the previous worker wrote
    // history but died before clearing lifecycle state. Chrome download IDs are
    // stable, so make that replay safe instead of duplicating the entry.
    if (downloadHistory.some((existing) => existing.downloadId === downloadId)) return;
    downloadHistory.push(entry);

    if (downloadHistory.length > 50) {
      downloadHistory.splice(0, downloadHistory.length - 50);
    }

    await chrome.storage.local.set({ downloadHistory });
  });
  downloadHistoryWrites = next.catch(() => {});
  return next;
}

const SUBMITTED_TAB_LOAD_TIMEOUT_MS = 15000;
const SUBMITTED_OPERATION_TIMEOUT_MS = 15000;
const SUBMITTED_RESOLVE_ATTEMPTS = 4;
const SUBMITTED_RETRY_DELAY_MS = 500;
const SUBMITTED_MAX_ITEMS = 20;
const SUBMITTED_OPERATION_TIMEOUT = Symbol('submitted-operation-timeout');

function submittedDownloadResult(ok, code, platform = null, count = 0) {
  return { ok, code, platform, count };
}

function waitForSubmittedTab(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = (loaded) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(loaded);
    };
    const onUpdated = (updatedId, changeInfo, tab) => {
      if (updatedId !== tabId) return;
      if (changeInfo?.status === 'complete' || tab?.status === 'complete') finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);

    // Listen before reading the current state so a completion event in between
    // cannot be lost. tabs.get then catches a completion that happened before
    // the listener was attached.
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId)
      .then((tab) => {
        if (tab?.status === 'complete') finish(true);
      })
      .catch(() => {});
  });
}

function waitForSubmittedRetry(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

// Apply one deadline shape to submitted network and content-script operations.
// Promise.race installs rejection handlers on the operation promise, so a late
// rejection after the timeout cannot become an unhandled rejection. The timer is
// cleared on every other exit, and abort-capable work receives a fresh signal.
async function runSubmittedWithDeadline(operation, timeoutMs, { abort = false } = {}) {
  const controller = abort && typeof globalThis.AbortController !== 'undefined'
    ? new globalThis.AbortController()
    : null;
  let timer;
  const task = Promise.resolve().then(() => operation(controller?.signal));
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve(SUBMITTED_OPERATION_TIMEOUT);
      controller?.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([task, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function resolveSubmittedTab(
  tabId,
  pageUrl,
  attempts,
  retryDelayMs,
  operationTimeoutMs,
  canonicalHandle = null,
) {
  let receivedResponse = false;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const message = { action: 'resolvePage', pageUrl };
      if (canonicalHandle) message.canonicalHandle = canonicalHandle;
      const response = await runSubmittedWithDeadline(
        () => chrome.tabs.sendMessage(tabId, message),
        operationTimeoutMs,
      );
      if (response === SUBMITTED_OPERATION_TIMEOUT) {
        return { code: 'resolution_timeout' };
      }
      receivedResponse = true;
      const items = Array.isArray(response?.urls)
        ? response.urls
          .slice(0, SUBMITTED_MAX_ITEMS)
          .filter((item) => item && typeof item === 'object')
        : [];
      if (items.length > 0) return { items };
    } catch {
      // A new SPA tab can complete before the content script or post DOM is
      // ready. The bounded retry below is the recovery path.
    }
    if (attempt + 1 < attempts) await waitForSubmittedRetry(retryDelayMs);
  }
  return {
    code: receivedResponse ? 'access_or_unavailable' : 'resolution_timeout',
  };
}

async function resolveSubmittedInstagram(parsed, options = {}) {
  const pathname = new URL(parsed.url).pathname;
  const storyRef = extractStoryRef(pathname);
  if (storyRef) return resolveInstagramStories(storyRef, options);

  const highlightRef = extractHighlightRef(pathname);
  if (highlightRef) return resolveInstagramHighlights(highlightRef, options);

  const shortcode = pathname.match(/^\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/)?.[1];
  if (!shortcode) return { code: 'invalid_url' };
  return resolveInstagramPost(shortcode, options);
}

// Resolve and download one exact submitted post entirely inside the extension.
// Only this four-field result crosses back to the landing page. Submitted page
// URLs, resolved CDN URLs, cookies, DOM, and account data stay inside Chrome.
export async function orchestrateSubmittedDownload(rawUrl, options = {}) {
  const parsed = parseSubmittedPageUrl(rawUrl);
  if (parsed.error) return submittedDownloadResult(false, parsed.error);

  const platform = parsed.platform;
  const tabLoadTimeoutMs = Number.isFinite(options.tabLoadTimeoutMs)
    ? Math.max(0, options.tabLoadTimeoutMs)
    : SUBMITTED_TAB_LOAD_TIMEOUT_MS;
  const resolveAttempts = Number.isInteger(options.resolveAttempts)
    ? Math.min(10, Math.max(1, options.resolveAttempts))
    : SUBMITTED_RESOLVE_ATTEMPTS;
  const retryDelayMs = Number.isFinite(options.retryDelayMs)
    ? Math.max(0, options.retryDelayMs)
    : SUBMITTED_RETRY_DELAY_MS;
  const operationTimeoutMs = Number.isFinite(options.operationTimeoutMs)
    ? Math.max(0, options.operationTimeoutMs)
    : SUBMITTED_OPERATION_TIMEOUT_MS;
  const submittedFetch = typeof options.submittedFetch === 'function'
    ? options.submittedFetch
    : globalThis.fetch;

  let createdTabId = null;
  try {
    if (!await isPlatformEnabled(platform)) {
      return submittedDownloadResult(false, 'platform_disabled', platform);
    }

    let preference = options.preference;
    if ((platform === 'instagram' || platform === 'twitter') && preference === undefined) {
      const { downloadQuality } = await chrome.storage.sync.get({
        downloadQuality: 'largest',
      });
      preference = qualityPreferenceFromSetting(downloadQuality);
    }

    let resolved;
    if (platform === 'instagram') {
      resolved = await runSubmittedWithDeadline(
        (signal) => resolveSubmittedInstagram(parsed, {
          fetchImpl: submittedFetch,
          signal,
          preference,
        }),
        operationTimeoutMs,
        { abort: true },
      );
      if (resolved === SUBMITTED_OPERATION_TIMEOUT) {
        resolved = { code: 'resolution_timeout' };
      }
    } else {
      const blueskyRef = platform === 'bluesky'
        ? new URL(parsed.url).pathname.match(/^\/profile\/([^/]+)\/post\/[A-Za-z0-9]+\/?$/)
        : null;
      let blueskyDid = null;
      if (blueskyRef && BLUESKY_DID_PATTERN.test(blueskyRef[1])) {
        const profileFetch = typeof options.profileFetch === 'function'
          ? options.profileFetch
          : globalThis.fetch;
        const profile = await runSubmittedWithDeadline(
          (signal) => resolveBlueskyDidHandle(blueskyRef[1], profileFetch, signal),
          operationTimeoutMs,
          { abort: true },
        );
        if (profile === SUBMITTED_OPERATION_TIMEOUT) {
          return submittedDownloadResult(false, 'resolution_timeout', platform);
        }
        const handle = profile;
        if (!handle) {
          return submittedDownloadResult(false, 'access_or_unavailable', platform);
        }
        blueskyDid = { did: blueskyRef[1], handle };
      }
      const submittedIdentity = submittedPageIdentity(parsed, blueskyDid);

      const tab = await chrome.tabs.create({ url: parsed.url, active: false });
      if (!Number.isInteger(tab?.id)) {
        return submittedDownloadResult(false, 'unexpected', platform);
      }
      createdTabId = tab.id;
      const loaded = tab.status === 'complete'
        || await waitForSubmittedTab(createdTabId, tabLoadTimeoutMs);
      if (!loaded) {
        return submittedDownloadResult(false, 'resolution_timeout', platform);
      }

      let finalTab;
      try {
        finalTab = await chrome.tabs.get(createdTabId);
      } catch {
        return submittedDownloadResult(false, 'access_or_unavailable', platform);
      }
      const finalParsed = parseSubmittedPageUrl(finalTab?.url);
      if (finalParsed.error || finalParsed.platform !== platform) {
        return submittedDownloadResult(false, 'access_or_unavailable', platform);
      }
      const finalIdentity = submittedPageIdentity(finalParsed, blueskyDid);
      if (!submittedIdentitiesMatch(submittedIdentity, finalIdentity)) {
        return submittedDownloadResult(false, 'access_or_unavailable', platform);
      }
      resolved = await resolveSubmittedTab(
        createdTabId,
        finalParsed.url,
        resolveAttempts,
        retryDelayMs,
        operationTimeoutMs,
        blueskyDid?.handle,
      );
    }

    if (!resolved?.items) {
      return submittedDownloadResult(
        false,
        resolved?.code || (platform === 'instagram' ? 'unexpected' : 'access_or_unavailable'),
        platform,
      );
    }

    const items = resolved.items
      .filter((item) => item && typeof item === 'object')
      .slice(0, SUBMITTED_MAX_ITEMS);
    if (items.length === 0) {
      return submittedDownloadResult(false, 'no_media', platform);
    }

    const { showNotifications } = await chrome.storage.sync.get({ showNotifications: true });
    const batchId = await createDownloadBatch({
      platform,
      total: items.length,
      notify: showNotifications,
      successLabel: items.length === 1 ? '1 file' : `${items.length} files`,
    });
    let count = 0;
    let hadDownloadFailure = false;
    let hadHistoryFailure = false;
    let hadResolutionTimeout = false;
    for (const [position, item] of items.entries()) {
      let downloadItem = item;
      if (item.needsVideoLookup) {
        const resolved = await runSubmittedWithDeadline(
          (signal) => resolveItem(item, { fetchImpl: submittedFetch, signal, preference }),
          operationTimeoutMs,
          { abort: true },
        );
        if (resolved === SUBMITTED_OPERATION_TIMEOUT) {
          hadDownloadFailure = true;
          hadResolutionTimeout = true;
          await markDownloadStartFailed(batchId);
          continue;
        }
        if (!resolved.item) {
          hadDownloadFailure = true;
          await markDownloadStartFailed(batchId, resolved.error);
          continue;
        }
        downloadItem = resolved.item;
      }

      let saved = null;
      try {
        saved = await downloadMedia(downloadItem, platform, position + 1);
      } catch {
        // Keep trying the remaining bounded items. The response reports only
        // how many succeeded, never the failed item's URL or filename.
      }
      if (!saved) {
        hadDownloadFailure = true;
        await markDownloadStartFailed(batchId);
        continue;
      }
      try {
        const lifecycleOutcome = await trackTerminalDownload({
          batchId,
          downloadId: saved.downloadId,
          item: { ...item, filename: saved.filename },
          platform,
        });
        if (lifecycleOutcome === 'history_failed') hadHistoryFailure = true;
        if (lifecycleOutcome === 'failed') {
          hadDownloadFailure = true;
          continue;
        }
      } catch {
        // The browser download has already started. Count it as saved while the
        // response tells the page lifecycle tracking could not be persisted.
        hadHistoryFailure = true;
        await markDownloadStartFailed(batchId);
      }
      count++;
    }
    await finishDownloadBatchRegistration(batchId);

    if (hadDownloadFailure || count !== items.length) {
      if (count === 0 && hadResolutionTimeout) {
        return submittedDownloadResult(false, 'resolution_timeout', platform);
      }
      return submittedDownloadResult(false, 'download_failed', platform, count);
    }
    if (hadHistoryFailure) {
      return submittedDownloadResult(false, 'history_failed', platform, count);
    }
    return submittedDownloadResult(true, 'ok', platform, count);
  } catch {
    return submittedDownloadResult(false, 'unexpected', platform);
  } finally {
    if (createdTabId !== null) {
      try {
        await chrome.tabs.remove(createdTabId);
      } catch {
        console.warn('SocialSnag: could not close the temporary resolver tab.');
      }
    }
  }
}

const SUBMITTED_SENDER_ORIGIN = 'https://jamditis.github.io';

function isAllowedSubmittedSender(sender) {
  if (!sender || typeof sender.url !== 'string') return false;
  if (sender.origin && sender.origin !== SUBMITTED_SENDER_ORIGIN) return false;

  let url;
  try {
    url = new URL(sender.url, sender.origin || undefined);
  } catch {
    return false;
  }
  return url.origin === SUBMITTED_SENDER_ORIGIN
    && !url.username
    && !url.password
    && !url.port
    && url.pathname.startsWith('/socialsnag/');
}

function isSubmittedDownloadRequest(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  const keys = Object.keys(message);
  return keys.length === 2
    && keys.includes('action')
    && keys.includes('url')
    && message.action === 'downloadSubmittedUrl'
    && typeof message.url === 'string';
}

let submittedDownloadActive = false;

// Kept separate from runtime.onMessage: web pages have a different trust model
// from extension-owned content scripts and must pass both sender and URL gates.
chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  Promise.resolve().then(async () => {
    if (!isAllowedSubmittedSender(sender)) {
      return submittedDownloadResult(false, 'invalid_sender');
    }
    if (!isSubmittedDownloadRequest(message)) {
      return submittedDownloadResult(false, 'invalid_request');
    }
    if (message.url.length === 0 || message.url.length > MAX_SUBMITTED_URL_LENGTH) {
      return submittedDownloadResult(false, 'invalid_url');
    }

    const parsed = parseSubmittedPageUrl(message.url);
    if (parsed.error) return submittedDownloadResult(false, parsed.error);
    if (submittedDownloadActive) {
      return submittedDownloadResult(false, 'busy', parsed.platform);
    }

    submittedDownloadActive = true;
    try {
      return await orchestrateSubmittedDownload(parsed.url);
    } finally {
      submittedDownloadActive = false;
    }
  }).then(
    sendResponse,
    () => sendResponse(submittedDownloadResult(false, 'unexpected')),
  );
  return true;
});

// Show a browser notification
function showNotification(message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: 'SocialSnag',
    message: message,
  });
}

// Clean up captured media when a tab is closed
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const key = `captured_${tabId}`;
  await chrome.storage.session.remove(key);
});

// Respond to content script requests for captured media
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;

  if (message.action === 'getCapturedMedia' && sender.tab) {
    const key = `captured_${sender.tab.id}`;
    chrome.storage.session.get(key).then((result) => {
      sendResponse({ urls: result[key] || [] });
    });
    return true;
  }

  if (message.action === 'enableAdvancedMode') {
    registerWebRequestListener();
    return;
  }

  if (message.action === 'disableAdvancedMode') {
    unregisterWebRequestListener();
    return;
  }

  if (message.action === 'clearDownloadHistory') {
    clearDownloadHistory().then(
      () => sendResponse({ ok: true }),
      () => sendResponse({ ok: false }),
    );
    return true;
  }
});
