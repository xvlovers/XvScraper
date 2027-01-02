const axios = require('axios');
const fs = require('fs');
const path = require('path');

const AUTHOR = 'Xvlovers';

const headers = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://www.pixiv.net/',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function pixivSearch(query, page = 1) {
  const url = `https://www.pixiv.net/ajax/search/artworks/${encodeURIComponent(query)}`;
  const { data } = await axios.get(url, {
    headers,
    params: {
      word: query,
      order: 'date_d',
      mode: 'all',
      p: page,
      s_mode: 's_tag',
      type: 'all',
      lang: 'en',
    },
  });
  const items = data?.body?.illustManga?.data || [];
  return items.map((item) => ({
    id: item.id,
    title: item.title,
    author: item.userName,
    authorId: item.userId,
    tags: item.tags || [],
    pageCount: item.pageCount,
    width: item.width,
    height: item.height,
    url: `https://www.pixiv.net/en/artworks/${item.id}`,
    thumbnail: item.url,
    download: item.url
      ? item.url.replace(/\/c\/[^/]+\//, '/').replace('_master1200', '').replace('_square1200', '')
      : null,
  }));
}

async function downloadArtwork(artwork, dir = 'downloads') {
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(new URL(artwork.download).pathname) || '.jpg';
  const file = path.join(dir, `${artwork.author}-${artwork.id}${ext}`);
  const res = await axios.get(artwork.download, {
    headers: { ...headers, Referer: 'https://www.pixiv.net/' },
    responseType: 'stream',
  });
  await new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(file);
    res.data.pipe(ws);
    ws.on('finish', resolve);
    ws.on('error', reject);
  });
  return file;
}

async function searchAndDownload(query, { page = 1, dir = 'downloads' } = {}) {
  const results = await pixivSearch(query, page);
  if (!results.length) throw new Error('Tidak ada hasil.');
  const file = await downloadArtwork(results[0], dir);
  return { artwork: results[0], file };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const download = args.includes('--download') || args.includes('-d');
  const query = args.filter((a) => a !== '--download' && a !== '-d').join(' ');
  if (!query) {
    console.log('Usage: node search/pixiv-search.js <query> [--download]');
    process.exit(1);
  }
  (async () => {
    const results = await pixivSearch(query);
    console.log(JSON.stringify({ author: AUTHOR, query, total: results.length, results }, null, 2));
    if (download && results.length) {
      const file = await downloadArtwork(results[0]);
      console.log(`Downloaded: ${file}`);
    }
  })().catch((err) => {
    console.error('Error:', err.response?.status || err.message);
    process.exit(1);
  });
}

module.exports = { pixivSearch, downloadArtwork, searchAndDownload };
