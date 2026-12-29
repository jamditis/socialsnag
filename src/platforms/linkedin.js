// SocialSnag — LinkedIn content script

import {
  findNearestMedia,
  findPostContainer,
  hostMatches,
  isContentSized,
  isAllowedDomain,
  isHttps,
  withItemMeta,
} from './common.js';

// --- Pure functions (exported for testing) ---

// The inspected live photo card exposes a signed `feedshare-image-high-res` URL.
// Keep its path and query intact: changing either can invalidate the CDN signature.
export function validateImageUrl(url) {
  if (!isHttps(url) || !hostMatches(url, 'media.licdn.com')) return null;
  return url;
}

export function extractPostId(href) {
  if (!href) return null;

  // Post permalinks carry the id as ...-activity-<n>-... ; feed update URNs
  // carry it as urn:li:activity:<n>. Try the permalink form first.
  const match = href.match(/activity-(\d+)/);
  if (match) return match[1];

  const urnMatch = href.match(/urn:li:activity:(\d+)/);
  if (urnMatch) return urnMatch[1];

  return null;
}

// A feed card serves the author's avatar and the company mark from the same CDN as
// the post's photos, and LinkedIn names both renditions in the path. Matching the
// name is what works here. Size does not: the avatar is served at 100x100 intrinsic
// and rendered at 48, so it clears any threshold low enough to keep a real photo.
//
// A rendition this does not recognize is kept, which costs an extra file in the zip.
// Erring the other way would drop a photo the user asked for.
const CHROME_RENDITIONS = /\/(profile-displayphoto|company-logo)/;

export function isPostImage(url) {
  return !CHROME_RENDITIONS.test(url);
}

/**
 * Turn a post's <img> elements into download items, in document order.
 *
 * Three things get filtered out: the chrome renditions above, anything too small to
 * be worth saving (a reaction icon is served at the size it renders), and repeats.
 *
 * The repeat check is exact-URL only. If LinkedIn serves one photo at two sizes in a
 * card, this will emit both rather than risk treating distinct signed paths as equal.
 *
 * @param {Array<{src: string, width?: number, naturalWidth?: number}>} images
 * @param {string|null} postId names the files when the page URL carries one
 * @param {string|null} metadataPostId verified owner for opt-in filename templates
 * @returns {{items: Array<object>, index: number}} items and the next free index
 */
export function buildImageItems(images, postId = null, metadataPostId = postId) {
  const items = [];
  const seen = new Set();
  let index = 1;

  for (const img of images) {
    const url = validateImageUrl(img.src);
    if (!url) continue;
    if (!isPostImage(url)) continue;
    if (!isContentSized(img)) continue;
    if (seen.has(url)) continue;
    seen.add(url);

    items.push(withItemMeta(
      { url, type: 'image', filename: postId ? `post_${postId}_${index}` : null },
      { postId: metadataPostId },
    ));
    index++;
  }

  return { items, index };
}

// --- Browser wiring (not exported) ---

export function resolveSingle(srcUrl, target) {
  const postId = linkedinPostIdForTarget(target);
  const url = validateImageUrl(srcUrl);
  if (url) {
    const id = extractPostId(window.location.href);
    return [withItemMeta(
      { url, type: 'image', filename: id ? `post_${id}` : null },
      isPostImage(url) ? { postId: postId || id } : null,
    )];
  }

  // If the click landed on an overlay, find the nearest media element.
  const nearest = findNearestMedia(target);
  if (nearest?.tagName === 'IMG') {
    const validated = validateImageUrl(nearest.src);
    if (validated) {
      const id = extractPostId(window.location.href);
      return [withItemMeta(
        { url: validated, type: 'image', filename: id ? `post_${id}` : null },
        isPostImage(validated) ? { postId: postId || id } : null,
      )];
    }
  }

  const video = nearest?.tagName === 'VIDEO' ? nearest
    : target?.closest('video') || (target?.tagName === 'VIDEO' ? target : null);
  if (video) {
    const src = video.src || video.querySelector('source')?.src;
    if (isHttps(src) && isAllowedDomain(src)) {
      const id = extractPostId(window.location.href);
      return [withItemMeta(
        { url: src, type: 'video', filename: null },
        { postId: postId || id },
      )];
    }
  }

  return [];
}

export function resolveAll(target) {
  const post = findPostContainer(target, [
    '.feed-shared-update-v2',
    '[data-urn]',
    '.social-details-social-activity',
  ]);
  if (!post) return resolveSingle(target?.src || '', target);

  const id = extractPostId(window.location.href);
  const metadataPostId = linkedinPostIdFromContainer(post) || id;
  // querySelectorAll returns document order, which is the post's own image order.
  const { items, index: nextIndex } = buildImageItems(
    Array.from(post.querySelectorAll('img[src*="media.licdn.com"]')),
    id,
    metadataPostId,
  );
  // The video sweep below continues the image numbering.
  let index = nextIndex;
  const seen = new Set(items.map((item) => item.url));

  post.querySelectorAll('video').forEach((video) => {
    const src = video.src || video.querySelector('source')?.src;
    if (isHttps(src) && isAllowedDomain(src) && !seen.has(src)) {
      seen.add(src);
      items.push(withItemMeta(
        { url: src, type: 'video', filename: id ? `post_${id}_${index}` : null },
        { postId: metadataPostId },
      ));
      index++;
    }
  });

  return items.length > 0 ? items : resolveSingle(target?.src || '', target);
}

function linkedinPostIdFromContainer(container) {
  const candidates = [
    container?.dataset?.urn,
    container?.getAttribute?.('data-urn'),
    ...Array.from(container?.querySelectorAll?.('a[href]') || [], (link) => link.href),
  ];
  for (const candidate of candidates) {
    const postId = extractPostId(candidate);
    if (postId) return postId;
  }
  return null;
}

function linkedinPostIdForTarget(target) {
  const container = findPostContainer(target, [
    '.feed-shared-update-v2',
    '[data-urn]',
    '.social-details-social-activity',
  ]);
  return linkedinPostIdFromContainer(container);
}

function initContentScript() {
  let _lastTarget = null;

  // Track the right-click target so a resolve message can act on it.
  document.addEventListener('contextmenu', (e) => {
    _lastTarget = e.target;
  }, true);

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // Lets the background skip a tab that already has a working copy of this script.
    if (message.action === 'ping') {
      sendResponse({ ready: true });
      return;
    }
    if (message.action === 'resolve') {
      const target = _lastTarget;
      Promise.resolve()
        .then(() => (message.type === 'single'
          ? resolveSingle(message.srcUrl, target)
          : resolveAll(target)))
        .then((urls) => {
          const response = { urls: urls || [], platform: 'linkedin' };
          // No contextmenu event reached this script (for example, it was
          // injected after the click), so it had no element to walk up from. An empty answer here
          // would read as "this post has no media". Say what actually happened
          // so the caller can ask for a second right-click. A single image can
          // still resolve from srcUrl alone, so only an empty result is flagged.
          if (!target && response.urls.length === 0) response.reason = 'no-target';
          sendResponse(response);
        })
        .catch((err) => {
          console.error('SocialSnag linkedin error:', err);
          sendResponse({ urls: [], platform: 'linkedin' });
        });
      return true;
    }
  });
}

if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime?.id) {
  initContentScript();
}
