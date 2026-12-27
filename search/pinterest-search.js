const axios = require('axios');

const AUTHOR = 'Xvlovers';
const BASE = 'https://www.pinterest.com';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7'
};

function uniq(a) { return [...new Set(a.filter(Boolean))]; }

function extractInitialReduxState(html) {
  if (typeof html !== 'string') return null;

  const marker = 'initialReduxState';
  const idx = html.indexOf(marker);
  if (idx === -1) return null;

  const colon = html.indexOf(':', idx);
  if (colon === -1) return null;

  let start = html.indexOf('{', colon);
  if (start === -1) return null;

  let depth = 0;
  let inStr = false;
  let strChar = '';
  let escape = false;
  let end = -1;

  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (escape) { escape = false; continue; }
    if (inStr) {
      if (ch === '\\') { escape = true; continue; }
      if (ch === strChar) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = true; strChar = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
  }

  if (end === -1) return null;

  const objText = html.slice(start, end + 1);

  try {
    const fn = new Function(`return (${objText});`);
    return fn();
  } catch (e) {
    return null;
  }
}

function pickImage(images, preferred) {
  if (!images || typeof images !== 'object') return null;
  if (preferred) {
    for (const key of preferred) {
      if (images[key] && images[key].url) {
        return { key, url: images[key].url, width: images[key].width || null, height: images[key].height || null };
      }
    }
  }
  for (const key of Object.keys(images)) {
    if (images[key] && images[key].url) {
      return { key, url: images[key].url, width: images[key].width || null, height: images[key].height || null };
    }
  }
  return null;
}

function normalizePin(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.type && raw.type !== 'pin') return null;

  const imgOrig = pickImage(raw.images, ['orig', '736x', '474x', '236x']);
  const imgMedium = pickImage(raw.images, ['736x', '474x', '236x']);
  const imgSmall = pickImage(raw.images, ['236x', '474x']);

  const author = raw.pinner
    ? {
        id: raw.pinner.id || null,
        username: raw.pinner.username || null,
        fullName: raw.pinner.full_name || null
      }
    : (raw.origin_pinner
        ? {
            id: raw.origin_pinner.id || null,
            username: raw.origin_pinner.username || null,
            fullName: raw.origin_pinner.full_name || null
          }
        : null);

  return {
    id: raw.id || null,
    title: raw.title || (raw.grid_title && raw.grid_title.trim()) || raw.seo_alt_text || null,
    description: raw.description || raw.closeup_unified_description || null,
    link: raw.link || null,
    domain: raw.domain || raw.rich_summary && raw.rich_summary.site_name || null,
    image_original: imgOrig,
    image_medium: imgMedium,
    image_small: imgSmall,
    dominant_color: raw.dominant_color || null,
    board_id: raw.board && raw.board.id || null,
    board_name: raw.board && raw.board.name || null,
    author,
    is_video: raw.story_pin_data ? true : (raw.videos ? true : false),
    video_url: raw.videos && raw.videos.video_list
      ? pickImage(raw.videos.video_list, ['V_720P', 'V_HLSV4', 'V_480P'])
      : null,
    pin_url: raw.id ? `https://www.pinterest.com/pin/${raw.id}/` : null
  };
}

function parsePinsFromState(state) {
  if (!state) return [];
  const pinsMap = state.pins || {};
  const results = [];
  for (const key of Object.keys(pinsMap)) {
    const pin = normalizePin(pinsMap[key]);
    if (pin) results.push(pin);
  }
  return results;
}

async function fetchPage(url) {
  const res = await axios.get(url, {
    headers: HEADERS,
    timeout: 20000,
    maxRedirects: 5,
    validateStatus: () => true,
    responseType: 'text'
  });
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`HTTP ${res.status}`);
    err.statusCode = res.status;
    throw err;
  }
  return res.data;
}

async function main() {
  const mode = (process.argv[2] || 'search').toLowerCase();
  const arg = process.argv[3] || null;

  const out = {
    author: AUTHOR,
    status: false,
    data: null
  };

  try {
    if (mode === 'search') {
      if (!arg) {
        out.message = 'Usage: node pinterest-search.js search <keyword>';
        console.log(JSON.stringify(out, null, 2));
        return;
      }
      const url = `${BASE}/search/pins/?q=${encodeURIComponent(arg)}&rs=typed`;
      const html = await fetchPage(url);
      const state = extractInitialReduxState(html);
      const pins = parsePinsFromState(state);

      out.data = {
        mode: 'search',
        url,
        query: arg,
        totalPins: pins.length,
        pins
      };
      out.status = pins.length > 0;
      if (pins.length === 0) {
        out.message = 'No pins parsed from initialReduxState.pins (possible unauth lockdown)';
      }
    } else if (mode === 'home') {
      const url = `${BASE}/`;
      const html = await fetchPage(url);
      const state = extractInitialReduxState(html);
      const pins = parsePinsFromState(state);

      out.data = {
        mode: 'home',
        url,
        totalPins: pins.length,
        pins
      };
      out.status = pins.length > 0;
      if (pins.length === 0) {
        out.message = 'No pins parsed from home initialReduxState.pins';
      }
    } else {
      out.message = `Unknown mode: ${mode}. Use: search <q> | home`;
    }

    console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    out.status = false;
    out.message = err.message;
    if (err.statusCode) out.statusCode = err.statusCode;
    console.log(JSON.stringify(out, null, 2));
  }
}

main();