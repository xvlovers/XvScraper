const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
const cheerio = require('cheerio');

const AUTHOR = 'Xvlovers';
const BASE = 'https://tmpfiles.org';
const API = 'https://tmpfiles.org/api/v1/upload';
const MAX_SIZE = 100 * 1024 * 1024;
const VALID_EXPIRE = ['1', '60', '1440', '10080', '43200'];

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Accept': 'text/html,application/json,text/plain,*/*;q=0.8',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7'
};

function extractCookies(setCookie) {
  if (!setCookie) return '';
  const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
  return arr.map(c => c.split(';')[0]).join('; ');
}

async function getToken() {
  const res = await axios.get(BASE, {
    headers: HEADERS,
    timeout: 20000,
    maxRedirects: 5,
    validateStatus: () => true,
    responseType: 'text'
  });

  if (res.status !== 200) throw new Error(`Failed to fetch home: HTTP ${res.status}`);

  const $ = cheerio.load(res.data || '');
  const token = $('input[name="_token"]').attr('value') || null;
  const cookie = extractCookies(res.headers['set-cookie']);

  if (!token) throw new Error('CSRF token not found on home page');
  return { token, cookie };
}

async function uploadFile(filePath, expire) {
  if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) throw new Error(`Path is a directory: ${filePath}`);
  if (stat.size === 0) throw new Error('File is empty (0 bytes)');
  if (stat.size > MAX_SIZE) throw new Error(`File too large: ${stat.size} bytes (max ${MAX_SIZE})`);

  const { token, cookie } = await getToken();

  const form = new FormData();
  form.append('_token', token);
  if (expire) form.append('expire', expire);
  form.append('file', fs.createReadStream(filePath), path.basename(filePath));

  const res = await axios.post(API, form, {
    headers: {
      ...HEADERS,
      ...form.getHeaders(),
      'Accept': 'application/json, text/plain, */*',
      'Origin': BASE,
      'Referer': BASE + '/',
      ...(cookie ? { 'Cookie': cookie } : {})
    },
    timeout: 120000,
    maxRedirects: 5,
    validateStatus: () => true,
    responseType: 'json'
  });

  if (res.status !== 200) {
    const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    throw new Error(`Upload failed: HTTP ${res.status} - ${body.slice(0, 300)}`);
  }

  const data = res.data;
  if (!data || data.status !== 'success' || !data.data || !data.data.url) {
    throw new Error(`Upload failed: unexpected response - ${JSON.stringify(data).slice(0, 300)}`);
  }

  const url = data.data.url;
  const direct = url.replace('tmpfiles.org/', 'tmpfiles.org/dl/');

  return { url, directUrl: direct, statusCode: res.status };
}

async function main() {
  const filePath = process.argv[2];
  const expire = process.argv[3] || null;

  const out = { author: AUTHOR, status: false, data: null };

  try {
    if (!filePath) {
      out.message = 'Usage: node tmpfiles-upload.js <file-path> [expire]';
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (expire && !VALID_EXPIRE.includes(expire)) {
      out.message = `Invalid expire "${expire}". Use: ${VALID_EXPIRE.join(' | ')} (minutes)`;
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    const r = await uploadFile(filePath, expire);
    out.data = {
      file: filePath,
      size: fs.statSync(filePath).size,
      expire: expire || 'default',
      url: r.url,
      directUrl: r.directUrl,
      statusCode: r.statusCode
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