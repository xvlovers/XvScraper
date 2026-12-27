const axios = require('axios');

const AUTHOR = 'Xvlovers';

const BASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
  'Origin': 'https://www.roblox.com',
  'Referer': 'https://www.roblox.com/'
};

const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;

function normalizeInput(raw) {
  if (typeof raw !== 'string') return { type: null, value: null };
  let s = raw.trim();
  if (!s) return { type: null, value: null };

  const urlMatch = s.match(/roblox\.com\/users\/(\d+)/i);
  if (urlMatch) return { type: 'id', value: Number(urlMatch[1]) };

  if (/^https?:\/\//i.test(s)) {
    const idMatch = s.match(/\/users\/(\d+)/);
    if (idMatch) return { type: 'id', value: Number(idMatch[1]) };
    return { type: null, value: null };
  }

  s = s.replace(/^@+/, '');
  if (USERNAME_RE.test(s)) return { type: 'username', value: s };
  return { type: null, value: null };
}

async function req(url, opts) {
  const options = opts || {};
  const res = await axios({
    url,
    method: options.method || 'GET',
    data: options.data,
    headers: { ...BASE_HEADERS, ...(options.headers || {}) },
    timeout: options.timeout || 20000,
    maxRedirects: 5,
    validateStatus: () => true,
    responseType: 'json'
  });
  return { status: res.status, data: res.data, headers: res.headers };
}

async function resolveByUsername(username) {
  const r1 = await req('https://users.roblox.com/v1/usernames/users', {
    method: 'POST',
    data: { usernames: [username], excludeBannedUsers: false },
    headers: { 'Content-Type': 'application/json' }
  });
  if (r1.status === 200 && r1.data && Array.isArray(r1.data.data) && r1.data.data.length) {
    return { id: r1.data.data[0].id, name: r1.data.data[0].name, displayName: r1.data.data[0].displayName, source: 'usernames/users' };
  }

  const r2 = await req(`https://users.roblox.com/v1/users/search?keyword=${encodeURIComponent(username)}&limit=10`);
  if (r2.status === 200 && r2.data && Array.isArray(r2.data.data) && r2.data.data.length) {
    const exact = r2.data.data.find(u => (u.name || '').toLowerCase() === username.toLowerCase());
    const picked = exact || r2.data.data[0];
    return { id: picked.id, name: picked.name, displayName: picked.displayName, source: 'users/search' };
  }

  return null;
}

async function getUserDetail(id) {
  const r = await req(`https://users.roblox.com/v1/users/${id}`);
  if (r.status === 200 && r.data && r.data.id) return r.data;
  return null;
}

async function getAvatar(id) {
  const out = { headshot: null, fullBody: null };
  const h = await req(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${id}&size=420x420&format=Png&isCircular=false`);
  if (h.status === 200 && h.data && Array.isArray(h.data.data) && h.data.data[0]) {
    out.headshot = { url: h.data.data[0].imageUrl || null, state: h.data.data[0].state || null };
  }
  const f = await req(`https://thumbnails.roblox.com/v1/users/avatar?userIds=${id}&size=720x720&format=Png&isCircular=false`);
  if (f.status === 200 && f.data && Array.isArray(f.data.data) && f.data.data[0]) {
    out.fullBody = { url: f.data.data[0].imageUrl || null, state: f.data.data[0].state || null };
  }
  return out;
}

async function getFriends(id) {
  const out = { friends: null, followers: null, followings: null };
  const f = await req(`https://friends.roblox.com/v1/users/${id}/friends/count`);
  if (f.status === 200 && f.data && typeof f.data.count === 'number') out.friends = f.data.count;
  const fl = await req(`https://friends.roblox.com/v1/users/${id}/followers/count`);
  if (fl.status === 200 && fl.data && typeof fl.data.count === 'number') out.followers = fl.data.count;
  const fo = await req(`https://friends.roblox.com/v1/users/${id}/followings/count`);
  if (fo.status === 200 && fo.data && typeof fo.data.count === 'number') out.followings = fo.data.count;
  return out;
}

async function getGroups(id) {
  const r = await req(`https://groups.roblox.com/v2/users/${id}/groups/roles`);
  if (r.status !== 200 || !r.data || !Array.isArray(r.data.data)) return [];
  return r.data.data.map(g => ({
    id: g.group && g.group.id || null,
    name: g.group && g.group.name || null,
    role: g.role && g.role.name || null,
    rank: g.role && g.role.rank || null
  }));
}

function buildProfile(user, avatar, friends, groups) {
  const created = user.created ? new Date(user.created) : null;
  return {
    id: user.id || null,
    username: user.name || null,
    displayName: user.displayName || null,
    description: user.description || null,
    isBanned: typeof user.isBanned === 'boolean' ? user.isBanned : null,
    hasVerifiedBadge: typeof user.hasVerifiedBadge === 'boolean' ? user.hasVerifiedBadge : null,
    created: created ? created.toISOString() : null,
    createdRaw: user.created || null,
    profileUrl: user.id ? `https://www.roblox.com/users/${user.id}/profile` : null,
    avatar: avatar || { headshot: null, fullBody: null },
    stats: {
      friends: friends && friends.friends != null ? friends.friends : null,
      followers: friends && friends.followers != null ? friends.followers : null,
      followings: friends && friends.followings != null ? friends.followings : null
    },
    groups: groups || []
  };
}

async function main() {
  const input = process.argv[2];
  const out = { author: AUTHOR, status: false, data: null };

  try {
    if (!input) {
      out.message = 'Usage: node robloxstalk.js <username|@username|profile-url>';
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    const norm = normalizeInput(input);
    if (!norm.type) {
      out.message = 'Invalid username or URL';
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    let userId = null;
    let resolved = null;

    if (norm.type === 'id') {
      userId = norm.value;
    } else {
      resolved = await resolveByUsername(norm.value);
      if (!resolved) {
        out.message = `User "${norm.value}" not found`;
        console.log(JSON.stringify(out, null, 2));
        return;
      }
      userId = resolved.id;
    }

    const user = await getUserDetail(userId);
    if (!user) {
      out.message = `User ID ${userId} not found`;
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    const [avatar, friends, groups] = await Promise.all([
      getAvatar(userId),
      getFriends(userId),
      getGroups(userId)
    ]);

    out.data = {
      resolvedVia: resolved ? resolved.source : 'direct-id',
      profile: buildProfile(user, avatar, friends, groups)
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