const axios = require('axios');
const cheerio = require('cheerio');

const AUTHOR = 'Xvlovers';
const BASE = 'https://donghive.vip';
const AJAX = `${BASE}/wp-admin/admin-ajax.php`;

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
  'X-Requested-With': 'XMLHttpRequest',
  'Referer': BASE + '/'
};

function uniq(a) { return [...new Set(a.filter(Boolean))]; }

async function get(url, headers) {
  return axios.get(url, {
    headers: { ...HEADERS, ...(headers || {}) },
    timeout: 20000,
    maxRedirects: 5,
    validateStatus: () => true,
    responseType: 'text'
  });
}

async function post(url, data, headers) {
  const body = new URLSearchParams(data).toString();
  return axios.post(url, body, {
    headers: {
      ...HEADERS,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      ...(headers || {})
    },
    timeout: 20000,
    validateStatus: () => true,
    responseType: 'text'
  });
}

function parseList(html) {
  const $ = cheerio.load(html || '');
  const items = [];
  $('article, .item, .bs, .bixbox .item, .listupd .bs').each((_, el) => {
    const a = $(el).find('a').first();
    const img = $(el).find('img').first();
    const href = a.attr('href') || null;
    const title = (a.attr('title') || $(el).find('h2,h3,.title,.tt').text() || a.text() || '').trim() || null;
    const poster = img.attr('src') || img.attr('data-src') || null;
    const ep = $(el).find('.ep, .eps, .epz').text().trim() || null;
    if (title || href) items.push({ title, href, poster, ep });
  });
  return items;
}

async function scrapeHome() {
  const res = await get(BASE);
  const items = parseList(res.data);
  return {
    url: BASE,
    statusCode: res.status,
    count: items.length,
    items: items.slice(0, 30)
  };
}

async function scrapeSearch(q) {
  const url = `${BASE}/?s=${encodeURIComponent(q)}`;
  const res = await get(url);
  const items = parseList(res.data);
  return {
    url,
    query: q,
    statusCode: res.status,
    count: items.length,
    items
  };
}

async function scrapeSchedule() {
  const url = `${BASE}/schedule/`;
  const res = await get(url);
  const $ = cheerio.load(res.data || '');
  const days = [];
  const links = [];
  $('a[href]').each((_, el) => {
    const h = $(el).attr('href');
    const t = $(el).text().trim();
    if (h && /episode|subtitle-indonesia/i.test(h)) links.push({ title: t || null, href: h });
  });
  const bodyText = $('body').text().replace(/\s+/g, ' ').trim();
  const dayMatch = bodyText.match(/(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)[\s\S]*?(?=(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)|$)/gi) || [];
  for (const block of dayMatch) {
    const name = (block.match(/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)/i) || [])[0] || null;
    days.push({ day: name, text: block.slice(0, 600).trim() });
  }
  return {
    url,
    statusCode: res.status,
    title: $('title').text().trim() || null,
    days,
    episodeLinks: uniq(links.map(l => l.href)).map(h => ({ href: h, title: (links.find(x => x.href === h) || {}).title || null }))
  };
}

async function resolveStreamFromEpisode(epUrl) {
  const res = await get(epUrl);
  const html = res.data || '';
  const $ = cheerio.load(html);

  const dataIds = [];
  $('[data-id]').each((_, el) => {
    const v = $(el).attr('data-id');
    if (v && /^\d+$/.test(v)) dataIds.push(v);
  });

  const title = $('title').text().trim() || null;
  const iframesStatic = [];
  $('iframe').each((_, el) => {
    const s = $(el).attr('src') || $(el).attr('data-src');
    if (s) iframesStatic.push(s);
  });

  const m3u8Static = uniq((html.match(/https?:\/\/[^"'\s]+\.(m3u8|mp4)[^"'\s]*/gi) || []));
  const embedsStatic = uniq((html.match(/https?:\/\/[^"'\s]+(embed|player|stream|server)[^"'\s]*/gi) || []));

  const playerId = dataIds.length ? dataIds[0] : null;
  let ajaxStream = null;
  let ajaxUsed = null;

  if (playerId) {
    const actions = ['player', 'get_player', 'stream', 'get_stream', 'video', 'get_video', 'episode', 'load_player'];
    for (const action of actions) {
      try {
        const r = await post(AJAX, { action, id: playerId, post_id: playerId }, { Referer: epUrl });
        const body = r.data || '';
        if (r.status === 200 && body && body.length > 20 && !/^0$|^-1$|error/i.test(body.trim())) {
          const m3u = uniq((body.match(/https?:\/\/[^"'\s]+\.(m3u8|mp4)[^"'\s]*/gi) || []));
          const ifr = (body.match(/<iframe[^>]+src=["']([^"']+)["']/gi) || []).map(s => (s.match(/src=["']([^"']+)["']/i) || [])[1]).filter(Boolean);
          const emb = uniq((body.match(/https?:\/\/[^"'\s]+(embed|player|stream|server)[^"'\s]*/gi) || []));
          if (m3u.length || ifr.length || emb.length) {
            ajaxStream = { action, statusCode: r.status, m3u8: m3u, iframes: ifr, embeds: emb, preview: body.slice(0, 800) };
            ajaxUsed = action;
            break;
          }
        }
      } catch (_) {}
    }
  }

  let wpJsonContent = null;
  const slug = (epUrl.match(/\/([^\/]+)\/?$/) || [])[1];
  if (slug) {
    try {
      const r = await get(`${BASE}/wp-json/wp/v2/posts?slug=${encodeURIComponent(slug)}`);
      if (r.status === 200 && Array.isArray(r.data) && r.data.length) {
        const c = (r.data[0].content && r.data[0].content.rendered) || '';
        wpJsonContent = {
          id: r.data[0].id,
          title: (r.data[0].title && r.data[0].title.rendered) || null,
          iframes: (c.match(/<iframe[^>]+src=["']([^"']+)["']/gi) || []).map(s => (s.match(/src=["']([^"']+)["']/i) || [])[1]).filter(Boolean),
          m3u8: uniq((c.match(/https?:\/\/[^"'\s]+\.(m3u8|mp4)[^"'\s]*/gi) || [])),
          preview: c.slice(0, 800)
        };
      }
    } catch (_) {}
  }

  return {
    url: epUrl,
    statusCode: res.status,
    title,
    playerIds: uniq(dataIds),
    iframesStatic,
    m3u8Static,
    embedsStatic,
    ajaxStream,
    wpJsonContent,
    stream: {
      ajaxAction: ajaxUsed,
      playerId,
      m3u8: (ajaxStream && ajaxStream.m3u8) || m3u8Static || [],
      iframes: (ajaxStream && ajaxStream.iframes) || iframesStatic || [],
      embeds: (ajaxStream && ajaxStream.embeds) || embedsStatic || []
    }
  };
}

async function main() {
  const mode = process.argv[2];
  const arg = process.argv[3];

  const result = { author: AUTHOR, status: false, data: null };

  try {
    if (!mode) {
      result.message = 'Usage: node donghive.js <home|search|schedule|stream> [arg]';
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (mode === 'home') {
      result.data = await scrapeHome();
      result.status = true;
    } else if (mode === 'search') {
      if (!arg) { result.message = 'search needs query'; console.log(JSON.stringify(result, null, 2)); return; }
      result.data = await scrapeSearch(arg);
      result.status = true;
    } else if (mode === 'schedule') {
      result.data = await scrapeSchedule();
      result.status = true;
    } else if (mode === 'stream') {
      if (!arg) { result.message = 'stream needs episode URL'; console.log(JSON.stringify(result, null, 2)); return; }
      result.data = await resolveStreamFromEpisode(arg);
      result.status = true;
    } else {
      result.message = `Unknown mode: ${mode}`;
    }

    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    result.status = false;
    result.message = err.message;
    console.log(JSON.stringify(result, null, 2));
  }
}

main();