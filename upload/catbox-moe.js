const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');

const AUTHOR = 'Xvlovers';
const API = 'https://catbox.moe/user/api.php';
const MAX_SIZE = 200 * 1024 * 1024;

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Accept': 'text/plain, */*',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
  'Origin': 'https://catbox.moe',
  'Referer': 'https://catbox.moe/'
};

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function uploadFile(filePath, userhash) {
  if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_SIZE) throw new Error(`File too large: ${stat.size} bytes (max ${MAX_SIZE})`);
  if (stat.size === 0) throw new Error('File is empty');

  const form = new FormData();
  form.append('reqtype', 'fileupload');
  if (userhash) form.append('userhash', userhash);
  form.append('fileToUpload', fs.createReadStream(filePath), path.basename(filePath));

  const res = await axios.post(API, form, {
    headers: { ...HEADERS, ...form.getHeaders() },
    timeout: 120000,
    maxRedirects: 5,
    validateStatus: () => true,
    responseType: 'text'
  });

  const body = (res.data || '').trim();
  if (res.status !== 200) throw new Error(`Upload failed: HTTP ${res.status} - ${body.slice(0, 200)}`);
  if (!/^https?:\/\//i.test(body)) throw new Error(`Upload failed: unexpected response - ${body.slice(0, 200)}`);
  return { url: body, statusCode: res.status };
}

async function uploadFromUrl(sourceUrl, userhash) {
  if (!/^https?:\/\//i.test(sourceUrl)) throw new Error('Invalid source URL');
  const form = new FormData();
  form.append('reqtype', 'urlupload');
  if (userhash) form.append('userhash', userhash);
  form.append('url', sourceUrl);

  const res = await axios.post(API, form, {
    headers: { ...HEADERS, ...form.getHeaders() },
    timeout: 120000,
    maxRedirects: 5,
    validateStatus: () => true,
    responseType: 'text'
  });

  const body = (res.data || '').trim();
  if (res.status !== 200) throw new Error(`URL upload failed: HTTP ${res.status} - ${body.slice(0, 200)}`);
  if (!/^https?:\/\//i.test(body)) throw new Error(`URL upload failed: unexpected response - ${body.slice(0, 200)}`);
  return { url: body, statusCode: res.status };
}

async function main() {
  const mode = (process.argv[2] || '').toLowerCase();
  const arg = process.argv[3];
  const userhash = process.env.CATBOX_USERHASH || process.argv[4] || null;

  const out = { author: AUTHOR, status: false, data: null };

  try {
    if (!mode || !arg) {
      out.message = 'Usage: node catbox-upload.js <file|url> <path-or-url> [userhash]';
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    if (mode === 'file') {
      const r = await uploadFile(arg, userhash);
      out.data = {
        mode: 'fileupload',
        file: arg,
        size: fs.statSync(arg).size,
        url: r.url,
        statusCode: r.statusCode
      };
      out.status = true;
    } else if (mode === 'url') {
      const r = await uploadFromUrl(arg, userhash);
      out.data = {
        mode: 'urlupload',
        sourceUrl: arg,
        url: r.url,
        statusCode: r.statusCode
      };
      out.status = true;
    } else {
      out.message = `Unknown mode: ${mode}. Use: file <path> | url <source-url>`;
    }

    console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    out.status = false;
    out.message = err.message;
    console.log(JSON.stringify(out, null, 2));
  }
}

main();