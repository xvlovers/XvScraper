#!/usr/bin/env node
'use strict';

const dns = require('dns');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { URL } = require('url');

const SCRAPER_NAME = 'ssstik';
const VERSION = '1.0.0';
const AUTHOR = 'xvlovers';

const DEFAULT_BASE = 'https://ssstik.io';
const DEFAULT_LOCALE = 'id';
const DEFAULT_TIMEOUT = 25000;
const DEFAULT_OUTDIR = path.join(__dirname, 'downloads');
const MAX_REDIRECTS = 5;
const MAX_BODY = 5 * 1024 * 1024;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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

function baseUrl() {
  const raw = process.env.SSSTIK_BASE || DEFAULT_BASE;
  return raw.replace(/\/+$/, '');
}

function decodeEntities(input) {
  if (typeof input !== 'string' || input.indexOf('&') === -1) return input;
  return input
    .replace(/&#(x[0-9a-fA-F]+|\d+);/g, (match, body) => {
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
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function stripTags(html) {
  if (html == null) return '';
  return decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]*>/g, ' ')
  )
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

function sanitizeFilename(name) {
  if (typeof name !== 'string') return '';
  return name
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.]+|[_.]+$/g, '')
    .slice(0, 120);
}

function dnsLookup(hostname, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof options === 'function') {
    cb = options;
    opts = {};
  }
  opts = opts || {};
  dns.lookup(hostname, opts, (err, address, family) => {
    if (!err) return cb(null, address, family);
    const families = opts.family === 6 ? [6] : opts.family === 4 ? [4] : [4, 6];
    const tryNext = (idx) => {
      if (idx >= families.length) return cb(err);
      const fam = families[idx];
      const resolver = fam === 4 ? dns.resolve4 : dns.resolve6;
      resolver(hostname, (resolveErr, addresses) => {
        if (!resolveErr && Array.isArray(addresses) && addresses.length > 0) {
          if (opts.all) return cb(null, addresses.map((item) => ({ address: item, family: fam })));
          return cb(null, addresses[0], fam);
        }
        tryNext(idx + 1);
      });
    };
    tryNext(0);
  });
}

function mapNetError(err) {
  if (err instanceof ScraperError) return err;
  const code = err && err.code ? String(err.code) : '';
  const msg = (err && err.message) || String(err);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new ScraperError('DNS_ERROR', `DNS lookup failed: ${msg}`, { reason: code });
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'ECONNABORTED') {
    return new ScraperError('TIMEOUT', `Request timed out: ${msg}`, { reason: code });
  }
  return new ScraperError('NETWORK_ERROR', `Network error: ${msg}`, { reason: code || msg });
}

function httpRequest(url, options) {
  const opts = options || {};
  let method = opts.method || 'GET';
  let body = opts.body == null ? null : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body));
  const headers = Object.assign({}, opts.headers || {});
  const timeout = opts.timeout || DEFAULT_TIMEOUT;
  const followRedirects = opts.followRedirects !== false;
  const maxRedirects = opts.maxRedirects == null ? MAX_REDIRECTS : opts.maxRedirects;
  const maxBytes = opts.maxBytes || MAX_BODY;

  return new Promise((resolve, reject) => {
    let currentUrl = url;
    let redirectCount = 0;
    const redirects = [];
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const perform = () => {
      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch (_) {
        return finish(reject, new ScraperError('INVALID_URL', `Invalid URL: ${currentUrl}`));
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return finish(reject, new ScraperError('INVALID_URL', `Unsupported URL protocol: ${parsed.protocol}`));
      }
      const lib = parsed.protocol === 'https:' ? https : http;
      const reqHeaders = Object.assign({}, headers);
      if (body != null) reqHeaders['Content-Length'] = body.length;

      let req;
      try {
        req = lib.request(parsed, { method, headers: reqHeaders, lookup: dnsLookup }, (res) => {
          const status = res.statusCode || 0;
          const location = res.headers.location;
          if (followRedirects && [301, 302, 303, 307, 308].includes(status) && location) {
            res.resume();
            if (redirectCount >= maxRedirects) {
              return finish(reject, new ScraperError('TOO_MANY_REDIRECTS', `Too many redirects (${maxRedirects})`, { url: currentUrl }));
            }
            redirects.push(currentUrl);
            redirectCount += 1;
            let next;
            try {
              next = new URL(location, currentUrl).toString();
            } catch (_) {
              return finish(reject, new ScraperError('INVALID_REDIRECT', `Invalid redirect location: ${location}`));
            }
            currentUrl = next;
            if (status === 303) {
              method = 'GET';
              body = null;
            }
            return perform();
          }

          const chunks = [];
          let size = 0;
          res.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
              res.destroy();
              finish(reject, new ScraperError('RESPONSE_TOO_LARGE', `Response exceeded ${maxBytes} bytes`, { url: currentUrl }));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            finish(resolve, {
              statusCode: status,
              headers: res.headers,
              body: Buffer.concat(chunks),
              finalUrl: currentUrl,
              redirects,
            });
          });
          res.on('error', (err) => finish(reject, mapNetError(err)));
        });
      } catch (err) {
        return finish(reject, mapNetError(err));
      }

      req.setTimeout(timeout, () => {
        req.destroy(new ScraperError('TIMEOUT', `Request timed out after ${timeout} ms`, { url: currentUrl }));
      });
      req.on('error', (err) => finish(reject, mapNetError(err)));
      if (body != null) req.write(body);
      req.end();
    };

    perform();
  });
}

async function downloadFileAttempt(url, destPath, options) {
  const opts = options || {};
  const headers = Object.assign({ 'User-Agent': UA, Accept: '*/*' }, opts.headers || {});
  const timeout = opts.timeout || DEFAULT_TIMEOUT;
  const maxRedirects = opts.maxRedirects == null ? MAX_REDIRECTS : opts.maxRedirects;
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${destPath}.part`;
  let currentUrl = url;

  const cleanup = () => {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {}
  };

  try {
    for (let hops = 0; hops <= maxRedirects; hops += 1) {
      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch (_) {
        throw new ScraperError('DOWNLOAD_FAILED', `Invalid download URL: ${currentUrl}`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ScraperError('DOWNLOAD_FAILED', `Unsupported download URL protocol: ${parsed.protocol}`);
      }
      const lib = parsed.protocol === 'https:' ? https : http;
      const result = await new Promise((resolve, reject) => {
        let settled = false;
        const done = (fn, value) => {
          if (settled) return;
          settled = true;
          fn(value);
        };
        let req;
        try {
          req = lib.request(parsed, { method: 'GET', headers, lookup: dnsLookup }, (res) => {
            const status = res.statusCode || 0;
            if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
              res.resume();
              let next;
              try {
                next = new URL(res.headers.location, currentUrl).toString();
              } catch (_) {
                return done(reject, new ScraperError('DOWNLOAD_FAILED', `Invalid redirect location: ${res.headers.location}`));
              }
              return done(resolve, { redirect: next });
            }
            if (status < 200 || status >= 300) {
              res.resume();
              return done(reject, new ScraperError('DOWNLOAD_FAILED', `Download failed with HTTP ${status}`, { url: currentUrl, httpStatus: status }));
            }
            const ws = fs.createWriteStream(tmp);
            let failed = false;
            const fail = (err) => {
              if (failed) return;
              failed = true;
              try {
                res.destroy();
              } catch (_) {}
              try {
                ws.destroy();
              } catch (_) {}
              done(reject, err instanceof ScraperError ? err : new ScraperError('DOWNLOAD_FAILED', `Failed to save file: ${err.message}`));
            };
            res.on('error', (err) => fail(mapNetError(err)));
            ws.on('error', (err) => fail(new ScraperError('DOWNLOAD_FAILED', `Failed to write file: ${err.message}`, { path: destPath })));
            ws.on('finish', () => {
              if (failed) return;
              done(resolve, {
                bytes: ws.bytesWritten,
                contentType: res.headers['content-type'] || null,
                httpStatus: status,
                finalUrl: currentUrl,
              });
            });
            res.pipe(ws);
          });
        } catch (err) {
          return done(reject, mapNetError(err));
        }
        req.setTimeout(timeout, () => {
          req.destroy(new ScraperError('TIMEOUT', `Download timed out after ${timeout} ms`, { url: currentUrl }));
        });
        req.on('error', (err) => done(reject, mapNetError(err)));
        req.end();
      });

      if (result && result.redirect) {
        currentUrl = result.redirect;
        if (hops === maxRedirects) {
          throw new ScraperError('TOO_MANY_REDIRECTS', `Too many redirects (${maxRedirects})`, { url: currentUrl });
        }
        continue;
      }

      fs.renameSync(tmp, destPath);
      return {
        path: destPath,
        bytes: result.bytes,
        contentType: result.contentType,
        httpStatus: result.httpStatus,
        finalUrl: result.finalUrl,
      };
    }
    throw new ScraperError('TOO_MANY_REDIRECTS', `Too many redirects (${maxRedirects})`, { url: currentUrl });
  } catch (err) {
    cleanup();
    throw err;
  }
}

async function downloadFile(url, destPath, options) {
  const opts = options || {};
  const attempts = opts.attempts == null ? 2 : Math.max(1, opts.attempts);
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await downloadFileAttempt(url, destPath, opts);
    } catch (err) {
      lastErr = err;
      const status = err && err.details ? err.details.httpStatus : null;
      const retryable =
        err instanceof ScraperError &&
        (['TIMEOUT', 'NETWORK_ERROR', 'DNS_ERROR'].includes(err.code) || (err.code === 'DOWNLOAD_FAILED' && status != null && status >= 500));
      if (attempt < attempts - 1 && retryable) {
        await sleep(900);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new ScraperError('DOWNLOAD_FAILED', 'Download failed');
}

function isTikTokHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'tiktok.com' || host.endsWith('.tiktok.com');
}

function normalizeInput(input) {
  if (typeof input !== 'string') return null;
  let text = input.trim();
  if (!text) return null;
  if (!/^https?:\/\//i.test(text)) {
    const match = text.match(/https?:\/\/[^\s<>"']+/i);
    if (match) {
      text = match[0];
    } else if (/^(?:[a-z0-9-]+\.)*tiktok\.com\//i.test(text)) {
      text = `https://${text}`;
    } else {
      return null;
    }
  }
  text = text.replace(/[),.;]+$/g, '');
  let parsed;
  try {
    parsed = new URL(text);
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!isTikTokHost(parsed.hostname)) return null;
  parsed.hash = '';
  return parsed.toString();
}

function isShortLink(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'vt.tiktok.com' || host === 'vm.tiktok.com' || host === 't.tiktok.com') return true;
  if (/^\/t\//i.test(parsed.pathname)) return true;
  if (/^\/share\//i.test(parsed.pathname)) return true;
  return false;
}

function findCanonicalUrl(html) {
  if (!html) return null;
  const patterns = [
    /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i,
    /<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i,
    /<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/i,
  ];
  for (const re of patterns) {
    const m = String(html).match(re);
    if (m && m[1]) return decodeEntities(m[1]);
  }
  return null;
}

async function resolveShortUrl(url, timeout) {
  let current = url;
  const hops = [];
  for (let i = 0; i <= MAX_REDIRECTS; i += 1) {
    const res = await httpRequest(current, {
      timeout,
      followRedirects: false,
      maxBytes: 512 * 1024,
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
      },
    });
    if (res.statusCode >= 500) {
      throw new ScraperError('UPSTREAM_ERROR', `TikTok short link returned HTTP ${res.statusCode}`, { httpStatus: res.statusCode });
    }
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      hops.push(current);
      let next;
      try {
        next = new URL(res.headers.location, current).toString();
      } catch (_) {
        throw new ScraperError('RESOLVE_FAILED', `Invalid redirect from TikTok short link: ${res.headers.location}`);
      }
      if (!isTikTokHost(new URL(next).hostname)) {
        throw new ScraperError('RESOLVE_FAILED', `TikTok short link redirected outside TikTok: ${next}`);
      }
      current = next;
      continue;
    }
    const canonical = findCanonicalUrl(res.body.toString('utf8'));
    if (canonical) {
      try {
        const resolved = new URL(canonical, current).toString();
        if (isTikTokHost(new URL(resolved).hostname)) current = resolved;
      } catch (_) {}
    }
    return { url: current, hops, redirected: hops.length > 0 };
  }
  throw new ScraperError('TOO_MANY_REDIRECTS', `Too many redirects while resolving TikTok short link`, { url: current, hops });
}

async function resolveShortUrlWithRetry(url, timeout) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await resolveShortUrl(url, timeout);
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && isRetryable(err)) {
        await sleep(1000);
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr || new ScraperError('RESOLVE_FAILED', 'Failed to resolve TikTok short link');
}

function createSession() {
  return { cookies: {} };
}

function storeCookies(session, headers) {
  if (!session || !headers) return;
  const raw = headers['set-cookie'];
  if (!raw) return;
  const lines = Array.isArray(raw) ? raw : [raw];
  for (const line of lines) {
    const first = String(line).split(';')[0];
    const idx = first.indexOf('=');
    if (idx <= 0) continue;
    const name = first.slice(0, idx).trim();
    const value = first.slice(idx + 1).trim();
    if (name) session.cookies[name] = value;
  }
}

function cookieHeader(session) {
  if (!session || !session.cookies) return '';
  return Object.entries(session.cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

function extractVar(html, name) {
  const patterns = [
    new RegExp(`${name}\\s*=\\s*'([^']*)'`),
    new RegExp(`${name}\\s*=\\s*"([^"]*)"`),
  ];
  for (const re of patterns) {
    const m = String(html || '').match(re);
    if (m) return m[1];
  }
  return null;
}

async function fetchHome(session, locale, timeout) {
  const url = `${baseUrl()}/${encodeURIComponent(locale)}`;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await httpRequest(url, {
        timeout,
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': locale === 'id' ? 'id-ID,id;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
        },
      });
      storeCookies(session, res.headers);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const err = new ScraperError('UPSTREAM_ERROR', `ssstik.io homepage returned HTTP ${res.statusCode}`, { httpStatus: res.statusCode });
        if (res.statusCode === 429) {
          err.code = 'RATE_LIMITED';
          err.message = 'ssstik.io rate limit reached (homepage HTTP 429)';
        }
        throw err;
      }
      const html = res.body.toString('utf8');
      const tt = extractVar(html, 's_tt');
      const furl = extractVar(html, 's_furl') || 'abc';
      if (!tt) {
        throw new ScraperError('TOKEN_NOT_FOUND', 'Unable to extract ssstik token from homepage');
      }
      return { tt, furl, url, httpStatus: res.statusCode };
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && isRetryable(err)) {
        await sleep(1200);
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr || new ScraperError('UPSTREAM_ERROR', 'Failed to load ssstik.io homepage');
}

function isRetryable(err) {
  if (!(err instanceof ScraperError)) return true;
  return ['RATE_LIMITED', 'UPSTREAM_ERROR', 'EMPTY_RESPONSE', 'TIMEOUT', 'NETWORK_ERROR', 'DNS_ERROR', 'HTTP_ERROR'].includes(err.code);
}

async function postResult(url, home, session, locale, timeout) {
  const endpoint = `${baseUrl()}/${home.furl}?url=dl`;
  const referer = `${baseUrl()}/${encodeURIComponent(locale)}`;
  const params = new URLSearchParams();
  params.set('id', url);
  params.set('locale', locale);
  params.set('tt', home.tt);
  const headers = {
    'User-Agent': UA,
    Accept: '*/*',
    'Accept-Language': locale === 'id' ? 'id-ID,id;q=0.9,en;q=0.8' : 'en-US,en;q=0.9',
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'HX-Request': 'true',
    'HX-Trigger': '_gcaptcha_pt',
    'HX-Target': 'target',
    'HX-Current-URL': referer,
    Origin: baseUrl(),
    Referer: referer,
  };
  const cookie = cookieHeader(session);
  if (cookie) headers.Cookie = cookie;
  const res = await httpRequest(endpoint, {
    method: 'POST',
    headers,
    body: params.toString(),
    timeout,
  });
  storeCookies(session, res.headers);
  return res;
}

function parseCount(label) {
  if (label == null) return null;
  const text = String(label).trim();
  if (!text) return null;
  const m = text.match(/^([\d.,\s]+)\s*([A-Za-z]+)?$/);
  if (!m) return null;
  let numStr = m[1].replace(/\s+/g, '');
  const suffixRaw = (m[2] || '').toUpperCase();
  const multipliers = {
    '': 1,
    K: 1e3,
    RB: 1e3,
    M: 1e6,
    JT: 1e6,
    B: 1e9,
  };
  const multiplier = multipliers[suffixRaw];
  if (multiplier == null) return null;
  if (multiplier === 1) {
    const digits = numStr.replace(/[.,]/g, '');
    const n = Number(digits);
    return Number.isFinite(n) ? n : null;
  }
  if (numStr.includes(',') && numStr.includes('.')) {
    numStr = numStr.replace(/,/g, '');
  } else if (numStr.includes(',')) {
    numStr = numStr.replace(',', '.');
  }
  const n = Number(numStr);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * multiplier);
}

function extractFirst(html, patterns) {
  for (const re of patterns) {
    const m = String(html).match(re);
    if (m && m[1] != null) return decodeEntities(m[1].trim());
  }
  return null;
}

function parseDurationSeconds(label) {
  if (!label) return null;
  const parts = String(label).trim().split(':').map((p) => Number(p));
  if (!parts.length || parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 1) return parts[0];
  return null;
}

function parseResultHtml(html) {
  const source = String(html || '');
  if (!/<div[^>]*class=["'][^"']*result_viewer/i.test(source)) {
    const panelMatch = source.match(/<div[^>]*class=["'][^"']*panel[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*<\/div>/i);
    const message = stripTags(panelMatch ? panelMatch[1] : source).replace(/\s+/g, ' ').trim();
    if (message) {
      if (/not a valid tiktok link/i.test(message)) {
        throw new ScraperError('INVALID_URL', 'Link is not a valid TikTok video link', { upstreamMessage: message.slice(0, 400) });
      }
      const codeMatch = message.match(/Error code:\s*([^.]*?)(?:\.|$)/i);
      const upstreamCode = codeMatch ? codeMatch[1].trim() : null;
      const err = new ScraperError('UPSTREAM_ERROR', message.slice(0, 400), {
        upstreamMessage: message.slice(0, 400),
      });
      if (upstreamCode) err.details.upstreamCode = upstreamCode;
      throw err;
    }
    throw new ScraperError('EMPTY_RESPONSE', 'ssstik.io returned an empty response');
  }

  const authorRaw = extractFirst(source, [/<div[^>]*class=["'][^"']*ssr-author[^"']*["'][^>]*>\s*<h2[^>]*>([\s\S]*?)<\/h2>/i]);
  const captionRaw = extractFirst(source, [/<p[^>]*class=["'][^"']*ssr-caption[^"']*["'][^>]*>([\s\S]*?)<\/p>/i]);
  const duration = extractFirst(source, [/<span[^>]*class=["'][^"']*ssr-dur[^"']*["'][^>]*>([\s\S]*?)<\/span>/i]);
  const avatar = extractFirst(source, [/<img[^>]*class=["'][^"']*ssr-ava[^"']*["'][^>]*src=["']([^"']+)["']/i, /<img[^>]*src=["']([^"']+)["'][^>]*class=["'][^"']*ssr-ava/i]);
  const preview = extractFirst(source, [/ssrPreview\(\s*['"]([^'"]+)['"]\s*\)/i]);

  let thumbnail = null;
  const posterTag = source.match(/<div[^>]*class=["'][^"']*ssr-poster[^"']*["'][^>]*>/i);
  if (posterTag) {
    const styleMatch = posterTag[0].match(/\bstyle="([^"]*)"/i) || posterTag[0].match(/\bstyle='([^']*)'/i);
    if (styleMatch) {
      const urlMatch = styleMatch[1].match(/url\(\s*['"]?([^'")]+)['"]?\s*\)/i);
      if (urlMatch) thumbnail = decodeEntities(urlMatch[1]);
    }
  }

  const statsBlockMatch = source.match(/<div[^>]*class=["'][^"']*ssr-stats[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const statLabels = [];
  if (statsBlockMatch) {
    const spanRe = /<span[^>]*>([\s\S]*?)<\/span>/gi;
    let m;
    while ((m = spanRe.exec(statsBlockMatch[1]))) {
      const text = stripTags(m[1]);
      if (text) statLabels.push(text);
    }
  }
  const stats = {
    likes: statLabels[0] != null ? parseCount(statLabels[0]) : null,
    likesLabel: statLabels[0] != null ? statLabels[0] : null,
    comments: statLabels[1] != null ? parseCount(statLabels[1]) : null,
    commentsLabel: statLabels[1] != null ? statLabels[1] : null,
    shares: statLabels[2] != null ? parseCount(statLabels[2]) : null,
    sharesLabel: statLabels[2] != null ? statLabels[2] : null,
  };

  let videoUrl = null;
  let videoLabel = null;
  let mp3Url = null;
  let mp3Label = null;
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let am;
  while ((am = anchorRe.exec(source))) {
    const attrs = am[1];
    const inner = am[2];
    const hrefMatch = attrs.match(/\bhref=["']([^"']*)["']/i);
    const classMatch = attrs.match(/\bclass=["']([^"']*)["']/i);
    if (!hrefMatch) continue;
    const href = decodeEntities(hrefMatch[1]);
    if (!href || /^javascript:/i.test(href)) continue;
    const cls = classMatch ? classMatch[1] : '';
    const txtMatch = inner.match(/<span[^>]*class=["'][^"']*\btxt\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const label = txtMatch ? stripTags(txtMatch[1]) : null;
    const isHd = /(?:^|\s)without_watermark_hd(?:\s|$)/.test(cls);
    const isVideo = /(?:^|\s)without_watermark(?:\s|$)/.test(cls) && !isHd;
    const isMp3 = /(?:^|\s)ssr-btn-mp3(?:\s|$)/.test(cls) || /(?:^|\s)music(?:\s|$)/.test(cls);
    if (isVideo && !videoUrl) {
      videoUrl = href;
      videoLabel = label;
    } else if (isMp3 && !mp3Url) {
      mp3Url = href;
      mp3Label = label;
    }
  }

  let hdDirectUrl = null;
  let hdLabel = null;
  const hdTagMatch = source.match(/<a\b[^>]*id=["']hd_download["'][^>]*>/i);
  if (hdTagMatch) {
    const dm = hdTagMatch[0].match(/data-directurl=["']([^"']+)["']/i);
    if (dm) hdDirectUrl = decodeEntities(dm[1]);
  }
  if (hdTagMatch) {
    const rest = source.slice(hdTagMatch.index);
    const close = rest.indexOf('</a>');
    if (close !== -1) {
      const inner = rest.slice(0, close);
      const tm = inner.match(/<span[^>]*class=["'][^"']*\btxt\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
      if (tm) hdLabel = stripTags(tm[1]);
    }
  }

  let hdToken = null;
  const inputRe = /<input\b[^>]*>/gi;
  let im;
  while ((im = inputRe.exec(source))) {
    const tag = im[0];
    if (/\bname=["']tt["']/i.test(tag)) {
      const vm = tag.match(/\bvalue=["']([^"']*)["']/i);
      if (vm) {
        hdToken = decodeEntities(vm[1]);
        break;
      }
    }
  }

  if (!videoUrl) {
    throw new ScraperError('PARSE_FAILED', 'No TikTok video download link found in ssstik.io response');
  }

  return {
    author: authorRaw ? stripTags(authorRaw) : null,
    caption: captionRaw ? stripTags(captionRaw) : null,
    duration: duration || null,
    durationSeconds: parseDurationSeconds(duration),
    stats,
    thumbnail: thumbnail || null,
    avatar: avatar || null,
    previewUrl: preview || null,
    videoUrl,
    videoLabel: videoLabel || null,
    mp3Url,
    mp3Label: mp3Label || null,
    hdDirectUrl,
    hdLabel: hdLabel || null,
    hdToken,
  };
}

function videoIdFromData(data, resolvedUrl) {
  const candidates = [data.videoUrl, data.previewUrl, resolvedUrl];
  for (const value of candidates) {
    if (!value) continue;
    const m = String(value).match(/\/ssstik\/(?:v\/)?(\d{6,})/) || String(value).match(/\/video\/(\d{6,})/) || String(value).match(/\/photo\/(\d{6,})/);
    if (m) return m[1];
  }
  return null;
}

function usernameFromUrl(value) {
  if (!value) return null;
  const m = String(value).match(/tiktok\.com\/@([A-Za-z0-9._]+)/i);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch (_) {
    return m[1];
  }
}

function decodeTikcdnOriginal(url) {
  if (!url) return null;
  const m = String(url).match(/\/ssstik\/([A-Za-z0-9+/=_-]+)$/);
  if (!m) return null;
  try {
    const normalized = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(normalized, 'base64').toString('utf8');
    if (/^https?:\/\//i.test(decoded)) return decoded;
    return null;
  } catch (_) {
    return null;
  }
}

async function resolveHdLink(parsed, hdToken, locale, session, timeout) {
  if (!parsed.hdDirectUrl) return null;
  const referer = `${baseUrl()}/${encodeURIComponent(locale)}`;
  const token = hdToken || parsed.hdToken;
  if (!token) {
    throw new ScraperError('HD_UNAVAILABLE', 'HD request token was not found in the ssstik.io response');
  }
  const headers = {
    'User-Agent': UA,
    Accept: '*/*',
    'Content-Type': 'application/x-www-form-urlencoded',
    'HX-Request': 'true',
    'HX-Trigger': 'hd_download',
    'HX-Target': 'hd_download',
    'HX-Current-URL': referer,
    Origin: baseUrl(),
    Referer: referer,
  };
  const cookie = cookieHeader(session);
  if (cookie) headers.Cookie = cookie;
  const body = new URLSearchParams({ tt: token }).toString();
  const hdUrl = parsed.hdDirectUrl.startsWith('http') ? parsed.hdDirectUrl : `${baseUrl()}${parsed.hdDirectUrl}`;
  const res = await httpRequest(hdUrl, { method: 'POST', headers, body, timeout });
  storeCookies(session, res.headers);
  const redirect = res.headers['hx-redirect'] || res.headers['hx_redirect'];
  if (res.statusCode < 200 || res.statusCode >= 300 || !redirect) {
    throw new ScraperError('HD_UNAVAILABLE', `HD link was not returned by ssstik.io (HTTP ${res.statusCode})`, {
      httpStatus: res.statusCode,
      trigger: res.headers['hx-trigger'] || null,
    });
  }
  const url = Array.isArray(redirect) ? redirect[0] : redirect;
  return {
    url,
    originalUrl: decodeTikcdnOriginal(url),
    label: parsed.hdLabel || 'HD',
  };
}

async function scrape(input, opts) {
  const options = opts || {};
  const timeout = options.timeout || DEFAULT_TIMEOUT;
  const locale = options.locale || DEFAULT_LOCALE;
  const normalized = normalizeInput(input);
  if (!normalized) {
    throw new ScraperError('INVALID_URL', `Invalid TikTok URL: ${input}`);
  }

  let resolved = { url: normalized, hops: [], redirected: false };
  if (isShortLink(normalized)) {
    resolved = await resolveShortUrlWithRetry(normalized, timeout);
    if (!/tiktok\.com\/(?:@[^/]+\/(?:video|photo)\/|v\/)/i.test(resolved.url) && !/\/video\/\d+/.test(resolved.url)) {
      const canonical = normalizeInput(resolved.url);
      if (!canonical) {
        throw new ScraperError('RESOLVE_FAILED', 'Could not resolve TikTok short link to a video URL', { resolvedUrl: resolved.url });
      }
      resolved.url = canonical;
    }
  }

  let lastErr = null;
  let attemptUsed = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    attemptUsed = attempt + 1;
    const session = createSession();
    try {
      const home = await fetchHome(session, locale, timeout);
      const res = await postResult(resolved.url, home, session, locale, timeout);
      if (res.statusCode === 429) {
        throw new ScraperError('RATE_LIMITED', 'ssstik.io rate limit reached (HTTP 429)', { httpStatus: 429 });
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new ScraperError('HTTP_ERROR', `ssstik.io returned HTTP ${res.statusCode}`, { httpStatus: res.statusCode });
      }
      const html = res.body.toString('utf8');
      if (!html.trim()) {
        throw new ScraperError('EMPTY_RESPONSE', 'ssstik.io returned an empty response (invalid, private, or unavailable video)', {
          inputUrl: resolved.url,
          httpStatus: res.statusCode,
        });
      }
      const data = parseResultHtml(html);
      return { data, resolved, session, home, httpStatus: res.statusCode, attempts: attemptUsed };
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && isRetryable(err)) {
        await sleep(1500);
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr || new ScraperError('EMPTY_RESPONSE', 'ssstik.io returned an empty response');
}

function pickFormatDownloads(video, format) {
  const entries = [];
  const downloads = video.downloads || {};
  const pushFormat = (name, item, ext, fallbackLabel) => {
    if (!item || !item.url) return;
    entries.push({ format: name, url: item.url, label: item.label || fallbackLabel, ext });
  };
  if (format === 'video') pushFormat('video', downloads.video, 'mp4', 'Tanpa tanda air');
  else if (format === 'hd') pushFormat('hd', downloads.hd, 'mp4', 'Tanpa tanda air HD');
  else if (format === 'mp3') pushFormat('mp3', downloads.mp3, 'mp3', 'Unduh MP3');
  else if (format === 'all') {
    pushFormat('video', downloads.video, 'mp4', 'Tanpa tanda air');
    pushFormat('hd', downloads.hd, 'mp4', 'Tanpa tanda air HD');
    pushFormat('mp3', downloads.mp3, 'mp3', 'Unduh MP3');
  }
  return entries;
}

function defaultFilenameBase(video) {
  const idPart = video.id || 'ssstik';
  const userPart = video.authorUsername || 'tiktok';
  return sanitizeFilename(`${idPart}_${userPart}`) || 'ssstik_video';
}

async function runDownloads(video, opts) {
  const format = opts.format || 'video';
  const entries = pickFormatDownloads(video, format);
  if (!entries.length) {
    throw new ScraperError('DOWNLOAD_UNAVAILABLE', `No download link available for format: ${format}`);
  }
  const outdir = path.resolve(opts.outdir || DEFAULT_OUTDIR);
  fs.mkdirSync(outdir, { recursive: true });
  const downloaded = [];
  let base = defaultFilenameBase(video);
  let custom = null;
  if (opts.filename) {
    custom = sanitizeFilename(path.basename(String(opts.filename)));
    if (!custom) throw new ScraperError('INVALID_ARGUMENT', '--filename is empty after sanitization');
  }
  for (const entry of entries) {
    let name;
    if (custom) {
      if (entries.length === 1) {
        name = /\.[A-Za-z0-9]{2,5}$/.test(custom) ? custom : `${custom}.${entry.ext}`;
      } else {
        base = custom.replace(/\.[A-Za-z0-9]{2,5}$/, '');
        name = `${base}_${entry.format}.${entry.ext}`;
      }
    } else {
      name = format === 'all' ? `${base}_${entry.format}.${entry.ext}` : `${base}_${entry.format}.${entry.ext}`;
    }
    const dest = path.join(outdir, name);
    const result = await downloadFile(entry.url, dest, {
      timeout: opts.timeout || DEFAULT_TIMEOUT,
      headers: {
        'User-Agent': UA,
        Accept: '*/*',
        Referer: `${baseUrl()}/`,
      },
    });
    downloaded.push({
      format: entry.format,
      label: entry.label,
      path: result.path,
      bytes: result.bytes,
      contentType: result.contentType,
      httpStatus: result.httpStatus,
    });
  }
  return downloaded;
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
    url: null,
    locale: DEFAULT_LOCALE,
    hd: true,
    format: 'video',
    download: false,
    outdir: DEFAULT_OUTDIR,
    filename: null,
    timeout: DEFAULT_TIMEOUT,
    pretty: true,
    out: null,
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--version' || arg === '-V') opts.version = true;
    else if (arg === '--compact') opts.pretty = false;
    else if (arg === '--pretty') opts.pretty = true;
    else if (arg === '--no-hd') opts.hd = false;
    else if (arg === '--hd') opts.hd = true;
    else if (arg === '--download' || arg === '-d') opts.download = true;
    else if (arg === '--locale') {
      if (argv[i + 1] == null) throw new ScraperError('INVALID_ARGUMENT', '--locale requires a value');
      opts.locale = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--locale=')) {
      opts.locale = arg.slice('--locale='.length);
    } else if (arg === '--format') {
      if (argv[i + 1] == null) throw new ScraperError('INVALID_ARGUMENT', '--format requires a value');
      opts.format = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--format=')) {
      opts.format = arg.slice('--format='.length);
    } else if (arg === '--outdir') {
      if (argv[i + 1] == null) throw new ScraperError('INVALID_ARGUMENT', '--outdir requires a value');
      opts.outdir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--outdir=')) {
      opts.outdir = arg.slice('--outdir='.length);
    } else if (arg === '--filename') {
      if (argv[i + 1] == null) throw new ScraperError('INVALID_ARGUMENT', '--filename requires a value');
      opts.filename = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--filename=')) {
      opts.filename = arg.slice('--filename='.length);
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
    } else if (opts.url === null) {
      opts.url = arg;
    } else {
      throw new ScraperError('INVALID_ARGUMENT', 'Only one URL can be provided');
    }
  }
  if (!['video', 'hd', 'mp3', 'all'].includes(opts.format)) {
    throw new ScraperError('INVALID_ARGUMENT', '--format must be one of: video, hd, mp3, all');
  }
  if (!/^[a-zA-Z]{2,5}$/.test(opts.locale)) {
    throw new ScraperError('INVALID_ARGUMENT', '--locale must be a short locale code like id or en');
  }
  opts.locale = opts.locale.toLowerCase();
  return opts;
}

function usage() {
  return [
    `${SCRAPER_NAME} v${VERSION} - TikTok downloader via ssstik.io (AUTHOR: ${AUTHOR})`,
    '',
    'Usage:',
    `  node ${SCRAPER_NAME}.js <tiktok-url|tiktok-share-text> [options]`,
    '',
    'Options:',
    `  --format <f>        Link/download format: video (default), hd, mp3, all`,
    '  --download, -d      Download selected format to disk',
    `  --outdir <dir>      Download directory (default ${DEFAULT_OUTDIR})`,
    '  --filename <name>   Custom output filename for --download',
    '  --no-hd             Skip resolving the HD link (saves one request)',
    `  --locale <code>     ssstik.io locale (default ${DEFAULT_LOCALE})`,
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
    if (!opts.url) {
      throw new ScraperError('MISSING_URL', 'TikTok URL is required. Usage: node ssstik.js <tiktok-url>');
    }
    const normalized = normalizeInput(opts.url);
    if (!normalized) {
      throw new ScraperError('INVALID_URL', `Invalid TikTok URL: ${opts.url}`);
    }

    const result = await scrape(opts.url, opts);
    const d = result.data;

    const downloads = {
      video: d.videoUrl ? { label: d.videoLabel || 'Tanpa tanda air', url: d.videoUrl } : null,
      hd: null,
      mp3: d.mp3Url ? { label: d.mp3Label || 'Unduh MP3', url: d.mp3Url } : null,
    };

    let hdError = null;
    if (opts.hd) {
      try {
        const hd = await resolveHdLink(d, d.hdToken, opts.locale, result.session, opts.timeout);
        if (hd) {
          downloads.hd = {
            label: hd.label,
            url: hd.url,
            originalUrl: hd.originalUrl,
          };
        }
      } catch (err) {
        const e = err instanceof ScraperError ? err : new ScraperError('HD_UNAVAILABLE', err.message || String(err));
        hdError = { code: e.code, message: e.message };
      }
    }

    const video = {
      id: videoIdFromData(d, result.resolved.url),
      author: d.author,
      authorUsername: usernameFromUrl(result.resolved.url) || usernameFromUrl(normalized),
      caption: d.caption,
      duration: d.duration,
      durationSeconds: d.durationSeconds,
      stats: d.stats,
      thumbnail: d.thumbnail,
      avatar: d.avatar,
      previewUrl: d.previewUrl,
      downloads,
    };

    let downloaded = null;
    if (opts.download) {
      downloaded = await runDownloads(video, opts);
    }

    const output = {
      ok: true,
      scraper: SCRAPER_NAME,
      version: VERSION,
      author: AUTHOR,
      fetchedAt: new Date().toISOString(),
      source: baseUrl(),
      input: {
        url: opts.url,
        resolvedUrl: result.resolved.url,
        redirected: result.resolved.redirected,
      },
      video,
      downloaded,
      meta: {
        locale: opts.locale,
        userAgent: UA,
        httpStatus: result.httpStatus,
        attempts: result.attempts,
        hdResolved: downloads.hd !== null,
        hdError,
        redirectHops: result.resolved.hops,
      },
    };

    const text = `${JSON.stringify(output, null, opts.pretty ? 2 : 0)}\n`;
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
  isShortLink,
  parseCount,
  parseResultHtml,
  parseDurationSeconds,
  parseArgs,
  scrape,
  httpRequest,
  downloadFile,
  main,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
