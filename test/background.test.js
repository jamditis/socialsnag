import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  detectPlatform,
  menuUrlPatterns,
  contentScriptRegistrations,
  isPlatformEnabled,
  guessExtension,
  validateDownloadUrl,
  sanitizeDownloadPath,
  resolveBaseFilename,
  buildTemplateFields,
  formatLocalDate,
  resolveInstagramPost,
  resolveInstagramStories,
  resolveInstagramHighlights,
  downloadItemsAsZip,
  trackBlobForDownload,
  createDownloadBatch,
  trackTerminalDownload,
  markDownloadStartFailed,
  finishDownloadBatchRegistration,
  reconcilePendingDownloads,
  clearDownloadHistory,
  resolveItem,
  resolveViaApi,
  selectTwitterVideoVariant,
  parseSubmittedPageUrl,
  orchestrateSubmittedDownload,
} from '../src/background.js';
import { mapIgStatusToMessage } from '../src/platforms/instagram-api.js';

describe('detectPlatform', () => {
  it('detects instagram', () => {
    expect(detectPlatform('https://www.instagram.com/p/ABC123/')).toBe('instagram');
  });

  it('detects twitter', () => {
    expect(detectPlatform('https://twitter.com/user/status/123')).toBe('twitter');
  });

  it('detects x.com as twitter', () => {
    expect(detectPlatform('https://x.com/user/status/123')).toBe('twitter');
  });

  it('detects facebook', () => {
    expect(detectPlatform('https://www.facebook.com/photo/123')).toBe('facebook');
  });

  it('returns null for unsupported sites', () => {
    expect(detectPlatform('https://www.reddit.com/r/pics')).toBeNull();
  });

  it('returns null for null input', () => {
    expect(detectPlatform(null)).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(detectPlatform('')).toBeNull();
  });

  it('detects linkedin', () => {
    expect(detectPlatform('https://www.linkedin.com/feed/update/urn:li:activity:123/')).toBe('linkedin');
  });
});

describe('menuUrlPatterns', () => {
  const LINKEDIN_ORIGINS = ['*://*.linkedin.com/*', '*://*.media.licdn.com/*'];

  it('lists the five core platform patterns with no optional grants', () => {
    const patterns = menuUrlPatterns([]);
    expect(patterns).toEqual([
      '*://*.instagram.com/*',
      '*://*.twitter.com/*',
      '*://*.x.com/*',
      '*://*.facebook.com/*',
      '*://*.bsky.app/*',
    ]);
  });

  it('omits linkedin until its origins are granted', () => {
    expect(menuUrlPatterns([])).not.toContain('*://*.linkedin.com/*');
  });

  it('adds linkedin once its origins are granted', () => {
    expect(menuUrlPatterns(LINKEDIN_ORIGINS)).toContain('*://*.linkedin.com/*');
  });

  it('keeps linkedin out when only the site origin is granted', () => {
    // A partial grant cannot download: validateImageUrl() returns only media.licdn.com
    // URLs, so without the CDN origin the menu would resolve and then fail.
    expect(menuUrlPatterns(['*://*.linkedin.com/*'])).not.toContain('*://*.linkedin.com/*');
  });

  it('never advertises the CDN origin as a page the menu appears on', () => {
    expect(menuUrlPatterns(LINKEDIN_ORIGINS)).not.toContain('*://*.media.licdn.com/*');
  });

  it('drops linkedin again when the grant is revoked', () => {
    expect(menuUrlPatterns(LINKEDIN_ORIGINS)).toContain('*://*.linkedin.com/*');
    expect(menuUrlPatterns([])).not.toContain('*://*.linkedin.com/*');
  });

  it('tolerates a missing origins list', () => {
    expect(menuUrlPatterns(undefined)).toHaveLength(5);
  });
});

describe('isPlatformEnabled', () => {
  let origContains;
  let origGet;

  beforeEach(() => {
    origContains = globalThis.chrome.permissions.contains;
    origGet = globalThis.chrome.storage.sync.get;
  });

  afterEach(() => {
    globalThis.chrome.permissions.contains = origContains;
    globalThis.chrome.storage.sync.get = origGet;
  });

  it('treats a core platform as on when nothing is stored', async () => {
    globalThis.chrome.storage.sync.get = async (defaults) => ({ ...defaults });
    expect(await isPlatformEnabled('instagram')).toBe(true);
  });

  it('honours a core platform turned off in settings', async () => {
    globalThis.chrome.storage.sync.get = async () => ({ platform_instagram: false });
    expect(await isPlatformEnabled('instagram')).toBe(false);
  });

  it('reads an optional platform from the grant, not from storage', async () => {
    // The regression this pins: options.js used to mirror the grant into
    // `platform_linkedin`. A user who granted from chrome://extensions left the
    // stale `false` behind, so the menu appeared and every click silently did
    // nothing.
    globalThis.chrome.storage.sync.get = async () => ({ platform_linkedin: false });
    globalThis.chrome.permissions.contains = async () => true;
    expect(await isPlatformEnabled('linkedin')).toBe(true);
  });

  it('treats an optional platform as off without the grant', async () => {
    globalThis.chrome.storage.sync.get = async () => ({ platform_linkedin: true });
    globalThis.chrome.permissions.contains = async () => false;
    expect(await isPlatformEnabled('linkedin')).toBe(false);
  });

  it('asks for every origin the optional platform needs', async () => {
    let asked = null;
    globalThis.chrome.permissions.contains = async (query) => { asked = query; return true; };
    await isPlatformEnabled('linkedin');
    expect(asked).toEqual({ origins: ['*://*.linkedin.com/*', '*://*.media.licdn.com/*'] });
  });
});

describe('guessExtension', () => {
  it('returns .mp4 for video type', () => {
    expect(guessExtension('https://example.com/file', 'video')).toBe('.mp4');
  });

  it('uses format search param when present', () => {
    expect(guessExtension('https://example.com/file?format=webp', 'image')).toBe('.webp');
  });

  it('extracts extension from path (.jpg)', () => {
    expect(guessExtension('https://pbs.twimg.com/media/photo.jpg', 'image')).toBe('.jpg');
  });

  it('extracts extension from path (.png with query string)', () => {
    expect(guessExtension('https://example.com/image.png?w=800', 'image')).toBe('.png');
  });

  it('falls back to .jpg when no extension or format found', () => {
    expect(guessExtension('https://example.com/image', 'image')).toBe('.jpg');
  });

  it('falls back to .jpg for malformed URL', () => {
    expect(guessExtension('not a url', 'image')).toBe('.jpg');
  });
});

describe('validateDownloadUrl', () => {
  it('accepts valid HTTPS CDN URL', () => {
    const result = validateDownloadUrl('https://scontent.cdninstagram.com/image.jpg');
    expect(result.valid).toBe(true);
  });

  it('rejects HTTP URL', () => {
    const result = validateDownloadUrl('http://scontent.cdninstagram.com/image.jpg');
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('non-HTTPS URL');
  });

  it('rejects untrusted domain', () => {
    const result = validateDownloadUrl('https://evil.com/image.jpg');
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('untrusted domain');
  });

  it('rejects dot-boundary bypass (evilcdninstagram.com)', () => {
    const result = validateDownloadUrl('https://evilcdninstagram.com/image.jpg');
    expect(result.valid).toBe(false);
  });

  it('rejects malformed URL', () => {
    const result = validateDownloadUrl('not a url');
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('invalid URL');
  });

  it('rejects empty/null URL', () => {
    const result = validateDownloadUrl('');
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('empty URL');
  });

  it('accepts pbs.twimg.com', () => {
    const result = validateDownloadUrl('https://pbs.twimg.com/media/photo.jpg');
    expect(result.valid).toBe(true);
  });

  it('accepts fbcdn.net subdomain', () => {
    const result = validateDownloadUrl('https://scontent-lax3-1.xx.fbcdn.net/image.jpg');
    expect(result.valid).toBe(true);
  });
});

describe('parseSubmittedPageUrl', () => {
  it.each([
    ['https://www.instagram.com/p/ABC_123/?igsh=share#comments', 'instagram', 'https://www.instagram.com/p/ABC_123/?igsh=share'],
    ['https://instagram.com/reel/C9-ab_1/', 'instagram', 'https://instagram.com/reel/C9-ab_1/'],
    ['https://www.instagram.com/tv/IGTV123/', 'instagram', 'https://www.instagram.com/tv/IGTV123/'],
    ['https://www.instagram.com/stories/natgeo/1234567890/', 'instagram', 'https://www.instagram.com/stories/natgeo/1234567890/'],
    ['https://www.instagram.com/stories/highlights/17913491234567890/', 'instagram', 'https://www.instagram.com/stories/highlights/17913491234567890/'],
    ['https://www.instagram.com/stories/highlights/179134/33445566/', 'instagram', 'https://www.instagram.com/stories/highlights/179134/33445566/'],
    ['https://twitter.com/jack/status/20', 'twitter', 'https://twitter.com/jack/status/20'],
    ['https://x.com/example_user/status/1234567890123456789?s=20', 'twitter', 'https://x.com/example_user/status/1234567890123456789?s=20'],
    ['https://X.COM/example_user/status/123#section', 'twitter', 'https://X.COM/example_user/status/123'],
    ['https://x.com/i/web/status/1234567890123456789?s=20', 'twitter', 'https://x.com/i/web/status/1234567890123456789?s=20'],
    ['https://twitter.com/i/web/status/20', 'twitter', 'https://twitter.com/i/web/status/20'],
    ['https://www.facebook.com/example/posts/1234567890/', 'facebook', 'https://www.facebook.com/example/posts/1234567890/'],
    ['https://www.facebook.com/example/posts/pfbid02AbCdEf/', 'facebook', 'https://www.facebook.com/example/posts/pfbid02AbCdEf/'],
    ['https://www.facebook.com/groups/example/posts/1234567890/', 'facebook', 'https://www.facebook.com/groups/example/posts/1234567890/'],
    ['https://www.facebook.com/groups/123/permalink/4567890123/', 'facebook', 'https://www.facebook.com/groups/123/permalink/4567890123/'],
    ['https://www.facebook.com/permalink.php?story_fbid=1234567890&id=42', 'facebook', 'https://www.facebook.com/permalink.php?story_fbid=1234567890&id=42'],
    ['https://www.facebook.com/story.php?story_fbid=pfbid02AbCdEf&id=42', 'facebook', 'https://www.facebook.com/story.php?story_fbid=pfbid02AbCdEf&id=42'],
    ['https://www.facebook.com/photo.php?fbid=1234567890&id=42', 'facebook', 'https://www.facebook.com/photo.php?fbid=1234567890&id=42'],
    ['https://www.facebook.com/photo/?fbid=1234567890', 'facebook', 'https://www.facebook.com/photo/?fbid=1234567890'],
    ['https://www.facebook.com/example/photos/a.123/4567890123/', 'facebook', 'https://www.facebook.com/example/photos/a.123/4567890123/'],
    ['https://www.facebook.com/example/videos/1234567890/', 'facebook', 'https://www.facebook.com/example/videos/1234567890/'],
    ['https://www.facebook.com/reel/1234567890/', 'facebook', 'https://www.facebook.com/reel/1234567890/'],
    ['https://www.facebook.com/watch/?v=1234567890', 'facebook', 'https://www.facebook.com/watch/?v=1234567890'],
    ['https://www.facebook.com/share/p/AbC_def-123/', 'facebook', 'https://www.facebook.com/share/p/AbC_def-123/'],
    ['https://www.facebook.com/share/r/AbC_def-123/', 'facebook', 'https://www.facebook.com/share/r/AbC_def-123/'],
    ['https://www.facebook.com/share/v/AbC_def-123/', 'facebook', 'https://www.facebook.com/share/v/AbC_def-123/'],
    ['https://bsky.app/profile/alice.bsky.social/post/3labc123xyz', 'bluesky', 'https://bsky.app/profile/alice.bsky.social/post/3labc123xyz'],
    ['https://bsky.app/profile/did:plc:abc123/post/3lxyz789', 'bluesky', 'https://bsky.app/profile/did:plc:abc123/post/3lxyz789'],
  ])('accepts an exact post URL: %s', (raw, platform, normalized) => {
    expect(parseSubmittedPageUrl(raw)).toEqual({ url: normalized, platform });
  });

  it.each([
    ['', 'invalid_url'],
    [null, 'invalid_url'],
    ['not a url', 'invalid_url'],
    ['http://x.com/user/status/123', 'invalid_url'],
    ['ftp://www.instagram.com/p/ABC/', 'invalid_url'],
    ['https://user:secret@x.com/user/status/123', 'invalid_url'],
    ['https://x.com:8443/user/status/123', 'invalid_url'],
    [`https://x.com/user/status/${'1'.repeat(2100)}`, 'invalid_url'],
    ['https://www.instagram.com/stories/highlights/notanid/', 'invalid_url'],
    // Non-canonical casing must be rejected here, not admitted and then mis-routed
    // as a story for a user named "HIGHLIGHTS" by the case-sensitive parsers (#29).
    ['https://www.instagram.com/stories/HIGHLIGHTS/123/', 'invalid_url'],
    ['https://www.instagram.com/accounts/login/', 'invalid_url'],
    ['https://www.instagram.com/example/', 'invalid_url'],
    ['https://x.com/settings/account', 'invalid_url'],
    ['https://x.com/user/status/not-a-number', 'invalid_url'],
    ['https://x.com/user/status/123/photo/1', 'invalid_url'],
    ['https://x.com/i/web/status/not-a-number', 'invalid_url'],
    ['https://x.com/i/web/status/123/photo/1', 'invalid_url'],
    ['https://x.com/i/web/status/', 'invalid_url'],
    ['https://www.facebook.com/login/', 'invalid_url'],
    ['https://www.facebook.com/settings/', 'invalid_url'],
    ['https://www.facebook.com/settings/posts/123', 'invalid_url'],
    ['https://www.facebook.com/login/posts/123', 'invalid_url'],
    ['https://www.facebook.com/!!!/posts/123/', 'invalid_url'],
    ['https://www.facebook.com/example/photos/not-a-facebook-photo-route/123/', 'invalid_url'],
    ['https://www.facebook.com/example/', 'invalid_url'],
    ['https://www.facebook.com/watch/', 'invalid_url'],
    ['https://bsky.app/profile/alice.bsky.social', 'invalid_url'],
    ['https://bsky.app/settings', 'invalid_url'],
    ['https://bsky.app/profile/::::/post/abc', 'invalid_url'],
    ['https://staging.bsky.app/profile/alice.bsky.social/post/3labc123xyz', 'unsupported_url'],
    [' https://x.com/user/status/123', 'invalid_url'],
    ['https://x.com/user/status/123 ', 'invalid_url'],
    ['https://evilinstagram.com/p/ABC/', 'unsupported_url'],
    ['https://instagram.com.evil.example/p/ABC/', 'unsupported_url'],
    ['https://notx.com/user/status/123', 'unsupported_url'],
    ['https://x.com.evil.example/user/status/123', 'unsupported_url'],
    ['https://evilfacebook.com/example/posts/123', 'unsupported_url'],
    ['https://bsky.app.evil.example/profile/a/post/3abc', 'unsupported_url'],
    ['https://example.com/x.com/user/status/123', 'unsupported_url'],
  ])('rejects unsafe or non-post input: %s', (raw, code) => {
    expect(parseSubmittedPageUrl(raw)).toEqual({ error: code });
  });
});

describe('sanitizeDownloadPath', () => {
  it('assembles correct path with platform folder', () => {
    const path = sanitizeDownloadPath('photo_123', 'instagram', '.jpg');
    expect(path).toBe('SocialSnag/instagram/photo_123.jpg');
  });

  it('strips path traversal from filename', () => {
    const path = sanitizeDownloadPath('../../../etc/passwd', 'twitter', '.jpg');
    // ../ is stripped, then / becomes _
    expect(path).toBe('SocialSnag/twitter/etc_passwd.jpg');
    expect(path).not.toContain('..');
  });

  it('uses timestamp-like filename when null is not given', () => {
    // The caller passes Date.now() as fallback, but sanitizeDownloadPath
    // itself just sanitizes whatever is passed
    const path = sanitizeDownloadPath('1679012345678', 'facebook', '.png');
    expect(path).toBe('SocialSnag/facebook/1679012345678.png');
  });

  it('replaces special characters in filename', () => {
    const path = sanitizeDownloadPath('file<>name', 'instagram', '.jpg');
    expect(path).toBe('SocialSnag/instagram/file__name.jpg');
  });

  it('renders the full token set in the folder (issue #76)', () => {
    const fields = { platform: 'instagram', username: 'janedoe', date: '2026-08-19' };
    const path = sanitizeDownloadPath('pic', 'instagram', '.jpg', '{platform}/{username}/{date}', fields);
    expect(path).toBe('instagram/janedoe/2026-08-19/pic.jpg');
  });

  // A dropped middle token used to leave an empty path segment (`posts//media`).
  it('collapses the empty segment a missing folder token leaves', () => {
    const path = sanitizeDownloadPath('pic', 'twitter', '.jpg', 'posts/{username}/media', { platform: 'twitter' });
    expect(path).toBe('posts/media/pic.jpg');
  });

  // The headline of #76: DOM-scraped values ({username}, {postId}) now flow into a
  // slash-preserving path. Render-then-sanitize keeps the traversal defense on them.
  it('strips traversal that arrives through a folder token value', () => {
    const path = sanitizeDownloadPath('pic', 'twitter', '.jpg', 'shots/{username}', { username: '../../etc' });
    expect(path).not.toContain('..');
    expect(path).toBe('shots/etc/pic.jpg');
  });

  it('lets a folder token value nest, since a slash is a legal folder separator', () => {
    const path = sanitizeDownloadPath('pic', 'twitter', '.jpg', 'shots/{username}', { username: 'a/b' });
    expect(path).toBe('shots/a/b/pic.jpg');
  });

  // A single strip pass can leave a `../` behind when one removal regenerates another
  // (`....//` -> `../`). The segment filter drops any dot-only segment outright, so no
  // regeneration-style value leaves a traversal.
  it('never leaves a traversal segment, even from a regeneration-style token value', () => {
    const path = sanitizeDownloadPath('pic', 'twitter', '.jpg', 'shots/{username}', { username: 'x/....//../y' });
    expect(path).not.toMatch(/(^|\/)\.+ *(\/|$)/);
    expect(path).toBe('shots/x/y/pic.jpg');
  });

  // Windows strips trailing dots and spaces from each path component, so `.. ` and
  // `...` normalize back to `..` at open time. The filter judges each segment by that
  // Windows form, so those traverse-on-Windows values are dropped too.
  it('drops segments that Windows would normalize to a traversal', () => {
    for (const u of ['.. ', '.. .', '...', '   ']) {
      const path = sanitizeDownloadPath('pic', 'twitter', '.jpg', 'shots/{username}/end', { username: u });
      expect(path).toBe('shots/end/pic.jpg');
    }
  });

  it('lets the platform argument win over a fields.platform that carries traversal', () => {
    const path = sanitizeDownloadPath('pic', 'twitter', '.jpg', '{platform}', { platform: 'evil/../x' });
    expect(path).toBe('twitter/pic.jpg');
  });

  it('falls back to the platform folder when the template renders empty', () => {
    // {username} alone with no username renders nothing; validateTemplate rejects such
    // a folder on input, so this only guards a stale stored value.
    const path = sanitizeDownloadPath('pic', 'bluesky', '.jpg', '{username}', {});
    expect(path).toBe('bluesky/pic.jpg');
  });
});

describe('buildTemplateFields', () => {
  it('builds the shared token bag from item meta', () => {
    const item = { type: 'video', meta: { postId: 'abc', username: 'janedoe' } };
    const fields = buildTemplateFields(item, 'instagram', 3);
    expect(fields).toMatchObject({
      platform: 'instagram', type: 'video', postId: 'abc', username: 'janedoe', index: 3,
    });
    expect(fields.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('defaults type to file, index to 1, and leaves absent meta undefined', () => {
    const fields = buildTemplateFields({}, 'twitter');
    expect(fields.type).toBe('file');
    expect(fields.index).toBe(1);
    expect(fields.postId).toBeUndefined();
    expect(fields.username).toBeUndefined();
  });

  it('honors an injected date so one download shares it across every path part', () => {
    const fields = buildTemplateFields({ type: 'image' }, 'twitter', 1, '2020-01-01');
    expect(fields.date).toBe('2020-01-01');
  });
});

// Fetch-shaped Instagram post nodes (media_type mirrors the private web API).
const igImgSlide = (u) => ({ media_type: 1, image_versions2: { candidates: [{ url: u, width: 1080, height: 1080 }] } });
const igVidSlide = (u) => ({ media_type: 2, video_versions: [{ url: u, width: 1080 }] });

describe('resolveInstagramPost', () => {
  afterEach(() => resetFetch());

  it('enumerates every item in a carousel post', async () => {
    installFetch((url) => {
      if (!url.includes('i.instagram.com')) return null;
      return {
        status: 200,
        json: { items: [{ carousel_media: [
          igImgSlide('https://cdn.cdninstagram.com/1.jpg'),
          igVidSlide('https://cdn.cdninstagram.com/2.mp4'),
          igImgSlide('https://cdn.cdninstagram.com/3.jpg'),
        ] }] },
      };
    });

    const { items } = await resolveInstagramPost('ABC');
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.url)).toEqual([
      'https://cdn.cdninstagram.com/1.jpg',
      'https://cdn.cdninstagram.com/2.mp4',
      'https://cdn.cdninstagram.com/3.jpg',
    ]);
    expect(items.map((i) => i.type)).toEqual(['image', 'video', 'image']);
    expect(items.map((i) => i.filename)).toEqual(['post_ABC_1', 'post_ABC_2', 'post_ABC_3']);
  });

  it('reports the rate-limit reason instead of items when the API 429s', async () => {
    installFetch(() => ({ status: 429, json: {} }));
    const result = await resolveInstagramPost('ABC');
    expect(result.items).toBeUndefined();
    // The reason rides the return value, so a concurrent click cannot claim it (#30).
    expect(result.error).toBe(mapIgStatusToMessage(429));
    expect(result.code).toBe('rate_limited');
  });

  it('gives each concurrent lookup its own failure reason (#30)', async () => {
    // The race the module-level lastIgError lost: two clicks in different tabs
    // fail for different reasons at once. Both resolvers wrote the one shared
    // slot, so whichever finished last decided what BOTH notifications said.
    // Reasons now ride the return values, so neither call can claim the other's.
    const statuses = [401, 429];
    let call = 0;
    installFetch(() => ({ status: statuses[call++], json: {} }));

    const [first, second] = await Promise.all([
      resolveInstagramPost('AAA'),
      resolveInstagramPost('BBB'),
    ]);

    expect(first.error).toBe(mapIgStatusToMessage(401));
    expect(second.error).toBe(mapIgStatusToMessage(429));
    // Guards the assertion above: if the two statuses ever mapped to the same
    // copy, the test would pass while proving nothing about attribution.
    expect(first.error).not.toBe(second.error);
  });
});

// Fetch-shaped Instagram story item (media_type mirrors the private web API).
const igStoryImg = (pk, u) => ({ pk, image_versions2: { candidates: [{ url: u, width: 1080, height: 1920 }] } });

describe('resolveInstagramStories', () => {
  afterEach(() => resetFetch());

  it('derives user id then returns the active tray', async () => {
    installFetch((url) => {
      if (url.includes('web_profile_info')) return { status: 200, json: { data: { user: { id: '55' } } } };
      if (url.includes('reels_media')) {
        return { status: 200, json: { reels_media: [{ items: [igStoryImg('1', 'https://cdn.cdninstagram.com/s.jpg')] }] } };
      }
      return null;
    });

    const { items } = await resolveInstagramStories({ username: 'x', storyId: null });
    expect(items.map((i) => i.url)).toEqual(['https://cdn.cdninstagram.com/s.jpg']);
    expect(items[0].meta).toEqual({ postId: '1', username: 'x' });
  });

  it('returns only the viewed story when storyId matches', async () => {
    installFetch((url) => {
      if (url.includes('web_profile_info')) return { status: 200, json: { data: { user: { id: '55' } } } };
      if (url.includes('reels_media')) {
        return { status: 200, json: { reels_media: [{ items: [
          igStoryImg('1', 'https://cdn.cdninstagram.com/1.jpg'),
          igStoryImg('2', 'https://cdn.cdninstagram.com/2.jpg'),
        ] }] } };
      }
      return null;
    });

    const { items } = await resolveInstagramStories({ username: 'x', storyId: '2' });
    expect(items).toHaveLength(1);
    expect(items[0].url).toBe('https://cdn.cdninstagram.com/2.jpg');
  });

  it('returns a stable auth code when the account lookup requires login', async () => {
    installFetch((url) => url.includes('web_profile_info')
      ? { status: 401, json: {} }
      : null);

    const result = await resolveInstagramStories({ username: 'private', storyId: null });

    expect(result.error).toBe(mapIgStatusToMessage(401));
    expect(result.code).toBe('auth_required');
  });

  it('returns a stable no-media code for an empty active tray', async () => {
    installFetch((url) => {
      if (url.includes('web_profile_info')) return { status: 200, json: { data: { user: { id: '55' } } } };
      if (url.includes('reels_media')) return { status: 200, json: { reels_media: [{ items: [] }] } };
      return null;
    });

    const result = await resolveInstagramStories({ username: 'x', storyId: null });

    expect(result.error).toBe(mapIgStatusToMessage(0));
    expect(result.code).toBe('no_media');
  });
});

describe('resolveInstagramHighlights', () => {
  afterEach(() => resetFetch());

  it('resolves a highlight without any user-id lookup', async () => {
    const seen = [];
    installFetch((url) => {
      seen.push(url);
      // A highlight carries its id in the URL, so the account user-id lookup that
      // stories run first must never fire here; it is the call most likely to
      // 401 when logged out. Return 500 so a regression that reintroduces it
      // surfaces loudly instead of resolving.
      if (url.includes('web_profile_info')) return { status: 500, json: {} };
      if (url.includes('reels_media')) {
        return { status: 200, json: { reels_media: [{ items: [igStoryImg('900', 'https://cdn.cdninstagram.com/h.jpg')] }] } };
      }
      return null;
    });

    const { items } = await resolveInstagramHighlights({ highlightId: '17913491234567890', itemId: null });
    expect(items.map((i) => i.url)).toEqual(['https://cdn.cdninstagram.com/h.jpg']);
    expect(seen.some((u) => u.includes('web_profile_info'))).toBe(false);
    expect(seen.some((u) => u.includes('reel_ids=highlight%3A17913491234567890') || u.includes('reel_ids=highlight:17913491234567890'))).toBe(true);
  });

  it('returns only the viewed item when itemId matches', async () => {
    installFetch((url) => url.includes('reels_media')
      ? { status: 200, json: { reels_media: [{ items: [
          igStoryImg('900', 'https://cdn.cdninstagram.com/0.jpg'),
          igStoryImg('901', 'https://cdn.cdninstagram.com/1.jpg'),
        ] }] } }
      : null);

    const { items } = await resolveInstagramHighlights({ highlightId: '5', itemId: '901' });
    expect(items).toHaveLength(1);
    expect(items[0].url).toBe('https://cdn.cdninstagram.com/1.jpg');
  });

  it('propagates the auth code when the highlight API requires login', async () => {
    installFetch((url) => url.includes('reels_media') ? { status: 401, json: {} } : null);
    const result = await resolveInstagramHighlights({ highlightId: '5', itemId: null });
    expect(result.error).toBe(mapIgStatusToMessage(401));
    expect(result.code).toBe('auth_required');
  });

  it('returns a stable no-media code for an empty highlight', async () => {
    installFetch((url) => url.includes('reels_media') ? { status: 200, json: { reels_media: [{ items: [] }] } } : null);
    const result = await resolveInstagramHighlights({ highlightId: '5', itemId: null });
    expect(result.error).toBe(mapIgStatusToMessage(0));
    expect(result.code).toBe('no_media');
  });
});

describe('context menu click: resolver saw no right-click', () => {
  it('asks for a second right-click instead of reporting no media (#64)', async () => {
    // The LinkedIn resolver sends this when it was injected after the click and
    // so never saw which element was right-clicked.
    const origSend = globalThis.chrome.tabs.sendMessage;
    const origCreate = globalThis.chrome.notifications.create;
    const origContains = globalThis.chrome.permissions.contains;
    const notes = [];
    globalThis.chrome.permissions.contains = async () => true;
    globalThis.chrome.tabs.sendMessage = async () => ({ urls: [], platform: 'linkedin', reason: 'no-target' });
    globalThis.chrome.notifications.create = (opts) => { notes.push(opts.message); };
    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(
        { menuItemId: 'socialsnag-download-all', pageUrl: 'https://www.linkedin.com/feed/', srcUrl: '' },
        { id: 1, url: 'https://www.linkedin.com/feed/' }
      );
    } finally {
      globalThis.chrome.permissions.contains = origContains;
      globalThis.chrome.tabs.sendMessage = origSend;
      globalThis.chrome.notifications.create = origCreate;
    }
    expect(notes).toEqual(['SocialSnag could not see what you right-clicked. Right-click the post again.']);
  });
});

describe('context menu click — Instagram total failure', () => {
  afterEach(() => resetFetch());

  it('shows the login message when the API 401s and the DOM finds nothing', async () => {
    // API rejects with 401 (not logged in); the default tabs.sendMessage mock
    // returns {} (no media), so both resolution paths come up empty.
    installFetch((url) => (url.includes('i.instagram.com') ? { status: 401, json: {} } : null));

    const notes = [];
    const origCreate = globalThis.chrome.notifications.create;
    globalThis.chrome.notifications.create = (opts) => { notes.push(opts.message); };

    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(
        { menuItemId: 'socialsnag-download-all', pageUrl: 'https://www.instagram.com/p/ABC/', srcUrl: '' },
        { id: 1, url: 'https://www.instagram.com/p/ABC/' }
      );
    } finally {
      globalThis.chrome.notifications.create = origCreate;
    }

    expect(notes).toContain('Log in to Instagram to download this.');
  });

  it('tells two concurrent clicks apart when they fail differently (#30)', async () => {
    // The reported bug, at the surface that had it. Two tabs fail at once for
    // different reasons; the handler used to read the reason out of one shared
    // module variable, so the resolver that finished last decided what BOTH
    // notifications said and one tab got the other tab's message.
    const statuses = [401, 429];
    let call = 0;
    installFetch((url) => (url.includes('i.instagram.com')
      ? { status: statuses[call++] ?? 429, json: {} }
      : null));

    const notes = [];
    const origCreate = globalThis.chrome.notifications.create;
    globalThis.chrome.notifications.create = (opts) => { notes.push(opts.message); };

    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await Promise.all([
        handler(
          { menuItemId: 'socialsnag-download-all', pageUrl: 'https://www.instagram.com/p/AAA/', srcUrl: '' },
          { id: 1, url: 'https://www.instagram.com/p/AAA/' }
        ),
        handler(
          { menuItemId: 'socialsnag-download-all', pageUrl: 'https://www.instagram.com/p/BBB/', srcUrl: '' },
          { id: 2, url: 'https://www.instagram.com/p/BBB/' }
        ),
      ]);
    } finally {
      globalThis.chrome.notifications.create = origCreate;
    }

    // Asserted as a set, not per-click: which tab draws which status depends on
    // fetch ordering, and the bug is that both notifications collapse onto one
    // message. Pre-fix, both of these read the rate-limit copy.
    expect(notes).toContain(mapIgStatusToMessage(401));
    expect(notes).toContain(mapIgStatusToMessage(429));
  });
});

describe('resolveItem', () => {
  afterEach(() => resetFetch());

  it('passes through an item that already has a url', async () => {
    expect(await resolveItem({ url: 'https://cdn.example/a.jpg' }))
      .toEqual({ item: { url: 'https://cdn.example/a.jpg' } });
  });

  it('resolves a Twitter lookup placeholder via the syndication API', async () => {
    installFetch((url) => {
      if (!url.includes('syndication.twimg.com')) return null;
      return { status: 200, json: { mediaDetails: [{ type: 'video', video_info: { variants: [
        { content_type: 'video/mp4', url: 'https://video.twimg.com/lo.mp4', bitrate: 256000 },
        { content_type: 'video/mp4', url: 'https://video.twimg.com/hi.mp4', bitrate: 832000 },
      ] } }] } };
    });
    // A copy or download of this placeholder must resolve to the real MP4, not undefined.
    const { item } = await resolveItem({ needsVideoLookup: true, tweetId: '123', type: 'video' });
    expect(item.url).toBe('https://video.twimg.com/hi.mp4');
  });

  it('gives no reason for a placeholder with no id to resolve', async () => {
    expect(await resolveItem({ needsVideoLookup: true })).toEqual({ error: null });
  });

  // The lookup sends no account, so a refusal must not ask the user to log in.
  it.each([
    [{ status: 403, json: {} }, /did not share this video/i],
    [{ status: 404, json: {} }, /did not share this video/i],
    [{ status: 200, json: { __typename: 'TweetTombstone' } }, /did not share this video/i],
    [{ status: 429, json: {} }, /too many requests/i],
    [{ status: 503, json: {} }, /network problem/i],
  ])('names the reason when the Twitter lookup answers %j', async (response, message) => {
    installFetch(() => response);
    const { item, error } = await resolveItem({ needsVideoLookup: true, tweetId: '124' });
    expect(item).toBeUndefined();
    expect(error).toMatch(message);
  });

  it.each([
    [{ tweetId: '125' }, 'Network problem reaching Twitter/X. Try again.'],
    [{ shortcode: 'CxOffline' }, 'Network problem reaching Instagram. Try again.'],
  ])('reports a network fault for %j', async (id, message) => {
    installFetch(() => { throw new TypeError('Failed to fetch'); });
    expect(await resolveItem({ needsVideoLookup: true, ...id })).toEqual({ error: message });
  });

  it('resolves an Instagram URL without mutating the lookup placeholder', async () => {
    installFetch((url) => {
      if (!url.includes('i.instagram.com')) return null;
      return {
        status: 200,
        json: { items: [{
          user: { username: 'alice' },
          video_versions: [{ url: 'https://cdn.cdninstagram.com/reel.mp4', width: 1080 }],
        }] },
      };
    });
    const item = {
      needsVideoLookup: true,
      shortcode: 'CxClicked',
      type: 'video',
      filename: 'reel_CxClicked',
      meta: { postId: 'CxClicked' },
    };

    const resolved = await resolveItem(item);

    expect(resolved.item.url).toBe('https://cdn.cdninstagram.com/reel.mp4');
    expect(item.meta).toEqual({ postId: 'CxClicked' });
  });
});

describe('selectTwitterVideoVariant', () => {
  const variants = [
    {
      content_type: 'video/mp4',
      url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/320x180/low.mp4',
      bitrate: 256000,
    },
    {
      content_type: 'video/mp4',
      url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/1280x720/high.mp4',
      bitrate: 2176000,
    },
    {
      content_type: 'video/mp4',
      url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/640x360/mid.mp4',
      bitrate: 832000,
    },
    {
      content_type: 'video/mp4',
      url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/portrait.mp4',
      bitrate: 1500000,
    },
  ];

  it('keeps the highest-bitrate variant as the default', () => {
    expect(selectTwitterVideoVariant(variants)?.url).toContain('/1280x720/');
  });

  it('chooses the widest variant within the requested cap', () => {
    expect(selectTwitterVideoVariant(variants, { maxWidth: 720 })?.url)
      .toContain('/720x1280/');
  });

  it('uses the smallest known variant when none fits the cap', () => {
    expect(selectTwitterVideoVariant(variants, { maxWidth: 200 })?.url)
      .toContain('/320x180/');
  });

  it('keeps the highest-bitrate fallback when URLs have no dimensions', () => {
    const withoutDimensions = variants.map((variant, index) => ({
      ...variant,
      url: `https://video.twimg.com/${index}.mp4`,
    }));
    expect(selectTwitterVideoVariant(withoutDimensions, { maxWidth: 720 })?.bitrate)
      .toBe(2176000);
  });
});

describe('context-menu Instagram video lookup', () => {
  afterEach(() => {
    resetFetch();
    globalThis.chrome.storage.sync._reset();
    globalThis.chrome.storage.local._reset();
  });

  it('names a feed video lookup with the API author', async () => {
    installFetch((url) => {
      if (!url.includes('i.instagram.com')) return null;
      return {
        status: 200,
        json: { items: [{
          user: { username: 'alice' },
          video_versions: [{ url: 'https://cdn.cdninstagram.com/reel.mp4', width: 1080 }],
        }] },
      };
    });
    await globalThis.chrome.storage.sync.set({ filenameTemplate: '{username}_{postId}' });

    const origSend = globalThis.chrome.tabs.sendMessage;
    const origDownload = globalThis.chrome.downloads.download;
    const origSearch = globalThis.chrome.downloads.search;
    const downloaded = [];
    globalThis.chrome.tabs.sendMessage = async () => ({
      platform: 'instagram',
      urls: [{
        type: 'video',
        filename: 'reel_CxClicked',
        shortcode: 'CxClicked',
        needsVideoLookup: true,
        meta: { postId: 'CxClicked' },
      }],
    });
    globalThis.chrome.downloads.download = async (opts) => {
      downloaded.push(opts);
      return 11;
    };
    globalThis.chrome.downloads.search = async () => [{
      id: 11,
      state: 'complete',
      filename: '/downloads/alice_CxClicked.mp4',
    }];

    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(
        {
          menuItemId: 'socialsnag-download-single',
          pageUrl: 'https://www.instagram.com/',
          srcUrl: '',
        },
        { id: 1, url: 'https://www.instagram.com/' },
      );
    } finally {
      globalThis.chrome.tabs.sendMessage = origSend;
      globalThis.chrome.downloads.download = origDownload;
      globalThis.chrome.downloads.search = origSearch;
    }

    expect(downloaded[0].filename).toBe('SocialSnag/instagram/alice_CxClicked.mp4');
  });
});

describe('copy media URL', () => {
  afterEach(() => resetFetch());

  // Bluesky avoids IG API fetch mocking: resolveViaApi has no bluesky branch, so
  // resolution falls to the content-script path (chrome.tabs.sendMessage), and
  // cdn.bsky.app is on the download allowlist.
  const copyInfo = {
    menuItemId: 'socialsnag-copy-url',
    srcUrl: 'https://cdn.bsky.app/img/a.jpg',
    pageUrl: 'https://bsky.app/profile/x/post/1',
  };
  const copyTab = { id: 5, url: 'https://bsky.app/profile/x/post/1' };

  it('copies the resolved URL to the clipboard and does not download', async () => {
    // Offscreen document already exists, so ensureOffscreen is a no-op.
    const origGetContexts = globalThis.chrome.runtime.getContexts;
    globalThis.chrome.runtime.getContexts = async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }];

    // Capture the messages copyViaOffscreen sends to the offscreen document.
    const sent = [];
    const origSendMessage = globalThis.chrome.runtime.sendMessage;
    globalThis.chrome.runtime.sendMessage = async (msg) => { sent.push(msg); return { ok: true }; };

    // Content script resolves a single allowlisted Bluesky image.
    const origTabsSend = globalThis.chrome.tabs.sendMessage;
    globalThis.chrome.tabs.sendMessage = async () => ({
      urls: [{ url: 'https://cdn.bsky.app/img/a.jpg', type: 'image', filename: 'bsky_a' }],
      platform: 'bluesky',
    });

    const downloaded = [];
    const origDownload = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async (opts) => { downloaded.push(opts.url); return downloaded.length; };

    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(copyInfo, copyTab);
    } finally {
      globalThis.chrome.runtime.getContexts = origGetContexts;
      globalThis.chrome.runtime.sendMessage = origSendMessage;
      globalThis.chrome.tabs.sendMessage = origTabsSend;
      globalThis.chrome.downloads.download = origDownload;
    }

    expect(sent).toContainEqual({
      target: 'offscreen',
      action: 'clipboard',
      text: 'https://cdn.bsky.app/img/a.jpg',
    });
    expect(downloaded).toEqual([]);
  });

  it('aborts the copy and does not resolve when clipboard permission is denied', async () => {
    // clipboardWrite is optional; if the user declines the request, copy stops
    // before touching the offscreen document or the content script.
    const origRequest = globalThis.chrome.permissions.request;
    globalThis.chrome.permissions.request = async () => false;

    const sent = [];
    const origSendMessage = globalThis.chrome.runtime.sendMessage;
    globalThis.chrome.runtime.sendMessage = async (msg) => { sent.push(msg); return { ok: true }; };

    let tabsAsked = false;
    const origTabsSend = globalThis.chrome.tabs.sendMessage;
    globalThis.chrome.tabs.sendMessage = async () => { tabsAsked = true; return { urls: [], platform: 'bluesky' }; };

    const notes = [];
    const origNotify = globalThis.chrome.notifications.create;
    globalThis.chrome.notifications.create = (opts) => { notes.push(opts); };

    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(copyInfo, copyTab);
    } finally {
      globalThis.chrome.permissions.request = origRequest;
      globalThis.chrome.runtime.sendMessage = origSendMessage;
      globalThis.chrome.tabs.sendMessage = origTabsSend;
      globalThis.chrome.notifications.create = origNotify;
    }

    // No clipboard message, no resolution attempt, and a permission-specific note.
    expect(sent).toEqual([]);
    expect(tabsAsked).toBe(false);
    expect(notes.some((n) => /choose Allow/.test(n.message))).toBe(true);
  });

  it('shows a not-found notification and does not copy when nothing resolves', async () => {
    const origGetContexts = globalThis.chrome.runtime.getContexts;
    globalThis.chrome.runtime.getContexts = async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }];

    const sent = [];
    const origSendMessage = globalThis.chrome.runtime.sendMessage;
    globalThis.chrome.runtime.sendMessage = async (msg) => { sent.push(msg); return { ok: true }; };

    // Content script resolves nothing.
    const origTabsSend = globalThis.chrome.tabs.sendMessage;
    globalThis.chrome.tabs.sendMessage = async () => ({ urls: [], platform: 'bluesky' });

    const notes = [];
    const origCreate = globalThis.chrome.notifications.create;
    globalThis.chrome.notifications.create = (opts) => { notes.push(opts.message); };

    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(copyInfo, copyTab);
    } finally {
      globalThis.chrome.runtime.getContexts = origGetContexts;
      globalThis.chrome.runtime.sendMessage = origSendMessage;
      globalThis.chrome.tabs.sendMessage = origTabsSend;
      globalThis.chrome.notifications.create = origCreate;
    }

    // Copy was never attempted: no clipboard message reached the offscreen target.
    expect(sent.some((m) => m && m.action === 'clipboard')).toBe(false);
    expect(notes).toContain('No photo or video found here. Right-click directly on one and try again.');
  });
});

describe('context menu click — Instagram DOM fallback', () => {
  afterEach(() => resetFetch());

  it('downloads content-script media when the post API fails but the DOM has media', async () => {
    // Post API 404s (resolveInstagramPost returns null); the content script
    // still resolves real CDN images, which must still get downloaded.
    installFetch((url) => (url.includes('i.instagram.com') ? { status: 404, json: {} } : null));

    const domUrls = [
      'https://scontent.cdninstagram.com/a.jpg',
      'https://scontent.cdninstagram.com/b.jpg',
    ];
    await globalThis.chrome.storage.sync.set({ downloadQuality: '720' });
    let resolveMessage = null;
    const origSend = globalThis.chrome.tabs.sendMessage;
    globalThis.chrome.tabs.sendMessage = async (_tabId, message) => {
      if (message.action === 'resolve') resolveMessage = message;
      return {
        platform: 'instagram',
        urls: domUrls.map((url, i) => ({ url, type: 'image', filename: `post_ABC_${i + 1}` })),
      };
    };

    const downloaded = [];
    const origDownload = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async (opts) => { downloaded.push(opts.url); return downloaded.length; };

    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(
        { menuItemId: 'socialsnag-download-all', pageUrl: 'https://www.instagram.com/p/ABC/', srcUrl: '' },
        { id: 1, url: 'https://www.instagram.com/p/ABC/' }
      );
    } finally {
      globalThis.chrome.tabs.sendMessage = origSend;
      globalThis.chrome.downloads.download = origDownload;
      await globalThis.chrome.storage.sync.remove('downloadQuality');
    }

    expect(downloaded).toEqual(domUrls);
    expect(resolveMessage.preference).toEqual({ maxWidth: 720 });
  });
});

describe('context menu click — Instagram feed carousel (no URL shortcode)', () => {
  afterEach(() => resetFetch());

  it('enumerates the full post via the API using a DOM-supplied shortcode', async () => {
    // Feed/grid: the page URL is instagram.com/ with no /p/<code>/, so the
    // API-first block is skipped. The content script found the post's shortcode
    // from its DOM permalink but returned only the ~2 lazy-rendered slides. The
    // background must still enumerate the whole carousel through the API.
    installFetch((url) => {
      if (!url.includes('i.instagram.com')) return null;
      return {
        status: 200,
        json: { items: [{ carousel_media: [
          igImgSlide('https://cdn.cdninstagram.com/1.jpg'),
          igVidSlide('https://cdn.cdninstagram.com/2.mp4'),
          igImgSlide('https://cdn.cdninstagram.com/3.jpg'),
        ] }] },
      };
    });

    const origSend = globalThis.chrome.tabs.sendMessage;
    globalThis.chrome.tabs.sendMessage = async () => ({
      platform: 'instagram',
      shortcode: 'ABC',
      urls: [
        { url: 'https://scontent.cdninstagram.com/dom1.jpg', type: 'image', filename: 'post_ABC_1' },
        { url: 'https://scontent.cdninstagram.com/dom2.jpg', type: 'image', filename: 'post_ABC_2' },
      ],
    });

    const downloaded = [];
    const origDownload = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async (opts) => { downloaded.push(opts.url); return downloaded.length; };

    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(
        { menuItemId: 'socialsnag-download-all', pageUrl: 'https://www.instagram.com/', srcUrl: '' },
        { id: 1, url: 'https://www.instagram.com/' }
      );
    } finally {
      globalThis.chrome.tabs.sendMessage = origSend;
      globalThis.chrome.downloads.download = origDownload;
    }

    // All three carousel items, not the two partial DOM slides.
    expect(downloaded).toEqual([
      'https://cdn.cdninstagram.com/1.jpg',
      'https://cdn.cdninstagram.com/2.mp4',
      'https://cdn.cdninstagram.com/3.jpg',
    ]);
  });
});

describe('zip download flow', () => {
  // The revoke listener is now a module-level singleton registered at import,
  // not one per zip, so _listeners[0] is already deterministic. Clearing it here
  // would delete it for the rest of the file.
  afterEach(async () => {
    resetFetch();
    await globalThis.chrome.storage.local.remove([
      'pendingDownloadStates',
      'pendingDownloadBatches',
    ]);
  });

  // Pretend the offscreen doc exists and capture every message sent to it. The
  // 'zip' action resolves to a blob URL (or a failure when zipOk is false);
  // everything else (revoke) resolves ok. Returns { sent, restore }.
  function installOffscreenMock(zipOk = true) {
    const origGetContexts = globalThis.chrome.runtime.getContexts;
    const origSendMessage = globalThis.chrome.runtime.sendMessage;
    globalThis.chrome.runtime.getContexts = async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }];
    const sent = [];
    globalThis.chrome.runtime.sendMessage = async (msg) => {
      sent.push(msg);
      if (msg.action === 'zip') return zipOk ? { ok: true, url: 'blob:zip1' } : { ok: false };
      return { ok: true };
    };
    return {
      sent,
      restore() {
        globalThis.chrome.runtime.getContexts = origGetContexts;
        globalThis.chrome.runtime.sendMessage = origSendMessage;
      },
    };
  }

  const imgItems = [
    { url: 'https://cdn.bsky.app/img/a.jpg', type: 'image', filename: 'a' },
    { url: 'https://cdn.bsky.app/img/b.jpg', type: 'image', filename: 'b' },
  ];

  it('zips two valid items, downloads one .zip, and revokes the blob on completion', async () => {
    const off = installOffscreenMock(true);
    const downloads = [];
    const origDownload = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async (opts) => { downloads.push(opts); return 42; };

    try {
      const result = await downloadItemsAsZip(imgItems, 'bluesky');
      expect(result).toBe(2);

      const zipMsg = off.sent.find((m) => m.action === 'zip');
      expect(zipMsg.files).toHaveLength(2);
      expect(zipMsg.files.map((f) => f.name)).toEqual(['a.jpg', 'b.jpg']);

      expect(downloads).toHaveLength(1);
      expect(downloads[0].url).toBe('blob:zip1');
      expect(downloads[0].filename.endsWith('.zip')).toBe(true);

      // The blob is revoked only once the download reaches a terminal state.
      expect(off.sent.some((m) => m.action === 'revoke')).toBe(false);
      await globalThis.chrome.downloads.onChanged._listeners[0]({ id: 42, state: { current: 'complete' } });
      expect(off.sent).toContainEqual({ target: 'offscreen', action: 'revoke', url: 'blob:zip1' });
    } finally {
      globalThis.chrome.downloads.download = origDownload;
      off.restore();
    }
  });

  it('reports a zip start before an immediate terminal success', async () => {
    const off = installOffscreenMock(true);
    const origDownload = globalThis.chrome.downloads.download;
    const origSearch = globalThis.chrome.downloads.search;
    const origNotify = globalThis.chrome.notifications.create;
    const notes = [];
    globalThis.chrome.downloads.download = async () => 66;
    globalThis.chrome.downloads.search = async () => [{ id: 66, state: 'complete' }];
    globalThis.chrome.notifications.create = (options) => notes.push(options.message);

    try {
      await downloadItemsAsZip(imgItems, 'bluesky');
      expect(notes).toEqual([
        'Started a .zip with 2 files from bluesky.',
        'Downloaded 2 files as a .zip from Bluesky.',
      ]);
    } finally {
      globalThis.chrome.downloads.download = origDownload;
      globalThis.chrome.downloads.search = origSearch;
      globalThis.chrome.notifications.create = origNotify;
      off.restore();
    }
  });

  it('revokes when the download record disappears before tracking finishes', async () => {
    const off = installOffscreenMock(true);
    const origDownload = globalThis.chrome.downloads.download;
    const origSearch = globalThis.chrome.downloads.search;
    globalThis.chrome.downloads.download = async () => 43;
    globalThis.chrome.downloads.search = async () => [];

    try {
      await downloadItemsAsZip(imgItems, 'bluesky');
      expect(off.sent).toContainEqual({
        target: 'offscreen',
        action: 'revoke',
        url: 'blob:zip1',
      });
    } finally {
      globalThis.chrome.downloads.download = origDownload;
      globalThis.chrome.downloads.search = origSearch;
      off.restore();
    }
  });

  it('skips a url that fails validation before it enters the archive', async () => {
    const off = installOffscreenMock(true);
    const origDownload = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async () => 7;

    try {
      const items = [
        { url: 'https://cdn.bsky.app/img/a.jpg', type: 'image', filename: 'a' },
        { url: 'https://evil.example/x.jpg', type: 'image', filename: 'x' },
      ];
      const result = await downloadItemsAsZip(items, 'bluesky');
      expect(result).toBe(1);

      const zipMsg = off.sent.find((m) => m.action === 'zip');
      expect(zipMsg.files).toHaveLength(1);
      expect(zipMsg.files[0].name).toBe('a.jpg');
    } finally {
      globalThis.chrome.downloads.download = origDownload;
      off.restore();
    }
  });

  it('neutralizes a traversal path smuggled through the ?format= extension', async () => {
    const off = installOffscreenMock(true);
    const origDownload = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async () => 8;

    try {
      // guessExtension echoes the ?format= value verbatim, so a crafted format
      // can carry / and .. into the entry name unless the whole name is sanitized.
      const result = await downloadItemsAsZip([
        { url: 'https://cdn.bsky.app/img/a?format=../../evil.sh', type: 'image', filename: 'slide' },
      ], 'bluesky');
      expect(result).toBe(1);

      const zipMsg = off.sent.find((m) => m.action === 'zip');
      expect(zipMsg.files[0].name).not.toContain('/');
      expect(zipMsg.files[0].name).not.toContain('..');
    } finally {
      globalThis.chrome.downloads.download = origDownload;
      off.restore();
    }
  });

  it('returns false and does not download when the zip build fails', async () => {
    const off = installOffscreenMock(false); // 'zip' action resolves { ok:false }
    const downloads = [];
    const origDownload = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async (opts) => { downloads.push(opts); return 1; };

    try {
      const result = await downloadItemsAsZip(imgItems, 'bluesky');
      expect(result).toBe(false);
      expect(downloads).toHaveLength(0);
    } finally {
      globalThis.chrome.downloads.download = origDownload;
      off.restore();
    }
  });

  it('forces a single .zip download from the zip menu item', async () => {
    const off = installOffscreenMock(true);
    const origTabsSend = globalThis.chrome.tabs.sendMessage;
    globalThis.chrome.tabs.sendMessage = async () => ({
      platform: 'bluesky',
      urls: [
        { url: 'https://cdn.bsky.app/img/a.jpg', type: 'image', filename: 'bsky_a' },
        { url: 'https://cdn.bsky.app/img/b.jpg', type: 'image', filename: 'bsky_b' },
      ],
    });
    const downloads = [];
    const origDownload = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async (opts) => { downloads.push(opts); return 99; };

    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(
        { menuItemId: 'socialsnag-download-zip', pageUrl: 'https://bsky.app/profile/x/post/1', srcUrl: '' },
        { id: 5, url: 'https://bsky.app/profile/x/post/1' }
      );
      expect(downloads).toHaveLength(1);
      expect(downloads[0].filename.endsWith('.zip')).toBe(true);
    } finally {
      globalThis.chrome.tabs.sendMessage = origTabsSend;
      globalThis.chrome.downloads.download = origDownload;
      off.restore();
    }
  });

  it('honors the zipMultiPosts setting for the download-all menu item', async () => {
    const allInfo = { menuItemId: 'socialsnag-download-all', pageUrl: 'https://bsky.app/profile/x/post/1', srcUrl: '' };
    const allTab = { id: 5, url: 'https://bsky.app/profile/x/post/1' };
    const twoItems = () => ({
      platform: 'bluesky',
      urls: [
        { url: 'https://cdn.bsky.app/img/a.jpg', type: 'image', filename: 'bsky_a' },
        { url: 'https://cdn.bsky.app/img/b.jpg', type: 'image', filename: 'bsky_b' },
      ],
    });
    const origTabsSend = globalThis.chrome.tabs.sendMessage;
    globalThis.chrome.tabs.sendMessage = async () => twoItems();

    // Part 1: setting on -> one .zip download, a 'zip' message was sent.
    const offOn = installOffscreenMock(true);
    const downloadsOn = [];
    const origDownload = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async (opts) => { downloadsOn.push(opts); return 21; };
    try {
      await globalThis.chrome.storage.sync.set({ zipMultiPosts: true });
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(allInfo, allTab);
      expect(downloadsOn).toHaveLength(1);
      expect(downloadsOn[0].filename.endsWith('.zip')).toBe(true);
      expect(offOn.sent.some((m) => m.action === 'zip')).toBe(true);
    } finally {
      globalThis.chrome.downloads.download = origDownload;
      offOn.restore();
      await globalThis.chrome.storage.sync.remove('zipMultiPosts');
    }

    // Part 2: setting off -> two individual downloads, no 'zip' message.
    const offOff = installOffscreenMock(true);
    const downloadsOff = [];
    const origDownload2 = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async (opts) => { downloadsOff.push(opts); return downloadsOff.length; };
    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(allInfo, allTab);
      expect(downloadsOff).toHaveLength(2);
      expect(downloadsOff.every((d) => !d.filename.endsWith('.zip'))).toBe(true);
      expect(offOff.sent.some((m) => m.action === 'zip')).toBe(false);
    } finally {
      globalThis.chrome.downloads.download = origDownload2;
      offOff.restore();
      globalThis.chrome.tabs.sendMessage = origTabsSend;
    }
  });

  it('preserves zip fallback status in the terminal notification', async () => {
    const off = installOffscreenMock(false);
    const originalSend = globalThis.chrome.tabs.sendMessage;
    const originalDownload = globalThis.chrome.downloads.download;
    const originalSearch = globalThis.chrome.downloads.search;
    const originalNotify = globalThis.chrome.notifications.create;
    const notes = [];
    let nextId = 60;
    globalThis.chrome.tabs.sendMessage = async () => ({
      platform: 'bluesky',
      urls: imgItems,
    });
    globalThis.chrome.downloads.download = async () => nextId++;
    globalThis.chrome.downloads.search = async ({ id }) => [{
      id, state: 'complete', filename: `/downloads/${id}.jpg`,
    }];
    globalThis.chrome.notifications.create = (options) => notes.push(options.message);
    globalThis.chrome.storage.local._reset();

    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(
        { menuItemId: 'socialsnag-download-zip', pageUrl: 'https://bsky.app/profile/x/post/1' },
        { id: 5, url: 'https://bsky.app/profile/x/post/1' },
      );
      expect(notes).toContain('Zip failed; saved 2 files individually from Bluesky.');
    } finally {
      globalThis.chrome.tabs.sendMessage = originalSend;
      globalThis.chrome.downloads.download = originalDownload;
      globalThis.chrome.downloads.search = originalSearch;
      globalThis.chrome.notifications.create = originalNotify;
      off.restore();
    }
  });

  it('degrades a forced zip to a normal download when only one item resolves', async () => {
    const off = installOffscreenMock(true);
    const origTabsSend = globalThis.chrome.tabs.sendMessage;
    globalThis.chrome.tabs.sendMessage = async () => ({
      platform: 'bluesky',
      urls: [{ url: 'https://cdn.bsky.app/img/a.jpg', type: 'image', filename: 'bsky_a' }],
    });
    const downloads = [];
    const origDownload = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async (opts) => { downloads.push(opts); return 3; };

    try {
      const handler = globalThis.chrome.contextMenus.onClicked._listeners[0];
      await handler(
        { menuItemId: 'socialsnag-download-zip', pageUrl: 'https://bsky.app/profile/x/post/1', srcUrl: '' },
        { id: 5, url: 'https://bsky.app/profile/x/post/1' }
      );
      // The >= 2 guard means one item never zips; it downloads directly.
      expect(off.sent.some((m) => m.action === 'zip')).toBe(false);
      expect(downloads).toHaveLength(1);
      expect(downloads[0].filename.endsWith('.zip')).toBe(false);
    } finally {
      globalThis.chrome.tabs.sendMessage = origTabsSend;
      globalThis.chrome.downloads.download = origDownload;
      off.restore();
    }
  });

  it('bails to per-file when any item still needs a video lookup', async () => {
    const off = installOffscreenMock(true);
    const downloads = [];
    const origDownload = globalThis.chrome.downloads.download;
    globalThis.chrome.downloads.download = async (opts) => { downloads.push(opts); return 1; };

    try {
      const result = await downloadItemsAsZip([
        { url: 'https://cdn.bsky.app/img/a.jpg', type: 'image', filename: 'a' },
        { type: 'video', filename: 'v', needsVideoLookup: true },
      ], 'bluesky');
      expect(result).toBe(false);
      expect(off.sent.some((m) => m.action === 'zip')).toBe(false);
      expect(downloads).toHaveLength(0);
    } finally {
      globalThis.chrome.downloads.download = origDownload;
      off.restore();
    }
  });

  it('records the archive with no url only after completion', async () => {
    const off = installOffscreenMock(true);
    const origDownload = globalThis.chrome.downloads.download;
    const origSearch = globalThis.chrome.downloads.search;
    globalThis.chrome.downloads.download = async () => 55;
    globalThis.chrome.downloads.search = async () => [{ id: 55, state: 'in_progress' }];

    try {
      await globalThis.chrome.storage.local.set({ downloadHistory: [] });
      const result = await downloadItemsAsZip(imgItems, 'bluesky');
      expect(result).toBe(2);

      let { downloadHistory } = await globalThis.chrome.storage.local.get({ downloadHistory: [] });
      expect(downloadHistory).toEqual([]);
      await globalThis.chrome.downloads.onChanged._listeners[0]({
        id: 55,
        state: { current: 'complete' },
      });

      ({ downloadHistory } = await globalThis.chrome.storage.local.get({ downloadHistory: [] }));
      expect(downloadHistory).toHaveLength(1);
      const entry = downloadHistory[0];
      expect('url' in entry).toBe(false);
      expect(JSON.stringify(entry)).not.toContain('blob:');
      expect(entry.filename.endsWith('.zip')).toBe(true);
    } finally {
      globalThis.chrome.downloads.download = origDownload;
      globalThis.chrome.downloads.search = origSearch;
      off.restore();
    }
  });

  it('revokes the blob when an interrupted download cannot resume', async () => {
    const off = installOffscreenMock(true);
    const origDownload = globalThis.chrome.downloads.download;
    const origSearch = globalThis.chrome.downloads.search;
    globalThis.chrome.downloads.download = async () => 63;
    globalThis.chrome.downloads.search = async () => [{
      id: 63,
      state: 'interrupted',
      canResume: false,
    }];

    try {
      const result = await downloadItemsAsZip(imgItems, 'bluesky');
      expect(result).toBe(2);

      await globalThis.chrome.downloads.onChanged._listeners[0]({ id: 63, state: { current: 'interrupted' } });
      expect(off.sent).toContainEqual({ target: 'offscreen', action: 'revoke', url: 'blob:zip1' });
    } finally {
      globalThis.chrome.downloads.download = origDownload;
      globalThis.chrome.downloads.search = origSearch;
      off.restore();
    }
  });
});

describe('context menu registration', () => {
  // Building the menu reads the live permission set, so it is async now: the
  // listeners have to be awaited or the assertions run against an empty list.
  const fireOnInstalled = async () => {
    const created = [];
    const origCreate = globalThis.chrome.contextMenus.create;
    globalThis.chrome.contextMenus.create = (opts) => { created.push(opts); };
    try {
      // onInstalled listener 0 is the menu registration (listener 1 is
      // advanced-mode init); firing all is order-independent and safe.
      await Promise.all(globalThis.chrome.runtime.onInstalled._listeners.map((fn) => fn()));
    } finally {
      globalThis.chrome.contextMenus.create = origCreate;
    }
    return created;
  };

  it('nests the four actions under one SocialSnag parent', async () => {
    const created = await fireOnInstalled();

    const parent = created.find((m) => m.id === 'socialsnag-parent');
    expect(parent).toBeTruthy();
    expect(parent.title).toBe('SocialSnag');
    expect(parent.parentId).toBeUndefined();
    expect(parent.documentUrlPatterns).toBeTruthy();

    const children = created.filter((m) => m.parentId === 'socialsnag-parent');
    expect(children.map((c) => c.id).sort()).toEqual([
      'socialsnag-copy-url',
      'socialsnag-download-all',
      'socialsnag-download-single',
      'socialsnag-download-zip',
    ]);
    // Children carry no "SocialSnag:" prefix — the parent supplies it.
    children.forEach((c) => expect(c.title.startsWith('SocialSnag')).toBe(false));
    // Every child must repeat the full contexts, or Chrome defaults it to
    // ['page'] and the action disappears on image/video right-clicks.
    children.forEach((c) => {
      expect(c.contexts).toEqual(['page', 'image', 'video', 'link']);
      expect(c.documentUrlPatterns).toBeTruthy();
    });
  });

  it('leaves linkedin out of the menu when its origins are not granted', async () => {
    const created = await fireOnInstalled();
    created.forEach((m) => {
      expect(m.documentUrlPatterns).not.toContain('*://*.linkedin.com/*');
    });
  });

  it('puts linkedin in the menu once its origins are granted', async () => {
    const origGetAll = globalThis.chrome.permissions.getAll;
    globalThis.chrome.permissions.getAll = async () => ({
      permissions: [],
      origins: ['*://*.linkedin.com/*', '*://*.media.licdn.com/*'],
    });
    try {
      const created = await fireOnInstalled();
      expect(created.length).toBeGreaterThan(0);
      created.forEach((m) => {
        expect(m.documentUrlPatterns).toContain('*://*.linkedin.com/*');
      });
    } finally {
      globalThis.chrome.permissions.getAll = origGetAll;
    }
  });

  it('rebuilds the menu when a permission is granted or revoked', () => {
    // Without these the menu is only ever correct at install time, which is the
    // bug the grant-driven flow exists to avoid.
    expect(globalThis.chrome.permissions.onAdded._listeners.length).toBeGreaterThan(0);
    expect(globalThis.chrome.permissions.onRemoved._listeners.length).toBeGreaterThan(0);
  });
});

describe('optional content script registration', () => {
  const LINKEDIN_ORIGINS = ['*://*.linkedin.com/*', '*://*.media.licdn.com/*'];
  const TIKTOK_ORIGINS = [
    '*://*.tiktok.com/*',
    '*://*.tiktokcdn.com/*',
    '*://*.tiktokcdn-us.com/*',
  ];

  const withGrant = async (origins, fn) => {
    const orig = globalThis.chrome.permissions.getAll;
    globalThis.chrome.permissions.getAll = async () => ({ permissions: [], origins });
    try {
      return await fn();
    } finally {
      globalThis.chrome.permissions.getAll = orig;
    }
  };

  const fire = async (event) => {
    await Promise.all(globalThis.chrome.permissions[event]._listeners.map((fn) => fn()));
  };

  const registeredIds = () => globalThis.chrome.scripting._registered.map((s) => s.id);

  beforeEach(() => { globalThis.chrome.scripting._registered = []; });

  it('ships no static content script for an optional platform', () => {
    // A static content_scripts entry is an install-time host permission: Chrome
    // warns on it at update, grants it, and injects without consulting the
    // optional grant. Declaring linkedin there would make the opt-in cosmetic.
    const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    const statically = manifest.content_scripts.flatMap((cs) => cs.matches);
    manifest.optional_host_permissions.forEach((origin) => {
      expect(statically).not.toContain(origin);
    });
  });

  it('asks for no CDN origin wider than the downloader will accept', () => {
    // The grant is the only thing standing between the extension and a host. Asking
    // for *.licdn.com bought nothing: validateDownloadUrl admits media.licdn.com
    // alone, so every extra host in the request was permission the user was prompted
    // for and the code would refuse to use. Pinned in all three places it is written,
    // since the request, the options page, and the manifest have to agree or the
    // grant check compares strings that never match.
    const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    const options = readFileSync(new URL('../src/options.js', import.meta.url), 'utf8');
    const background = readFileSync(new URL('../src/background.js', import.meta.url), 'utf8');

    expect(manifest.optional_host_permissions).toContain('*://*.media.licdn.com/*');
    expect(manifest.optional_host_permissions).not.toContain('*://*.licdn.com/*');
    expect(options).toContain("'*://*.media.licdn.com/*'");
    expect(options).not.toContain("'*://*.licdn.com/*'");
    expect(background).toContain("'*://*.media.licdn.com/*'");
    expect(background).not.toContain("'*://*.licdn.com/*'");

    expect(validateDownloadUrl('https://media.licdn.com/dms/image/a/feedshare-shrink_800/0/1?e=1').valid).toBe(true);
    expect(validateDownloadUrl('https://static.licdn.com/tracker.gif').valid).toBe(false);
  });

  it('registers nothing when no optional origin is granted', () => {
    expect(contentScriptRegistrations([])).toEqual([]);
    expect(contentScriptRegistrations(undefined)).toEqual([]);
  });

  it('keeps TikTok inert even when its reserved origins are granted', () => {
    expect(contentScriptRegistrations(TIKTOK_ORIGINS)).toEqual([]);
  });

  it('registers linkedin once both of its origins are granted', () => {
    const [script, ...rest] = contentScriptRegistrations(LINKEDIN_ORIGINS);
    expect(rest).toEqual([]);
    expect(script.id).toBe('optional-linkedin');
    // The page pattern only. The CDN host is fetched from, never injected into.
    expect(script.matches).toEqual(['*://*.linkedin.com/*']);
    expect(script.js).toEqual(['platforms/linkedin.js']);
    expect(script.runAt).toBe('document_idle');
  });

  it('registers only files the build actually emits', () => {
    // A static content_scripts entry may name platforms/common.js because
    // build.js strips it on the way to dist, where esbuild has already inlined
    // it into each resolver. A runtime registration gets no such rewrite, so a
    // path that is only a source path fails the whole registerContentScripts
    // call and the granted platform stays silent.
    const build = readFileSync(new URL('../build.js', import.meta.url), 'utf8');
    const emitted = new Set(
      Array.from(build.matchAll(/out:\s*'([^']+)'/g)).map((m) => `${m[1]}.js`),
    );
    expect(emitted.size).toBeGreaterThan(0);
    contentScriptRegistrations(LINKEDIN_ORIGINS).forEach((script) => {
      script.js.forEach((file) => expect(emitted).toContain(file));
    });
  });

  it('treats a partial grant as no grant', () => {
    // validateImageUrl only ever returns media.licdn.com URLs, so linkedin.com
    // without licdn.com resolves a post and then fails every download.
    expect(contentScriptRegistrations(['*://*.linkedin.com/*'])).toEqual([]);
  });

  it('registers the script when the grant arrives', async () => {
    await withGrant(LINKEDIN_ORIGINS, () => fire('onAdded'));
    expect(registeredIds()).toEqual(['optional-linkedin']);
  });

  it('unregisters the script when the grant is revoked', async () => {
    await withGrant(LINKEDIN_ORIGINS, () => fire('onAdded'));
    await withGrant([], () => fire('onRemoved'));
    expect(registeredIds()).toEqual([]);
  });

  it('reconciles instead of re-registering, so a second run does not throw', async () => {
    // Registrations persist across sessions, so onStartup runs against a script
    // that is already there. A plain register would reject on the duplicate id
    // and leave the platform granted but silent.
    await withGrant(LINKEDIN_ORIGINS, async () => {
      await fire('onAdded');
      await fire('onAdded');
    });
    expect(registeredIds()).toEqual(['optional-linkedin']);
  });

  it('serialises concurrent reconciles', async () => {
    // Two of these interleaved read the same "not registered yet" state and both
    // register, and the second call fails the whole batch on the duplicate id.
    // Not theoretical: toggling the platform off and straight back on fires
    // onRemoved and onAdded back to back.
    //
    // Watch the warning, not just the registry. The sync reports a failure
    // rather than throwing it at an unhandled rejection, so on the losing half
    // of the race the registry still ends up right and only the warning says
    // the batch failed.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await withGrant(LINKEDIN_ORIGINS, () => Promise.all([fire('onAdded'), fire('onAdded')]));
      expect(registeredIds()).toEqual(['optional-linkedin']);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  describe('tabs already open when the grant lands', () => {
    // Registration only reaches future page loads, so without this the first
    // right-click in an open LinkedIn tab resolves nothing (issue #64).
    let query;
    let executeScript;
    beforeEach(() => {
      query = vi.spyOn(globalThis.chrome.tabs, 'query')
        .mockResolvedValue([{ id: 11 }, { id: 12 }]);
      executeScript = vi.spyOn(globalThis.chrome.scripting, 'executeScript')
        .mockResolvedValue([]);
    });
    afterEach(() => { query.mockRestore(); executeScript.mockRestore(); });

    it('injects the resolver into each matching tab', async () => {
      await withGrant(LINKEDIN_ORIGINS, () => fire('onAdded'));
      expect(query).toHaveBeenCalledWith({ url: ['*://*.linkedin.com/*'] });
      expect(executeScript.mock.calls.map(([arg]) => arg)).toEqual([
        { target: { tabId: 11 }, files: ['platforms/linkedin.js'] },
        { target: { tabId: 12 }, files: ['platforms/linkedin.js'] },
      ]);
    });

    it('does not inject again when the script was already registered', async () => {
      // onStartup reconciles against a registration that persisted, and those
      // tabs loaded with the script already. A second copy would double every
      // listener.
      await withGrant(LINKEDIN_ORIGINS, () => fire('onAdded'));
      executeScript.mockClear();
      await withGrant(LINKEDIN_ORIGINS, () => fire('onAdded'));
      expect(executeScript).not.toHaveBeenCalled();
    });

    it('adds no second copy to a tab that kept its resolver through a revoke', async () => {
      // Tab 11 still runs its copy. Tab 12 has none, or one that an extension
      // update disconnected; Chrome rejects the message in both cases.
      const sendMessage = vi.spyOn(globalThis.chrome.tabs, 'sendMessage')
        .mockImplementation(async (tabId) => {
          if (tabId === 11) return { ready: true };
          throw new Error('Could not establish connection. Receiving end does not exist.');
        });
      try {
        await withGrant(LINKEDIN_ORIGINS, () => fire('onAdded'));
        expect(executeScript.mock.calls.map(([arg]) => arg.target.tabId)).toEqual([12]);
      } finally {
        sendMessage.mockRestore();
      }
    });

    it('keeps going past a tab it cannot script', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        executeScript.mockRejectedValueOnce(new Error('Frame with ID 0 was removed.'));
        await withGrant(LINKEDIN_ORIGINS, () => fire('onAdded'));
        expect(executeScript).toHaveBeenCalledTimes(2);
        expect(registeredIds()).toEqual(['optional-linkedin']);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain('open tab 11');
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('leaves a registration it does not own alone', async () => {
    globalThis.chrome.scripting._registered = [{ id: 'something-else', matches: ['*://*.example.com/*'], js: [] }];
    await withGrant([], () => fire('onRemoved'));
    expect(registeredIds()).toEqual(['something-else']);
  });
});

describe('terminal download state', () => {
  const PENDING_KEY = 'pendingDownloadStates';
  const BATCH_KEY = 'pendingDownloadBatches';
  let originalSearch;
  let originalCreateNotification;
  let notifications;

  const fireChanged = async (delta) => {
    for (const listener of [...globalThis.chrome.downloads.onChanged._listeners]) {
      await listener(delta);
    }
  };

  const fireErased = async (downloadId) => {
    for (const listener of [...globalThis.chrome.downloads.onErased._listeners]) {
      await listener(downloadId);
    }
  };

  const begin = (total = 1) => createDownloadBatch({
    platform: 'facebook',
    total,
    notify: true,
    successLabel: total === 1 ? '1 file' : `${total} files`,
  });

  const track = (batchId, downloadId, filename = `facebook_${downloadId}.jpg`) => (
    trackTerminalDownload({
      batchId,
      downloadId,
      item: { type: 'image', filename },
      platform: 'facebook',
    })
  );

  beforeEach(async () => {
    originalSearch = globalThis.chrome.downloads.search;
    originalCreateNotification = globalThis.chrome.notifications.create;
    notifications = [];
    globalThis.chrome.notifications.create = (options) => notifications.push(options.message);
    globalThis.chrome.downloads.search = async ({ id }) => [{ id, state: 'in_progress' }];
    globalThis.chrome.storage.local._reset();
    await globalThis.chrome.storage.local.remove([PENDING_KEY, BATCH_KEY]);
  });

  afterEach(async () => {
    globalThis.chrome.downloads.search = originalSearch;
    globalThis.chrome.notifications.create = originalCreateNotification;
    await globalThis.chrome.storage.local.remove([PENDING_KEY, BATCH_KEY]);
  });

  it('does not record a started download until Chrome completes it', async () => {
    const batchId = await begin();
    await track(batchId, 101);
    await finishDownloadBatchRegistration(batchId);

    expect(globalThis.chrome.storage.local._data().downloadHistory).toBeUndefined();

    await fireChanged({ id: 101, state: { current: 'complete' } });

    expect(globalThis.chrome.storage.local._data().downloadHistory).toEqual([
      expect.objectContaining({ downloadId: 101, filename: 'facebook_101.jpg' }),
    ]);
    expect(notifications).toContain('Downloaded 1 file from Facebook.');
  });

  it('removes a terminal item and settles its batch in one lifecycle write', async () => {
    const batchId = await begin();
    await track(batchId, 110);
    await finishDownloadBatchRegistration(batchId);
    const originalSet = globalThis.chrome.storage.local.set;
    const writes = [];
    globalThis.chrome.storage.local.set = async (items) => {
      writes.push(structuredClone(items));
      return originalSet(items);
    };

    try {
      await fireChanged({ id: 110, state: { current: 'complete' } });
    } finally {
      globalThis.chrome.storage.local.set = originalSet;
    }

    expect(writes).toContainEqual({
      [PENDING_KEY]: {},
      [BATCH_KEY]: {},
    });
  });

  it('keeps a new download pending while Chrome has not indexed it yet', async () => {
    globalThis.chrome.downloads.search = async () => [];
    const batchId = await begin();

    await track(batchId, 109);
    await finishDownloadBatchRegistration(batchId);

    expect(globalThis.chrome.storage.local._data().downloadHistory).toBeUndefined();
    expect((await globalThis.chrome.storage.local.get(PENDING_KEY))[PENDING_KEY]['109'])
      .toBeTruthy();
  });

  // Chrome reports a 5xx as SERVER_FAILED with canResume true, and then leaves the
  // transfer alone. `afterResume` is the state that a resume puts it in.
  const interruptible = (id, error, afterResume) => {
    let state = 'interrupted';
    globalThis.chrome.downloads.search = async () => [{
      id, state, canResume: state === 'interrupted', error,
    }];
    const resume = vi.spyOn(globalThis.chrome.downloads, 'resume')
      .mockImplementation(async () => { state = afterResume; });
    return { resume, interrupt: () => { state = 'interrupted'; } };
  };
  const interruption = (id) => ({ id, state: { current: 'interrupted' } });
  afterEach(() => vi.restoreAllMocks());

  it('resumes a temporary failure, then records it after completion', async () => {
    const batchId = await begin();
    await track(batchId, 102);
    await finishDownloadBatchRegistration(batchId);
    const { resume } = interruptible(102, 'SERVER_FAILED', 'in_progress');

    // Chrome can report one interruption through more than one path.
    await Promise.all([fireChanged(interruption(102)), fireChanged(interruption(102))]);
    expect(resume.mock.calls).toEqual([[102]]);
    expect(notifications).toEqual([]);
    expect(globalThis.chrome.storage.local._data().downloadHistory).toBeUndefined();
    expect((await globalThis.chrome.storage.local.get(PENDING_KEY))[PENDING_KEY]['102'])
      .toBeTruthy();

    await fireChanged({ id: 102, state: { current: 'complete' } });
    expect(globalThis.chrome.storage.local._data().downloadHistory).toHaveLength(1);
  });

  it('reports the reason when the resumed download fails again', async () => {
    const batchId = await begin();
    await track(batchId, 112);
    await finishDownloadBatchRegistration(batchId);
    const { resume, interrupt } = interruptible(112, 'SERVER_FAILED', 'in_progress');

    await fireChanged(interruption(112));
    interrupt();
    await fireChanged(interruption(112));

    expect(resume).toHaveBeenCalledTimes(1);
    expect(notifications).toEqual(['Network problem reaching Facebook. Try again.']);
  });

  it('reports the reason when a resume leaves the download interrupted without an event', async () => {
    const batchId = await begin();
    await track(batchId, 113);
    await finishDownloadBatchRegistration(batchId);
    const { resume } = interruptible(113, 'SERVER_CONTENT_LENGTH_MISMATCH', 'interrupted');

    await fireChanged(interruption(113));

    expect(resume).toHaveBeenCalledTimes(1);
    expect(notifications).toEqual(['Network problem reaching Facebook. Try again.']);
  });

  it('reports a full disk at once, even though Chrome could resume it', async () => {
    const batchId = await begin();
    await track(batchId, 114);
    await finishDownloadBatchRegistration(batchId);
    const { resume } = interruptible(114, 'FILE_NO_SPACE', 'in_progress');

    await reconcilePendingDownloads();

    expect(resume).not.toHaveBeenCalled();
    expect(notifications).toEqual(['Not enough space to save this download.']);
  });

  it.each([
    ['non-resumable interruption', async (id) => {
      globalThis.chrome.downloads.search = async () => [{
        id, state: 'interrupted', canResume: false,
      }];
      await fireChanged({ id, state: { current: 'interrupted' } });
    }],
    ['erased record', async (id) => fireErased(id)],
  ])('does not record a %s as completed', async (_label, terminate) => {
    const batchId = await begin();
    await track(batchId, 103);
    await finishDownloadBatchRegistration(batchId);

    await terminate(103);

    expect(globalThis.chrome.storage.local._data().downloadHistory).toBeUndefined();
    expect(notifications).toContain('The Facebook download failed. Refresh the page and try again.');
  });

  it('surfaces Chrome\'s reason when a media download is rejected', async () => {
    const batchId = await begin();
    await track(batchId, 106);
    await finishDownloadBatchRegistration(batchId);
    globalThis.chrome.downloads.search = async () => [];

    await fireChanged({
      id: 106,
      state: { current: 'interrupted' },
      error: { current: 'SERVER_FORBIDDEN' },
    });

    expect(notifications).toContain('This media link expired. Refresh the page and try again.');
  });

  it('reconciles persistent terminal IDs after a worker or browser restart', async () => {
    const completedBatch = await begin();
    await track(completedBatch, 104);
    const failedBatch = await begin();
    await track(failedBatch, 105);
    globalThis.chrome.downloads.search = async ({ id }) => (
      id === 104
        ? [{ id, state: 'complete' }]
        : [{ id, state: 'interrupted', canResume: false, error: 'NETWORK_TIMEOUT' }]
    );

    await reconcilePendingDownloads();

    expect(globalThis.chrome.storage.local._data().downloadHistory).toEqual([
      expect.objectContaining({ downloadId: 104 }),
    ]);
    expect((await globalThis.chrome.storage.local.get(PENDING_KEY))[PENDING_KEY]).toEqual({});
    expect(notifications).toContain('Network problem reaching Facebook. Try again.');
  });

  it('fails unregistered slots when a restart interrupts batch registration', async () => {
    const batchId = await begin(2);
    await track(batchId, 111);

    await reconcilePendingDownloads();

    let stored = await globalThis.chrome.storage.local.get(BATCH_KEY);
    expect(stored[BATCH_KEY][batchId]).toEqual(expect.objectContaining({
      expectedTotal: 2,
      total: 2,
      completed: 0,
      failed: 1,
      registrationComplete: true,
    }));

    globalThis.chrome.downloads.search = async () => [{ id: 111, state: 'complete' }];
    await reconcilePendingDownloads();

    stored = await globalThis.chrome.storage.local.get({
      [PENDING_KEY]: {},
      [BATCH_KEY]: {},
    });
    expect(stored[PENDING_KEY]).toEqual({});
    expect(stored[BATCH_KEY]).toEqual({});
    expect(globalThis.chrome.storage.local._data().downloadHistory).toHaveLength(1);
  });

  it('does not close a batch created after startup reconciliation took its snapshot', async () => {
    const originalGet = globalThis.chrome.storage.local.get;
    let releaseSnapshot;
    const snapshotBlocked = new Promise((resolve) => { releaseSnapshot = resolve; });
    let firstGet = true;
    globalThis.chrome.storage.local.get = async (keys) => {
      const snapshot = await originalGet(keys);
      if (firstGet) {
        firstGet = false;
        await snapshotBlocked;
      }
      return snapshot;
    };

    try {
      const reconciling = reconcilePendingDownloads();
      await vi.waitFor(() => expect(firstGet).toBe(false));
      const batchId = await begin(2);
      releaseSnapshot();
      await reconciling;

      const stored = await originalGet(BATCH_KEY);
      expect(stored[BATCH_KEY][batchId]).toEqual(expect.objectContaining({
        total: 0,
        failed: 0,
        registrationComplete: false,
      }));
    } finally {
      releaseSnapshot();
      globalThis.chrome.storage.local.get = originalGet;
    }
  });

  it('keeps both history entries when terminal events arrive together', async () => {
    const batchId = await begin(2);
    await track(batchId, 201);
    await track(batchId, 202);
    await finishDownloadBatchRegistration(batchId);
    const originalSet = globalThis.chrome.storage.local.set;
    let delayedHistoryWrite = false;
    globalThis.chrome.storage.local.set = async (items) => {
      if ('downloadHistory' in items && !delayedHistoryWrite) {
        delayedHistoryWrite = true;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return originalSet(structuredClone(items));
    };

    try {
      await Promise.all([
        fireChanged({ id: 201, state: { current: 'complete' } }),
        fireChanged({ id: 202, state: { current: 'complete' } }),
      ]);
    } finally {
      globalThis.chrome.storage.local.set = originalSet;
    }

    const ids = globalThis.chrome.storage.local._data().downloadHistory
      .map((entry) => entry.downloadId)
      .sort((a, b) => a - b);
    expect(ids).toEqual([201, 202]);
  });

  it('serializes a history clear after an in-flight terminal write', async () => {
    const batchId = await begin();
    await track(batchId, 203);
    await finishDownloadBatchRegistration(batchId);
    const originalGet = globalThis.chrome.storage.local.get;
    let releaseHistoryRead;
    let historyReadStarted;
    const historyRead = new Promise((resolve) => { historyReadStarted = resolve; });
    const readBlocked = new Promise((resolve) => { releaseHistoryRead = resolve; });
    globalThis.chrome.storage.local.get = async (keys) => {
      const result = await originalGet(keys);
      if (keys && typeof keys === 'object' && 'downloadHistory' in keys) {
        historyReadStarted();
        await readBlocked;
      }
      return result;
    };

    try {
      const completion = fireChanged({ id: 203, state: { current: 'complete' } });
      await historyRead;
      const clearing = clearDownloadHistory();
      releaseHistoryRead();
      await Promise.all([completion, clearing]);
      expect(globalThis.chrome.storage.local._data().downloadHistory).toEqual([]);
    } finally {
      releaseHistoryRead();
      globalThis.chrome.storage.local.get = originalGet;
    }
  });

  it('serializes a history clear after terminal settlement starts', async () => {
    const batchId = await begin();
    await track(batchId, 205);
    await finishDownloadBatchRegistration(batchId);
    const originalGet = globalThis.chrome.storage.local.get;
    let releasePendingRead;
    let pendingReadStarted;
    const pendingRead = new Promise((resolve) => { pendingReadStarted = resolve; });
    const readBlocked = new Promise((resolve) => { releasePendingRead = resolve; });
    let blockPendingRead = true;
    globalThis.chrome.storage.local.get = async (keys) => {
      const result = await originalGet(keys);
      if (blockPendingRead && keys && typeof keys === 'object'
          && PENDING_KEY in keys && !(BATCH_KEY in keys)) {
        blockPendingRead = false;
        pendingReadStarted();
        await readBlocked;
      }
      return result;
    };

    try {
      const completion = fireChanged({ id: 205, state: { current: 'complete' } });
      await pendingRead;
      const clearing = clearDownloadHistory();
      releasePendingRead();
      await Promise.all([completion, clearing]);
      expect(globalThis.chrome.storage.local._data().downloadHistory).toEqual([]);
    } finally {
      releasePendingRead();
      globalThis.chrome.storage.local.get = originalGet;
    }
  });

  it('does not double-count a transfer when terminal catch-up fails after staging', async () => {
    const batchId = await begin();
    globalThis.chrome.downloads.search = async ({ id }) => [{ id, state: 'complete' }];
    const originalGet = globalThis.chrome.storage.local.get;
    let rejectPendingRead = true;
    globalThis.chrome.storage.local.get = async (keys) => {
      if (rejectPendingRead && keys && typeof keys === 'object'
          && PENDING_KEY in keys && !(BATCH_KEY in keys)) {
        rejectPendingRead = false;
        throw new Error('lifecycle lookup unavailable');
      }
      return originalGet(keys);
    };

    try {
      await expect(track(batchId, 206)).resolves.toBe('history_failed');
      await finishDownloadBatchRegistration(batchId);
      const staged = await originalGet({ [PENDING_KEY]: {}, [BATCH_KEY]: {} });
      expect(staged[BATCH_KEY][batchId]).toEqual(expect.objectContaining({
        total: 1,
        completed: 0,
        failed: 0,
      }));
    } finally {
      globalThis.chrome.storage.local.get = originalGet;
    }

    await reconcilePendingDownloads();
    const settled = await originalGet({ [PENDING_KEY]: {}, [BATCH_KEY]: {} });
    expect(settled[PENDING_KEY]).toEqual({});
    expect(settled[BATCH_KEY]).toEqual({});
    expect(globalThis.chrome.storage.local._data().downloadHistory).toHaveLength(1);
    expect(notifications).toContain('Downloaded 1 file from Facebook.');
  });

  it('keeps a completed transfer successful when history storage fails', async () => {
    const batchId = await begin();
    await track(batchId, 204);
    await finishDownloadBatchRegistration(batchId);
    const originalSet = globalThis.chrome.storage.local.set;
    globalThis.chrome.storage.local.set = async (items) => {
      if ('downloadHistory' in items) throw new Error('history unavailable');
      return originalSet(items);
    };

    try {
      await fireChanged({ id: 204, state: { current: 'complete' } });
      expect(notifications).toContain('Downloaded 1 file from Facebook.');
    } finally {
      globalThis.chrome.storage.local.set = originalSet;
    }
  });

  it('reports completed and failed counts from terminal outcomes for a mixed batch', async () => {
    const batchId = await begin(3);
    await track(batchId, 106);
    await track(batchId, 107);
    await markDownloadStartFailed(batchId);
    await finishDownloadBatchRegistration(batchId);

    await fireChanged({ id: 106, state: { current: 'complete' } });
    globalThis.chrome.downloads.search = async () => [{
      id: 107, state: 'interrupted', canResume: false,
    }];
    await fireChanged({ id: 107, state: { current: 'interrupted' } });

    expect(globalThis.chrome.storage.local._data().downloadHistory).toHaveLength(1);
    expect(notifications).toContain('1 download completed; 2 failed from Facebook.');
  });

  it('stores lifecycle metadata without a media URL', async () => {
    const batchId = await begin();
    await track(batchId, 108);
    await finishDownloadBatchRegistration(batchId);

    const stored = await globalThis.chrome.storage.local.get({
      [PENDING_KEY]: {},
      [BATCH_KEY]: {},
    });
    expect(JSON.stringify(stored)).not.toMatch(/https?:\/\//);
    const session = globalThis.chrome.storage.session._data();
    expect(session[PENDING_KEY]).toBeUndefined();
    expect(session[BATCH_KEY]).toBeUndefined();
  });
});

describe('zip blob revocation lifecycle', () => {
  const KEY = 'pendingBlobRevokes';
  let origSendMessage;
  let origSearch;
  let revoked;

  const fire = async (delta) => {
    for (const fn of globalThis.chrome.downloads.onChanged._listeners) await fn(delta);
  };

  const fireErased = async (downloadId) => {
    for (const fn of globalThis.chrome.downloads.onErased._listeners) await fn(downloadId);
  };

  beforeEach(async () => {
    revoked = [];
    origSendMessage = globalThis.chrome.runtime.sendMessage;
    globalThis.chrome.runtime.sendMessage = async (msg) => {
      if (msg?.action === 'revoke') revoked.push(msg.url);
      return { ok: true };
    };
    origSearch = globalThis.chrome.downloads.search;
    await globalThis.chrome.storage.session.set({ [KEY]: { 7: 'blob:zip-7' } });
  });

  afterEach(async () => {
    globalThis.chrome.runtime.sendMessage = origSendMessage;
    globalThis.chrome.downloads.search = origSearch;
    await globalThis.chrome.storage.session.set({ [KEY]: {} });
  });

  it('revokes a tracked blob with no per-download listener registered', async () => {
    // Only session storage knows about id 7 -- this is the state a restarted
    // service worker wakes up in, where the old per-download listener is gone.
    await fire({ id: 7, state: { current: 'complete' } });
    expect(revoked).toEqual(['blob:zip-7']);
  });

  it('keeps the blob when an interrupted download can still resume', async () => {
    globalThis.chrome.downloads.search = async () => [{ id: 7, canResume: true }];
    await fire({ id: 7, state: { current: 'interrupted' } });
    expect(revoked).toEqual([]);
    const stored = await globalThis.chrome.storage.session.get(KEY);
    expect(stored[KEY]['7']).toBe('blob:zip-7');
  });

  it('revokes when an interrupted download cannot resume', async () => {
    globalThis.chrome.downloads.search = async () => [{
      id: 7,
      state: 'interrupted',
      canResume: false,
    }];
    await fire({ id: 7, state: { current: 'interrupted' } });
    expect(revoked).toEqual(['blob:zip-7']);
  });

  it('revokes an interrupted download whose record is gone', async () => {
    globalThis.chrome.downloads.search = async () => [];
    await fire({ id: 7, state: { current: 'interrupted' } });
    expect(revoked).toEqual(['blob:zip-7']);
  });

  it('keeps an interrupted blob when its download-state query fails', async () => {
    globalThis.chrome.downloads.search = async () => {
      throw new Error('downloads database unavailable');
    };
    await fire({ id: 7, state: { current: 'interrupted' } });
    expect(revoked).toEqual([]);
    const stored = await globalThis.chrome.storage.session.get(KEY);
    expect(stored[KEY]['7']).toBe('blob:zip-7');
  });

  it('revokes when an interrupted download becomes non-resumable without a state delta', async () => {
    globalThis.chrome.downloads.search = async () => [{
      id: 7,
      state: 'interrupted',
      canResume: false,
    }];
    await fire({ id: 7, canResume: { previous: true, current: false } });
    expect(revoked).toEqual(['blob:zip-7']);
  });

  it('revokes when Chrome erases the download record', async () => {
    await fireErased(7);
    expect(revoked).toEqual(['blob:zip-7']);
  });

  it('drops the entry so a repeated event cannot double-revoke', async () => {
    await fire({ id: 7, state: { current: 'complete' } });
    await fire({ id: 7, state: { current: 'complete' } });
    expect(revoked).toEqual(['blob:zip-7']);
  });

  it('ignores downloads it is not tracking', async () => {
    await fire({ id: 999, state: { current: 'complete' } });
    expect(revoked).toEqual([]);
  });
});

describe('pendingBlobRevokes write serialisation (#53)', () => {
  const KEY = 'pendingBlobRevokes';
  let origSearch;

  beforeEach(async () => {
    // Start with the key absent, not seeded to {}. A fresh worker has no pending
    // map yet, so each caller's `stored || {}` builds its own object -- which is
    // exactly the state an unserialised read-modify-write clobbers. (Seeding {}
    // would instead hand both callers the mock's one shared reference, hiding the
    // race the same way the real structured-clone read would not.)
    await globalThis.chrome.storage.session.remove(KEY);
    // Keep the tracked downloads non-terminal so trackBlobForDownload's
    // terminal-catch-up does not revoke (and delete) the entries under test.
    origSearch = globalThis.chrome.downloads.search;
    globalThis.chrome.downloads.search = async () => [{ id: 1, state: 'in_progress' }];
  });

  afterEach(async () => {
    globalThis.chrome.storage.session._gate(null);
    globalThis.chrome.downloads.search = origSearch;
    await globalThis.chrome.storage.session.remove(KEY);
  });

  // Drive every parked session op forward in waves until both tracks settle.
  // A serialised read-modify-write parks one op per wave, so its second read
  // sees the first write. An unserialised one parks both reads together, both
  // off the same empty map, and the second write clobbers the first entry.
  async function drainUntil(done) {
    let settled = false;
    done.then(() => { settled = true; }, () => { settled = true; });
    for (let i = 0; i < 200 && !settled; i++) {
      for (let t = 0; t < 6; t++) await Promise.resolve();
      parked.splice(0).forEach((release) => release());
    }
    globalThis.chrome.storage.session._gate(null);
    await done;
  }

  let parked;

  it('keeps both blob entries when two tracks race the session map', async () => {
    parked = [];
    // Park each session get/set on a promise the drain loop releases, so the
    // two tracks reach their write windows together instead of the mock
    // resolving each one before the other starts.
    globalThis.chrome.storage.session._gate(() => new Promise((release) => { parked.push(release); }));

    await drainUntil(Promise.all([
      trackBlobForDownload(1, 'blob:one'),
      trackBlobForDownload(2, 'blob:two'),
    ]));

    const stored = (await globalThis.chrome.storage.session.get(KEY))[KEY];
    // Reverting the serialisation in updatePendingBlobs drops one entry here:
    // both tracks read the absent map, and the second write overwrites the first.
    expect(stored).toEqual({ 1: 'blob:one', 2: 'blob:two' });
  });
});

describe('resolveBaseFilename', () => {
  const item = {
    type: 'image',
    filename: 'photo_999_2',
    meta: { postId: '999', username: 'someone', index: 2 },
  };

  // The opt-in is the whole compatibility story: an update must not rename the
  // files of every user who never asked for a template.
  it('keeps the resolver name when no template is configured', () => {
    expect(resolveBaseFilename(item, 'facebook', '', 2)).toBe('photo_999_2');
    expect(resolveBaseFilename(item, 'facebook', undefined, 2)).toBe('photo_999_2');
  });

  it('falls back to platform and index when the resolver named nothing', () => {
    expect(resolveBaseFilename({ type: 'image' }, 'facebook', '', 3)).toBe('facebook_3');
  });

  it('renders a configured template from item.meta', () => {
    expect(resolveBaseFilename(item, 'facebook', '{platform}_{username}_{postId}_{index}', 2))
      .toBe('facebook_someone_999_2');
  });

  it('uses the caller index, not the one on meta', () => {
    // The zip path numbers by position in the archive, which is the number the user
    // sees; meta.index is whatever the resolver happened to assign.
    expect(resolveBaseFilename(item, 'facebook', 'photo_{index}', 7)).toBe('photo_7');
  });

  it('renders a caller-supplied field bag so the filename shares the folder date', () => {
    // The download paths build one bag per file and pass it here and to
    // sanitizeDownloadPath, so both read the same {date} even across local midnight.
    const fields = buildTemplateFields(item, 'facebook', 2, '2020-01-01');
    expect(resolveBaseFilename(item, 'facebook', '{date}_{index}', 2, fields)).toBe('2020-01-01_2');
  });

  it('degrades to a shorter name when the resolver supplies no meta', () => {
    // A template written for a platform that exposes a username must not produce
    // gaps or the literal word undefined on one that does not.
    const bare = { type: 'image', filename: 'photo_1' };
    expect(resolveBaseFilename(bare, 'twitter', '{platform}_{username}_{postId}_{index}', 1))
      .toBe('twitter_1');
  });

  it('falls back rather than returning an empty name', () => {
    // Validation refuses a template that always renders empty, but a single item
    // missing every token it names is normal, and a file called only ".jpg" is not
    // an acceptable result.
    const bare = { type: 'image', filename: 'photo_1' };
    expect(resolveBaseFilename(bare, 'twitter', '{postId}{username}', 1)).toBe('photo_1');
  });

  it('includes the type and a date when asked', () => {
    const out = resolveBaseFilename(item, 'facebook', '{date}_{type}_{postId}', 1);
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2}_image_999$/);
  });
});

describe('formatLocalDate', () => {
  it('formats yyyy-mm-dd with zero padding', () => {
    expect(formatLocalDate(new Date(2026, 0, 5))).toBe('2026-01-05');
    expect(formatLocalDate(new Date(2026, 11, 31))).toBe('2026-12-31');
  });

  // The reason this is not toISOString(): that reports UTC, so an evening download
  // west of UTC lands on tomorrow's date. Late local evening is the case where the
  // two disagree, so it is the case worth pinning.
  it('uses the local day, not the UTC one', () => {
    const lateEvening = new Date(2026, 6, 20, 23, 30);
    expect(formatLocalDate(lateEvening)).toBe('2026-07-20');
    // Asserted as a relationship rather than a fixed string, so this holds in CI
    // whatever timezone the runner is set to.
    if (lateEvening.toISOString().slice(0, 10) !== '2026-07-20') {
      expect(formatLocalDate(lateEvening)).not.toBe(lateEvening.toISOString().slice(0, 10));
    }
  });
});

// The whole download path, from a context-menu click to the metadata staged for
// terminal completion. Chrome's assigned filename must survive this boundary so
// history can use it later without representing an in-progress transfer as done.
describe('context-menu download metadata', () => {
  // The menu ids are private to background.js; this is the "Download this (HD)" one.
  const MENU_DOWNLOAD_SINGLE = 'socialsnag-download-single';
  const PAGE = 'https://www.facebook.com/photo/?fbid=999';

  let origSendMessage;
  let origDownload;
  let origSearch;

  function clickDownload() {
    const [onClicked] = globalThis.chrome.contextMenus.onClicked._listeners;
    return onClicked({ menuItemId: MENU_DOWNLOAD_SINGLE, pageUrl: PAGE }, { id: 1, url: PAGE });
  }

  async function stagedItem() {
    const { pendingDownloadStates = {} } = await globalThis.chrome.storage.local.get({
      pendingDownloadStates: {},
    });
    return Object.values(pendingDownloadStates)[0]?.item;
  }

  beforeEach(async () => {
    globalThis.chrome.storage.sync._reset();
    globalThis.chrome.storage.local._reset();
    origSendMessage = globalThis.chrome.tabs.sendMessage;
    origDownload = globalThis.chrome.downloads.download;
    origSearch = globalThis.chrome.downloads.search;
    // The mock's listener array is shared across the file, so the attach/detach
    // assertions below only mean something from a known-empty start.
    globalThis.chrome.downloads.onChanged._listeners.length = 0;
    await globalThis.chrome.storage.local.remove([
      'pendingDownloadStates',
      'pendingDownloadBatches',
    ]);
    globalThis.chrome.tabs.sendMessage = async () => ({
      platform: 'facebook',
      urls: [{
        url: 'https://scontent.fbcdn.net/v/photo.jpg',
        type: 'image',
        filename: 'facebook_resolver_name',
        meta: { postId: '999' },
      }],
    });
    globalThis.chrome.downloads.download = async () => 7;
  });

  afterEach(async () => {
    globalThis.chrome.tabs.sendMessage = origSendMessage;
    globalThis.chrome.downloads.download = origDownload;
    globalThis.chrome.downloads.search = origSearch;
    globalThis.chrome.storage.sync._reset();
    globalThis.chrome.storage.local._reset();
    await globalThis.chrome.storage.local.remove([
      'pendingDownloadStates',
      'pendingDownloadBatches',
    ]);
  });

  it('stages the templated name, which is the name the file has', async () => {
    await globalThis.chrome.storage.sync.set({ filenameTemplate: '{platform}_{postId}' });
    await clickDownload();

    expect(globalThis.chrome.storage.local._data().downloadHistory).toBeUndefined();
    expect((await stagedItem()).filename).toBe('facebook_999.jpg');
  });

  it('stages the resolver name when no template is configured', async () => {
    await clickDownload();

    expect((await stagedItem()).filename).toBe('facebook_resolver_name.jpg');
  });

  // The name we ask for and the name on disk part company exactly when a template is
  // non-unique: conflictAction:'uniquify' renames the second `facebook_999.jpg` and
  // never tells the requested path. History listing a file that does not exist is the
  // failure this whole return value exists to prevent, so it has to survive the rename.
  it('stages the uniquified name when the requested one was already taken', async () => {
    globalThis.chrome.downloads.search = async () => [
      { filename: '/home/joe/Downloads/SocialSnag/facebook/facebook_999 (1).jpg' },
    ];
    await globalThis.chrome.storage.sync.set({ filenameTemplate: '{platform}_{postId}' });
    await clickDownload();

    expect((await stagedItem()).filename).toBe('facebook_999 (1).jpg');
  });

  it('reads a Windows path back to its basename', async () => {
    globalThis.chrome.downloads.search = async () => [
      { filename: 'C:\\Users\\joe\\Downloads\\SocialSnag\\facebook\\facebook_999 (2).jpg' },
    ];
    await globalThis.chrome.storage.sync.set({ filenameTemplate: '{platform}_{postId}' });
    await clickDownload();

    expect((await stagedItem()).filename).toBe('facebook_999 (2).jpg');
  });

  // Chrome names the file asynchronously, so the lookup can land before there is a
  // name -- and that is likeliest on exactly the collisions above, where a template
  // without {index} sends a whole album at one path. The name arrives on onChanged, so
  // waiting for it is what makes the uniquified name recordable at all.
  it('waits for the name Chrome assigns when the immediate lookup has none', async () => {
    globalThis.chrome.downloads.search = async () => {
      // Fire the way Chrome does: after the lookup, onto the listener already attached.
      queueMicrotask(() => {
        for (const l of [...globalThis.chrome.downloads.onChanged._listeners]) {
          l({
            id: 7,
            filename: { current: '/home/joe/Downloads/SocialSnag/facebook/facebook_999 (1).jpg' },
          });
        }
      });
      return [{ state: 'in_progress' }];
    };
    await globalThis.chrome.storage.sync.set({ filenameTemplate: '{platform}_{postId}' });
    await clickDownload();

    expect((await stagedItem()).filename).toBe('facebook_999 (1).jpg');
  });

  // Attaching after the search would drop a delta that fired in between, and onChanged
  // does not replay -- the wait above would then sit until it timed out and record the
  // wrong name. This ordering is the thing that makes it work.
  it('attaches the filename listener before it looks the download up', async () => {
    let listenersAtSearch = -1;
    globalThis.chrome.downloads.search = async () => {
      listenersAtSearch = Math.max(
        listenersAtSearch,
        globalThis.chrome.downloads.onChanged._listeners.length,
      );
      return [{ filename: '/home/joe/Downloads/SocialSnag/facebook/facebook_999.jpg' }];
    };
    await clickDownload();

    expect(listenersAtSearch).toBe(1);
  });

  // The listener and its timer must not outlive the download. One leaks per item
  // otherwise, which on an album is the whole batch.
  it('detaches the filename listener once it has an answer', async () => {
    globalThis.chrome.downloads.search = async () => [
      { filename: '/home/joe/Downloads/SocialSnag/facebook/facebook_999 (1).jpg' },
    ];
    await clickDownload();

    expect(globalThis.chrome.downloads.onChanged._listeners).toHaveLength(0);
  });

  // A download that fails before Chrome ever names it has no delta coming, so the wait
  // has to end by itself rather than hanging the history write. The requested name is
  // the closest thing left: it differs only where Chrome changed it, and Chrome never
  // got that far.
  it('falls back to the requested name when no name ever arrives', async () => {
    vi.useFakeTimers();
    try {
      globalThis.chrome.downloads.search = async () => [{ state: 'in_progress' }];
      const done = clickDownload();
      await vi.advanceTimersByTimeAsync(5000);
      await done;
    } finally {
      vi.useRealTimers();
    }

    expect((await stagedItem()).filename).toBe('facebook_resolver_name.jpg');
  });

  // A download Chrome has already given up on will never fire a filename delta, so
  // waiting on one buys nothing and costs the whole timeout -- and the album loop is
  // sequential, so every item behind it waits too. Real timers here on purpose: if the
  // wait ever came back, this test would take seconds instead of failing on the clock.
  it('does not wait for a name on a download that already failed', async () => {
    let searchCount = 0;
    globalThis.chrome.downloads.search = async () => {
      searchCount += 1;
      return [{ state: searchCount === 1 ? 'interrupted' : 'in_progress' }];
    };
    const startedAt = Date.now();
    await clickDownload();
    const elapsed = Date.now() - startedAt;

    expect((await stagedItem()).filename).toBe('facebook_resolver_name.jpg');
    expect(elapsed).toBeLessThan(500);
  });

  it('falls back to the requested name when the lookup itself fails', async () => {
    globalThis.chrome.downloads.search = async () => { throw new Error('no such id'); };
    await clickDownload();

    expect((await stagedItem()).filename).toBe('facebook_resolver_name.jpg');
  });

  it('accounts for the remaining batch when a later item throws before starting', async () => {
    const originalGet = globalThis.chrome.storage.sync.get;
    let downloadSettingsReads = 0;
    globalThis.chrome.tabs.sendMessage = async () => ({
      platform: 'facebook',
      urls: [
        {
          url: 'https://scontent.fbcdn.net/v/one.jpg',
          type: 'image',
          filename: 'one',
        },
        {
          url: 'https://scontent.fbcdn.net/v/two.jpg',
          type: 'image',
          filename: 'two',
        },
      ],
    });
    globalThis.chrome.storage.sync.get = async (...args) => {
      if (args[0] && typeof args[0] === 'object' && 'downloadPath' in args[0]) {
        downloadSettingsReads += 1;
        if (downloadSettingsReads === 2) throw new Error('settings unavailable');
      }
      return originalGet(...args);
    };

    try {
      await clickDownload();

      const staged = await globalThis.chrome.storage.local.get({
        pendingDownloadBatches: {},
      });
      expect(Object.values(staged.pendingDownloadBatches)).toEqual([
        expect.objectContaining({ total: 2, completed: 0, failed: 1 }),
      ]);

      globalThis.chrome.downloads.search = async () => [{ id: 7, state: 'complete' }];
      await reconcilePendingDownloads();
      const settled = await globalThis.chrome.storage.local.get({
        pendingDownloadBatches: {},
      });
      expect(settled.pendingDownloadBatches).toEqual({});
      expect(globalThis.chrome.storage.local._data().downloadHistory).toHaveLength(1);
    } finally {
      globalThis.chrome.storage.sync.get = originalGet;
    }
  });

  it('reports start before terminal success for a fast context-menu download', async () => {
    const originalNotify = globalThis.chrome.notifications.create;
    const notes = [];
    globalThis.chrome.notifications.create = (options) => notes.push(options.message);
    globalThis.chrome.downloads.search = async () => [{
      id: 7,
      state: 'complete',
      filename: '/downloads/facebook_resolver_name.jpg',
    }];

    try {
      await clickDownload();
    } finally {
      globalThis.chrome.notifications.create = originalNotify;
    }

    expect(notes).toEqual([
      'Download started from facebook.',
      'Downloaded 1 file from Facebook.',
    ]);
  });

  it('records nothing when the download itself fails', async () => {
    globalThis.chrome.downloads.download = async () => { throw new Error('disk full'); };
    await clickDownload();

    expect(globalThis.chrome.storage.local._data().downloadHistory).toBeUndefined();
  });

  it('does not print media urls when every download fails', async () => {
    // This is the console line a user is most likely to be reading, and pasting
    // into a bug report, at the moment a download breaks -- so it is where the
    // no-url promise in options actually gets tested.
    const warnings = [];
    vi.spyOn(console, 'warn').mockImplementation((...args) => warnings.push(args));
    globalThis.chrome.downloads.download = async () => { throw new Error('disk full'); };

    await clickDownload();

    const printed = JSON.stringify(warnings);
    expect(printed).not.toMatch(/https?:\/\//);
    expect(printed).not.toMatch(/fbcdn|cdninstagram|twimg|bsky/);
    expect(printed).toContain('facebook_resolver_name');
  });
});

describe('resolveViaApi miss classification', () => {
  // The debug trace exists so a failed download names its own cause. Getting the
  // cause wrong is worse than staying quiet, because it sends the reader after a
  // parsing bug that is not there -- so each of the three misses is pinned here.
  // Without these, deleting one `foundId = true` line leaves the suite green.
  let logged;

  beforeEach(async () => {
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((line) => logged.push(line));
    globalThis.chrome.storage.sync._reset();
    await globalThis.chrome.storage.sync.set({ resolverDebug: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.resetFetch();
    globalThis.chrome.storage.sync._reset();
  });

  const dispatchLine = () => logged.find((l) => l.includes('api-dispatch'));

  it('says there is no api path at all for a platform that has none', async () => {
    expect((await resolveViaApi('bluesky', 'https://bsky.app/profile/a/post/b')).item).toBeNull();
    expect(dispatchLine()).toBe('socialsnag[bluesky] api-dispatch: empty (no api path for platform)');
  });

  it('blames the url only when the url really carries no id', async () => {
    expect((await resolveViaApi('twitter', 'https://x.com/someone')).item).toBeNull();
    expect(dispatchLine()).toBe('socialsnag[twitter] api-dispatch: empty (no id in url)');
  });

  it('does not blame the url when the id was found but the api had no video', async () => {
    // An image-only tweet: the id parsed fine, the syndication response simply
    // carries no video media. Reporting this as a url problem was the bug.
    globalThis.installFetch(() => ({ status: 200, json: { mediaDetails: [] } }));

    expect((await resolveViaApi('twitter', 'https://x.com/a/status/123')).item).toBeNull();
    expect(dispatchLine()).toBe('socialsnag[twitter] api-dispatch: empty (id found, no video from api)');
  });

  it('reports the hit without a miss line when the api does return a video', async () => {
    globalThis.installFetch(() => ({
      status: 200,
      json: {
        mediaDetails: [{
          type: 'video',
          video_info: { variants: [{ content_type: 'video/mp4', url: 'https://video.twimg.com/x.mp4', bitrate: 832000 }] },
        }],
      },
    }));

    const result = await resolveViaApi('twitter', 'https://x.com/a/status/123');
    expect(result.item?.url).toBe('https://video.twimg.com/x.mp4');
    expect(result.item?.meta).toEqual({ postId: '123', username: 'a' });
    expect(dispatchLine()).toBe('socialsnag[twitter] api-dispatch: ok (1 item)');
  });

  it('keeps Instagram API metadata on the resolved video item', async () => {
    globalThis.installFetch(() => ({
      status: 200,
      json: {
        items: [{
          user: { username: 'reliable_user' },
          video_versions: [{
            url: 'https://cdn.cdninstagram.com/video.mp4',
            width: 1080,
          }],
        }],
      },
    }));

    const result = await resolveViaApi('instagram', 'https://www.instagram.com/reel/ABC/');

    expect(result.item?.meta).toEqual({ postId: 'ABC', username: 'reliable_user' });
  });

  it('stays silent when the user has not enabled debug', async () => {
    globalThis.chrome.storage.sync._reset();
    await resolveViaApi('bluesky', 'https://bsky.app/profile/a/post/b');
    expect(logged).toEqual([]);
  });
});

const LANDING_PAGE_SENDER = {
  origin: 'https://jamditis.github.io',
  url: 'https://jamditis.github.io/socialsnag/',
};

function sendExternal(request, sender = LANDING_PAGE_SENDER) {
  const handler = chrome.runtime.onMessageExternal._listeners[0];
  return new Promise((resolve) => {
    const keepOpen = handler(request, sender, resolve);
    expect(keepOpen).toBe(true);
  });
}

function settleWithin(promise, timeoutMs = 30) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    promise.then(
      (result) => {
        clearTimeout(timer);
        resolve({ result });
      },
      (error) => {
        clearTimeout(timer);
        resolve({ error });
      },
    );
  });
}

describe('submitted URL external bridge', () => {
  const originalTabs = {
    create: chrome.tabs.create,
    get: chrome.tabs.get,
    remove: chrome.tabs.remove,
    sendMessage: chrome.tabs.sendMessage,
  };
  const originalDownload = chrome.downloads.download;
  const originalSearch = chrome.downloads.search;

  beforeEach(() => {
    chrome.storage.local._reset();
    chrome.storage.sync._reset();
    chrome.tabs.create = originalTabs.create;
    chrome.tabs.get = originalTabs.get;
    chrome.tabs.remove = originalTabs.remove;
    chrome.tabs.sendMessage = originalTabs.sendMessage;
    chrome.downloads.download = originalDownload;
    chrome.downloads.search = originalSearch;
  });

  afterEach(() => {
    resetFetch();
    chrome.tabs.create = originalTabs.create;
    chrome.tabs.get = originalTabs.get;
    chrome.tabs.remove = originalTabs.remove;
    chrome.tabs.sendMessage = originalTabs.sendMessage;
    chrome.downloads.download = originalDownload;
    chrome.downloads.search = originalSearch;
  });

  it('exposes only the exact GitHub Pages path in externally_connectable', () => {
    const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    expect(manifest.externally_connectable).toEqual({
      matches: ['https://jamditis.github.io/socialsnag/*'],
    });
  });

  it('uses a publishable feature version consistently', () => {
    const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const packageLock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));

    expect(manifest.version).toBe('1.4.0');
    expect(packageJson.version).toBe(manifest.version);
    expect(packageLock.version).toBe(manifest.version);
    expect(packageLock.packages[''].version).toBe(manifest.version);
  });

  it.each([
    { origin: 'http://jamditis.github.io', url: 'http://jamditis.github.io/socialsnag/' },
    { origin: 'https://jamditis.github.io', url: 'https://jamditis.github.io/socialsnag-evil/' },
    { origin: 'https://jamditis.github.io', url: 'https://jamditis.github.io/not-socialsnag/' },
    { origin: 'https://jamditis.github.io.evil.test', url: 'https://jamditis.github.io.evil.test/socialsnag/' },
    { origin: 'https://jamditis.github.io:8443', url: 'https://jamditis.github.io:8443/socialsnag/' },
    { origin: 'https://jamditis.github.io', url: 'https://user@jamditis.github.io/socialsnag/' },
  ])('rejects an external sender outside the exact site boundary', async (sender) => {
    const create = vi.fn();
    chrome.tabs.create = create;

    await expect(sendExternal(
      { action: 'downloadSubmittedUrl', url: 'https://x.com/user/status/123' },
      sender,
    )).resolves.toEqual({ ok: false, code: 'invalid_sender', platform: null, count: 0 });
    expect(create).not.toHaveBeenCalled();
  });

  it('accepts the exact origin with a separately validated relative sender path', async () => {
    const create = vi.fn();
    chrome.tabs.create = create;

    await expect(sendExternal(
      { action: 'downloadSubmittedUrl', url: 'https://x.com/settings' },
      { origin: 'https://jamditis.github.io', url: '/socialsnag/index.html' },
    )).resolves.toEqual({ ok: false, code: 'invalid_url', platform: null, count: 0 });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    [{ action: 'other', url: 'https://x.com/user/status/123' }, 'invalid_request'],
    [{ action: 'downloadSubmittedUrl' }, 'invalid_request'],
    [{ action: 'downloadSubmittedUrl', url: 'https://x.com/user/status/123', extra: true }, 'invalid_request'],
    [{ action: 'downloadSubmittedUrl', url: `https://x.com/user/status/${'1'.repeat(2100)}` }, 'invalid_url'],
  ])('rejects an invalid request before opening a tab', async (request, code) => {
    const create = vi.fn();
    chrome.tabs.create = create;

    await expect(sendExternal(request)).resolves.toEqual({
      ok: false,
      code,
      platform: null,
      count: 0,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects malformed and unsupported URLs before opening a tab', async () => {
    const create = vi.fn();
    chrome.tabs.create = create;

    await expect(orchestrateSubmittedDownload('not a url')).resolves.toEqual({
      ok: false, code: 'invalid_url', platform: null, count: 0,
    });
    await expect(orchestrateSubmittedDownload('https://example.com/post/1')).resolves.toEqual({
      ok: false, code: 'unsupported_url', platform: null, count: 0,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ['twitter', 'https://x.com/user/status/123'],
    ['instagram', 'https://www.instagram.com/p/ABC/'],
  ])('stops a submitted %s job when that platform is disabled', async (platform, url) => {
    await chrome.storage.sync.set({ [`platform_${platform}`]: false });
    const submittedFetch = vi.fn();
    chrome.tabs.create = vi.fn();
    chrome.tabs.sendMessage = vi.fn();
    chrome.downloads.download = vi.fn();

    const result = await orchestrateSubmittedDownload(url, { submittedFetch });

    expect(result).toEqual({
      ok: false, code: 'platform_disabled', platform, count: 0,
    });
    expect(submittedFetch).not.toHaveBeenCalled();
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
    expect(chrome.downloads.download).not.toHaveBeenCalled();
  });

  it('downloads Instagram media through the authenticated API without opening a tab', async () => {
    installFetch((url) => url.includes('i.instagram.com') ? {
      status: 200,
      json: { items: [{ carousel_media: [
        igImgSlide('https://cdn.cdninstagram.com/one.jpg'),
        igVidSlide('https://cdn.cdninstagram.com/two.mp4'),
      ] }] },
    } : null);
    const create = vi.fn();
    const download = vi.fn()
      .mockResolvedValueOnce(41)
      .mockResolvedValueOnce(42);
    chrome.tabs.create = create;
    chrome.downloads.download = download;
    chrome.downloads.search = async ({ id }) => [{
      id,
      state: 'complete',
      filename: `/downloads/${id === 41 ? 'one.jpg' : 'two.mp4'}`,
    }];

    const result = await orchestrateSubmittedDownload('https://www.instagram.com/p/ABC/');

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'instagram', count: 2 });
    expect(create).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledTimes(2);
    const { downloadHistory } = await chrome.storage.local.get({ downloadHistory: [] });
    expect(downloadHistory).toHaveLength(2);
    expect(downloadHistory.every((entry) => !('url' in entry))).toBe(true);
  });

  it('uses the stored Instagram quality cap for a submitted download', async () => {
    await chrome.storage.sync.set({ downloadQuality: '720' });
    installFetch((url) => url.includes('i.instagram.com') ? {
      status: 200,
      json: { items: [{ image_versions2: { candidates: [
        { url: 'https://cdn.cdninstagram.com/720.jpg', width: 720, height: 720 },
        { url: 'https://cdn.cdninstagram.com/1440.jpg', width: 1440, height: 1440 },
      ] } }] },
    } : null);
    const download = vi.fn(async () => 44);
    chrome.downloads.download = download;
    chrome.downloads.search = async () => [{
      id: 44, state: 'complete', filename: '/downloads/post_ABC.jpg',
    }];

    const result = await orchestrateSubmittedDownload('https://www.instagram.com/p/ABC/');

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'instagram', count: 1 });
    expect(download).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://cdn.cdninstagram.com/720.jpg',
    }));
  });

  it('does not count a submitted download that is already terminally interrupted', async () => {
    installFetch((url) => url.includes('i.instagram.com') ? {
      status: 200,
      json: { items: [{ image_versions2: { candidates: [{
        url: 'https://cdn.cdninstagram.com/failed.jpg',
        width: 1080,
      }] } }] },
    } : null);
    chrome.tabs.create = vi.fn();
    chrome.downloads.download = vi.fn(async () => 120);
    chrome.downloads.search = async () => [{
      id: 120,
      state: 'interrupted',
      canResume: false,
    }];

    const result = await orchestrateSubmittedDownload('https://www.instagram.com/p/ABC/');

    expect(result).toEqual({
      ok: false, code: 'download_failed', platform: 'instagram', count: 0,
    });
    expect(chrome.storage.local._data().downloadHistory).toBeUndefined();
  });

  it('downloads an active Instagram story through the authenticated API without opening a tab', async () => {
    installFetch((url) => {
      if (url.includes('web_profile_info')) {
        return { status: 200, json: { data: { user: { id: '55' } } } };
      }
      if (url.includes('reels_media')) {
        return {
          status: 200,
          json: { reels_media: [{ items: [
            igStoryImg('123', 'https://cdn.cdninstagram.com/story.jpg'),
          ] }] },
        };
      }
      return null;
    });
    chrome.tabs.create = vi.fn();
    chrome.downloads.download = vi.fn(async () => 43);
    chrome.downloads.search = async () => [{
      id: 43, state: 'complete', filename: '/downloads/story_123.jpg',
    }];

    const result = await orchestrateSubmittedDownload(
      'https://www.instagram.com/stories/natgeo/123/',
    );

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'instagram', count: 1 });
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  it('downloads an Instagram highlight through the API, skipping the account lookup', async () => {
    const seen = [];
    installFetch((url) => {
      seen.push(url);
      // A highlight submits its id directly, so the account lookup a story runs
      // first must never fire; fail it loudly to catch a regression.
      if (url.includes('web_profile_info')) return { status: 500, json: {} };
      if (url.includes('reels_media')) {
        return {
          status: 200,
          json: { reels_media: [{ items: [
            igStoryImg('900', 'https://cdn.cdninstagram.com/highlight.jpg'),
          ] }] },
        };
      }
      return null;
    });
    chrome.tabs.create = vi.fn();
    chrome.downloads.download = vi.fn(async () => 44);
    chrome.downloads.search = async () => [{
      id: 44, state: 'complete', filename: '/downloads/story_900.jpg',
    }];

    const result = await orchestrateSubmittedDownload(
      'https://www.instagram.com/stories/highlights/17913491234567890/',
    );

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'instagram', count: 1 });
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(seen.some((u) => u.includes('web_profile_info'))).toBe(false);
  });

  it.each([
    [401, 'auth_required'],
    [429, 'rate_limited'],
  ])('returns a stable Instagram API failure for status %s', async (status, code) => {
    installFetch(() => ({ status, json: {} }));
    chrome.tabs.create = vi.fn();

    const result = await orchestrateSubmittedDownload('https://www.instagram.com/p/ABC/');

    expect(result).toEqual({ ok: false, code, platform: 'instagram', count: 0 });
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  it('downloads multiple tab-resolved files, records history, redacts URLs, and closes the created tab', async () => {
    const remove = vi.fn();
    chrome.tabs.create = vi.fn(async () => ({ id: 77, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 77, status: 'complete', url: 'https://x.com/user/status/123',
    }));
    chrome.tabs.remove = remove;
    chrome.tabs.sendMessage = vi.fn(async () => ({
      platform: 'twitter',
      urls: [
        { url: 'https://pbs.twimg.com/media/one.jpg', type: 'image', filename: 'tweet_1_1' },
        { url: 'https://pbs.twimg.com/media/two.jpg', type: 'image', filename: 'tweet_1_2' },
      ],
    }));
    chrome.downloads.download = vi.fn()
      .mockResolvedValueOnce(51)
      .mockResolvedValueOnce(52);
    chrome.downloads.search = async ({ id }) => [{
      id,
      state: 'complete',
      filename: `/downloads/tweet_${id}.jpg`,
    }];

    const result = await orchestrateSubmittedDownload('https://x.com/user/status/123');

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'twitter', count: 2 });
    expect(Object.keys(result).sort()).toEqual(['code', 'count', 'ok', 'platform']);
    expect(JSON.stringify(result)).not.toContain('x.com/user/status');
    expect(JSON.stringify(result)).not.toContain('twimg.com');
    expect(remove).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(77);
    const { downloadHistory } = await chrome.storage.local.get({ downloadHistory: [] });
    expect(downloadHistory).toHaveLength(2);
  });

  it('uses the stored quality cap for a submitted X video lookup', async () => {
    await chrome.storage.sync.set({ downloadQuality: '720' });
    installFetch((url) => url.includes('syndication.twimg.com') ? {
      status: 200,
      json: { mediaDetails: [{
        type: 'video',
        video_info: { variants: [
          {
            content_type: 'video/mp4',
            bitrate: 2176000,
            url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/1280x720/high.mp4',
          },
          {
            content_type: 'video/mp4',
            bitrate: 832000,
            url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/640x360/mid.mp4',
          },
        ] },
      }] },
    } : null);
    chrome.tabs.create = vi.fn(async () => ({ id: 78, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 78, status: 'complete', url: 'https://x.com/user/status/123',
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({
      platform: 'twitter',
      urls: [{
        type: 'video',
        filename: 'tweet_123',
        tweetId: '123',
        needsVideoLookup: true,
      }],
    }));
    chrome.downloads.download = vi.fn(async () => 53);
    chrome.downloads.search = async () => [{
      id: 53, state: 'complete', filename: '/downloads/tweet_123.mp4',
    }];

    const result = await orchestrateSubmittedDownload('https://x.com/user/status/123');

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'twitter', count: 1 });
    expect(chrome.downloads.download).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/640x360/mid.mp4',
    }));
  });

  it.each([
    ['https://x.com/i/web/status/123', 'https://x.com/user/status/123'],
    ['https://twitter.com/user/status/123', 'https://twitter.com/i/web/status/123'],
  ])('keeps the submitted X post identity across a canonical redirect', async (submitted, finalUrl) => {
    chrome.tabs.create = vi.fn(async () => ({ id: 75, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 75, status: 'complete', url: finalUrl,
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({
      platform: 'twitter',
      urls: [{
        url: 'https://pbs.twimg.com/media/canonical.jpg',
        type: 'image',
        filename: 'tweet_123',
      }],
    }));
    chrome.downloads.download = vi.fn(async () => 49);
    chrome.downloads.search = async () => [{
      id: 49, state: 'complete', filename: '/downloads/tweet_123.jpg',
    }];

    const result = await orchestrateSubmittedDownload(submitted);

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'twitter', count: 1 });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(75, {
      action: 'resolvePage',
      pageUrl: finalUrl,
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(75);
  });

  it('caps a resolved post before downloading', async () => {
    const urls = Array.from({ length: 25 }, (_, index) => ({
      url: `https://pbs.twimg.com/media/${index}.jpg`,
      type: 'image',
      filename: `tweet_${index}`,
    }));
    chrome.tabs.create = vi.fn(async () => ({ id: 76, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 76, status: 'complete', url: 'https://x.com/user/status/123',
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({ platform: 'twitter', urls }));
    chrome.downloads.download = vi.fn(async () => 50);
    chrome.downloads.search = async () => [{
      id: 50, state: 'complete', filename: '/downloads/tweet.jpg',
    }];

    const result = await orchestrateSubmittedDownload('https://x.com/user/status/123');

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'twitter', count: 20 });
    expect(chrome.downloads.download).toHaveBeenCalledTimes(20);
    expect(chrome.tabs.remove).toHaveBeenCalledWith(76);
  });

  it('times out a tab that never completes and still closes it', async () => {
    const remove = vi.fn();
    chrome.tabs.create = vi.fn(async () => ({ id: 78, status: 'loading' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 78, status: 'loading', url: 'https://x.com/user/status/123',
    }));
    chrome.tabs.remove = remove;
    chrome.tabs.sendMessage = vi.fn();

    const result = await orchestrateSubmittedDownload(
      'https://x.com/user/status/123',
      { tabLoadTimeoutMs: 5, retryDelayMs: 0 },
    );

    expect(result).toEqual({
      ok: false, code: 'resolution_timeout', platform: 'twitter', count: 0,
    });
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith(78);
  });

  it('retries while SPA media renders, then downloads the resolved item', async () => {
    chrome.tabs.create = vi.fn(async () => ({ id: 79, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 79,
      status: 'complete',
      url: 'https://bsky.app/profile/a.bsky.social/post/3abc',
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn()
      .mockRejectedValueOnce(new Error('content script not ready'))
      .mockResolvedValueOnce({ urls: [], platform: 'bluesky' })
      .mockResolvedValueOnce({
        urls: [{
          url: 'https://cdn.bsky.app/img/feed_fullsize/plain/did:plc:a/bafk@jpeg',
          type: 'image',
          filename: 'post_3abc',
        }],
        platform: 'bluesky',
      });
    chrome.downloads.download = vi.fn(async () => 61);
    chrome.downloads.search = async () => [{
      id: 61, state: 'complete', filename: '/downloads/post_3abc.jpg',
    }];

    const result = await orchestrateSubmittedDownload(
      'https://bsky.app/profile/a.bsky.social/post/3abc',
      { resolveAttempts: 3, retryDelayMs: 0 },
    );

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'bluesky', count: 1 });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(3);
    expect(chrome.tabs.sendMessage).toHaveBeenLastCalledWith(79, {
      action: 'resolvePage',
      pageUrl: 'https://bsky.app/profile/a.bsky.social/post/3abc',
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(79);
  });

  it('resolves a Facebook share URL through its validated canonical redirect URL', async () => {
    const finalUrl = 'https://www.facebook.com/example/posts/9876543210/?mibextid=abc';
    chrome.tabs.create = vi.fn(async () => ({ id: 85, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({ id: 85, status: 'complete', url: finalUrl }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({
      platform: 'facebook',
      urls: [{
        url: 'https://scontent.xx.fbcdn.net/9876543210.jpg',
        type: 'image',
        filename: 'photo_9876543210',
      }],
    }));
    chrome.downloads.download = vi.fn(async () => 86);
    chrome.downloads.search = async () => [{
      id: 86, state: 'complete', filename: '/downloads/photo_9876543210.jpg',
    }];

    const result = await orchestrateSubmittedDownload(
      'https://www.facebook.com/share/p/AbC_def-123/',
    );

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'facebook', count: 1 });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(85, {
      action: 'resolvePage',
      pageUrl: finalUrl,
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(85);
  });

  it('keeps a modern Facebook photo URL anchored through its canonical redirect', async () => {
    const submitted = 'https://www.facebook.com/photo/?fbid=1234567890';
    const finalUrl = 'https://www.facebook.com/example/photos/a.42/1234567890/';
    chrome.tabs.create = vi.fn(async () => ({ id: 86, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({ id: 86, status: 'complete', url: finalUrl }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({
      platform: 'facebook',
      urls: [{
        url: 'https://scontent.xx.fbcdn.net/1234567890.jpg',
        type: 'image',
        filename: 'photo_1234567890',
      }],
    }));
    chrome.downloads.download = vi.fn(async () => 87);
    chrome.downloads.search = async () => [{
      id: 87, state: 'complete', filename: '/downloads/photo_1234567890.jpg',
    }];

    const result = await orchestrateSubmittedDownload(submitted);

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'facebook', count: 1 });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(86, {
      action: 'resolvePage',
      pageUrl: finalUrl,
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(86);
  });

  it.each([
    {
      submitted: 'https://x.com/user/status/123',
      finalUrl: 'https://x.com/other/status/999',
      platform: 'twitter',
    },
    {
      submitted: 'https://x.com/i/web/status/123',
      finalUrl: 'https://x.com/other/status/999',
      platform: 'twitter',
    },
    {
      submitted: 'https://www.facebook.com/example/posts/111/',
      finalUrl: 'https://www.facebook.com/example/posts/222/',
      platform: 'facebook',
    },
    {
      submitted: 'https://bsky.app/profile/alice.bsky.social/post/3loriginal',
      finalUrl: 'https://bsky.app/profile/other.bsky.social/post/3ldifferent',
      platform: 'bluesky',
    },
  ])('rejects same-platform substitution of the submitted $platform post', async ({
    submitted,
    finalUrl,
    platform,
  }) => {
    chrome.tabs.create = vi.fn(async () => ({ id: 88, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({ id: 88, status: 'complete', url: finalUrl }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({ urls: [], platform }));

    const result = await orchestrateSubmittedDownload(submitted, { resolveAttempts: 1 });

    expect(result).toEqual({
      ok: false, code: 'access_or_unavailable', platform, count: 0,
    });
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).toHaveBeenCalledWith(88);
  });

  it('resolves a Bluesky DID through AppView and keeps its canonical handle internal', async () => {
    const submitted = 'https://bsky.app/profile/did:plc:abc123/post/3lrequested';
    const profileFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ handle: 'alice.bsky.social' }),
    }));
    chrome.tabs.create = vi.fn(async () => ({ id: 89, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 89, status: 'complete', url: submitted,
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({
      platform: 'bluesky',
      urls: [{
        url: 'https://cdn.bsky.app/img/feed_fullsize/plain/did:plc:abc123/3lrequested@jpeg',
        type: 'image',
        filename: 'post_3lrequested',
      }],
    }));
    chrome.downloads.download = vi.fn(async () => 90);
    chrome.downloads.search = async () => [{
      id: 90, state: 'complete', filename: '/downloads/post_3lrequested.jpg',
    }];

    const result = await orchestrateSubmittedDownload(submitted, { profileFetch });

    expect(result).toEqual({ ok: true, code: 'ok', platform: 'bluesky', count: 1 });
    expect(profileFetch).toHaveBeenCalledWith(
      'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=did%3Aplc%3Aabc123',
      expect.objectContaining({
        credentials: 'omit',
        signal: expect.any(AbortSignal),
      }),
    );
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(89, {
      action: 'resolvePage',
      pageUrl: submitted,
      canonicalHandle: 'alice.bsky.social',
    });
    expect(JSON.stringify(result)).not.toContain('alice.bsky.social');
    expect(chrome.tabs.remove).toHaveBeenCalledWith(89);
  });

  it.each([
    { ok: false, status: 503, json: async () => ({}) },
    { ok: true, status: 200, json: async () => ({ handle: 'not a handle' }) },
  ])('reports an unavailable DID profile lookup without opening a tab', async (response) => {
    const profileFetch = vi.fn(async () => response);
    chrome.tabs.create = vi.fn();
    chrome.tabs.sendMessage = vi.fn();

    const result = await orchestrateSubmittedDownload(
      'https://bsky.app/profile/did:plc:abc123/post/3lrequested',
      { profileFetch },
    );

    expect(result).toEqual({
      ok: false, code: 'access_or_unavailable', platform: 'bluesky', count: 0,
    });
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    {
      platform: 'instagram',
      url: 'https://www.instagram.com/p/ABC/',
      fetchOption: 'submittedFetch',
      replaceGlobalFetch: true,
    },
    {
      platform: 'bluesky',
      url: 'https://bsky.app/profile/did:plc:abc123/post/3lrequested',
      fetchOption: 'profileFetch',
      replaceGlobalFetch: false,
    },
  ])('aborts a never-settling submitted $platform fetch at its hard deadline', async ({
    platform,
    url,
    fetchOption,
    replaceGlobalFetch,
  }) => {
    const originalFetch = globalThis.fetch;
    let releaseFetch;
    let receivedSignal;
    const neverFetch = vi.fn((_url, init) => {
      receivedSignal = init?.signal;
      return new Promise((resolve) => { releaseFetch = resolve; });
    });
    if (replaceGlobalFetch) globalThis.fetch = neverFetch;

    try {
      const operation = orchestrateSubmittedDownload(url, {
        operationTimeoutMs: 5,
        [fetchOption]: neverFetch,
      });
      const settled = await settleWithin(operation);
      releaseFetch?.({ ok: false, status: 503, json: async () => ({}) });
      if (!settled) await operation;

      expect(settled?.result).toEqual({
        ok: false, code: 'resolution_timeout', platform, count: 0,
      });
      expect(receivedSignal?.aborted).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('aborts a stalled submitted X video lookup, closes the tab, and accepts the next job', async () => {
    const originalFetch = globalThis.fetch;
    const nativeSetTimeout = globalThis.setTimeout;
    let releaseFetch;
    let receivedSignal;
    const neverFetch = vi.fn((_url, init) => {
      receivedSignal = init?.signal;
      return new Promise((resolve) => { releaseFetch = resolve; });
    });
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback, delay, ...args) => (
        nativeSetTimeout(callback, delay === 15000 ? 5 : delay, ...args)
      ));
    globalThis.fetch = neverFetch;
    chrome.tabs.create = vi.fn()
      .mockResolvedValueOnce({ id: 92, status: 'complete' })
      .mockResolvedValueOnce({ id: 93, status: 'complete' });
    chrome.tabs.get = vi.fn(async (id) => ({
      id,
      status: 'complete',
      url: `https://x.com/user/status/${id === 92 ? '123' : '456'}`,
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn()
      .mockResolvedValueOnce({
        platform: 'twitter',
        urls: [{
          type: 'video',
          filename: 'tweet_123',
          tweetId: '123',
          needsVideoLookup: true,
        }],
      })
      .mockResolvedValueOnce({
        platform: 'twitter',
        urls: [{
          url: 'https://pbs.twimg.com/media/next.jpg',
          type: 'image',
          filename: 'tweet_456',
        }],
      });
    chrome.downloads.download = vi.fn(async () => 94);
    chrome.downloads.search = async () => [{
      id: 94, state: 'complete', filename: '/downloads/tweet_456.jpg',
    }];

    try {
      const first = sendExternal({
        action: 'downloadSubmittedUrl',
        url: 'https://x.com/user/status/123',
      });
      const settled = await settleWithin(first);
      if (!settled) {
        releaseFetch?.({ ok: false, status: 503, json: async () => ({}) });
        await first;
      }

      expect(settled?.result).toEqual({
        ok: false, code: 'resolution_timeout', platform: 'twitter', count: 0,
      });
      expect(receivedSignal?.aborted).toBe(true);
      expect(chrome.tabs.remove).toHaveBeenCalledWith(92);

      await expect(sendExternal({
        action: 'downloadSubmittedUrl',
        url: 'https://x.com/user/status/456',
      })).resolves.toEqual({
        ok: true, code: 'ok', platform: 'twitter', count: 1,
      });
      expect(chrome.tabs.remove).toHaveBeenCalledWith(93);
      expect(chrome.downloads.download).toHaveBeenCalledOnce();
    } finally {
      globalThis.fetch = originalFetch;
      timeoutSpy.mockRestore();
    }
  });

  it('reports a partial result when a submitted X video lookup times out after an image', async () => {
    let releaseFetch;
    let receivedSignal;
    const neverFetch = vi.fn((_url, init) => {
      receivedSignal = init?.signal;
      return new Promise((resolve) => { releaseFetch = resolve; });
    });
    chrome.tabs.create = vi.fn(async () => ({ id: 95, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 95, status: 'complete', url: 'https://x.com/user/status/123',
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({
      platform: 'twitter',
      urls: [
        {
          url: 'https://pbs.twimg.com/media/one.jpg',
          type: 'image',
          filename: 'tweet_123_1',
        },
        {
          type: 'video',
          filename: 'tweet_123',
          tweetId: '123',
          needsVideoLookup: true,
        },
      ],
    }));
    chrome.downloads.download = vi.fn(async () => 96);
    chrome.downloads.search = async () => [{
      id: 96, state: 'complete', filename: '/downloads/tweet_123_1.jpg',
    }];

    const operation = orchestrateSubmittedDownload(
      'https://x.com/user/status/123',
      { operationTimeoutMs: 5, submittedFetch: neverFetch },
    );
    const settled = await settleWithin(operation);
    if (!settled) {
      releaseFetch?.({ ok: false, status: 503, json: async () => ({}) });
      await operation;
    }

    expect(settled?.result).toEqual({
      ok: false, code: 'download_failed', platform: 'twitter', count: 1,
    });
    expect(receivedSignal?.aborted).toBe(true);
    expect(chrome.tabs.remove).toHaveBeenCalledWith(95);
    expect(chrome.downloads.download).toHaveBeenCalledOnce();
  });

  it.each([
    'https://www.facebook.com/login/',
    'https://example.com/post/1',
    'https://x.com/user/status/123',
  ])('rejects an unavailable or cross-platform final tab URL: %s', async (finalUrl) => {
    chrome.tabs.create = vi.fn(async () => ({ id: 87, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({ id: 87, status: 'complete', url: finalUrl }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({ urls: [], platform: 'facebook' }));

    const result = await orchestrateSubmittedDownload(
      'https://www.facebook.com/share/p/AbC_def-123/',
    );

    expect(result).toEqual({
      ok: false, code: 'access_or_unavailable', platform: 'facebook', count: 0,
    });
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).toHaveBeenCalledWith(87);
  });

  it('reports access or unavailable for an empty page without claiming an auth cause', async () => {
    chrome.tabs.create = vi.fn(async () => ({ id: 80, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 80,
      status: 'complete',
      url: 'https://www.facebook.com/example/posts/123',
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({ urls: [], platform: 'facebook' }));

    const result = await orchestrateSubmittedDownload(
      'https://www.facebook.com/example/posts/123',
      { resolveAttempts: 2, retryDelayMs: 0 },
    );

    expect(result).toEqual({
      ok: false, code: 'access_or_unavailable', platform: 'facebook', count: 0,
    });
    expect(result.code).not.toBe('auth_required');
    expect(chrome.tabs.remove).toHaveBeenCalledWith(80);
  });

  it('reports resolution timeout when the content script never becomes available', async () => {
    chrome.tabs.create = vi.fn(async () => ({ id: 81, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 81, status: 'complete', url: 'https://x.com/user/status/123',
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => { throw new Error('no receiver'); });

    const result = await orchestrateSubmittedDownload(
      'https://x.com/user/status/123',
      { resolveAttempts: 2, retryDelayMs: 0 },
    );

    expect(result).toEqual({
      ok: false, code: 'resolution_timeout', platform: 'twitter', count: 0,
    });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(2);
    expect(chrome.tabs.remove).toHaveBeenCalledWith(81);
  });

  it('times out a never-settling resolver message and closes its temporary tab', async () => {
    let releaseMessage;
    chrome.tabs.create = vi.fn(async () => ({ id: 91, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 91, status: 'complete', url: 'https://x.com/user/status/123',
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(() => new Promise((resolve) => {
      releaseMessage = resolve;
    }));

    const operation = orchestrateSubmittedDownload(
      'https://x.com/user/status/123',
      { operationTimeoutMs: 5, resolveAttempts: 1 },
    );
    const settled = await settleWithin(operation);
    releaseMessage?.({ urls: [], platform: 'twitter' });
    if (!settled) await operation;

    expect(settled?.result).toEqual({
      ok: false, code: 'resolution_timeout', platform: 'twitter', count: 0,
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(91);
  });

  it('reports a partial download failure with only the successful count and closes the tab', async () => {
    chrome.tabs.create = vi.fn(async () => ({ id: 82, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 82,
      status: 'complete',
      url: 'https://www.facebook.com/example/posts/123',
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({
      platform: 'facebook',
      urls: [
        { url: 'https://scontent.xx.fbcdn.net/one.jpg', type: 'image', filename: 'one' },
        { url: 'https://scontent.xx.fbcdn.net/two.jpg', type: 'image', filename: 'two' },
      ],
    }));
    chrome.downloads.download = vi.fn()
      .mockResolvedValueOnce(71)
      .mockRejectedValueOnce(new Error('disk full'));
    chrome.downloads.search = async () => [{
      id: 71, state: 'complete', filename: '/downloads/one.jpg',
    }];

    const result = await orchestrateSubmittedDownload(
      'https://www.facebook.com/example/posts/123',
      { retryDelayMs: 0 },
    );

    expect(result).toEqual({
      ok: false, code: 'download_failed', platform: 'facebook', count: 1,
    });
    const { downloadHistory } = await chrome.storage.local.get({ downloadHistory: [] });
    expect(downloadHistory).toHaveLength(1);
    expect(chrome.tabs.remove).toHaveBeenCalledWith(82);
  });

  it('reports a started download separately when history recording fails', async () => {
    const originalSet = chrome.storage.local.set;
    chrome.tabs.create = vi.fn(async () => ({ id: 84, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 84, status: 'complete', url: 'https://x.com/user/status/123',
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({
      platform: 'twitter',
      urls: [{ url: 'https://pbs.twimg.com/media/one.jpg', type: 'image', filename: 'one' }],
    }));
    chrome.downloads.download = vi.fn(async () => 85);
    chrome.downloads.search = async () => [{
      id: 85, state: 'complete', filename: '/downloads/one.jpg',
    }];
    chrome.storage.local.set = vi.fn(async (items) => {
      if ('downloadHistory' in items) throw new Error('storage unavailable');
      return originalSet(items);
    });

    try {
      const result = await orchestrateSubmittedDownload('https://x.com/user/status/123');
      expect(result).toEqual({
        ok: false, code: 'history_failed', platform: 'twitter', count: 1,
      });
      expect(chrome.tabs.remove).toHaveBeenCalledWith(84);
    } finally {
      chrome.storage.local.set = originalSet;
    }
  });

  it('starts the download when lifecycle storage initialization fails', async () => {
    const originalSet = chrome.storage.local.set;
    chrome.tabs.create = vi.fn(async () => ({ id: 86, status: 'complete' }));
    chrome.tabs.get = vi.fn(async () => ({
      id: 86, status: 'complete', url: 'https://x.com/user/status/123',
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({
      platform: 'twitter',
      urls: [{ url: 'https://pbs.twimg.com/media/one.jpg', type: 'image', filename: 'one' }],
    }));
    chrome.downloads.download = vi.fn(async () => 87);
    chrome.downloads.search = async () => [{
      id: 87, state: 'in_progress', filename: '/downloads/one.jpg',
    }];
    chrome.storage.local.set = vi.fn(async (items) => {
      if ('pendingDownloadBatches' in items) throw new Error('lifecycle unavailable');
      return originalSet(items);
    });

    try {
      const result = await orchestrateSubmittedDownload('https://x.com/user/status/123');
      expect(chrome.downloads.download).toHaveBeenCalledOnce();
      expect(result).toEqual({
        ok: false, code: 'history_failed', platform: 'twitter', count: 1,
      });
      expect(chrome.tabs.remove).toHaveBeenCalledWith(86);
    } finally {
      chrome.storage.local.set = originalSet;
    }
  });

  it('rejects a concurrent valid job with busy', async () => {
    let releaseCreate;
    chrome.tabs.create = vi.fn(() => new Promise((resolve) => { releaseCreate = resolve; }));
    chrome.tabs.get = vi.fn(async (id) => ({
      id, status: 'complete', url: 'https://x.com/user/status/123',
    }));
    chrome.tabs.remove = vi.fn();
    chrome.tabs.sendMessage = vi.fn(async () => ({
      platform: 'twitter',
      urls: [{ url: 'https://pbs.twimg.com/media/one.jpg', type: 'image', filename: 'one' }],
    }));
    chrome.downloads.download = vi.fn(async () => 91);
    chrome.downloads.search = async () => [{
      id: 91, state: 'complete', filename: '/downloads/one.jpg',
    }];

    const first = sendExternal({
      action: 'downloadSubmittedUrl',
      url: 'https://x.com/user/status/123',
    });
    await Promise.resolve();
    const second = await sendExternal({
      action: 'downloadSubmittedUrl',
      url: 'https://x.com/user/status/456',
    });

    expect(second).toEqual({ ok: false, code: 'busy', platform: 'twitter', count: 0 });
    expect(chrome.tabs.create).toHaveBeenCalledOnce();
    releaseCreate({ id: 83, status: 'complete' });
    await expect(first).resolves.toEqual({ ok: true, code: 'ok', platform: 'twitter', count: 1 });
  });
});

describe('options page platform copy', () => {
  it('does not advertise an available platform as coming soon', () => {
    // LinkedIn has a working toggle in Platform support. A second row still
    // calling it unavailable sends the user who just enabled it looking for a
    // setting that is right above.
    const html = readFileSync(new URL('../src/options.html', import.meta.url), 'utf8');
    const comingSoon = html
      .split('<div class="toggle-row disabled-row">')
      .slice(1)
      .filter((row) => row.includes('Coming soon'));
    expect(comingSoon.length).toBeGreaterThan(0);
    comingSoon.forEach((row) => expect(row).not.toContain('LinkedIn'));
    // The toggle it would contradict.
    expect(html).toContain('id="linkedin-toggle"');
  });
});


describe('whole-highlight context actions', () => {
  afterEach(() => resetFetch());
  it.each(['single', 'all', 'copy'])('handles %s without silently selecting the first item', async (action) => {
    const events = [];
    const permission = vi.spyOn(chrome.permissions, 'request');
    installFetch((url) => url.includes('reels_media')
      ? { status: 200, json: { reels_media: [{ items: [
        igStoryImg('900', 'https://cdn.cdninstagram.com/a.jpg'),
        igStoryImg('901', 'https://cdn.cdninstagram.com/b.jpg'),
      ] }] } } : null);
    const notify = vi.spyOn(chrome.notifications, 'create').mockImplementation((opts) => {
      events.push(opts.message);
    });
    const download = vi.spyOn(chrome.downloads, 'download').mockImplementation(async () => {
      events.push('download');
      return 42;
    });
    const menuItemId = action === 'copy' ? 'socialsnag-copy-url' : `socialsnag-download-${action}`;
    const pageUrl = 'https://www.instagram.com/stories/highlights/7882/';
    try {
      await chrome.contextMenus.onClicked._listeners[0]({ menuItemId, pageUrl }, { id: 1, url: pageUrl });
      if (action === 'copy') {
        expect(download).not.toHaveBeenCalled();
        expect(permission).not.toHaveBeenCalled();
        expect(events[0]).toContain('Open an individual item link');
      } else {
        expect(download).toHaveBeenCalledTimes(2);
        if (action === 'single') expect(events[0]).toContain('Downloading the whole highlight');
        else expect(events).not.toContain('Cannot identify the viewed item. Downloading the whole highlight.');
      }
    } finally { notify.mockRestore(); download.mockRestore(); permission.mockRestore(); }
  });
});
