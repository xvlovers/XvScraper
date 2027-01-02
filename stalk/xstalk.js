const axios = require('axios');

const AUTHOR = 'Xvlovers';

const headers = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function xStalk(username) {
  const user = String(username).replace(/^@/, '').trim();
  const url = `https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(user)}`;
  const { data: html } = await axios.get(url, { headers });
  const match = String(html).match(/<script id="__NEXT_DATA__" type="application\/json">(.+?)<\/script>/s);
  if (!match) throw new Error('Data profil tidak ditemukan, mungkin rate limit atau akun tidak ada.');
  const json = JSON.parse(match[1]);
  const timeline = json?.props?.pageProps?.timeline;
  const entries = timeline?.entries || [];
  const firstUser = entries.find((e) => e?.content?.tweet?.user)?.content?.tweet?.user;
  if (!firstUser) throw new Error('Akun tidak ditemukan atau tidak ada tweet publik.');
  const tweets = entries
    .filter((e) => e?.content?.tweet)
    .slice(0, 10)
    .map((e) => {
      const t = e.content.tweet;
      return {
        id: t.id_str,
        text: t.full_text || t.text,
        createdAt: t.created_at,
        likes: t.favorite_count,
        retweets: t.retweet_count,
        replies: t.reply_count,
        url: `https://x.com/${user}/status/${t.id_str}`,
        media: (t.extended_entities?.media || t.entities?.media || []).map((m) => ({
          type: m.type,
          url: m.media_url_https,
        })),
      };
    });
  return {
    username: firstUser.screen_name,
    name: firstUser.name,
    bio: firstUser.description,
    location: firstUser.location || null,
    url: firstUser.url || null,
    avatar: firstUser.profile_image_url_https?.replace('_normal', '_400x400'),
    banner: firstUser.profile_banner_url || null,
    followers: firstUser.followers_count,
    following: firstUser.friends_count,
    tweetsCount: firstUser.statuses_count,
    likesCount: firstUser.favourites_count,
    verified: Boolean(firstUser.verified || firstUser.is_blue_verified),
    createdAt: firstUser.created_at,
    profileUrl: `https://x.com/${firstUser.screen_name}`,
    latestTweets: tweets,
  };
}

if (require.main === module) {
  const username = process.argv[2];
  if (!username) {
    console.log('Usage: node stalk/xstalk.js <username>');
    process.exit(1);
  }
  xStalk(username)
    .then((result) => console.log(JSON.stringify({ author: AUTHOR, result }, null, 2)))
    .catch((err) => {
      console.error('Error:', err.response?.status || err.message);
      process.exit(1);
    });
}

module.exports = { xStalk };
