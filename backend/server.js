require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { ensureSchema } = require('./lib/schema');
const pm = require('./pm');

const app = express();
app.set('trust proxy', 1);
const origins = String(process.env.ALLOWED_ORIGINS || 'https://go.lucasindustrial.us').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({ origin: (o, cb) => cb(null, !o || origins.includes(o)), allowedHeaders: ['Content-Type', 'Authorization'], methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] }));
// Small body limit everywhere, except the few PM routes that parse their own larger bodies after sign-in is confirmed.
const smallJson = express.json({ limit: '256kb' });
const BIG = new Set(['/pm/api/data', '/pm/api/ai/complete', '/pm/api/suggestions']);
app.use((req, res, next) => (req.method === 'POST' && BIG.has(req.path)) ? next() : smallJson(req, res, next));
const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
app.use('/api', noStore);
app.use('/pm/api', noStore);

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'lucas-go', time: Date.now() }));
app.use('/api/auth', require('./routes/auth'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/locks', require('./routes/locks'));
app.use('/api/ar', require('./routes/ar'));
app.use('/api/estimator/drive', require('./routes/drive'));
app.use('/api/estimator', require('./routes/estimator'));
app.use('/api/media', require('./routes/media'));
const shares = require('./routes/shares');
app.use('/api/shares', shares.api);
app.use('/s', shares.pub);   // public: what an outside person opens from a share link
app.use('/api/notifications', require('./routes/notifications'));
app.use('/pm', pm.router);
// Future modules mount here, each behind requireAuth + requirePerm on its own panes:
//   app.use('/api/estimator', require('./routes/estimator'));  app.use('/api/pm', ...);  app.use('/api/payapps', ...);

module.exports = app;
if(require.main === module){
  // Startup is built so a redeploy never looks like a crash:
  //  - the old and new copies overlap for a moment, so only one at a time runs the database updates (a MySQL lock);
  //  - a failed attempt (database still waking up, a lock wait) is retried a few times before giving up;
  //  - when Railway stops the old copy it is told to stop (SIGTERM) and exits cleanly instead of being killed mid-request.
  const pool = require('./config/db');
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const migrate = async () => {
    const conn = await pool.getConnection();
    try{
      const [r] = await conn.query("SELECT GET_LOCK('lucind_schema', 120) AS got");
      if(!r[0] || Number(r[0].got) !== 1) throw new Error('another copy is still updating the database');
      await ensureSchema(); await pm.ensureSchema();
    }finally{ try{ await conn.query("SELECT RELEASE_LOCK('lucind_schema')"); }catch(e){} conn.release(); }
  };
  const start = async () => {
    for(let attempt = 1; ; attempt++){
      try{ await migrate(); break; }
      catch(e){ console.error('[go] startup attempt ' + attempt + ' failed:', e && e.message ? e.message : e); if(attempt >= 5){ console.error('[go] startup failed', e); process.exit(1); } await wait(3000 * attempt); }
    }
    const port = process.env.PORT || 3000;
    const server = app.listen(port, () => console.log('[go] listening on ' + port));
    let stopping = false;
    const stop = sig => { if(stopping) return; stopping = true; console.log('[go] ' + sig + ' received: finishing requests and exiting'); setTimeout(() => process.exit(0), 8000).unref(); server.close(() => { pool.end().catch(() => {}).finally(() => process.exit(0)); }); };
    process.on('SIGTERM', () => stop('SIGTERM')); process.on('SIGINT', () => stop('SIGINT'));
  };
  // A stray rejected promise in one request must not take the whole server down; it is written to the log instead.
  process.on('unhandledRejection', e => console.error('[go] unhandled rejection:', e && e.stack ? e.stack : e));
  start();
}
