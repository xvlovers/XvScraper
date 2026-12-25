#!/usr/bin/env node
'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const SCRAPER_NAME = 'igstalk';
const VERSION = '1.0.0';
const AUTHOR = 'xvlovers';

const DEFAULT_TIMEOUT = 20000;
const MAX_REDIRECTS = 5;
const MAX_BODY = 20 * 1024 * 1024;
const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 24;
const DEFAULT_CONCURRENCY = 2;
const MAX_CONCURRENCY = 4;
const DEFAULT_PROFILE_BASE = 'https://www.instagram.com/';
const DEFAULT_POST_BASE = 'https://www.instagram.com/p/';

const UA_GOOGLEBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const UA_BINGBOT = 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)';

const UA_MAP = {
  googlebot: { name: 'googlebot', value: UA_GOOGLEBOT },
  bingbot: { name: 'bingbot', value: UA_BINGBOT },
};

const USERNAME_RE = /^[A-Za-z0-9._]{1,30}$/;
const RESERVED_PATHS = new Set([
  'p', 'reel', 'reels', 'tv', 'stories', 'explore', 'accounts', 'direct', 'developer', 'developers',
  'about', 'legal', 'api', 'graphql', 'challenge', 'emails', 'session', 'oauth', 'web', 'your_activity',
  'privacy', 'terms', 'help', 'press', 'jobs', 'locations', 'shop', 'music', 'nametag', 'qr',
  'business', 'create', 'email', 'activity', 'invites', 'language', 'security', 'settings', 'connect',
  'connected_accounts', 'threads', 'edits', 'audio', 'effects', 'ar',
]);

const SHORTCODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

class ScraperError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ScraperError';
    this.code = code;
    this.details = details || {};
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asString(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function asBool(value) {
  return typeof value === 'boolean' ? value : null;
}

function toBoolish(value) {
  if (typeof value === 'boolean') return value;
  if (value === 0) return false;
  if (value === 1) return true;
  return null;
}

function toIsoFromUnix(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null;
  try {
    return new Date(seconds * 1000).toISOString();
  } catch (_) {
    return null;
  }
}

function decodeEntities(input) {
  if (typeof input !== 'string' || input.indexOf('&') === -1) return input;
  return input.replace(/&#(x[0-9a-fA-F]+|\d+);/g, (match, body) => {
    try {
      const code = body[0] === 'x' || body[0] === 'X' ? parseInt(body.slice(1), 16) : parseInt(body, 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      return String.fromCodePoint(code);
    } catch (_) {
      return match;
    }
  })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function shortcodeFromPk(pk) {
  if (pk == null) return null;
  const digits = String(pk).trim();
  if (!/^\d+$/.test(digits)) return null;
  try {
    let n = BigInt(digits);
    if (n <= 0n) return null;
    let out = '';
    while (n > 0n) {
      out = SHORTCODE_ALPHABET[Number(n % 64n)] + out;
      n /= 64n;
    }
    return out;
  } catch (_) {
    return null;
  }
}

function extractPolarisPk(value) {
  if (value == null) return null;
  const s = String(value);
  const m = s.match(/^POLARIS_(\d+)$/);
  if (m) return m[1];
  return /^\d+$/.test(s) ? s : null;
}

function mediaTypeName(value) {
  if (value === 1) return 'image';
  if (value === 2) return 'video';
  if (value === 8) return 'carousel';
  return null;
}

function mapNetworkError(err, url) {
  if (err instanceof ScraperError) return err;
  const code = (err && err.code) || '';
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED') {
    return new ScraperError('CONNECTION_RESET', 'Connection reset by server', { url, cause: code });
  }
  if (code === 'ETIMEDOUT') {
    return new ScraperError('TIMEOUT', 'Network connection timed out', { url, cause: code });
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new ScraperError('DNS_ERROR', 'DNS lookup failed', { url, cause: code });
  }
  if (code === 'ECONNREFUSED') {
    return new ScraperError('CONNECTION_REFUSED', 'Connection refused by server', { url, cause: code });
  }
  return new ScraperError('NETWORK_ERROR', (err && err.message) || 'Network request failed', {
    url,
    cause: code || undefined,
  });
}

function requestOnce(urlStr, opts, redirectCount) {
  const options = opts || {};
  const redirects = redirectCount || 0;
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (_) {
      reject(new ScraperError('INVALID_URL', `Invalid URL: ${urlStr}`));
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new ScraperError('INVALID_URL', `Unsupported protocol: ${u.protocol}`));
      return;
    }

    const timeout = options.timeout || DEFAULT_TIMEOUT;
    const headers = {
      'User-Agent': options.ua || UA_GOOGLEBOT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'identity',
      Referer: 'https://www.instagram.com/',
      Connection: 'close',
    };

    const lib = u.protocol === 'http:' ? http : https;
    let settled = false;
    const settleResolve = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const settleReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    let req;
    try {
      req = lib.request(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || undefined,
          path: u.pathname + u.search,
          method: 'GET',
          headers,
        },
        (res) => {
          const status = res.statusCode || 0;
          const location = res.headers.location;

          if ([301, 302, 303, 307, 308].includes(status) && location) {
            res.resume();
            if (redirects >= MAX_REDIRECTS) {
              settleReject(
                new ScraperError('TOO_MANY_REDIRECTS', `Exceeded ${MAX_REDIRECTS} redirects`, { url: urlStr })
              );
              return;
            }
            let nextUrl;
            try {
              nextUrl = new URL(location, u).toString();
            } catch (_) {
              settleReject(new ScraperError('INVALID_REDIRECT', 'Server returned an invalid redirect location', { url: urlStr }));
              return;
            }
            settled = true;
            requestOnce(nextUrl, options, redirects + 1).then(resolve, reject);
            return;
          }

          const chunks = [];
          let total = 0;

          res.on('data', (chunk) => {
            total += chunk.length;
            if (total > MAX_BODY) {
              settleReject(
                new ScraperError('RESPONSE_TOO_LARGE', `Response exceeded ${MAX_BODY} bytes`, { url: urlStr })
              );
              res.destroy();
              return;
            }
            chunks.push(chunk);
          });

          res.on('end', () => {
            settleResolve({
              status,
              body: Buffer.concat(chunks).toString('utf8'),
              headers: res.headers,
              url: u.toString(),
            });
          });

          res.on('error', (err) => settleReject(mapNetworkError(err, urlStr)));
          res.on('aborted', () =>
            settleReject(new ScraperError('CONNECTION_RESET', 'Response was aborted by server', { url: urlStr }))
          );
        }
      );
    } catch (err) {
      settleReject(mapNetworkError(err, urlStr));
      return;
    }

    req.setTimeout(timeout, () => {
      settleReject(
        new ScraperError('TIMEOUT', `Request timed out after ${timeout}ms`, { url: urlStr, timeout })
      );
      req.destroy();
    });
    req.on('error', (err) => settleReject(mapNetworkError(err, urlStr)));
    req.end();
  });
}

function retryDelay(attempt, retryAfter) {
  const parsed = Number(retryAfter);
  if (Number.isFinite(parsed) && parsed >= 0) return Math.min(parsed * 1000, 5000);
  return 400 * Math.pow(2, attempt);
}

async function requestWithRetry(url, opts, retries) {
  const options = opts || {};
  const maxRetries = retries == null ? 1 : retries;
  let attempt = 0;

  for (;;) {
    try {
      const res = await requestOnce(url, options, 0);
      const transient = res.status === 429 || res.status === 408 || res.status >= 500;
      if (transient && attempt < maxRetries) {
        await sleep(retryDelay(attempt, res.headers['retry-after']));
        attempt += 1;
        continue;
      }
      return res;
    } catch (err) {
      const retryable =
        err instanceof ScraperError && ['NETWORK_ERROR', 'TIMEOUT', 'CONNECTION_RESET', 'DNS_ERROR'].includes(err.code);
      if (retryable && attempt < maxRetries) {
        await sleep(retryDelay(attempt));
        attempt += 1;
        continue;
      }
      throw err;
    }
  }
}

function getProfileBase() {
  return process.env.IGSTALK_PROFILE_BASE || DEFAULT_PROFILE_BASE;
}

function getPostBase() {
  return process.env.IGSTALK_POST_BASE || DEFAULT_POST_BASE;
}

function normalizeInput(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;

  const urlLike = /^https?:\/\//i.test(s) || /^(www\.|m\.)?instagram\.com\//i.test(s);
  if (urlLike) {
    const withProto = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    let u;
    try {
      u = new URL(withProto);
    } catch (_) {
      return null;
    }
    const host = u.hostname.toLowerCase().replace(/^(www|m)\./, '');
    if (host !== 'instagram.com') return null;
    let segment;
    try {
      segment = decodeURIComponent(u.pathname.split('/').filter(Boolean)[0] || '');
    } catch (_) {
      return null;
    }
    if (!segment) return null;
    if (RESERVED_PATHS.has(segment.toLowerCase())) return null;
    s = segment;
  } else {
    s = s.replace(/^@+/, '').split(/[?#/]/)[0];
  }

  if (!USERNAME_RE.test(s)) return null;
  if (s.startsWith('.') || s.endsWith('.') || s.includes('..')) return null;
  if (RESERVED_PATHS.has(s.toLowerCase())) return null;
  return s.toLowerCase();
}

function extractMetaTags(html) {
  const out = {};
  const re = /<meta\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const key = tag.match(/\b(?:property|name)=["']([^"']+)["']/i);
    const content = tag.match(/\bcontent=["']([^"']*)["']/i);
    if (key && content) out[key[1].toLowerCase()] = decodeEntities(content[1]);
  }
  return out;
}

function extractTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1].trim()) : null;
}

function parseExactCount(label) {
  if (typeof label !== 'string') return null;
  if (!/^\d[\d,]*$/.test(label)) return null;
  const n = Number(label.replace(/,/g, ''));
  return Number.isSafeInteger(n) ? n : null;
}

function parseOgDescription(desc) {
  const result = { followersLabel: null, followingLabel: null, postsLabel: null, posts: null };
  if (typeof desc !== 'string' || !desc) return result;
  const m = desc.match(/^([\d.,]+[KMB]?)\s+Followers?,\s+([\d.,]+[KMB]?)\s+Following,\s+([\d.,]+[KMB]?)\s+Posts?\b/i);
  if (!m) return result;
  result.followersLabel = m[1];
  result.followingLabel = m[2];
  result.postsLabel = m[3];
  result.posts = parseExactCount(m[3]);
  return result;
}

function parseJsonScripts(html, markers) {
  const scripts = [];
  const re = /<script[^>]*\btype=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const raw = m[1].trim();
    if (!raw) continue;
    if (markers && markers.length && !markers.some((marker) => raw.includes(marker))) continue;
    try {
      scripts.push(JSON.parse(raw));
    } catch (_) {
      /* skip non-JSON blocks */
    }
  }
  return scripts;
}

function walkObjects(root, visit) {
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) {
        const v = cur[i];
        if (v && typeof v === 'object') stack.push(v);
      }
      continue;
    }
    visit(cur);
    const keys = Object.keys(cur);
    for (let i = 0; i < keys.length; i += 1) {
      const v = cur[keys[i]];
      if (v && typeof v === 'object') stack.push(v);
    }
  }
}

function extractProfileBlocks(html) {
  const scripts = parseJsonScripts(html, ['xig_user_by_igid_v2']);
  let basics = null;
  let timeline = null;

  for (const root of scripts) {
    if (basics && timeline) break;
    walkObjects(root, (node) => {
      const candidate = node.xig_user_by_igid_v2;
      if (!candidate || typeof candidate !== 'object') return;
      if (!basics && typeof candidate.follower_count === 'number' && typeof candidate.username === 'string') {
        basics = candidate;
      }
      if (!timeline && candidate.polaris_timeline_connection && typeof candidate.polaris_timeline_connection === 'object') {
        timeline = candidate.polaris_timeline_connection;
      }
    });
  }

  return { basics, timeline };
}

function mapImageCandidates(imageVersions) {
  const list = imageVersions && Array.isArray(imageVersions.candidates) ? imageVersions.candidates : [];
  const out = [];
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const url = asString(c.url);
    if (!url) continue;
    out.push({ url, width: asNumber(c.width), height: asNumber(c.height) });
  }
  return out;
}

function mapAdditionalCandidates(imageVersions) {
  const add = imageVersions && imageVersions.additional_candidates;
  if (!add || typeof add !== 'object') return [];
  const out = [];
  for (const source of Object.keys(add)) {
    const value = add[source];
    if (!value || typeof value !== 'object') continue;
    if (Array.isArray(value.candidates)) {
      for (const c of value.candidates) {
        if (c && asString(c.url)) {
          out.push({ source, url: c.url, width: asNumber(c.width), height: asNumber(c.height) });
        }
      }
    } else if (asString(value.url)) {
      out.push({ source, url: value.url, width: asNumber(value.width), height: asNumber(value.height) });
    }
  }
  return out;
}

function mapVideoVersions(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const v of list) {
    if (!v || typeof v !== 'object') continue;
    const url = asString(v.url);
    if (!url) continue;
    out.push({ type: asNumber(v.type), url });
  }
  return out;
}

function mapUsertags(usertags) {
  const list = usertags && Array.isArray(usertags.in) ? usertags.in : [];
  const out = [];
  for (const tag of list) {
    if (!tag || typeof tag !== 'object') continue;
    const user = tag.user && typeof tag.user === 'object' ? tag.user : {};
    out.push({
      position: Array.isArray(tag.position) ? tag.position : null,
      id: user.id != null ? String(user.id) : null,
      pk: user.pk != null ? String(user.pk) : null,
      username: asString(user.username),
      fullName: asString(user.full_name),
      isVerified: asBool(user.is_verified),
      profilePicUrl: asString(user.profile_pic_url),
    });
  }
  return out;
}

function mapCoauthors(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    out.push({
      id: item.id != null ? String(item.id) : null,
      pk: item.pk != null ? String(item.pk) : null,
      username: asString(item.username),
      fullName: asString(item.full_name),
      isVerified: asBool(item.is_verified),
      profilePicUrl: asString(item.profile_pic_url),
    });
  }
  return out;
}

function mapLocation(location) {
  if (!location || typeof location !== 'object') return null;
  return {
    pk: location.pk != null ? String(location.pk) : null,
    name: asString(location.name),
    address: asString(location.address),
    lat: asNumber(location.lat),
    lng: asNumber(location.lng),
    facebookPlacesId: location.facebook_places_id != null ? String(location.facebook_places_id) : null,
  };
}

function mapMusic(clipsMetadata, seoOriginalAudio) {
  const clips = clipsMetadata && typeof clipsMetadata === 'object' ? clipsMetadata : null;

  if (clips && clips.original_sound_info && typeof clips.original_sound_info === 'object') {
    const orig = clips.original_sound_info;
    const artist = orig.ig_artist && typeof orig.ig_artist === 'object' ? orig.ig_artist : null;
    const consumption = orig.consumption_info && typeof orig.consumption_info === 'object' ? orig.consumption_info : null;
    return {
      type: 'original_audio',
      audioAssetId: orig.audio_asset_id != null ? String(orig.audio_asset_id) : null,
      title: asString(orig.original_audio_title),
      artist: artist ? asString(artist.username) : null,
      artistId: artist && artist.id != null ? String(artist.id) : null,
      isExplicit: asBool(orig.is_explicit),
      shouldMuteAudio: asBool(orig.should_mute_audio),
      shouldMuteAudioReason: consumption ? asString(consumption.should_mute_audio_reason) : null,
      isTrendingInClips: consumption ? asBool(consumption.is_trending_in_clips) : null,
    };
  }

  if (clips && clips.music_info && typeof clips.music_info === 'object') {
    const info = clips.music_info;
    const asset = info.music_asset_info && typeof info.music_asset_info === 'object' ? info.music_asset_info : info;
    const consumption = info.music_consumption_info && typeof info.music_consumption_info === 'object' ? info.music_consumption_info : null;
    const assetId = asset.id != null ? asset.id : asset.audio_id;
    return {
      type: 'licensed_music',
      audioAssetId: assetId != null ? String(assetId) : null,
      title: asString(asset.title),
      subtitle: asString(asset.subtitle),
      artist: asString(asset.display_artist),
      artistId: asset.artist_id != null ? String(asset.artist_id) : null,
      isExplicit: asBool(asset.is_explicit),
      isOriginalAudio: asBool(asset.is_original_audio),
      hasLyrics: asBool(asset.has_lyrics),
      shouldMuteAudio: asBool(asset.should_mute_audio) ?? (consumption ? asBool(consumption.should_mute_audio) : null),
      audioClusterId: asset.audio_cluster_id != null ? String(asset.audio_cluster_id) : null,
    };
  }

  if (seoOriginalAudio && typeof seoOriginalAudio === 'object') {
    return {
      type: 'original_audio',
      audioAssetId: seoOriginalAudio.audio_asset_id != null ? String(seoOriginalAudio.audio_asset_id) : null,
      title: asString(seoOriginalAudio.title),
      artist: null,
      artistId: null,
      isExplicit: null,
      shouldMuteAudio: null,
      shouldMuteAudioReason: null,
      isTrendingInClips: null,
    };
  }

  return null;
}

function mapRelatedTopics(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const topic of list) {
    if (!topic || typeof topic !== 'object') continue;
    out.push({
      topicId: asString(topic.topic_id),
      name: asString(topic.topic_name),
      seoCanonicalUrl: asString(topic.seo_canonical_url),
    });
  }
  return out;
}

function mapCarouselItem(item) {
  if (!item || typeof item !== 'object') return null;
  const pk = item.pk != null ? String(item.pk) : extractPolarisPk(item.id);
  const typename = asString(item.__typename);
  const mt = asNumber(item.media_type) ?? (typename && /Video/i.test(typename) ? 2 : typename && /Image/i.test(typename) ? 1 : null);
  const rawCode = asString(item.code);
  return {
    pk,
    shortcode: rawCode || (pk ? shortcodeFromPk(pk) : null),
    mediaType: mt,
    type: mediaTypeName(mt),
    displayUrl: asString(item.display_uri),
    width: asNumber(item.original_width),
    height: asNumber(item.original_height),
    imageCandidates: mapImageCandidates(item.image_versions2),
    additionalImageCandidates: mapAdditionalCandidates(item.image_versions2),
    videoVersions: mapVideoVersions(item.video_versions),
    accessibilityCaption: asString(item.accessibility_caption),
    hasAudio: asBool(item.has_audio),
    usertags: mapUsertags(item.usertags),
  };
}

function buildMediaBase(node) {
  const pk = node.pk != null ? String(node.pk) : extractPolarisPk(node.id);
  const mt = asNumber(node.media_type);
  const code = shortcodeFromPk(pk);
  const caption = node.caption && typeof node.caption === 'object' ? node.caption : null;
  return {
    pk,
    shortcode: code,
    url: code ? `https://www.instagram.com/p/${code}/` : null,
    mediaType: mt,
    type: mediaTypeName(mt),
    productType: asString(node.product_type),
    isPinned: asBool(node.is_timeline_pinned),
    isEarlyAccess: asBool(node.is_early_access_media),
    caption: caption ? asString(caption.text) : null,
    captionPk: caption && caption.pk != null ? String(caption.pk) : null,
    displayUrl: asString(node.display_uri),
    width: asNumber(node.original_width),
    height: asNumber(node.original_height),
    accessibilityCaption: asString(node.accessibility_caption),
    imageCandidates: mapImageCandidates(node.image_versions2),
    additionalImageCandidates: mapAdditionalCandidates(node.image_versions2),
    carouselItems: Array.isArray(node.carousel_media) ? node.carousel_media.map(mapCarouselItem).filter(Boolean) : [],
  };
}

function buildMediaDetail(obj) {
  const pk = obj.pk != null ? String(obj.pk) : null;
  const code = asString(obj.code) || (pk ? shortcodeFromPk(pk) : null);
  const mt = asNumber(obj.media_type);
  const takenAtUnix = asNumber(obj.taken_at);
  const caption = obj.caption && typeof obj.caption === 'object' ? obj.caption : null;
  return {
    pk,
    shortcode: code,
    url: code ? `https://www.instagram.com/p/${code}/` : null,
    mediaType: mt,
    type: mediaTypeName(mt),
    productType: asString(obj.product_type),
    takenAtUnix,
    takenAt: toIsoFromUnix(takenAtUnix),
    likeCount: asNumber(obj.like_count),
    commentCount: asNumber(obj.comment_count),
    width: asNumber(obj.original_width),
    height: asNumber(obj.original_height),
    caption: caption ? asString(caption.text) : null,
    captionPk: caption && caption.pk != null ? String(caption.pk) : null,
    captionCreatedAt: caption ? toIsoFromUnix(asNumber(caption.created_at)) : null,
    accessibilityCaption: asString(obj.accessibility_caption),
    hasAudio: asBool(obj.has_audio),
    isDashEligible: toBoolish(obj.is_dash_eligible),
    likeAndViewCountsDisabled: asBool(obj.like_and_view_counts_disabled),
    commentingDisabled: asBool(obj.commenting_disabled_for_viewer),
    location: mapLocation(obj.location),
    displayUrl: asString(obj.display_uri),
    imageCandidates: mapImageCandidates(obj.image_versions2),
    additionalImageCandidates: mapAdditionalCandidates(obj.image_versions2),
    videoVersions: mapVideoVersions(obj.video_versions),
    hasDashManifest: typeof obj.video_dash_manifest === 'string' && obj.video_dash_manifest.length > 0,
    carouselItems: Array.isArray(obj.carousel_media) ? obj.carousel_media.map(mapCarouselItem).filter(Boolean) : [],
    coauthors: mapCoauthors(obj.coauthor_producers),
    usertags: mapUsertags(obj.usertags),
    music: mapMusic(obj.clips_metadata, obj.seo_original_audio),
    relatedTopics: mapRelatedTopics(obj.related_topic_pills),
    aiLabelInfo: obj.ai_label_info == null ? null : obj.ai_label_info,
  };
}

function mergeMediaDetail(base, detail) {
  return Object.assign({}, base, detail, {
    pk: detail.pk || base.pk,
    shortcode: detail.shortcode || base.shortcode,
    url: detail.url || base.url,
    caption: detail.caption !== null ? detail.caption : base.caption,
    captionPk: detail.captionPk !== null ? detail.captionPk : base.captionPk,
    displayUrl: detail.displayUrl || base.displayUrl,
    imageCandidates: detail.imageCandidates.length ? detail.imageCandidates : base.imageCandidates,
    additionalImageCandidates: detail.additionalImageCandidates.length
      ? detail.additionalImageCandidates
      : base.additionalImageCandidates,
    carouselItems: detail.carouselItems.length ? detail.carouselItems : base.carouselItems,
    isPinned: base.isPinned,
    isEarlyAccess: base.isEarlyAccess,
  });
}

function extractPostObject(html, expectedCode) {
  const scripts = parseJsonScripts(html, ['"like_count"']);
  let fallback = null;

  for (const root of scripts) {
    const candidates = [];
    walkObjects(root, (node) => {
      if (
        typeof node.like_count === 'number' &&
        typeof node.media_type === 'number' &&
        node.pk != null &&
        typeof node.code === 'string'
      ) {
        candidates.push(node);
      }
    });
    for (const candidate of candidates) {
      if (!expectedCode || candidate.code === expectedCode) return candidate;
    }
    if (!fallback && candidates.length === 1) fallback = candidates[0];
  }

  return fallback;
}

function parseProfileHtml(html, username) {
  const meta = extractMetaTags(html);
  const title = extractTitle(html);
  const og = parseOgDescription(meta['og:description']);
  const blocks = extractProfileBlocks(html);

  if (!blocks.basics) {
    return { found: false, meta, title, og };
  }

  const user = blocks.basics;
  const unique = asString(user.username) || username;
  const isPrivate = asBool(user.is_private);
  const latestReelMedia = asNumber(user.latest_reel_media);

  const profile = {
    id: user.pk != null ? String(user.pk) : null,
    instagramId: asString(user.id),
    username: unique,
    fullName: asString(user.full_name),
    biography: asString(user.biography),
    accountType: isPrivate === true ? 'private' : isPrivate === false ? 'public' : null,
    isPrivate,
    isVerified: asBool(user.is_verified),
    accountBadges: Array.isArray(user.account_badges) ? user.account_badges : null,
    pronouns: Array.isArray(user.pronouns) ? user.pronouns : null,
    profilePicUrl: asString(user.profile_pic_url),
    profileUrl: `https://www.instagram.com/${encodeURIComponent(unique)}/`,
    isCoppaEnforced: asBool(user.is_coppa_enforced),
    gatingRuling: user.gating_ruling == null ? null : user.gating_ruling,
    hasClips: asBool(user.has_any_clips),
    latestReelMedia: latestReelMedia,
    latestReelMediaAt: toIsoFromUnix(latestReelMedia),
    stats: {
      followers: asNumber(user.follower_count),
      following: asNumber(user.following_count),
      posts: og.posts,
      postsLabel: og.postsLabel,
    },
    meta: {
      title: title,
      description: meta['og:description'] || null,
      image: meta['og:image'] || null,
      url: meta['og:url'] || null,
    },
    recentMedia: [],
  };

  const timeline = blocks.timeline && typeof blocks.timeline === 'object' ? blocks.timeline : null;
  const edges = timeline && Array.isArray(timeline.edges) ? timeline.edges : [];
  const media = [];
  for (const edge of edges) {
    if (!edge || !edge.node || typeof edge.node !== 'object') continue;
    media.push(buildMediaBase(edge.node));
  }
  const pageInfo = timeline && timeline.page_info && typeof timeline.page_info === 'object' ? timeline.page_info : {};

  return {
    found: true,
    profile,
    media,
    hasMoreMedia: asBool(pageInfo.has_next_page),
    nextCursor: asString(pageInfo.end_cursor),
    meta,
    title,
    og,
  };
}

function buildProfileError(username, endpoint, attempts) {
  const statuses = attempts.map((a) => a.httpStatus).filter((s) => typeof s === 'number');
  const base = { username, endpoint, attempts };
  if (statuses.includes(404)) {
    return new ScraperError('USER_NOT_FOUND', `Instagram user "@${username}" was not found`, base);
  }
  if (statuses.includes(429)) {
    return new ScraperError('RATE_LIMITED', `Instagram rate limit reached while fetching "@${username}"`, base);
  }
  if (statuses.includes(403) || statuses.includes(401)) {
    return new ScraperError('BLOCKED', `Instagram blocked the request for "@${username}"`, base);
  }
  if (statuses.includes(200)) {
    return new ScraperError(
      'USER_NOT_FOUND',
      `Instagram user "@${username}" was not found or profile is unavailable`,
      Object.assign({ httpStatus: 200 }, base)
    );
  }
  if (statuses.some((s) => s >= 500)) {
    return new ScraperError('HTTP_ERROR', `Instagram returned a server error for "@${username}"`, Object.assign({}, base, { statuses }));
  }
  const networkError = attempts.find((a) => a.code);
  if (networkError) {
    const passthrough = [
      'TIMEOUT', 'DNS_ERROR', 'CONNECTION_RESET', 'CONNECTION_REFUSED', 'NETWORK_ERROR',
      'TOO_MANY_REDIRECTS', 'INVALID_REDIRECT', 'RESPONSE_TOO_LARGE', 'INVALID_URL',
    ];
    const code = passthrough.includes(networkError.code) ? networkError.code : 'NETWORK_ERROR';
    return new ScraperError(code, `Failed to reach Instagram for "@${username}"`, base);
  }
  return new ScraperError('FETCH_FAILED', `Failed to fetch Instagram profile "@${username}"`, base);
}

async function fetchMediaDetail(shortcode, options, uaOrder) {
  if (!shortcode) {
    throw new ScraperError('MISSING_SHORTCODE', 'Media item has no shortcode');
  }
  const url = `${getPostBase()}${encodeURIComponent(shortcode)}/`;
  const attempts = [];
  let lastNetworkError = null;
  let lastStatus = null;

  for (const uaName of uaOrder) {
    const ua = UA_MAP[uaName];
    let res;
    try {
      res = await requestWithRetry(url, { timeout: options.timeout, ua: ua.value }, 1);
    } catch (err) {
      lastNetworkError = err;
      attempts.push({ ua: uaName, code: err.code || 'NETWORK_ERROR' });
      continue;
    }

    if (res.status === 200) {
      const obj = extractPostObject(res.body, shortcode);
      if (obj) return buildMediaDetail(obj);
      attempts.push({ ua: uaName, httpStatus: 200, reason: 'no media data' });
      continue;
    }

    attempts.push({ ua: uaName, httpStatus: res.status });
    lastStatus = res.status;
    if (res.status === 404) break;
  }

  const details = { shortcode, endpoint: url, attempts };
  if (attempts.some((a) => a.httpStatus === 404)) {
    throw new ScraperError('POST_NOT_FOUND', `Post ${shortcode} was not found`, details);
  }
  if (attempts.some((a) => a.httpStatus === 429)) {
    throw new ScraperError('RATE_LIMITED', `Rate limited while fetching post ${shortcode}`, details);
  }
  if (attempts.some((a) => a.httpStatus === 403 || a.httpStatus === 401)) {
    throw new ScraperError('BLOCKED', `Blocked while fetching post ${shortcode}`, details);
  }
  if (attempts.some((a) => a.httpStatus === 200)) {
    throw new ScraperError('POST_DATA_UNAVAILABLE', `Post ${shortcode} page contained no media data`, details);
  }
  if (lastNetworkError) throw lastNetworkError;
  throw new ScraperError('HTTP_ERROR', `Failed to fetch post ${shortcode} (HTTP ${lastStatus})`, Object.assign({ httpStatus: lastStatus }, details));
}

async function fetchDetailsForMedia(media, options, primaryUa) {
  const uaOrder = [primaryUa].concat(options.uaOrder.filter((u) => u !== primaryUa));
  let nextIndex = 0;
  const results = new Array(media.length);
  const errors = [];

  const worker = async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= media.length) return;
      const base = media[index];
      try {
        const detail = await fetchMediaDetail(base.shortcode, options, uaOrder);
        results[index] = mergeMediaDetail(base, detail);
      } catch (err) {
        const error = err instanceof ScraperError ? err : new ScraperError('DETAIL_ERROR', (err && err.message) || String(err));
        results[index] = Object.assign({}, base, {
          detailError: { code: error.code, message: error.message },
        });
        errors.push({
          index,
          pk: base.pk,
          shortcode: base.shortcode,
          code: error.code,
          message: error.message,
        });
      }
    }
  };

  const workers = Math.max(1, Math.min(options.concurrency, media.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  errors.sort((a, b) => a.index - b.index);

  return {
    media: results,
    errors: errors.map((e) => ({ pk: e.pk, shortcode: e.shortcode, code: e.code, message: e.message })),
  };
}

async function getProfile(username, opts) {
  const options = Object.assign(
    {
      timeout: DEFAULT_TIMEOUT,
      limit: DEFAULT_LIMIT,
      concurrency: DEFAULT_CONCURRENCY,
      details: true,
      uaOrder: ['googlebot', 'bingbot'],
    },
    opts || {}
  );

  const endpoint = `${getProfileBase()}${encodeURIComponent(username)}/`;
  const attempts = [];
  let chosen = null;

  for (const uaName of options.uaOrder) {
    const ua = UA_MAP[uaName];
    let res;
    try {
      res = await requestWithRetry(endpoint, { timeout: options.timeout, ua: ua.value }, 1);
    } catch (err) {
      attempts.push({ ua: uaName, code: err.code || 'NETWORK_ERROR' });
      continue;
    }

    if (res.status === 200) {
      const parsed = parseProfileHtml(res.body, username);
      if (parsed.found) {
        chosen = { res, parsed, uaName };
        break;
      }
      attempts.push({ ua: uaName, httpStatus: 200, reason: 'no profile data' });
      continue;
    }

    attempts.push({ ua: uaName, httpStatus: res.status });
    if (res.status === 404) break;
  }

  if (!chosen) {
    throw buildProfileError(username, endpoint, attempts);
  }

  const { res, parsed, uaName } = chosen;
  const exposedMedia = parsed.media;
  let media = exposedMedia.slice(0, options.limit);
  let detailErrors = [];
  let detailsApplied = false;

  if (options.details && media.length > 0) {
    const detailResult = await fetchDetailsForMedia(media, options, uaName);
    media = detailResult.media;
    detailErrors = detailResult.errors;
    detailsApplied = true;
  }

  const detailsFetched = media.filter((item) => !item.detailError).length;
  const profile = Object.assign({}, parsed.profile, { recentMedia: media });

  return {
    ok: true,
    scraper: SCRAPER_NAME,
    version: VERSION,
    author: AUTHOR,
    fetchedAt: new Date().toISOString(),
    source: endpoint,
    profile,
    meta: {
      method: 'ssr-json',
      userAgent: uaName,
      httpStatus: res.status,
      timelineExposed: exposedMedia.length,
      mediaReturned: media.length,
      hasMoreMedia: parsed.hasMoreMedia,
      nextCursor: parsed.nextCursor,
      mediaDetails: detailsApplied,
      mediaDetailsFetched: detailsApplied ? detailsFetched : 0,
      mediaDetailsFailed: detailsApplied ? detailErrors.length : 0,
      mediaDetailErrors: detailErrors,
      note:
        'Profile basics come from embedded SSR JSON. Logged-out pages expose up to 12 recent media; ' +
        'per-post pages add likes, comments, video URLs, carousel items, coauthors, usertags and music. ' +
        'Follower/following counts are exact; posts count is taken from the profile meta description ' +
        '(postsLabel) and parsed numerically only when it is not abbreviated.',
    },
  };
}

function normalizeLimit(value) {
  if (value == null || value === '') return DEFAULT_LIMIT;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_LIMIT) {
    throw new ScraperError('INVALID_ARGUMENT', `--limit must be an integer between 0 and ${MAX_LIMIT}`);
  }
  return n;
}

function normalizeConcurrency(value) {
  if (value == null || value === '') return DEFAULT_CONCURRENCY;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENCY) {
    throw new ScraperError('INVALID_ARGUMENT', `--concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
  }
  return n;
}

function normalizeTimeout(value) {
  if (value == null || value === '') return DEFAULT_TIMEOUT;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1000 || n > 120000) {
    throw new ScraperError('INVALID_ARGUMENT', '--timeout must be between 1000 and 120000 milliseconds');
  }
  return Math.floor(n);
}

function parseArgs(argv) {
  const opts = {
    username: null,
    limit: DEFAULT_LIMIT,
    details: true,
    concurrency: DEFAULT_CONCURRENCY,
    timeout: DEFAULT_TIMEOUT,
    pretty: true,
    out: null,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--version' || arg === '-V') {
      opts.version = true;
    } else if (arg === '--compact') {
      opts.pretty = false;
    } else if (arg === '--pretty') {
      opts.pretty = true;
    } else if (arg === '--details') {
      opts.details = true;
    } else if (arg === '--no-details' || arg === '--fast') {
      opts.details = false;
    } else if (arg === '--limit') {
      if (argv[i + 1] == null) throw new ScraperError('INVALID_ARGUMENT', '--limit requires a value');
      opts.limit = normalizeLimit(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--limit=')) {
      opts.limit = normalizeLimit(arg.slice('--limit='.length));
    } else if (arg === '--concurrency') {
      if (argv[i + 1] == null) throw new ScraperError('INVALID_ARGUMENT', '--concurrency requires a value');
      opts.concurrency = normalizeConcurrency(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--concurrency=')) {
      opts.concurrency = normalizeConcurrency(arg.slice('--concurrency='.length));
    } else if (arg === '--timeout') {
      if (argv[i + 1] == null) throw new ScraperError('INVALID_ARGUMENT', '--timeout requires a value');
      opts.timeout = normalizeTimeout(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--timeout=')) {
      opts.timeout = normalizeTimeout(arg.slice('--timeout='.length));
    } else if (arg === '--out' || arg === '-o') {
      if (argv[i + 1] == null) throw new ScraperError('INVALID_ARGUMENT', `${arg} requires a value`);
      opts.out = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice('--out='.length);
    } else if (arg.startsWith('-')) {
      throw new ScraperError('INVALID_ARGUMENT', `Unknown option: ${arg}`);
    } else if (opts.username === null) {
      opts.username = arg;
    } else {
      throw new ScraperError('INVALID_ARGUMENT', 'Only one username can be provided');
    }
  }
  return opts;
}

function usage() {
  return [
    `${SCRAPER_NAME} v${VERSION} - Instagram public profile scraper (AUTHOR: ${AUTHOR})`,
    '',
    'Usage:',
    `  node ${SCRAPER_NAME}.js <username|@username|profile-url> [options]`,
    '',
    'Options:',
    `  --limit <n>         Max recent media (0-${MAX_LIMIT}, default ${DEFAULT_LIMIT}; logged-out page exposes up to 12)`,
    '  --no-details        Skip per-post detail fetch (faster, lighter); alias: --fast',
    '  --details           Fetch per-post details (default)',
    `  --concurrency <n>   Parallel post fetches (1-${MAX_CONCURRENCY}, default ${DEFAULT_CONCURRENCY})`,
    `  --timeout <ms>      Request timeout (1000-120000, default ${DEFAULT_TIMEOUT})`,
    '  --out <file>        Save JSON output to file as well as stdout',
    '  --compact           Compact JSON output',
    '  --pretty            Pretty JSON output (default)',
    '  -V, --version       Show version',
    '  -h, --help          Show this help',
    '',
    'Output: JSON to stdout. Exit code 0 on success, 1 on error.',
  ].join('\n');
}

async function main(argv) {
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      process.stdout.write(`${usage()}\n`);
      return 0;
    }
    if (opts.version) {
      process.stdout.write(`${VERSION}\n`);
      return 0;
    }
    if (!opts.username) {
      throw new ScraperError('MISSING_USERNAME', 'Username is required. Usage: node igstalk.js <username>');
    }
    const username = normalizeInput(opts.username);
    if (!username) {
      throw new ScraperError('INVALID_USERNAME', `Invalid Instagram username or URL: ${opts.username}`);
    }

    const result = await getProfile(username, opts);
    const text = `${JSON.stringify(result, null, opts.pretty ? 2 : 0)}\n`;
    if (opts.out) {
      try {
        fs.writeFileSync(opts.out, text, 'utf8');
      } catch (err) {
        throw new ScraperError('WRITE_FAILED', `Failed to write output file: ${err.message}`, { out: opts.out });
      }
    }
    process.stdout.write(text);
    return 0;
  } catch (err) {
    const error = err instanceof ScraperError ? err : new ScraperError('INTERNAL_ERROR', (err && err.message) || String(err));
    const payload = {
      ok: false,
      scraper: SCRAPER_NAME,
      version: VERSION,
      author: AUTHOR,
      error: {
        code: error.code,
        message: error.message,
      },
    };
    if (error.details && Object.keys(error.details).length > 0) payload.error.details = error.details;
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 1;
  }
}

module.exports = {
  SCRAPER_NAME,
  VERSION,
  AUTHOR,
  ScraperError,
  normalizeInput,
  shortcodeFromPk,
  extractMetaTags,
  extractTitle,
  parseOgDescription,
  parseJsonScripts,
  extractProfileBlocks,
  parseProfileHtml,
  buildMediaBase,
  buildMediaDetail,
  mergeMediaDetail,
  extractPostObject,
  fetchMediaDetail,
  fetchDetailsForMedia,
  getProfile,
  parseArgs,
  main,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
