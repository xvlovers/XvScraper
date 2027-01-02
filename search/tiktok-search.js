const axios = require('axios');
const fs = require('fs');
const path = require('path');

const AUTHOR = 'Xvlovers';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7'
};

function decodeHtml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
}

function mapVideo(v) {
  return {
    id: v.video_id || v.id,
    title: v.title || '',
    author: v.author?.unique_id || '',
    nickname: v.author?.nickname || '',
    cover: v.cover || v.origin_cover || null,
    duration: v.duration || null,
    plays: v.play_count ?? null,
    likes: v.digg_count ?? null,
    comments: v.comment_count ?? null,
    shares: v.share_count ?? null,
    url: `https://www.tiktok.com/@${v.author?.unique_id || 'user'}/video/${v.video_id || v.id}`,
    download: v.play ? (v.play.startsWith('http') ? v.play : `https://www.tikwm.com${v.play}`) : null,
    music: v.music ? (v.music.startsWith('http') ? v.music : `https://www.tikwm.com${v.music}`) : null
  };
}

async function tiktokSearch(query, count = 10) {
  if (!query) throw new Error('Query kosong');
  try {
    const { data } = await axios.get('https://www.tikwm.com/api/feed/search', {
      params: { keywords: query, count, cursor: 0, web: 1, hd: 1 },
      headers: HEADERS,
      timeout: 20000
    });
    const videos = (data?.data?.videos || []).map(mapVideo).filter((v) => v.id);
    if (videos.length) return videos;
  } catch {}
  const tag = query.replace(/[^\w]/g, '');
  const { data: cha } = await axios.get('https://www.tikwm.com/api/challenge/search', {
    params: { keywords: tag, count: 5 },
    headers: HEADERS,
    timeout: 20000
  });
  const challenge = cha?.data?.challenge_list?.[0];
  if (!challenge) throw new Error('Tidak ada hasil');
  const { data } = await axios.get('https://www.tikwm.com/api/challenge/posts', {
    params: { challenge_id: challenge.id, count, cursor: 0, web: 1, hd: 1 },
    headers: HEADERS,
    timeout: 20000
  });
  const videos = (data?.data?.videos || []).map(mapVideo).filter((v) => v.id);
  if (!videos.length) throw new Error('Tidak ada hasil');
  return videos;
}

async function resolveDownload(videoUrl) {
  const { data } = await axios.get('https://www.tikwm.com/api/', {
    params: { url: videoUrl, hd: 1 },
    headers: HEADERS,
    timeout: 20000
  });
  const play = data?.data?.hdplay || data?.data?.play;
  if (!play) throw new Error('Link download tidak ditemukan');
  return {
    download: play.startsWith('http') ? play : `https://www.tikwm.com${play}`,
    title: data.data.title || '',
    cover: data.data.cover || null,
    duration: data.data.duration || null,
    music: data.data.music_info?.play || null
  };
}

async function downloadVideo(video, dir = 'downloads') {
  const info = video.download ? { download: video.download } : await resolveDownload(video.url);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${video.author}-${video.id}.mp4`.replace(/[^\w.-]/g, '_');
  const filePath = path.join(dir, name);
  const res = await axios.get(info.download, { headers: HEADERS, responseType: 'stream', timeout: 120000 });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    res.data.pipe(out);
    out.on('finish', resolve);
    out.on('error', reject);
    res.data.on('error', reject);
  });
  return { ...video, ...info, filePath, sizeBytes: fs.statSync(filePath).size };
}

async function searchAndDownload(query, { count = 1, dir = 'downloads' } = {}) {
  const results = await tiktokSearch(query, Math.max(count, 10));
  const downloaded = [];
  for (const video of results.slice(0, count)) {
    downloaded.push(await downloadVideo(video, dir));
  }
  return downloaded;
}

module.exports = { tiktokSearch, downloadVideo, searchAndDownload, AUTHOR };

if (require.main === module) {
  const args = process.argv.slice(2);
  const download = args.includes('--download') || args.includes('-d');
  const query = args.filter((a) => !a.startsWith('-')).join(' ').trim();
  const run = download ? searchAndDownload(query) : tiktokSearch(query);
  run
    .then((results) => console.log(JSON.stringify({ ok: true, author: AUTHOR, data: { results } }, null, 2)))
    .catch((err) => console.log(JSON.stringify({ ok: false, author: AUTHOR, error: err.message }, null, 2)));
}
