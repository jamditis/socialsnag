import { describe, it, expect } from 'vitest';
import {
  shortcodeToMediaId,
  pickBestCandidate,
  pickBestVideo,
  selectByQuality,
  qualityPreferenceFromSetting,
} from '../src/platforms/instagram-api.js';

describe('shortcodeToMediaId', () => {
  it('converts a known shortcode to its media id', () => {
    // Cd_ -> deterministic base64url integer
    expect(shortcodeToMediaId('B')).toBe('1');
    expect(shortcodeToMediaId('BA')).toBe('64');
  });
  it('returns null for empty or invalid input', () => {
    expect(shortcodeToMediaId('')).toBeNull();
    expect(shortcodeToMediaId(null)).toBeNull();
    expect(shortcodeToMediaId('has space')).toBeNull();
    expect(shortcodeToMediaId('bad*char')).toBeNull();
  });
});

describe('pickBestCandidate', () => {
  it('returns the largest by area', () => {
    const candidates = [
      { url: 'small', width: 320, height: 320 },
      { url: 'big', width: 1080, height: 1080 },
      { url: 'med', width: 640, height: 640 },
    ];
    expect(pickBestCandidate(candidates)).toBe('big');
  });
  it('returns null for empty/missing', () => {
    expect(pickBestCandidate([])).toBeNull();
    expect(pickBestCandidate(undefined)).toBeNull();
  });
});

describe('pickBestVideo', () => {
  it('returns the widest video version url', () => {
    const versions = [
      { url: 'v480', width: 480 },
      { url: 'v1080', width: 1080 },
    ];
    expect(pickBestVideo(versions)).toBe('v1080');
  });
  it('returns null when none have urls', () => {
    expect(pickBestVideo([{ width: 100 }])).toBeNull();
  });
});

// The quality-selection core behind the resolution picker (#19). The default
// 'largest' path is the historical behavior the pickBest* wrappers already cover
// above; these lock in the resolution-cap path they now delegate to.
describe('selectByQuality', () => {
  const byWidth = (c) => c.width || 0;
  const items = [
    { url: 'w480', width: 480 },
    { url: 'w1080', width: 1080 },
    { url: 'w1440', width: 1440 },
  ];

  it('takes the largest by the size metric by default', () => {
    expect(selectByQuality(items, byWidth)).toBe('w1440');
    expect(selectByQuality(items, byWidth, 'largest')).toBe('w1440');
  });

  it('caps at maxWidth, choosing the largest candidate no wider than the cap', () => {
    expect(selectByQuality(items, byWidth, { maxWidth: 1080 })).toBe('w1080');
    expect(selectByQuality(items, byWidth, { maxWidth: 1200 })).toBe('w1080');
    expect(selectByQuality(items, byWidth, { maxWidth: 2000 })).toBe('w1440');
  });

  it('falls back to the narrowest when every candidate is wider than the cap', () => {
    expect(selectByQuality(items, byWidth, { maxWidth: 240 })).toBe('w480');
  });

  it('ignores a non-numeric maxWidth and stays on the largest', () => {
    expect(selectByQuality(items, byWidth, { maxWidth: 'big' })).toBe('w1440');
  });

  it('returns null for an empty, url-less, or non-array input', () => {
    expect(selectByQuality([], byWidth)).toBeNull();
    expect(selectByQuality([{ width: 100 }], byWidth)).toBeNull();
    expect(selectByQuality(undefined, byWidth)).toBeNull();
  });
});

describe('pickBest* honor a resolution cap', () => {
  it('pickBestCandidate caps by width but still ranks the pool by area', () => {
    const candidates = [
      { url: 'tall1080', width: 1080, height: 1350 },
      { url: 'square1080', width: 1080, height: 1080 },
      { url: 'huge', width: 2048, height: 2048 },
    ];
    // Cap keeps both 1080-wide candidates; area then prefers the taller one.
    expect(pickBestCandidate(candidates, { maxWidth: 1080 })).toBe('tall1080');
  });
  it('pickBestVideo caps by width', () => {
    const versions = [
      { url: 'v480', width: 480 },
      { url: 'v1080', width: 1080 },
    ];
    expect(pickBestVideo(versions, { maxWidth: 720 })).toBe('v480');
  });
  it('falls back to the narrowest by width when all images exceed the cap, not the smallest area', () => {
    // Both exceed a 1000px cap. The narrowest by width (tall, 1200) is the
    // coherent fallback for a width cap, even though wide has the smaller area
    // (1,000,000 vs 1,920,000) and an area-ranked fallback would return it.
    const candidates = [
      { url: 'wide', width: 2000, height: 500 },
      { url: 'tall', width: 1200, height: 1600 },
    ];
    expect(pickBestCandidate(candidates, { maxWidth: 1000 })).toBe('tall');
  });
});

describe('qualityPreferenceFromSetting', () => {
  it('maps supported stored widths to selector caps', () => {
    expect(qualityPreferenceFromSetting('1080')).toEqual({ maxWidth: 1080 });
    expect(qualityPreferenceFromSetting('720')).toEqual({ maxWidth: 720 });
  });

  it('keeps unknown or missing settings on largest', () => {
    expect(qualityPreferenceFromSetting('largest')).toBe('largest');
    expect(qualityPreferenceFromSetting('old-value')).toBe('largest');
    expect(qualityPreferenceFromSetting()).toBe('largest');
  });
});

import { parsePostMedia } from '../src/platforms/instagram-api.js';

const imgSlide = (u) => ({ media_type: 1, image_versions2: { candidates: [{ url: u, width: 1080, height: 1080 }] } });
const vidSlide = (u) => ({ media_type: 2, video_versions: [{ url: u, width: 1080 }] });

describe('parsePostMedia', () => {
  it('parses a single image post', () => {
    const json = { items: [imgSlide('https://cdn.cdninstagram.com/one.jpg')] };
    const out = parsePostMedia(json, 'ABC');
    expect(out).toEqual([{
      url: 'https://cdn.cdninstagram.com/one.jpg',
      type: 'image',
      filename: 'post_ABC',
      index: 1,
      meta: { postId: 'ABC' },
    }]);
  });
  it('parses a single video post', () => {
    const json = { items: [vidSlide('https://cdn.cdninstagram.com/v.mp4')] };
    const out = parsePostMedia(json, 'ABC');
    expect(out).toEqual([{
      url: 'https://cdn.cdninstagram.com/v.mp4',
      type: 'video',
      filename: 'reel_ABC',
      index: 1,
      meta: { postId: 'ABC' },
    }]);
  });
  it('uses the API author only when the post response supplies it', () => {
    const json = {
      items: [{
        ...imgSlide('https://cdn.cdninstagram.com/one.jpg'),
        user: { username: 'reliable_user' },
      }],
    };
    expect(parsePostMedia(json, 'ABC')[0].meta).toEqual({
      postId: 'ABC',
      username: 'reliable_user',
    });
  });
  it('parses a mixed carousel in order', () => {
    const json = { items: [{ carousel_media: [imgSlide('i1'), vidSlide('v2'), imgSlide('i3')] }] };
    const out = parsePostMedia(json, 'XYZ');
    expect(out.map((o) => o.url)).toEqual(['i1', 'v2', 'i3']);
    expect(out.map((o) => o.type)).toEqual(['image', 'video', 'image']);
    expect(out.map((o) => o.filename)).toEqual(['post_XYZ_1', 'post_XYZ_2', 'post_XYZ_3']);
  });
  it('applies a resolution cap to every carousel item', () => {
    const image = {
      image_versions2: { candidates: [
        { url: 'i720', width: 720, height: 720 },
        { url: 'i1440', width: 1440, height: 1440 },
      ] },
    };
    const video = { video_versions: [
      { url: 'v720', width: 720 },
      { url: 'v1080', width: 1080 },
    ] };
    const json = { items: [{ carousel_media: [image, video] }] };

    expect(parsePostMedia(json, 'XYZ', { maxWidth: 720 }).map((item) => item.url))
      .toEqual(['i720', 'v720']);
  });
  it('returns empty array for empty response', () => {
    expect(parsePostMedia({ items: [] }, 'ABC')).toEqual([]);
    expect(parsePostMedia({}, 'ABC')).toEqual([]);
  });
  it('skips a slide with no usable media', () => {
    const json = { items: [{ carousel_media: [imgSlide('i1'), { media_type: 1, image_versions2: { candidates: [] } }] }] };
    expect(parsePostMedia(json, 'X').map((o) => o.url)).toEqual(['i1']);
  });
});

import {
  extractStoryRef,
  extractHighlightRef,
  parseStoryTray,
  mapIgStatusToMessage,
  mapIgStatusToCode,
} from '../src/platforms/instagram-api.js';

describe('extractStoryRef', () => {
  it('parses /stories/user/123/', () => {
    expect(extractStoryRef('/stories/natgeo/1234567890/')).toEqual({ username: 'natgeo', storyId: '1234567890' });
  });
  it('returns null for non-story paths', () => {
    expect(extractStoryRef('/p/ABC/')).toBeNull();
  });
  it('returns null for highlights (not active stories, different API)', () => {
    expect(extractStoryRef('/stories/highlights/99/')).toBeNull();
  });
});

describe('extractHighlightRef', () => {
  it('parses a whole-highlight path with no item id', () => {
    expect(extractHighlightRef('/stories/highlights/17913491234567890/')).toEqual({
      highlightId: '17913491234567890', itemId: null,
    });
  });
  it('parses a single-item highlight path, itemId where storyId sits', () => {
    expect(extractHighlightRef('/stories/highlights/179134/33445566/')).toEqual({
      highlightId: '179134', itemId: '33445566',
    });
  });
  it('returns null for an active story path (that is extractStoryRef territory)', () => {
    // The two guards are complementary: a real /stories/<user>/<id>/ must not be
    // read as a highlight, or a story would route to the highlight resolver.
    expect(extractHighlightRef('/stories/natgeo/1234567890/')).toBeNull();
  });
  it('returns null for a non-story path', () => {
    expect(extractHighlightRef('/p/ABC/')).toBeNull();
  });
});

describe('parseStoryTray', () => {
  const tray = { reels_media: [{ items: [
    { pk: '111', image_versions2: { candidates: [{ url: 'a', width: 1080, height: 1920 }] } },
    { pk: '222', video_versions: [{ url: 'b', width: 720 }] },
  ] }] };
  it('returns all active stories when no storyId', () => {
    const out = parseStoryTray(tray, { username: 'natgeo' });
    expect(out.map((o) => o.url)).toEqual(['a', 'b']);
    expect(out.map((o) => o.type)).toEqual(['image', 'video']);
    expect(out.map((o) => o.meta)).toEqual([
      { postId: '111', username: 'natgeo' },
      { postId: '222', username: 'natgeo' },
    ]);
  });
  it('applies a resolution cap to story images and videos', () => {
    const sizedTray = { reels_media: [{ items: [
      { pk: '111', image_versions2: { candidates: [
        { url: 'i720', width: 720, height: 1280 },
        { url: 'i1080', width: 1080, height: 1920 },
      ] } },
      { pk: '222', video_versions: [
        { url: 'v720', width: 720 },
        { url: 'v1080', width: 1080 },
      ] },
    ] }] };

    expect(parseStoryTray(sizedTray, { preference: { maxWidth: 720 } }).map((item) => item.url))
      .toEqual(['i720', 'v720']);
  });
  it('returns only the matching story when storyId given', () => {
    const out = parseStoryTray(tray, { storyId: '222' });
    expect(out).toHaveLength(1);
    expect(out[0].url).toBe('b');
  });
  it('returns nothing when a single story is not found (never the whole tray)', () => {
    // A stale or expired story URL must not dump every currently-active story.
    expect(parseStoryTray(tray, { storyId: 'nope' })).toEqual([]);
  });
  it('matches a single story by id prefix when pk arrives as a lossy number (#27)', () => {
    // A ~19-digit story pk exceeds Number.MAX_SAFE_INTEGER, so if the API encodes
    // pk as a JSON number it loses its low digits. The id field keeps the full pk
    // as a string (`<pk>_<userid>`), so matching on its prefix rescues the lookup.
    const bigPk = '3210000000000000123';
    const numericPkTray = { reels_media: [{ items: [
      { pk: 3210000000000000123, id: `${bigPk}_55`, image_versions2: { candidates: [{ url: 'x', width: 1080, height: 1920 }] } },
    ] }] };
    // Sanity: the pk genuinely loses precision as a number, so a pk-only match misses.
    expect(String(3210000000000000123)).not.toBe(bigPk);
    const out = parseStoryTray(numericPkTray, { storyId: bigPk });
    expect(out).toHaveLength(1);
    expect(out[0].url).toBe('x');
    // The filename must carry the full lossless pk (from id), not the rounded
    // numeric pk — otherwise the download is misnamed and can collide.
    expect(out[0].filename).toBe(`story_${bigPk}`);
  });
  it('returns empty for empty tray', () => {
    expect(parseStoryTray({ reels_media: [] }, {})).toEqual([]);
  });
  it('parses a highlight-shaped response and filters one item by id (#29)', () => {
    // A highlights reel_ids=highlight:<id> response uses the same reels_media
    // envelope as a story tray, so enumeration and the single-item filter reuse
    // unchanged. The itemId from a /stories/highlights/<id>/<itemId>/ URL is
    // passed as storyId, matching the item's pk.
    const highlight = { reels_media: [{ items: [
      { pk: '900', image_versions2: { candidates: [{ url: 'h0', width: 1080, height: 1920 }] } },
      { pk: '901', video_versions: [{ url: 'h1', width: 720 }] },
    ] }] };
    expect(parseStoryTray(highlight, { username: 'natgeo' }).map((o) => o.url)).toEqual(['h0', 'h1']);
    const one = parseStoryTray(highlight, { storyId: '901' });
    expect(one).toHaveLength(1);
    expect(one[0].url).toBe('h1');
  });
  it('fills meta.username from the reel owner when the caller passes none (#29)', () => {
    // A highlight skips the username -> user-id lookup, so resolveInstagramHighlights
    // calls with no username. The reels_media payload still names the owner, so
    // {username} filename and folder templates must fill from reels_media[0].user.
    const owned = { reels_media: [{
      user: { username: 'natgeo' },
      items: [{ pk: '900', image_versions2: { candidates: [{ url: 'h0', width: 1080, height: 1920 }] } }],
    }] };
    expect(parseStoryTray(owned, {})[0].meta).toEqual({ postId: '900', username: 'natgeo' });
  });
  it('prefers an explicit caller username over the reel owner', () => {
    // A story passes the username it already looked up; that stays authoritative
    // even if the payload's reel user disagrees.
    const owned = { reels_media: [{
      user: { username: 'reel_owner' },
      items: [{ pk: '900', image_versions2: { candidates: [{ url: 'h0', width: 1080, height: 1920 }] } }],
    }] };
    expect(parseStoryTray(owned, { username: 'caller' })[0].meta.username).toBe('caller');
  });
});

describe('mapIgStatusToMessage', () => {
  it('maps known statuses', () => {
    expect(mapIgStatusToMessage(401)).toMatch(/log in/i);
    expect(mapIgStatusToMessage(403)).toMatch(/log in/i);
    expect(mapIgStatusToMessage(429)).toMatch(/too many requests/i);
    expect(mapIgStatusToMessage(404)).toMatch(/expired|not found/i);
  });
  it('falls back for unknown statuses', () => {
    expect(mapIgStatusToMessage(500)).toMatch(/instagram/i);
  });
});

describe('mapIgStatusToCode', () => {
  it.each([
    [401, 'auth_required'],
    [403, 'auth_required'],
    [429, 'rate_limited'],
    [404, 'access_or_unavailable'],
    [0, 'no_media'],
    [500, 'unexpected'],
  ])('maps status %s to %s', (status, code) => {
    expect(mapIgStatusToCode(status)).toBe(code);
  });
});
