const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');

const AUTHOR = 'Xvlovers';
const API = 'https://litterbox.catbox.moe/resources/internals/api.php';
const VALID_TIMES = ['1h', '12h', '24h', '72h'];
const MAX_SIZE = 1024 * 1024 * 1024;

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Accept': 'text/plain, */*',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
  'Origin': 'https://litterbox.catbox.moe',
  'Referer': 'https://litterbox.catbox.moe/'
};

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function uploadFile(filePath, time) {
  if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) throw new Error(`Path is a directory: ${filePath}`);
  if (stat.size === 0) throw new Error('File is empty (0 bytes)');
  if (stat.size > MAX_SIZE) throw new Error(`File too large: ${stat.size} bytes (max ${MAX_SIZE})`);

  let lastErr = null;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const form = new FormData();
      form.append('reqtype', 'fileupload');
      form.append('time', time);
      form.append('fileToUpload', fs.createReadStream(filePath), path.basename(filePath));

      const res = await axios.post(API, form, {
        headers: { ...HEADERS, ...form.getHeaders() },
        timeout: 180000,
        maxRedirects: 5,
        validateStatus: () => true,
        responseType: 'text'
      });

      const body = (res.data || '').trim();

      if (res.status === 200 && /^https?:\/\//i.test(body)) {
        return { url: body, statusCode: res.status, attempt };
      }

      if (res.status >= 500 && attempt < 3) {
        lastErr = new Error(`HTTP ${res.status} on attempt ${attempt}`);
        await sleep(3000 * attempt);
        continue;
      }

      throw new Error(`Upload failed: HTTP ${res.status} - ${body.slice(0, 200)}`);
    } catch (err) {
      if (err.message && err.message.startsWith('Upload failed')) throw err;
      lastErr = err;
      if (attempt < 3) {
        await sleep(3000 * attempt);
        continue;
      }
      throw err;
    }
  }

  throw lastErr || new Error('Upload failed after 3 attempts');
}

async function main() {
  const filePath = process.argv[2];
  const time = process.argv[3] || '1h';

  const out = { author: AUTHOR, status: false, data: null };

  try {
    if (!filePath) {
      out.message = 'Usage: node litterbox-upload.js <file-path> [1h|12h|24h|72h]';
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (!VALID_TIMES.includes(time)) {
      out.message = `Invalid time "${time}". Use: ${VALID_TIMES.join(' | ')}`;
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    const r = await uploadFile(filePath, time);
    out.data = {
      file: filePath,
      size: fs.statSync(filePath).size,
      time,
      url: r.url,
      statusCode: r.statusCode,
      attempt: r.attempt
    };
    out.status = true;
    console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    out.status = false;
    out.message = err.message;
    console.log(JSON.stringify(out, null, 2));
  }
}

main();