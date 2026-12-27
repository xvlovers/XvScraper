const axios = require('axios');

const AUTHOR = 'Xvlovers';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Accept': 'application/json, text/plain, */*'
};

const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

function formatUuid(raw) {
  if (!raw || raw.length !== 32) return null;
  return `${raw.slice(0,8)}-${raw.slice(8,12)}-${raw.slice(12,16)}-${raw.slice(16,20)}-${raw.slice(20)}`;
}

function b64json(v) {
  try { return JSON.parse(Buffer.from(v, 'base64').toString('utf8')); } catch (_) { return null; }
}

async function get(url) {
  const r = await axios.get(url, {
    headers: HEADERS,
    timeout: 20000,
    maxRedirects: 5,
    validateStatus: () => true,
    responseType: 'json'
  });
  return { status: r.status, data: r.data };
}

async function main() {
  const input = process.argv[2];
  const out = { author: AUTHOR, status: false, data: null };

  try {
    if (!input) {
      out.message = 'Usage: node mcstalk.js <username>';
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    const username = input.replace(/^@+/, '').trim();
    if (!USERNAME_RE.test(username)) {
      out.message = 'Invalid Minecraft username (3-16 chars, A-Z a-z 0-9 _)';
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    const uuidRes = await get(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(username)}`);

    if (uuidRes.status === 404) {
      out.message = `User "${username}" not found`;
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (uuidRes.status === 429) {
      out.message = 'Rate limited by Mojang (wait ~10 minutes)';
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (uuidRes.status !== 200 || !uuidRes.data || !uuidRes.data.id) {
      out.message = `Mojang UUID lookup failed: HTTP ${uuidRes.status}`;
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    const uuid = uuidRes.data.id;
    const name = uuidRes.data.name || username;

    let skin = null;
    let cape = null;
    let skinModel = 'classic';
    let profileStatus = null;
    let texturesRaw = null;

    const profRes = await get(`https://sessionserver.mojang.com/session/minecraft/profile/${uuid}`);
    profileStatus = profRes.status;

    if (profRes.status === 200 && profRes.data && Array.isArray(profRes.data.properties)) {
      for (const prop of profRes.data.properties) {
        if (prop.name === 'textures' && prop.value) {
          texturesRaw = prop.value;
          const dec = b64json(prop.value);
          if (dec && dec.textures) {
            if (dec.textures.SKIN) {
              skin = dec.textures.SKIN.url || null;
              skinModel = (dec.textures.SKIN.metadata && dec.textures.SKIN.metadata.model) || 'classic';
            }
            if (dec.textures.CAPE) cape = dec.textures.CAPE.url || null;
          }
        }
      }
    }

    const uuidFormatted = formatUuid(uuid);

    out.data = {
      name,
      uuid,
      uuidFormatted,
      skin,
      cape,
      skinModel,
      hasCape: cape !== null,
      skinUrl: skin,
      profileUrl: `https://namemc.com/profile/${uuidFormatted}`,
      avatar: `https://crafatar.com/avatars/${uuid}?size=256&overlay`,
      avatarRaw: `https://crafatar.com/avatars/${uuid}?size=256`,
      body: `https://crafatar.com/renders/body/${uuid}?size=256`,
      head: `https://crafatar.com/renders/head/${uuid}?size=256`,
      mojangStatus: {
        uuidLookup: uuidRes.status,
        sessionProfile: profileStatus
      }
    };

    out.status = true;
    console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    out.status = false;
    out.message = err.message;
    if (err.code) out.code = err.code;
    console.log(JSON.stringify(out, null, 2));
  }
}

main();