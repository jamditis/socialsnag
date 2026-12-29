// SocialSnag common utilities

// Allowlist of CDN domains we trust for downloads
export const ALLOWED_DOMAINS = [
  'cdninstagram.com',
  'pbs.twimg.com',
  'video.twimg.com',
  'fbcdn.net',
  'cdn.bsky.app',
  'video.bsky.app',
  // LinkedIn is an optional platform: the host permission gates whether its
  // resolver ever runs, but a URL it produces still has to pass this allowlist.
  'media.licdn.com',
];

// True if url's hostname is exactly `host` or a subdomain of it. False for an
// unparseable URL. Hostname-based so a CDN string in the path or query
// (e.g. https://evil.com/?u=media.licdn.com/x) cannot pass as a match.
export function hostMatches(url, host) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname === host || hostname.endsWith(`.${host}`);
  } catch (e) {
    return false;
  }
}

export function isAllowedDomain(url) {
  return ALLOWED_DOMAINS.some((d) => hostMatches(url, d));
}

// Compare-only form of a Meta CDN URL, without a /sWxH/ or /pWxH/ path segment.
// Never download the result: the signature in the query covers the whole URL, so
// the CDN answers any edited path or `stp` value with 403 "URL signature mismatch"
// (checked on Instagram and Facebook photos, December 28, 2026).
export function withoutPathSize(url) {
  return url.replace(/\/[sp]\d+x\d+\//, '/');
}

export function isHttps(url) {
  try {
    return new URL(url).protocol === 'https:';
  } catch (e) {
    return false;
  }
}

export function sanitizeFilename(name) {
  if (!name) return null;
  return name
    .replace(/\.\.[/\\]/g, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
}

/**
 * Add resolver metadata without changing the resolver's existing item fields.
 * Empty values stay absent so optional filename tokens render as empty instead
 * of receiving an unverified identifier.
 */
export function withItemMeta(item, identity = {}) {
  const { postId = null, username = null } = identity || {};
  const meta = {};
  if (postId !== null && postId !== undefined && postId !== '') {
    meta.postId = String(postId);
  }
  if (username !== null && username !== undefined && username !== '') {
    meta.username = String(username);
  }
  return Object.keys(meta).length > 0 ? { ...item, meta } : item;
}

// --- Filename and folder templates ---

// The token vocabulary, shared by the filename and folder templates. Both render
// through renderTemplate, so a folder like `shots/{date}` resolves the same tokens a
// filename does.
//
// Most tokens are optional at render time: a post with no id, a platform that does
// not expose a username. A template naming one has to survive it being absent rather
// than rendering "undefined" into a filename the user then has to clean up.
export const TEMPLATE_TOKENS = [
  'platform',
  'type',
  'postId',
  'username',
  'index',
  'date',
];

// The caller supplies these for every item, so a template containing one can never
// render empty. `index` counts because both download paths pass a position and
// resolveBaseFilename defaults it to 1 -- that guarantee lives in the signature, not
// in a convention a later caller could quietly drop. The rest depend on the post: an
// id the resolver could not find, a platform with no username in the DOM.
export const ALWAYS_PRESENT_TOKENS = ['platform', 'type', 'index', 'date'];

/**
 * Render a template against a field bag.
 *
 * A token whose field is missing renders as nothing and takes the separator run
 * directly after it, so a missing field costs its own segment and nothing more:
 * `{postId}_{index}` renders `1`, not `_1`, and `post_{username}_photo` renders
 * `post_photo`, not `post__photo`.
 *
 * Path separators are left in place. Whether they are legal is the caller's call,
 * and that belongs with the caller's validation rather than duplicated here. A
 * filename rejects them; a folder template keeps them to nest.
 *
 * @param {string} template
 * @param {Record<string, string|number|null|undefined>} fields
 * @returns {string} the rendered value, possibly empty
 */
export function renderTemplate(template, fields) {
  if (typeof template !== 'string') return '';

  // Split into literals and tokens rather than substituting in place. The reason is
  // the separator a missing token leaves behind: `{username}_{index}` on a post with
  // no username must render `1`, not `_1`. Knowing which literal followed which
  // token is what makes that decidable, and a blanket "squeeze repeated separators"
  // pass over the finished string cannot tell a gap from a `photo__{index}` the user
  // typed on purpose.
  const parts = [];
  let cursor = 0;
  for (const match of template.matchAll(/\{(\w+)\}/g)) {
    if (match.index > cursor) parts.push({ literal: template.slice(cursor, match.index) });
    const value = fields?.[match[1]];
    const present = value !== undefined && value !== null && value !== '';
    parts.push({ token: true, present, text: present ? String(value) : '' });
    cursor = match.index + match[0].length;
  }
  if (cursor < template.length) parts.push({ literal: template.slice(cursor) });

  const out = [];
  let dropSeparator = false;
  for (const part of parts) {
    if (part.token) {
      if (part.present) out.push(part.text);
      // A missing token consumes the separator that follows it, and only that one.
      dropSeparator = part.present ? false : true;
      continue;
    }
    // The separator run may BE the literal (`{postId}_{index}`) or merely start it
    // (`post_{username}_photo`), and both are the same gap. Matching only the first
    // shape leaves `post__photo` behind, which the per-segment trim at the end cannot
    // reach because the doubled separator is in the middle of the name.
    const literal = dropSeparator ? part.literal.replace(/^[_\-\s]+/, '') : part.literal;
    dropSeparator = false;
    out.push(literal);
  }

  // Trim per path segment, so a folder template keeps its slashes while a token
  // dropping off either end of a segment does not leave it starting or ending on
  // punctuation.
  return out
    .join('')
    .split('/')
    .map((segment) => segment.replace(/^[_\-\s]+|[_\-\s]+$/g, ''))
    .join('/');
}

/**
 * Check a user-supplied template before it is saved.
 *
 * Unknown tokens are rejected rather than passed through. A user who writes
 * `{postid}` for `{postId}` would otherwise get the literal text `{postid}` in
 * every filename from then on, with nothing to explain why, and the mistake is
 * invisible until they look at their downloads folder.
 *
 * @param {string} template
 * @param {{allowSlash?: boolean, allowedTokens?: string[]}} [options] folder templates
 *   may nest (allowSlash); filenames reject slashes. Both render the whole token set,
 *   so allowedTokens is left to its default of every token unless a caller narrows it.
 * @returns {{valid: true} | {valid: false, reason: string}}
 */
export function validateTemplate(template, options = {}) {
  // Both fields render the whole vocabulary through renderTemplate, so allowedTokens
  // defaults to the full set. It stays an option for a caller that wants a narrower
  // vocabulary, but the folder no longer passes one.
  const allowedTokens = options.allowedTokens || TEMPLATE_TOKENS;
  if (typeof template !== 'string' || template.trim() === '') {
    return { valid: false, reason: 'Template is empty.' };
  }

  // A stray brace changes how every character after it reads, so settle it before
  // naming tokens. Left alone, `photo_{postId` has no `{...}` for the scan below to
  // call unknown, survives as fixed text, and names every download with a literal
  // `{postId` in it -- one keystroke from `{postid}`, which this validator does catch.
  if (/[{}]/.test(template.replace(/\{[^}]*\}/g, ''))) {
    return {
      valid: false,
      reason: 'Unmatched { or }. A token is a name wrapped in both braces, like {postId}.',
    };
  }

  const unknown = [
    ...new Set(
      Array.from(template.matchAll(/\{([^}]*)\}/g))
        .map((m) => m[1])
        .filter((name) => !allowedTokens.includes(name)),
    ),
  ];
  if (unknown.length > 0) {
    const wrote = unknown.map((u) => `{${u}}`).join(', ');
    const available = allowedTokens.map((t) => `{${t}}`).join(', ');
    return {
      valid: false,
      reason: `Unknown token ${wrote}. Available: ${available}. Tokens are case-sensitive.`,
    };
  }

  if (!options.allowSlash && /[/\\]/.test(template)) {
    return {
      valid: false,
      reason:
        'A filename cannot contain / or \\. Use the folder setting above to sort '
        + 'downloads into subfolders.',
    };
  }

  // A template has to render something for every item, or an item supplying none of
  // its tokens produces a file named for nothing but its extension.
  //
  // Ask the renderer rather than re-deriving what counts as fixed text. It trims
  // separators, so the `_` in `{postId}_{index}` is not a name and a rule written
  // here would have to know that -- two statements of one thing, free to drift.
  // Rendering against an empty bag answers it exactly: whatever survives is what a
  // worst-case item would get.
  const survivesWithNoFields = renderTemplate(template, {}) !== '';
  const hasGuaranteedToken = ALWAYS_PRESENT_TOKENS.some((t) => template.includes(`{${t}}`));
  if (!survivesWithNoFields && !hasGuaranteedToken) {
    const guaranteed = ALWAYS_PRESENT_TOKENS.map((t) => `{${t}}`).join(', ');
    return {
      valid: false,
      reason:
        'This can render to nothing. Add some fixed text, or a token that is always '
        + `available (${guaranteed}) -- the others depend on the post.`,
    };
  }

  return { valid: true };
}

/**
 * Decide whether a user-supplied template field is acceptable to save.
 *
 * An empty field is acceptable: it selects the field's default. The filename
 * default keeps each platform's own name, the folder default is
 * `SocialSnag/{platform}`, and both download paths already honor an empty value.
 * validateTemplate rejects an empty string on purpose -- a template that must
 * render a name cannot be blank -- so the two opt-in options fields ask this
 * instead, then run the shared validator once there is something to check.
 *
 * @param {string} value the raw field value
 * @param {{allowSlash?: boolean}} [options] forwarded to validateTemplate
 * @returns {string|null} the reason to show inline, or null when the value is fine
 */
export function templateFieldError(value, options = {}) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const result = validateTemplate(value, options);
  return result.valid ? null : result.reason;
}

export function extractId(url, pattern) {
  const match = url.match(pattern);
  return match ? match[1] : null;
}

export function findPostContainer(element, selectors) {
  let el = element;
  const body = globalThis.document?.body;
  while (el && el !== body) {
    for (const selector of selectors) {
      if (el.matches(selector)) return el;
    }
    el = el.parentElement;
  }
  return null;
}

// An <img> is content rather than chrome when it is big enough to be worth saving.
// A post container holds more than the post's media: the author's avatar, a company
// logo, and reaction icons all come from the same CDN, so a sweep that keys only on
// the CDN host saves them alongside the photos.
//
// A zero or absent width means the element has not laid out yet, which is common for
// images below the fold, so that case is kept rather than guessed away.
export function isContentSized(img) {
  return img.width > 50 || img.naturalWidth > 50 || !img.width;
}

export function collectMediaInContainer(container) {
  const items = [];
  if (!container) return items;

  container.querySelectorAll('img').forEach((img) => {
    const src = img.src || img.dataset.src || '';
    if (src && !src.startsWith('data:')) {
      items.push({ url: src, type: 'image', element: img });
    }
  });

  container.querySelectorAll('video').forEach((video) => {
    const src = video.src || video.querySelector('source')?.src || '';
    if (src && !src.startsWith('blob:')) {
      items.push({ url: src, type: 'video', element: video });
    }
  });

  return items;
}

export function findNearestMedia(element) {
  if (!element) return null;

  // Check if the target itself is media
  if (element.tagName === 'IMG') return element;
  if (element.tagName === 'VIDEO') return element;

  // Check children (click on overlay div containing an img)
  const img = element.querySelector('img');
  if (img) return img;
  const video = element.querySelector('video');
  if (video) return video;

  // Walk up and check siblings/parent containers
  let el = element;
  const body = globalThis.document?.body;
  for (let i = 0; i < 5 && el && el !== body; i++) {
    el = el.parentElement;
    if (!el) break;
    const nearImg = el.querySelector('img');
    if (nearImg && nearImg.src && !nearImg.src.startsWith('data:')) return nearImg;
    const nearVideo = el.querySelector('video');
    if (nearVideo) return nearVideo;
  }

  return null;
}

export async function getCapturedMedia() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ action: 'getCapturedMedia' }, (response) => {
      resolve(response?.urls || []);
    });
  });
}

// --- Content script wiring (shared across platforms) ---

// Why a right-click found nothing, as a `reason` that classifyFailure can word.
function missReason(target) {
  // No contextmenu event reached this script, for example because it was injected
  // after the click, so it had no element to search from.
  if (!target) return 'no-target';
  if (document.querySelector('input[type="password"], a[href^="/login"], a[href^="/accounts/login"]')) {
    return 'login-required';
  }
  const media = findNearestMedia(target);
  if (media?.tagName === 'VIDEO' && media.src?.startsWith('blob:')) return 'video-stream';
  return 'no-media';
}

// Remember the right-clicked element and answer the background's messages.
// `resolve(message, target)` returns the items, or `{ items, ...extra }` when the
// platform has more to send back.
export function listenForResolve(platform, resolve) {
  let lastTarget = null;
  document.addEventListener('contextmenu', (e) => {
    lastTarget = e.target;
  }, true);

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // Lets the background skip a tab that already has a working copy of this script.
    if (message.action === 'ping') {
      sendResponse({ ready: true });
      return;
    }
    if (message.action !== 'resolve' && message.action !== 'resolvePage') return;
    const target = lastTarget;

    Promise.resolve()
      .then(() => resolve(message, target))
      .then((result) => {
        const { items, ...extra } = Array.isArray(result) ? { items: result } : result || {};
        const response = { urls: items || [], platform, ...extra };
        if (message.action === 'resolve' && response.urls.length === 0) {
          response.reason = missReason(target);
        }
        sendResponse(response);
      })
      .catch((err) => {
        console.error(`SocialSnag ${platform} error:`, err);
        sendResponse({ urls: [], platform, reason: 'unreadable' });
      });
    return true;
  });
}

// --- Failure classification (shared across platforms) ---
//
// One decision from one input: given a failed resolve or download, return both
// the user-facing message and whether the failure is worth retrying, so a caller
// can't surface a message while forgetting to decide retryability. See issue #20.

// Display labels match the platform picker in popup.js. A platform with no entry
// falls back to a neutral 'this site' rather than leaking its internal id.
const PLATFORM_LABELS = {
  instagram: 'Instagram',
  twitter: 'Twitter/X',
  facebook: 'Facebook',
  bluesky: 'Bluesky',
  linkedin: 'LinkedIn',
  tiktok: 'TikTok',
  youtube: 'YouTube',
};

const TRANSIENT_REMOTE_INTERRUPTS = new Set([
  'NETWORK_FAILED',
  'NETWORK_TIMEOUT',
  'NETWORK_DISCONNECTED',
  'NETWORK_SERVER_DOWN',
  'SERVER_FAILED',
  'SERVER_NO_RANGE',
  'SERVER_UNREACHABLE',
  'SERVER_CONTENT_LENGTH_MISMATCH',
]);

const TRANSIENT_LOCAL_INTERRUPTS = new Set([
  'FILE_TRANSIENT_ERROR',
  'FILE_TOO_SHORT',
  'FILE_HASH_MISMATCH',
]);

const BLOCKED_DOWNLOAD_INTERRUPTS = new Set([
  'FILE_VIRUS_INFECTED',
  'FILE_BLOCKED',
  'FILE_SECURITY_CHECK_FAILED',
]);

const DOWNLOAD_FOLDER_INTERRUPTS = new Set([
  'FILE_FAILED',
  'FILE_ACCESS_DENIED',
]);

const INVALID_REMOTE_INTERRUPTS = new Set([
  'NETWORK_INVALID_REQUEST',
  'SERVER_BAD_CONTENT',
  'SERVER_CERT_PROBLEM',
  'SERVER_CROSS_ORIGIN_REDIRECT',
]);

export function platformLabel(platform) {
  return PLATFORM_LABELS[platform] || 'this site';
}

function classifyDownloadInterruption(label, reason) {
  const terminal = (message) => ({ message, retry: 'terminal' });
  const transient = (message) => ({ message, retry: 'transient' });

  if (reason === 'SERVER_UNAUTHORIZED' || reason === 'SERVER_FORBIDDEN') {
    return terminal('This media link expired. Refresh the page and try again.');
  }
  if (TRANSIENT_REMOTE_INTERRUPTS.has(reason)) {
    return transient(`Network problem reaching ${label}. Try again.`);
  }
  if (TRANSIENT_LOCAL_INTERRUPTS.has(reason)) {
    return transient('Chrome could not save this download. Try again.');
  }
  if (reason === 'CRASH') {
    return transient('Chrome stopped this download. Try again.');
  }
  if (reason === 'FILE_NO_SPACE') {
    return terminal('Not enough space to save this download.');
  }
  if (reason === 'FILE_NAME_TOO_LONG') {
    return terminal('The file name is too long. Shorten the filename template in SocialSnag settings, then try again.');
  }
  if (reason === 'FILE_TOO_LARGE') {
    return terminal('This file is too large for Chrome to save.');
  }
  if (BLOCKED_DOWNLOAD_INTERRUPTS.has(reason)) {
    return terminal('Chrome blocked this download for safety.');
  }
  if (DOWNLOAD_FOLDER_INTERRUPTS.has(reason)) {
    return terminal('Chrome could not save this download. Check the download folder and try again.');
  }
  if (reason === 'FILE_SAME_AS_SOURCE') {
    return terminal('Chrome cannot save this download over its source file.');
  }
  if (reason === 'USER_CANCELED') {
    return terminal('Download canceled.');
  }
  if (reason === 'USER_SHUTDOWN') {
    return terminal('Chrome closed before this download finished. Try again.');
  }
  if (INVALID_REMOTE_INTERRUPTS.has(reason)) {
    return terminal(`${label} could not send this file. It may be deleted. Refresh the page and try again.`);
  }
  return terminal(`The ${label} download failed. Refresh the page and try again.`);
}

// Fetch, and try once more after a transport fault or a transient status. The
// second result stands, whatever it is. An aborted request is never repeated.
export async function fetchWithRetry(fetchImpl, url, options = {}) {
  try {
    const resp = await fetchImpl(url, options);
    const { retry } = classifyFailure({ outcome: { kind: 'http', status: resp.status } });
    if (retry !== 'transient') return resp;
  } catch (error) {
    if (options.signal?.aborted) throw error;
  }
  return fetchImpl(url, options);
}

// Classify a failed download step into a user-facing message plus a retry verdict.
//
// `outcome` is a discriminated union so a DOM-based platform with no HTTP status
// can't pass a bogus number and inherit an HTTP message it never earned:
//   { kind: 'http', status }    an HTTP status read from a response
//   { kind: 'reason', reason }  a non-HTTP failure: 'login-required' | 'no-target'
//                               | 'video-stream' | 'unreadable' | 'not-shared'
//                               | 'network' | 'no-media'
//   { kind: 'download', reason } a Chrome downloads.InterruptReason
// `phase` splits a resolver failure (page -> media URL) from a download failure
// (media URL -> file): a 401/403 means "log in" at the resolver but "the signed
// link expired, refresh" once we already hold a URL and the fetch is rejected.
//
// Returns { message, retry } where retry is 'transient' (server/transport fault,
// safe to retry once at once) or 'terminal' (the user's problem, or unrecoverable:
// surface now).
//
// For HTTP outcomes, only a 5xx is transient. A 429 is terminal because an
// immediate second request adds to the traffic that caused it. Instagram's resolvers
// reuse status 0 as an "HTTP 200 but parsed to no items" sentinel (an aged-out
// story or empty post — see background.js), which is NOT a transport failure:
// it must fall through to the terminal generic message, never a "network, try
// again" prompt for a request that will keep coming back empty.
export function classifyFailure({ platform, phase = 'resolve', outcome } = {}) {
  const label = platformLabel(platform);
  const terminal = (message) => ({ message, retry: 'terminal' });
  const transient = (message) => ({ message, retry: 'transient' });

  if (outcome && outcome.kind === 'reason') {
    if (outcome.reason === 'login-required') {
      return terminal(`Log in to ${label} to download this.`);
    }
    if (outcome.reason === 'no-target') {
      return terminal('SocialSnag could not see what you right-clicked. Right-click the post again.');
    }
    if (outcome.reason === 'video-stream') {
      return terminal(platform === 'bluesky'
        ? 'SocialSnag can only save photos from Bluesky.'
        : 'SocialSnag could not get this video. Open the post on its own page and try again.');
    }
    if (outcome.reason === 'unreadable') {
      return terminal('SocialSnag could not read this page. Refresh it and try again.');
    }
    if (outcome.reason === 'not-shared') {
      return terminal(`${label} did not share this video. The post may be private or deleted.`);
    }
    if (outcome.reason === 'network') {
      return transient(`Network problem reaching ${label}. Try again.`);
    }
    // 'no-media' and any unrecognized reason: nothing on the element to grab.
    return terminal('No photo or video found here. Right-click directly on one and try again.');
  }

  if (outcome && outcome.kind === 'download') {
    return classifyDownloadInterruption(label, outcome.reason);
  }

  const status = outcome && outcome.kind === 'http' ? outcome.status : undefined;

  // A 5xx is the server's fault, not the user's, so it earns one retry.
  if (typeof status === 'number' && status >= 500 && status <= 599) {
    return transient(`Network problem reaching ${label}. Try again.`);
  }
  if (status === 429) {
    return terminal(`${label} is getting too many requests. Wait a minute, then try again.`);
  }
  if (status === 401 || status === 403) {
    return phase === 'download'
      ? terminal('This media link expired. Refresh the page and try again.')
      : terminal(`Log in to ${label} to download this.`);
  }
  if (status === 404) {
    return terminal(`This ${label} post is gone. It may have expired or been deleted.`);
  }
  // Some other status, or none: we got a response but can't use it.
  return terminal(`${label} did not send a photo or video. Refresh the page and try again.`);
}
