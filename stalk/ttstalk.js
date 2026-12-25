#!/usr/bin/env node
'use strict';

const http = require('http');
const https = require('https');
const { URL } = require('url');

const SCRAPER_NAME = 'ttstalk';
const VERSION = '1.0.0';
const DEFAULT_TIMEOUT = 15000;
const MAX_REDIRECTS = 5;
const MAX_BODY = 10 * 1024 * 1024;
const DEFAULT_EMBED_BASE = 'https://www.tiktok.com/embed/@';
const DEFAULT_OEMBED_BASE = 'https://www.tiktok.com/oembed?url=';
const USERNAME_RE = /^[A-Za-z0-9._]{1,24}$/;
const UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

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
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'identity',
      Referer: 'https://www.tiktok.com/',
      Connection: 'close',
    };
    if (options.cookie) headers.Cookie = options.cookie;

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
            const nextOpts = Object.assign({}, options);
            try {
              if (new URL(nextUrl).hostname !== u.hostname) delete nextOpts.cookie;
            } catch (_) {
              /* handled by requestOnce */
            }
            settled = true;
            requestOnce(nextUrl, nextOpts, redirects + 1).then(resolve, reject);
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

function normalizeInput(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;

  const looksLikeUrl = /^https?:\/\//i.test(s) || /^(www\.|m\.)?tiktok\.com\//i.test(s);
  if (looksLikeUrl) {
    const withProto = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    let u;
    try {
      u = new URL(withProto);
    } catch (_) {
      return null;
    }
    const host = u.hostname.toLowerCase().replace(/^(www|m)\./, '');
    if (!/(^|\.)tiktok\.com$/.test(host)) return null;
    const match = u.pathname.match(/^\/@([^/]+)/);
    if (!match) return null;
    s = match[1];
  } else {
    s = s.replace(/^@+/, '');
    s = s.split(/[?#/]/)[0];
  }

  if (!USERNAME_RE.test(s)) return null;
  if (s.startsWith('.') || s.endsWith('.') || s.includes('..')) return null;
  return s.toLowerCase();
}

function extractConnectState(html) {
  if (typeof html !== 'string' || html.trim() === '') {
    throw new ScraperError('EMPTY_RESPONSE', 'Server returned an empty response');
  }
  const match = html.match(/<script[^>]*\bid=["']__FRONTITY_CONNECT_STATE__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) {
    throw new ScraperError('STATE_NOT_FOUND', 'TikTok page did not contain __FRONTITY_CONNECT_STATE__ (possible WAF challenge)');
  }
  let state;
  try {
    state = JSON.parse(match[1].trim());
  } catch (err) {
    throw new ScraperError('INVALID_STATE_JSON', 'Failed to parse embedded profile state JSON', {
      parseError: err.message,
    });
  }
  if (!state || typeof state !== 'object') {
    throw new ScraperError('INVALID_STATE_JSON', 'Embedded profile state is not an object');
  }
  return state;
}

function findRoute(state, username) {
  const data = state && state.source && state.source.data;
  if (!data || typeof data !== 'object') return null;
  const keys = Object.keys(data);
  const target = `/embed/@${String(username).toLowerCase()}`;

  for (const key of keys) {
    const lower = key.toLowerCase();
    if (lower === target || lower === `${target}/`) return data[key];
  }
  for (const key of keys) {
    const value = data[key];
    if (value && typeof value === 'object' && value.userInfo && typeof value.userInfo === 'object') return value;
  }
  return null;
}

function asString(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function asBoolean(value) {
  return typeof value === 'boolean' ? value : null;
}

function mapVideo(video, username) {
  if (!video || typeof video !== 'object') return null;
  const id = video.id != null ? String(video.id) : null;
  return {
    id,
    url: id ? `https://www.tiktok.com/@${encodeURIComponent(username)}/video/${id}` : null,
    description: asString(video.desc),
    playCount: asNumber(video.playCount),
    width: asNumber(video.width),
    height: asNumber(video.height),
    ratio: asString(video.ratio),
    cover: asString(video.coverUrl),
    originCover: asString(video.originCoverUrl),
    dynamicCover: asString(video.dynamicCoverUrl),
    playUrl: asString(video.playAddr),
    isPrivate: asBoolean(video.privateItem),
    authorUsername: asString(video.authorUniqueId),
  };
}

function buildProfile(route, username, videoLimit) {
  if (!route || typeof route !== 'object') {
    throw new ScraperError('STATE_INVALID', 'Profile state not found in page data');
  }
  const user = route.userInfo;
  if (!user || typeof user !== 'object' || user.id == null) {
    const errorCode = route.errorCode != null ? route.errorCode : null;
    const httpStatus = route.errorStatus != null ? route.errorStatus : null;
    const baseDetails = { username, errorCode, httpStatus };
    if (route.isError || errorCode === 10221) {
      throw new ScraperError('USER_NOT_FOUND', `TikTok user "@${username}" was not found or profile is unavailable`, baseDetails);
    }
    throw new ScraperError('PROFILE_UNAVAILABLE', `TikTok profile "@${username}" is unavailable`, baseDetails);
  }

  const uniqueId = asString(user.uniqueId) || username;
  const privateAccount = asBoolean(user.privateAccount);
  const accountType = privateAccount === true ? 'private' : privateAccount === false ? 'public' : null;

  const rawVideos = Array.isArray(route.videoList) ? route.videoList : [];
  const limit = videoLimit == null ? rawVideos.length : Math.max(0, Math.min(videoLimit, rawVideos.length));
  const videos = rawVideos
    .slice(0, limit)
    .map((video) => mapVideo(video, uniqueId))
    .filter(Boolean);

  return {
    id: user.id != null ? String(user.id) : null,
    username: uniqueId,
    nickname: asString(user.nickname),
    accountType,
    privateAccount,
    verified: asBoolean(user.verified),
    bio: asString(user.signature),
    avatar: asString(user.avatarThumbUrl),
    profileUrl: `https://www.tiktok.com/@${encodeURIComponent(uniqueId)}`,
    stats: {
      followers: asNumber(user.followerCount),
      following: asNumber(user.followingCount),
      likes: asNumber(user.heartCount),
      videos: null,
    },
    recentVideos: videos,
  };
}

async function fetchOembed(username, opts) {
  const base = process.env.TTSTALK_OEMBED_BASE || DEFAULT_OEMBED_BASE;
  const url = `${base}${encodeURIComponent(`https://www.tiktok.com/@${username}`)}`;
  const res = await requestWithRetry(url, { timeout: opts.timeout, cookie: opts.cookie }, 1);
  if (res.status !== 200) {
    throw new ScraperError('OEMBED_FAILED', `oEmbed fallback returned HTTP ${res.status}`, {
      httpStatus: res.status,
      endpoint: url,
    });
  }
  let data;
  try {
    data = JSON.parse(res.body);
  } catch (err) {
    throw new ScraperError('OEMBED_INVALID_JSON', 'oEmbed fallback returned invalid JSON', {
      parseError: err.message,
      endpoint: url,
    });
  }
  if (!data || typeof data !== 'object') {
    throw new ScraperError('OEMBED_INVALID_JSON', 'oEmbed fallback returned unexpected data', { endpoint: url });
  }
  const profile = {
    id: null,
    username: asString(data.embed_product_id) || username,
    nickname: asString(data.author_name),
    accountType: null,
    privateAccount: null,
    verified: null,
    bio: null,
    avatar: null,
    profileUrl: asString(data.author_url) || `https://www.tiktok.com/@${encodeURIComponent(username)}`,
    stats: { followers: null, following: null, likes: null, videos: null },
    recentVideos: [],
  };
  return {
    ok: true,
    scraper: SCRAPER_NAME,
    version: VERSION,
    fetchedAt: new Date().toISOString(),
    source: url,
    profile,
    meta: {
      method: 'oembed-fallback',
      fallback: true,
      httpStatus: res.status,
      note: 'Full profile data unavailable; partial data from TikTok oEmbed endpoint.',
    },
  };
}

async function getProfile(username, opts) {
  const options = Object.assign(
    { timeout: DEFAULT_TIMEOUT, cookie: process.env.TIKTOK_COOKIE || '', fallback: true, videoLimit: 10 },
    opts || {}
  );
  const embedBase = process.env.TTSTALK_EMBED_BASE || DEFAULT_EMBED_BASE;
  const embedUrl = `${embedBase}${encodeURIComponent(username)}`;

  let res;
  try {
    res = await requestWithRetry(embedUrl, { timeout: options.timeout, cookie: options.cookie }, 1);
  } catch (err) {
    if (err instanceof ScraperError && err.code === 'INVALID_URL') throw err;
    if (options.fallback) {
      try {
        return await fetchOembed(username, options);
      } catch (fallbackErr) {
        err.details = Object.assign({}, err.details, {
          fallback: { code: fallbackErr.code, message: fallbackErr.message },
        });
      }
    }
    throw err;
  }

  let primaryError = null;
  if (res.status === 200 || res.status === 400) {
    try {
      const state = extractConnectState(res.body);
      const route = findRoute(state, username);
      const profile = buildProfile(route, username, options.videoLimit);
      return {
        ok: true,
        scraper: SCRAPER_NAME,
        version: VERSION,
        fetchedAt: new Date().toISOString(),
        source: embedUrl,
        profile,
        meta: {
          method: 'embed-ssr',
          fallback: false,
          httpStatus: res.status,
          note: 'recentVideos contains the latest public videos exposed by the embed endpoint; total video count is not provided by this endpoint.',
        },
      };
    } catch (err) {
      if (err instanceof ScraperError && ['USER_NOT_FOUND', 'PROFILE_UNAVAILABLE'].includes(err.code)) {
        err.details = Object.assign({}, err.details, { httpStatus: res.status, endpoint: embedUrl });
        throw err;
      }
      primaryError = err;
    }
  } else {
    primaryError = new ScraperError('HTTP_ERROR', `TikTok embed endpoint returned HTTP ${res.status}`, {
      httpStatus: res.status,
      endpoint: embedUrl,
    });
  }

  if (options.fallback) {
    try {
      return await fetchOembed(username, options);
    } catch (fallbackErr) {
      primaryError.details = Object.assign({}, primaryError.details, {
        fallback: { code: fallbackErr.code, message: fallbackErr.message },
      });
    }
  }
  throw primaryError;
}

function normalizeVideoLimit(value) {
  if (value == null || value === '') return 10;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 50) {
    throw new ScraperError('INVALID_ARGUMENT', '--videos must be an integer between 0 and 50');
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
    videoLimit: 10,
    timeout: DEFAULT_TIMEOUT,
    cookie: process.env.TIKTOK_COOKIE || '',
    pretty: true,
    fallback: true,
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
    } else if (arg === '--no-fallback') {
      opts.fallback = false;
    } else if (arg === '--videos' || arg === '--limit') {
      opts.videoLimit = normalizeVideoLimit(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--videos=')) {
      opts.videoLimit = normalizeVideoLimit(arg.slice('--videos='.length));
    } else if (arg === '--timeout') {
      opts.timeout = normalizeTimeout(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--timeout=')) {
      opts.timeout = normalizeTimeout(arg.slice('--timeout='.length));
    } else if (arg === '--cookie') {
      if (argv[i + 1] == null) throw new ScraperError('INVALID_ARGUMENT', '--cookie requires a value');
      opts.cookie = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--cookie=')) {
      opts.cookie = arg.slice('--cookie='.length);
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
    `${SCRAPER_NAME} v${VERSION} - TikTok public profile scraper`,
    '',
    'Usage:',
    `  node ${SCRAPER_NAME}.js <username|@username|profile-url> [options]`,
    '',
    'Options:',
    '  --videos <n>      Max recent videos to include (0-50, default 10)',
    '  --timeout <ms>    Request timeout in milliseconds (1000-120000, default 15000)',
    '  --cookie <value>  Optional Cookie header (or set TIKTOK_COOKIE)',
    '  --no-fallback     Disable oEmbed partial fallback',
    '  --compact         Output compact JSON',
    '  --pretty          Output pretty JSON (default)',
    '  -V, --version     Show version',
    '  -h, --help        Show this help',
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
      throw new ScraperError('MISSING_USERNAME', 'Username is required. Usage: node ttstalk.js <username>');
    }
    const username = normalizeInput(opts.username);
    if (!username) {
      throw new ScraperError('INVALID_USERNAME', `Invalid TikTok username or URL: ${opts.username}`);
    }
    const result = await getProfile(username, opts);
    process.stdout.write(`${JSON.stringify(result, null, opts.pretty ? 2 : 0)}\n`);
    return 0;
  } catch (err) {
    const error =
      err instanceof ScraperError
        ? err
        : new ScraperError('INTERNAL_ERROR', (err && err.message) || String(err));
    const payload = {
      ok: false,
      scraper: SCRAPER_NAME,
      version: VERSION,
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
  ScraperError,
  normalizeInput,
  extractConnectState,
  findRoute,
  buildProfile,
  mapVideo,
  fetchOembed,
  getProfile,
  parseArgs,
  main,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
