// RENDER SERVER FILE: ivsTokens.cjs  (put it next to your main server file)
// Adds GET /api/stream-token?stream=landscape|portrait
// Returns a watch-only IVS token. No npm packages needed. Does not touch Socket.io.
//
// Add ONE line to your server, after `const app = express()`:
//   CommonJS:    require('./ivsTokens.cjs')(app);
//   ES modules:  import ivsTokens from './ivsTokens.cjs';  ivsTokens(app);
const crypto = require('crypto');

const TOKEN_HOURS = 12;
const MAX_PER_MINUTE_PER_IP = 120;   // generous: many buyers can share one barn Wi-Fi address

module.exports = function ivsTokens(app) {
  const env = process.env;
  const stages = {
    landscape: env.IVS_STAGE_ARN_LANDSCAPE,
    portrait: env.IVS_STAGE_ARN_PORTRAIT,
  };

  // A setup mistake disables only this endpoint. It never stops the auction server.
  let key = null;
  try {
    for (const name of ['IVS_STAGE_ARN_LANDSCAPE', 'IVS_STAGE_ARN_PORTRAIT', 'IVS_PUBLIC_KEY_ARN',
      'IVS_PRIVATE_KEY', 'IVS_EVENTS_URL', 'IVS_WHIP_URL']) {
      if (!env[name]) throw new Error(`missing environment variable ${name}`);
    }
    key = crypto.createPrivateKey(repairPem(env.IVS_PRIVATE_KEY));
    console.log('[ivs] viewer tokens ready');
  } catch (err) {
    console.error('[ivs] viewer tokens are OFF:', err.message);
  }

  const hits = new Map();
  setInterval(() => hits.clear(), 60000).unref();

  app.get('/api/stream-token', (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');   // Wix HTML components run on a different domain
    res.set('Cache-Control', 'no-store');
    if (!key) return res.status(503).json({ error: 'Streaming is not configured' });

    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
    const count = (hits.get(ip) || 0) + 1;
    hits.set(ip, count);
    if (count > MAX_PER_MINUTE_PER_IP) return res.status(429).json({ error: 'Too many requests' });

    const name = req.query.stream;
    if (name !== 'landscape' && name !== 'portrait') return res.status(400).json({ error: 'Unknown stream' });
    res.json({ token: sign(stages[name].trim(), key, env) });
  });
};

function sign(stageArn, key, env) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const body = encode({ alg: 'ES384', typ: 'JWT', kid: env.IVS_PUBLIC_KEY_ARN.trim() }) + '.' + encode({
    iat: now,
    exp: now + TOKEN_HOURS * 3600,
    jti: crypto.randomBytes(16).toString('hex'),
    resource: stageArn,
    topic: stageArn.split('stage/')[1],
    events_url: env.IVS_EVENTS_URL.trim(),
    whip_url: env.IVS_WHIP_URL.trim(),
    capabilities: { allow_subscribe: true },   // watch only
    version: '1.0',
  });
  const signature = crypto.sign('sha384', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' });
  return `${body}.${signature.toString('base64url')}`;
}

// Restores line breaks if they were lost when the key was pasted.
function repairPem(pem) {
  const m = pem.replace(/\\n/g, '\n')
    .match(/-----BEGIN ((?:EC )?PRIVATE KEY)-----([\s\S]+?)-----END \1-----/);
  if (!m) throw new Error('IVS_PRIVATE_KEY is not a complete private key');
  return `-----BEGIN ${m[1]}-----\n${m[2].replace(/\s+/g, '').match(/.{1,64}/g).join('\n')}\n-----END ${m[1]}-----\n`;
}