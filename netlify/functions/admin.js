// LUNIQUE 운영 대시보드 서버 (68일차) — 형균님 전용 집계 API
// admin.html이 호출한다. 허용된 관리자 계정(구글 로그인)만 응답을 받는다.
// npm 의존성 0. 필요한 환경변수: FIREBASE_WEB_API_KEY, FIREBASE_SA_B64 (결제 서버와 공유)

const crypto = require('crypto');
const ADMIN_EMAILS = ['kkfm1215@gmail.com'];

async function verifyAdmin(idToken) {
  if (!idToken) return null;
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + process.env.FIREBASE_WEB_API_KEY, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
  });
  const j = await r.json();
  const u = j.users && j.users[0];
  if (!u || !ADMIN_EMAILS.includes(u.email)) return null;
  return { uid: u.localId, email: u.email };   // 12/8: 운영 기록에 누가 했는지 남기려고 이메일도
}

const gToks = {};   // 12/8: 권한 범위마다 따로(Firestore / 계정 삭제)
const SCOPE_DB = 'https://www.googleapis.com/auth/datastore';
const SCOPE_AUTH = 'https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/cloud-platform';
function sa() { return JSON.parse(Buffer.from(process.env.FIREBASE_SA_B64, 'base64').toString('utf8')); }
async function googleToken(scope) {
  scope = scope || SCOPE_DB;
  const c = gToks[scope];
  if (c && Date.now() < c.exp - 60000) return c.tok;
  const acct = sa();
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({
    iss: acct.client_email, scope,
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(acct.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + unsigned + '.' + sig
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('google-auth failed');
  gToks[scope] = { tok: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}

function docsBase() { return 'https://firestore.googleapis.com/v1/projects/' + sa().project_id + '/databases/(default)/documents'; }
function docName(path) { return 'projects/' + sa().project_id + '/databases/(default)/documents/' + path; }
async function runQuery(body, parent) {
  const tok = await googleToken();
  const base = docsBase() + (parent ? '/' + parent : '') + ':runQuery';
  const r = await fetch(base, {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return await r.json();
}
// 12/8: 나눠 읽기 — 1,000건씩 문서 이름 순으로 끝까지(예전 한도 가입 1,000·기록 5,000 풀기). 안전 상한 20만 건.
async function runQueryAll(q, parent) {
  const PAGE = 1000, out = [];
  let after = null;
  for (let i = 0; i < 200; i++) {
    const sq = Object.assign({}, q, { limit: PAGE, orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }] });
    if (after) sq.startAt = { values: [{ referenceValue: after }], before: false };
    const rows = await runQuery({ structuredQuery: sq }, parent);
    const docs = (Array.isArray(rows) ? rows : []).filter((r) => r && r.document);
    docs.forEach((r) => out.push(r));
    if (docs.length < PAGE) break;
    after = docs[docs.length - 1].document.name;
  }
  return out;
}
async function fsGet(path) {
  const tok = await googleToken();
  const r = await fetch(docsBase() + '/' + path, { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status !== 200) return null;
  return await r.json();
}
async function fsBatchGet(paths) {
  if (!paths.length) return {};
  const tok = await googleToken();
  const out = {};
  for (let i = 0; i < paths.length; i += 300) {
    const r = await fetch(docsBase() + ':batchGet', {
      method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ documents: paths.slice(i, i + 300).map(docName) })
    });
    const rows = r.status === 200 ? await r.json() : [];
    (Array.isArray(rows) ? rows : []).forEach((x) => { if (x && x.found) out[x.found.name.split('/documents/')[1]] = x.found; });
  }
  return out;
}
async function fsCommit(writes) {
  const tok = await googleToken();
  for (let i = 0; i < writes.length; i += 400) {
    const r = await fetch(docsBase() + ':commit', {
      method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ writes: writes.slice(i, i + 400) })
    });
    if (r.status !== 200) throw new Error('저장 실패 ' + r.status + ' ' + String(await r.text()).slice(0, 150));
  }
}
const V = (f) => f === undefined ? undefined
  : f.integerValue !== undefined ? parseInt(f.integerValue, 10)
  : f.doubleValue !== undefined ? f.doubleValue
  : f.stringValue !== undefined ? f.stringValue
  : f.booleanValue !== undefined ? f.booleanValue : undefined;
// 12/15: 장부 하루치에서 딥시크·제미나이 몫 나누기. m.<모델>.calls/.cost(12/15부터), fb.n·fb.r.<이유>, ds.retry
function aiSplit(f) {
  const m = (f && f.m) || {}; let ds = 0, gm = 0, gmCost = 0, any = false;
  Object.keys(m).forEach((k) => { const x = m[k] || {}; if (/^deepseek/i.test(k)) ds += x.calls || 0; else if (/^gemini/i.test(k)) { gm += x.calls || 0; if (x.cost !== undefined) { any = true; gmCost += x.cost || 0; } } else if (x.cost !== undefined) any = true; });
  const fb = (f && f.fb) || {};
  return { ds, gm, gmCost: any ? gmCost : ((f && f.cost) || 0), fb: fb.n || 0, fbR: fb.r || {}, dsRetry: ((f && f.ds) || {}).retry || 0 };
}
// 12/8: 안쪽 칸까지 통째로 읽기·쓰기
function dec(f) {
  if (!f || typeof f !== 'object') return undefined;
  if (f.mapValue) { const o = {}; const ff = f.mapValue.fields || {}; Object.keys(ff).forEach((k) => { o[k] = dec(ff[k]); }); return o; }
  if (f.arrayValue) return (f.arrayValue.values || []).map(dec);
  if (f.timestampValue !== undefined) return Date.parse(f.timestampValue);
  if (f.nullValue !== undefined) return null;
  return V(f);
}
function enc(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
  if (typeof v === 'object') { const o = {}; Object.keys(v).forEach((k) => { o[k] = enc(v[k]); }); return { mapValue: { fields: o } }; }
  return { stringValue: String(v) };
}
const fieldsOf = (o) => enc(o).mapValue.fields;
const maskUid = (u) => { u = String(u || ''); return u.length > 8 ? u.slice(0, 4) + '…' + u.slice(-2) : (u ? u.slice(0, 2) + '…' : ''); };
const keyOf = (u) => Buffer.from(String(u || '')).toString('base64url');
const unkey = (k) => { try { return Buffer.from(String(k || ''), 'base64url').toString('utf8'); } catch (e) { return ''; } };
const newId = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const uidOfPath = (name) => { const p = String(name || '').split('/'); const i = p.indexOf('players'); return i >= 0 ? p[i + 1] : ''; };
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day, n) => dayOf(Date.parse(day + 'T00:00:00Z') + n * 86400000);
const msOf = (v) => typeof v === 'number' ? v : (Date.parse(v || '') || 0);

// 이메일 또는 계정 번호(uid) 또는 운영실이 건넨 열쇠(key) → uid
async function resolveUid(q) {
  q = String(q || '').trim();
  if (!q) return '';
  if (q.indexOf('@') > 0) {
    const tok = await googleToken(SCOPE_AUTH);
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/projects/' + sa().project_id + '/accounts:lookup', {
      method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: [q.toLowerCase()] })
    });
    const j = r.status === 200 ? await r.json() : {};
    return (j.users && j.users[0] && j.users[0].localId) || '';
  }
  if (/^k:/.test(q)) return unkey(q.slice(2));
  return /^[A-Za-z0-9]{10,40}$/.test(q) ? q : '';
}
async function writeLog(by, action, uid, detail) {
  try { await fsCommit([{ update: { name: docName('adminLog/' + newId()), fields: fieldsOf({ at: Date.now(), by: String(by || ''), action, uid: String(uid || ''), detail: String(detail || '').slice(0, 400) }) } }]); } catch (e) { }
}

// ---------- 12/8 설정값 ----------
const SIGNUP_GIFT_FROM = Date.UTC(2026, 11, 13, 15, 0, 0);   // 12/14 00:00 한국 시각 — 환영 선물 100 결정. 이 전 가입자·이 전에 저장된 운영실 가입 값은 옛 정책(소급 지급 없음)
const COIN_DEFAULTS = { signup: 100, perMessage: 2, subMonthly: 3000, subCap: 3000 };
const SUB_RULE_FROM = Date.UTC(2026, 11, 24, 0, 0, 0);   // 12/24 구독 3,000 결정. 이 전에 저장된 운영실 구독 값은 옛 정책이라 무시
const COIN_LIMITS = { signup: [0, 1000], perMessage: [1, 50], subMonthly: [0, 10000], subCap: [0, 20000] };
const COST_DEFAULTS = {
  prices: { 'gemini-3.5-flash-lite': { in: 0.30, cached: 0.03, out: 2.50 } },   // 100만 토큰당 달러 — 대화 서버와 같은 기본값
  cacheHour: 1.00, krw: 1380, feeRate: 0.15, vatRate: 0.10, capKrw: 100000, deploys: {}
};
async function readConfig() {
  const c = Object.assign({}, COIN_DEFAULTS), k = JSON.parse(JSON.stringify(COST_DEFAULTS));
  const fc = dec({ mapValue: { fields: ((await fsGet('config/coins')) || {}).fields || {} } }) || {};
  Object.keys(COIN_LIMITS).forEach((n) => { if (typeof fc[n] === 'number') c[n] = fc[n]; });
  c.updatedAt = fc.updatedAt || '';
  if ((Date.parse(c.updatedAt) || 0) < SUB_RULE_FROM) c.subMonthly = COIN_DEFAULTS.subMonthly;
  c.subCap = c.subMonthly;   // 12/24: 구독 코인은 쌓이지 않는다
  if ((Date.parse(c.updatedAt) || 0) < SIGNUP_GIFT_FROM) { c.signup = COIN_DEFAULTS.signup; c.signupFrom = SIGNUP_GIFT_FROM; }   // 12/14 결정 전 저장분은 무시(서버 paypal.js 와 같게)
  else c.signupFrom = Math.max(SIGNUP_GIFT_FROM, fc.signupFrom || 0);
  const fk = dec({ mapValue: { fields: ((await fsGet('config/costs')) || {}).fields || {} } }) || {};
  ['cacheHour', 'krw', 'feeRate', 'vatRate', 'capKrw'].forEach((n) => { if (typeof fk[n] === 'number') k[n] = fk[n]; });
  if (fk.prices && typeof fk.prices === 'object') Object.assign(k.prices, fk.prices);
  if (fk.deploys && typeof fk.deploys === 'object') k.deploys = fk.deploys;
  return { coins: c, costs: k };
}

// ---------- 12/8 스토리별 성적표(B1) — 순수 함수 ----------
const SSEOM = 5;   // 관계 8단계에서 썸
function stopBucket(n) { return n <= 10 ? String(n) : n <= 20 ? '11-20' : n <= 30 ? '21-30' : n <= 50 ? '31-50' : n <= 80 ? '51-80' : '81+'; }
function storyAgg(turnRows, stateRows, opt) {
  const now = opt.now || Date.now(), since = opt.days ? now - opt.days * 86400000 : 0;
  const status = {};
  (stateRows || []).forEach((r) => {
    const p = r.document.name.split('/'); const sid = p[p.length - 1], uid = p[p.length - 3];
    status[uid + '__' + sid] = V((r.document.fields || {}).collectionStatus) || 'active';
  });
  const S = {};
  (turnRows || []).forEach((r) => {
    const f = r.document.fields || {};
    const sid = V(f.storyId), uid = V(f.uid);
    if (!sid || !uid) return;
    if ((V(f.firstAt) || 0) < since) return;
    if (opt.lang && V(f.lang) !== opt.lang) return;
    if (opt.country && V(f.country) !== opt.country) return;
    const turns = Math.max(V(f.turnCount) || 0, V(f.maxTurn) || 0);
    if (turns < 1) return;
    const st = status[uid + '__' + sid] || 'active';
    const done = st === 'completed' || V(f.done) === 1;
    const stopped = !done && (st === 'failed' || now - (V(f.lastAt) || 0) > 86400000);
    const s = S[sid] = S[sid] || { started: 0, turnsSum: 0, quit3: 0, sseom: 0, completed: 0, failed: 0, coins: 0, costMicro: 0, safety: 0, coercion: 0, abuse: 0, stopAt: {}, eventAt: {} };
    s.started++; s.turnsSum += turns;
    if (stopped && turns <= 3) s.quit3++;
    if ((V(f.maxRel) || 0) >= SSEOM) s.sseom++;
    if (done) s.completed++;
    if (st === 'failed') s.failed++;
    s.coins += V(f.coins) || 0; s.costMicro += V(f.costMicro) || 0;
    s.safety += V(f.flag_safety) || 0; s.coercion += V(f.flag_coercion) || 0; s.abuse += V(f.flag_abuse) || 0;
    if (stopped) { const b = stopBucket(turns); s.stopAt[b] = (s.stopAt[b] || 0) + 1; }
    const ev = V(f.maxEvent) || 0; s.eventAt[ev] = (s.eventAt[ev] || 0) + 1;
  });
  Object.keys(S).forEach((sid) => {
    const s = S[sid];
    s.avgTurns = s.started ? s.turnsSum / s.started : 0;
    s.quit3Rate = s.started ? s.quit3 / s.started : 0;
    s.sseomRate = s.started ? s.sseom / s.started : 0;
    s.doneRate = s.started ? s.completed / s.started : 0;
    s.problem = s.started >= 30 && (s.quit3Rate > 0.5 || s.completed === 0);
  });
  return S;
}

// ---------- 12/8 나라별 KPI(B2·B8·B10·C4·C10·C11) — 순수 함수 ----------
const PRICE_OF = { coins_100: 0.99, coins_550: 4.99, coins_1200: 8.99, coins_first_200: 0.99 };
const SUB_PRICE = 9.99;
const PRICE_BY_COINS = { 100: 0.99, 550: 4.99, 1200: 8.99, 200: 0.99 };
function kpiAgg(d, opt) {
  const now = opt.now || Date.now(), today = dayOf(now);
  const since = opt.days ? now - opt.days * 86400000 : 0;
  const cfg = d.cfg || COST_DEFAULTS, K = cfg.krw || 1380;
  const net = (usd) => usd * (1 - (cfg.feeRate || 0)) / (1 + (cfg.vatRate || 0));
  const C = {}; const cc = (k) => (C[k] = C[k] || { downloads: null, visits: 0, active: 0, activePeople: 0, signups: 0, firstChat: 0, d1Base: 0, d1: 0, d7Base: 0, d7: 0, payers: 0, revenueUsd: 0, refundUsd: 0, costMicro: 0 });
  const users = {};
  (d.usage || []).forEach((r) => {
    const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {};
    const uid = r.document.name.split('/').pop();
    users[uid] = { days: new Set((f.days || []).map(String)), costMicro: f.costMicro || 0, turns: f.turns || 0, country: f.country || '', lang: f.lang || '' };
  });
  const people = {};
  (d.players || []).forEach((r) => {
    const f = r.document.fields || {};
    const uid = r.document.name.split('/').pop();
    const u = users[uid] || { days: new Set(), costMicro: 0, turns: 0 };
    const mf = (x) => (x && x.mapValue && x.mapValue.fields) || {};
    const sub = mf(f.subscription);
    const c = V(f.country) || u.country || 'XX';
    const visitDays = ((f.visitDays && f.visitDays.arrayValue && f.visitDays.arrayValue.values) || []).map((x) => x.stringValue);
    people[uid] = { country: c, consentAt: V(f.consentAt) || 0, first: !!mf(f.funnel).sentFirstMessage || (V(mf(f.stats).messages) || 0) > 0 || u.turns > 0,
      days: u.days, visitDays: new Set(visitDays), periods: V(sub.periods) || 0, paidUntil: msOf(V(sub.paidUntil)), subActive: V(sub.active) === true, reviewer: V(sub.reviewer) === true };
  });
  // 가입·첫 대화·다음 날·7일 뒤(가입한 날 기준, 실제 그 날 왔는지)
  const cohort = (p) => {
    const sd = dayOf(p.consentAt), sdLocal = dayOf(p.consentAt + 9 * 3600000);
    const came = (n) => p.days.has(addDays(sd, n)) || p.visitDays.has(addDays(sdLocal, n));
    return { d1Ok: addDays(sd, 1) < today, d1: came(1), d7Ok: addDays(sd, 7) < today, d7: came(7) };
  };
  Object.keys(people).forEach((uid) => {
    const p = people[uid];
    if (!p.consentAt || p.consentAt < since) return;
    const b = cc(p.country); b.signups++; if (p.first) b.firstChat++;
    const h = cohort(p);
    if (h.d1Ok) { b.d1Base++; if (h.d1) b.d1++; }
    if (h.d7Ok) { b.d7Base++; if (h.d7) b.d7++; }
  });
  // 기간 안에 활동한 사람(서버가 적은 날)
  const sinceDay = since ? dayOf(since) : '';
  Object.keys(users).forEach((uid) => {
    const u = users[uid];
    if (![...u.days].some((x) => x >= sinceDay)) return;
    const c = (people[uid] && people[uid].country) || u.country || 'XX'; cc(c).activePeople++;
  });
  // 결제
  const trend = {}; const tr = (day) => (trend[day] = trend[day] || { signups: 0, payments: 0, revenueUsd: 0, refundUsd: 0, costMicro: 0, turns: 0 });
  Object.keys(people).forEach((uid) => { const p = people[uid]; if (p.consentAt >= since && p.consentAt) tr(dayOf(p.consentAt)).signups++; });
  const payers = new Set(), paidAll = {}, products = {};
  (d.buys || []).forEach((r) => {
    const f = r.document.fields || {};
    if (V(f.type) !== 'coins') return;
    const uid = uidOfPath(r.document.name);
    const usd = parseFloat(V(f.usd)) || PRICE_OF[V(f.product)] || PRICE_BY_COINS[V(f.coins)] || 0;
    paidAll[uid] = (paidAll[uid] || 0) + usd;
    const at = msOf(V(f.at));
    if (since && (!at || at < since)) return;
    const pk = V(f.product) || ('coins_' + (V(f.coins) || '?'));
    const pr = products[pk] = products[pk] || { count: 0, usd: 0 }; pr.count++; pr.usd += usd;
    payers.add(uid);
    cc((people[uid] && people[uid].country) || 'XX').revenueUsd += usd;
    if (at) { tr(dayOf(at)).payments++; tr(dayOf(at)).revenueUsd += usd; }
  });
  let subscribers = 0, renewed = 0, subActive = 0;
  Object.keys(people).forEach((uid) => {
    const p = people[uid];
    if (p.reviewer) return;
    if (p.periods >= 1) subscribers++; if (p.periods >= 2) renewed++; if (p.subActive) subActive++;
    paidAll[uid] = (paidAll[uid] || 0) + p.periods * SUB_PRICE;
    let usd = 0;
    if (!since) usd = p.periods * SUB_PRICE;
    else if (p.periods >= 1 && p.paidUntil && p.paidUntil - 30 * 86400000 >= since) usd = SUB_PRICE;   // 기간 안의 마지막 한 달 치만(날짜 기록이 마지막 것뿐)
    if (usd > 0) {
      payers.add(uid); cc(p.country).revenueUsd += usd;
      const pr = products.subscription = products.subscription || { count: 0, usd: 0 }; pr.count += Math.round(usd / SUB_PRICE); pr.usd += usd;
      if (p.paidUntil) { const dd = dayOf(p.paidUntil - 30 * 86400000); tr(dd).payments++; tr(dd).revenueUsd += usd; }
    }
  });
  payers.forEach((uid) => { cc((people[uid] && people[uid].country) || 'XX').payers++; });
  // 환불(운영실에 적은 것 + 구글 결제 장부의 취소)
  let refundCount = 0;
  (d.refunds || []).forEach((x) => {
    if (since && x.at < since) return;
    refundCount++; cc((people[x.uid] && people[x.uid].country) || 'XX').refundUsd += x.usd || 0; tr(dayOf(x.at)).refundUsd += x.usd || 0;
  });
  // 날짜별 장부(대화 원가·방문)
  const kinds = {}, flags = { safety: 0, coercion: 0, abuse: 0 }, errs = {};
  let calls = 0, fail = 0, cacheCost = 0, visitsAll = 0;
  Object.keys(d.days || {}).forEach((day) => {
    if (since && day < sinceDay) return;
    const f = d.days[day] || {};
    calls += f.calls || 0; fail += f.fail || 0; cacheCost += (f.cache && f.cache.cost) || 0;
    tr(day).costMicro += f.cost || 0; tr(day).turns += f.turns || 0;
    Object.keys(f.c || {}).forEach((k) => { cc(k).costMicro += (f.c[k].cost || 0); });
    Object.keys(f.visit || {}).forEach((k) => { if (k === 'all') visitsAll += f.visit[k]; else cc(k).visits += f.visit[k]; });
    Object.keys(f.active || {}).forEach((k) => { if (k !== 'all') cc(k).active += f.active[k]; });
    Object.keys(f.k || {}).forEach((k) => { const a = kinds[k] = kinds[k] || { calls: 0, costMicro: 0, fail: 0, err: 0 }; a.calls += f.k[k].calls || 0; a.costMicro += f.k[k].cost || 0; a.fail += f.k[k].fail || 0; a.err += f.k[k].err || 0; });
    Object.keys(f.flag || {}).forEach((k) => { flags[k] = (flags[k] || 0) + f.flag[k]; });
    Object.keys(f.err || {}).forEach((k) => { errs[k] = (errs[k] || 0) + f.err[k]; });
  });
  const rows = Object.keys(C).map((k) => {
    const b = C[k];
    const revKrw = (b.revenueUsd - b.refundUsd) * K, netKrw = net(b.revenueUsd - b.refundUsd) * K, costKrw = b.costMicro / 1e6 * K;
    return Object.assign({ country: k }, b, {
      signupRate: b.visits ? b.signups / b.visits : null, d1Rate: b.d1Base ? b.d1 / b.d1Base : null, d7Rate: b.d7Base ? b.d7 / b.d7Base : null,
      payRate: b.activePeople ? b.payers / b.activePeople : null, revenueKrw: revKrw, netKrw, arppuKrw: b.payers ? revKrw / b.payers : null,
      costKrw, profitKrw: netKrw - costKrw, costOverRevenue: costKrw > revKrw && costKrw > 0
    });
  }).sort((a, b) => (b.signups + b.activePeople) - (a.signups + a.activePeople));
  const sum = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
  const total = { signups: sum('signups'), firstChat: sum('firstChat'), visits: visitsAll || sum('visits'), activePeople: sum('activePeople'), payers: payers.size,
    d1Base: sum('d1Base'), d1: sum('d1'), d7Base: sum('d7Base'), d7: sum('d7'), revenueUsd: sum('revenueUsd'), refundUsd: sum('refundUsd'), costMicro: sum('costMicro') };
  total.revenueKrw = (total.revenueUsd - total.refundUsd) * K; total.netKrw = net(total.revenueUsd - total.refundUsd) * K;
  total.costKrw = total.costMicro / 1e6 * K; total.profitKrw = total.netKrw - total.costKrw;
  total.d1Rate = total.d1Base ? total.d1 / total.d1Base : null; total.d7Rate = total.d7Base ? total.d7 / total.d7Base : null;
  total.payRate = total.activePeople ? total.payers / total.activePeople : null; total.signupRate = total.visits ? total.signups / total.visits : null;
  total.arppuKrw = total.payers ? total.revenueKrw / total.payers : null;
  // 많이 쓰는 사람(C10): 원가 대 낸 돈
  const heavy = Object.keys(users).map((uid) => ({ who: maskUid(uid), key: 'k:' + keyOf(uid), turns: users[uid].turns, costKrw: users[uid].costMicro / 1e6 * K, paidKrw: (paidAll[uid] || 0) * K }))
    .sort((a, b) => b.costKrw - a.costKrw).slice(0, 20);
  return { rows, total, trend: Object.keys(trend).sort().map((k) => Object.assign({ day: k }, trend[k], { revenueKrw: trend[k].revenueUsd * K, costKrw: trend[k].costMicro / 1e6 * K })),
    products, subs: { subscribers, renewed, active: subActive, renewRate: subscribers ? renewed / subscribers : null }, refundCount,
    kinds, flags, errs, calls, fail, failRate: calls ? fail / calls : null, cacheKrw: cacheCost / 1e6 * K, heavy };
}

const ok = (obj) => ({ statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
const bad = (code, msg) => ({ statusCode: code, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: msg }) });

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return bad(405, 'POST only');
  const idToken = (event.headers.authorization || '').replace(/^Bearer /, '');
  const admin = await verifyAdmin(idToken);
  if (!admin) return bad(403, 'admin only');

  // ===== 73일차: 무검열 AI 갈림길 스위치 =====
  // 대화 서버(gemini-proxy)가 Firestore의 config/localAI 를 보고 판단한다.
  // 여기서 그 문서를 읽고 쓴다 — 문서만 고치면 되므로 **다시 배포할 필요가 없다.**
  let req = {};
  try { req = JSON.parse(event.body || '{}'); } catch (e) {}
  if (req.action === 'getAI' || req.action === 'setAI') {
    const base = 'https://firestore.googleapis.com/v1/projects/' + sa().project_id + '/databases/(default)/documents/config/localAI';
    const tok = await googleToken();
    const H = { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' };
    if (req.action === 'getAI') {
      const r = await fetch(base, { headers: H });
      if (r.status === 404) return ok({ enabled: false, url: '', emails: [], everyone: false, appToo: false });
      const f = (await r.json()).fields || {};
      return ok({
        enabled: !!(f.enabled && f.enabled.booleanValue === true),
        url: (f.url && f.url.stringValue) || '',
        emails: (((f.emails || {}).arrayValue || {}).values || []).map(v => v.stringValue || ''),
        everyone: !!(f.everyone && f.everyone.booleanValue === true),   // 110일차
        appToo: !!(f.appToo && f.appToo.booleanValue === true),
        updatedAt: (f.updatedAt && f.updatedAt.stringValue) || ''
      });
    }
    const url = String(req.url || '').trim().replace(/\/+$/, '');
    const emails = (Array.isArray(req.emails) ? req.emails : [])
      .map(s => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 20);
    const on = !!req.enabled;
    const everyone = !!req.everyone, appToo = !!req.appToo;   // 110일차: 무검열 전면 교체 스위치
    if (on && (!/^https:\/\/[\w.-]+/.test(url) || (!emails.length && !everyone))) return bad(400, 'GPU 주소와 대상(계정 또는 모든 사용자)이 필요합니다');
    const body = { fields: {
      enabled: { booleanValue: on }, url: { stringValue: on ? url : '' },
      emails: { arrayValue: { values: emails.map(e => ({ stringValue: e })) } },
      everyone: { booleanValue: on && everyone }, appToo: { booleanValue: on && appToo },
      updatedAt: { stringValue: new Date().toISOString() }
    } };
    const mask = ['enabled', 'url', 'emails', 'everyone', 'appToo', 'updatedAt'].map(k => 'updateMask.fieldPaths=' + k).join('&');
    const w = await fetch(base + '?' + mask, { method: 'PATCH', headers: H, body: JSON.stringify(body) });
    if (!w.ok) return bad(502, '저장 실패: ' + (await w.text()).slice(0, 150));
    await writeLog(admin.email, on ? '무검열 스위치 켬' : '무검열 스위치 끔', '', on ? (everyone ? '모든 사용자' : emails.join(', ')) + (appToo ? ' · 앱 포함' : '') : '');   // 12/8 운영 기록
    return ok({ enabled: on, url: on ? url : '', emails, everyone: on && everyone, appToo: on && appToo });
  }

  // ===== 12/15: 대화 AI 스위치 — 대화 서버(gemini-proxy)가 config/chatAI 를 1분마다 읽는다(다시 배포 안 함) =====
  // main: deepseek(기본)|gemini · fallback: gemini(기본)|none · model · emails(시험 계정만, 비우면 모두) · appToo · firstByteMs · safety·fixKo·langCheck on|off
  if (req.action === 'getChatAI' || req.action === 'setChatAI') {
    const base = 'https://firestore.googleapis.com/v1/projects/' + sa().project_id + '/databases/(default)/documents/config/chatAI';
    const tok = await googleToken();
    const H = { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' };
    const read = (f) => {
      const s = (v, d) => (v && typeof v.stringValue === 'string') ? v.stringValue : d;
      const n = (v, d) => v && v.integerValue !== undefined ? parseInt(v.integerValue, 10) : d;
      return { main: s(f.main, 'deepseek') === 'gemini' ? 'gemini' : 'deepseek', fallback: s(f.fallback, 'gemini') === 'none' ? 'none' : 'gemini',
        model: s(f.model, ''), emails: (((f.emails || {}).arrayValue || {}).values || []).map((v) => v.stringValue || ''),
        appToo: !(f.appToo && f.appToo.booleanValue === false), firstByteMs: n(f.firstByteMs, 20000),
        safety: s(f.safety, 'on') === 'off' ? 'off' : 'on', fixKo: s(f.fixKo, 'on') === 'off' ? 'off' : 'on', langCheck: s(f.langCheck, 'on') === 'off' ? 'off' : 'on',
        updatedAt: s(f.updatedAt, '') };
    };
    if (req.action === 'getChatAI') {
      const r = await fetch(base, { headers: H });
      if (r.status === 404) return ok(read({}));
      if (!r.ok) return bad(502, '읽기 실패 ' + r.status);
      return ok(read((await r.json()).fields || {}));
    }
    const main = req.main === 'gemini' ? 'gemini' : 'deepseek', fallback = req.fallback === 'none' ? 'none' : 'gemini';
    const model = String(req.model || '').trim();
    if (model && !/^[A-Za-z0-9._\/-]{3,80}$/.test(model)) return bad(400, '모델 이름이 이상합니다');
    const fbm = parseInt(req.firstByteMs, 10);
    const firstByteMs = fbm >= 5000 && fbm <= 60000 ? fbm : 20000;
    const emails = (Array.isArray(req.emails) ? req.emails : []).map((x) => String(x).trim().toLowerCase()).filter((x) => x.indexOf('@') > 0).slice(0, 20);
    const onoff = (x) => x === 'off' ? 'off' : 'on';
    const v = { main, fallback, model, emails, appToo: req.appToo !== false, firstByteMs, safety: onoff(req.safety), fixKo: onoff(req.fixKo), langCheck: onoff(req.langCheck) };
    const body = { fields: {
      main: { stringValue: v.main }, fallback: { stringValue: v.fallback }, model: { stringValue: v.model },
      emails: { arrayValue: { values: v.emails.map((e) => ({ stringValue: e })) } }, appToo: { booleanValue: v.appToo }, firstByteMs: { integerValue: String(v.firstByteMs) },
      safety: { stringValue: v.safety }, fixKo: { stringValue: v.fixKo }, langCheck: { stringValue: v.langCheck },
      updatedAt: { stringValue: new Date().toISOString() }
    } };
    const mask = Object.keys(body.fields).map((k) => 'updateMask.fieldPaths=' + k).join('&');   // safetyNames·guardModel 등 다른 칸은 그대로 둔다
    const w = await fetch(base + '?' + mask, { method: 'PATCH', headers: H, body: JSON.stringify(body) });
    if (!w.ok) return bad(502, '저장 실패: ' + (await w.text()).slice(0, 150));
    await writeLog(admin.email, '대화 AI 설정 바꿈', '', '주 ' + v.main + ' · 보조 ' + v.fallback + (v.emails.length ? ' · 시험 계정 ' + v.emails.length + '개' : '') + (v.safety === 'off' ? ' · 안전 둑 끔' : ''));
    return ok(Object.assign(v, { updatedAt: body.fields.updatedAt.stringValue }));
  }

  // ===== 113일차: 구글 심사용 계정 목록 — 대화 서버가 config/reviewers 를 보고 차감하지 않는다 =====
  if (req.action === 'getReviewers' || req.action === 'setReviewers') {
    const base = 'https://firestore.googleapis.com/v1/projects/' + sa().project_id + '/databases/(default)/documents/config/reviewers';
    const tok = await googleToken();
    const H = { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' };
    if (req.action === 'getReviewers') {
      const r = await fetch(base, { headers: H });
      if (r.status === 404) return ok({ emails: [] });
      const f = (await r.json()).fields || {};
      return ok({ emails: (((f.emails || {}).arrayValue || {}).values || []).map(v => v.stringValue || '') });
    }
    const emails = (Array.isArray(req.emails) ? req.emails : []).map(s => String(s).trim().toLowerCase()).filter(s => s.indexOf('@') > 0).slice(0, 10);
    const body = { fields: { emails: { arrayValue: { values: emails.map(e => ({ stringValue: e })) } }, updatedAt: { stringValue: new Date().toISOString() } } };
    const w = await fetch(base + '?updateMask.fieldPaths=emails&updateMask.fieldPaths=updatedAt', { method: 'PATCH', headers: H, body: JSON.stringify(body) });
    if (!w.ok) return bad(502, '저장 실패: ' + (await w.text()).slice(0, 150));
    await writeLog(admin.email, '심사용 계정 저장', '', emails.length + '개');   // 12/8 운영 기록
    return ok({ emails });
  }

  try {
    const by = admin.email;
    const A = req.action;

    // ===== 12/8 설정값: 코인 숫자(B7) · 원가·수수료·상한·배포 횟수(C5·C6·C11·C18) =====
    if (A === 'getConfig') return ok(await readConfig());
    if (A === 'setCoinConfig') {
      const cur = (await readConfig()).coins, v = {};
      for (const k of Object.keys(COIN_LIMITS)) {
        const n = Number(req[k]);
        if (!Number.isInteger(n) || n < COIN_LIMITS[k][0] || n > COIN_LIMITS[k][1]) return bad(400, k + ' 값은 ' + COIN_LIMITS[k][0] + '~' + COIN_LIMITS[k][1] + ' 사이 정수');
        v[k] = n;
      }
      if (v.subCap < v.subMonthly) return bad(400, '구독 코인 상한은 한 달 치보다 작을 수 없습니다');
      v.signupFrom = (v.signup !== cur.signup || !cur.signupFrom) ? Date.now() : cur.signupFrom;   // 가입 코인 맞추기는 이 시각 뒤 가입자만
      v.updatedAt = new Date().toISOString();
      await fsCommit([{ update: { name: docName('config/coins'), fields: fieldsOf(v) }, updateMask: { fieldPaths: Object.keys(v) } }]);
      const diff = Object.keys(COIN_LIMITS).filter((k) => cur[k] !== v[k]).map((k) => k + ' ' + cur[k] + '→' + v[k]).join(', ');
      await writeLog(by, '코인 숫자 바꿈', '', diff || '변화 없음');
      return ok({ coins: v });
    }
    if (A === 'setCostConfig') {
      const v = {};
      const num = (x, lo, hi) => { const n = Number(x); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
      [['cacheHour', 0, 1000], ['krw', 100, 10000], ['feeRate', 0, 0.9], ['vatRate', 0, 0.5], ['capKrw', 0, 1e9]].forEach(([k, lo, hi]) => { if (req[k] !== undefined) { const n = num(req[k], lo, hi); if (n !== null) v[k] = n; } });
      if (req.prices && typeof req.prices === 'object') {
        const P = {};
        Object.keys(req.prices).slice(0, 12).forEach((m) => {
          if (!/^[A-Za-z0-9._-]{2,60}$/.test(m)) return;
          const x = req.prices[m] || {}; const a = num(x.in, 0, 1000), b = num(x.cached, 0, 1000), c = num(x.out, 0, 1000);
          if (a !== null && b !== null && c !== null) P[m] = { in: a, cached: b, out: c };
        });
        if (Object.keys(P).length) v.prices = P;
      }
      if (req.deployMonth && /^\d{4}-\d{2}$/.test(req.deployMonth)) {
        const n = num(req.deployCount, 0, 1000);
        if (n !== null) { const cur = (await readConfig()).costs.deploys || {}; cur[req.deployMonth] = Math.round(n); v.deploys = cur; }
      }
      if (!Object.keys(v).length) return bad(400, '바꿀 값이 없습니다');
      v.updatedAt = new Date().toISOString();
      await fsCommit([{ update: { name: docName('config/costs'), fields: fieldsOf(v) }, updateMask: { fieldPaths: Object.keys(v) } }]);
      await writeLog(by, '원가·설정 바꿈', '', Object.keys(v).filter((k) => k !== 'updatedAt').join(', '));
      return ok(await readConfig());
    }

    // ===== 12/8 스토리별 성적표(B1) =====
    if (A === 'stories') {
      const days = { '7': 7, '30': 30 }[String(req.period)] || 0;
      const [turnRows, stateRows] = await Promise.all([
        runQueryAll({ from: [{ collectionId: 'turnStats' }] }),
        runQueryAll({ from: [{ collectionId: 'storyStates', allDescendants: true }], select: { fields: [{ fieldPath: 'collectionStatus' }] } })
      ]);
      const langs = {}, countries = {};
      turnRows.forEach((r) => { const f = r.document.fields || {}; if (V(f.lang)) langs[V(f.lang)] = 1; if (V(f.country)) countries[V(f.country)] = 1; });
      const stories = storyAgg(turnRows, stateRows.filter((r) => String(r.document.name).split('/').pop().indexOf('__') < 0), { days, lang: req.lang || '', country: req.country || '' });
      return ok({ at: Date.now(), stories, langs: Object.keys(langs).sort(), countries: Object.keys(countries).sort(), rows: turnRows.length });
    }

    // ===== 12/8 나라별 KPI 와 숫자판(B2·B8·B9·B10·C4·C6·C10·C11·C12·C18) =====
    if (A === 'kpi') {
      const days = { '7': 7, '30': 30, '90': 90 }[String(req.period)] || 0;
      const now = Date.now();
      const cfgAll = await readConfig(), cfg = cfgAll.costs;
      const back = Math.max(days || 180, 31);
      const dayIds = []; for (let i = 0; i <= back; i++) dayIds.push(dayOf(now - i * 86400000));
      const [players, usage, buys, refundRows, voided, dayDocs] = await Promise.all([
        runQueryAll({ from: [{ collectionId: 'players' }], select: { fields: ['consentAt', 'country', 'lastLang', 'funnel', 'stats', 'visitDays', 'subscription'].map((k) => ({ fieldPath: k })) } }),
        runQueryAll({ from: [{ collectionId: 'userUsage' }] }),
        runQueryAll({ from: [{ collectionId: 'purchases', allDescendants: true }], select: { fields: ['type', 'usd', 'product', 'coins', 'at'].map((k) => ({ fieldPath: k })) } }),
        runQueryAll({ from: [{ collectionId: 'refunds' }] }),
        runQueryAll({ from: [{ collectionId: 'playPurchases' }], where: { fieldFilter: { field: { fieldPath: 'state' }, op: 'EQUAL', value: { stringValue: 'voided' } } } }),
        fsBatchGet(dayIds.map((x) => 'dailyStats/' + x))
      ]);
      const dmap = {}; Object.keys(dayDocs).forEach((p) => { dmap[p.split('/')[1]] = dec({ mapValue: { fields: dayDocs[p].fields || {} } }) || {}; });
      const refunds = refundRows.map((r) => { const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {}; return { uid: f.uid || '', usd: f.usd || 0, at: f.at || 0 }; })
        .concat(voided.map((r) => { const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {}; return { uid: f.uid || '', usd: PRICE_OF[f.product] || 0, at: msOf(f.voidedAt) }; }));
      const data = { players, usage, buys, refunds, days: dmap, cfg };
      const view = kpiAgg(data, { now, days });
      const base30 = days === 30 ? view : kpiAgg(data, { now, days: 30 });
      // 제미나이 이번 달(세계 표준시) 원가 — 우리 장부 합. 상한의 80% 넘으면 경고(C6)
      const month = dayOf(now).slice(0, 7);
      let monthMicro = 0; Object.keys(dmap).forEach((k) => { if (k.slice(0, 7) === month) monthMicro += dmap[k].cost || 0; });
      const monthKrw = monthMicro / 1e6 * cfg.krw;
      return ok({ at: now, period: days || 'all', cfg: cfgAll, view,
        baseline: { revenue30Krw: base30.total.revenueKrw, d1Rate: base30.total.d1Rate, payRate: base30.total.payRate,
          goals: { revenueKrw: 2000000, d1Rate: 0.30, payRate: 0.02 }, stop: { revenueKrw: [300000, 500000], payRate: [0.005, 0.01] } },
        cap: { month, costKrw: monthKrw, capKrw: cfg.capKrw, ratio: cfg.capKrw ? monthKrw / cfg.capKrw : null, warn: !!(cfg.capKrw && monthKrw >= cfg.capKrw * 0.8) },
        deploys: { month, count: (cfg.deploys || {})[month] || 0, limit: 11 } });
    }

    // ===== 12/8 이용자 한 사람(B3) — 대화 내용은 읽지 않는다 =====
    if (A === 'user') {
      const uid = await resolveUid(req.q);
      if (!uid) return bad(404, '그 이메일·계정을 찾지 못했습니다');
      const [pdoc, udoc, states, ts, buys, fbs, logs] = await Promise.all([
        fsGet('players/' + uid), fsGet('userUsage/' + uid),
        runQueryAll({ from: [{ collectionId: 'storyStates' }], select: { fields: ['collectionStatus', 'lastTurnAt', 'failedAt'].map((k) => ({ fieldPath: k })) } }, 'players/' + uid),
        runQueryAll({ from: [{ collectionId: 'turnStats' }], where: { fieldFilter: { field: { fieldPath: 'uid' }, op: 'EQUAL', value: { stringValue: uid } } } }),
        runQueryAll({ from: [{ collectionId: 'purchases' }] }, 'players/' + uid),
        runQueryAll({ from: [{ collectionId: 'feedback' }], select: { fields: ['kind', 'createdAt', 'reply'].map((k) => ({ fieldPath: k })) } }, 'players/' + uid),
        runQueryAll({ from: [{ collectionId: 'adminLog' }], where: { fieldFilter: { field: { fieldPath: 'uid' }, op: 'EQUAL', value: { stringValue: uid } } } })
      ]);
      if (!pdoc) return ok({ found: false, who: maskUid(uid), key: 'k:' + keyOf(uid) });
      let mod = {}; try { const md = await fsGet('moderation/' + uid); mod = md ? (dec({ mapValue: { fields: md.fields || {} } }) || {}) : {}; } catch (e) { }   // 12/21 검수 12번
      const p = dec({ mapValue: { fields: pdoc.fields || {} } }) || {};
      const u = udoc ? (dec({ mapValue: { fields: udoc.fields || {} } }) || {}) : {};
      const tsMap = {}; ts.forEach((r) => { const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {}; tsMap[f.storyId] = f; });
      const stories = states.map((r) => { const sid = r.document.name.split('/').pop(); const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {}; const t = tsMap[sid] || {};
        return { storyId: sid, status: f.collectionStatus || 'active', lastTurnAt: f.lastTurnAt || t.lastAt || 0, turns: Math.max(t.turnCount || 0, t.maxTurn || 0), rel: t.maxRel || 0, event: t.maxEvent || 0, coins: t.coins || 0 }; })
        .sort((a, b) => b.lastTurnAt - a.lastTurnAt);
      const sub = p.subscription || {};
      return ok({ found: true, who: maskUid(uid), key: 'k:' + keyOf(uid),
        profile: { gender: p.gender || '', consentAt: p.consentAt || 0, country: p.country || u.country || '', lang: p.lastLang || u.lang || '', lastActiveAt: p.lastActiveAt || '', signupBuild: p.signupBuild || '', lastBuild: p.lastBuild || '', messages: (p.stats || {}).messages || 0, visitDays: (p.visitDays || []).length },
        wallet: { own: p.coins || 0, sub: sub.coins || 0, signupAdj: p.signupAdj || 0 },
        subscription: { active: !!sub.active, periods: sub.periods || 0, paidUntil: sub.paidUntil || '', reviewer: !!sub.reviewer, via: sub.paypalSubId ? 'PayPal' : (sub.purchaseToken ? '구글' : '') },
        usage: { turns: u.turns || 0, calls: u.calls || 0, costMicro: u.costMicro || 0, coins: u.coins || 0, days: (u.days || []).length, firstAt: u.firstAt || 0, lastAt: u.lastAt || 0 },
        purchases: buys.map((r) => { const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {}; return { at: f.at || '', product: f.product || ('coins_' + (f.coins || '?')), usd: f.usd || '', coins: f.coins || 0, via: f.via || 'paypal' }; }),
        mod: { light: mod.light || 0, severe: mod.severe || 0, warnedAt: mod.warnedAt || 0, stopUntil: mod.stopUntil || 0, stops: mod.stops || 0, hold: !!mod.hold, banned: !!mod.banned, review: !!mod.review, reason: mod.reason || '', lastAt: mod.lastAt || 0 },
        stories, feedback: fbs.map((r) => { const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {}; return { kind: f.kind || '', createdAt: f.createdAt || '', replied: !!f.reply }; }),
        log: logs.map((r) => dec({ mapValue: { fields: r.document.fields || {} } }) || {}).sort((a, b) => b.at - a.at).slice(0, 30).map((x) => ({ at: x.at, action: x.action, detail: x.detail })) });
    }

    // ===== 12/8 1:1 문의·신고(B4·C2): 읽기·상태·답변 =====
    if (A === 'feedback') {
      const rows = await runQueryAll({ from: [{ collectionId: 'feedback', allDescendants: true }] });
      const list = rows.map((r) => {
        const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {};
        const uid = uidOfPath(r.document.name), id = r.document.name.split('/').pop();
        return { ref: keyOf(uid + '/' + id), uid, who: maskUid(uid), key: 'k:' + keyOf(uid), kind: f.kind || 'etc', text: String(f.text || '').slice(0, 2000), createdAt: f.createdAt || '', storyId: f.storyId || '',
          lang: f.lang || '', build: f.build || '', reply: f.reply || '', repliedAt: typeof f.repliedAt === 'number' ? new Date(f.repliedAt).toISOString() : (f.repliedAt || ''), status: f.adminStatus || (f.reply ? 'done' : 'new') };
      });
      // 신고는 몇 번째 대화 무렵인지 장부에서 찾는다(신고 글 자체에는 칸이 없다 — 금고 규칙이 여섯 칸만 허락)
      const need = {}; list.forEach((x) => { if (x.storyId && /^[A-Za-z0-9_-]+$/.test(x.storyId)) need['turnStats/' + x.uid + '__' + x.storyId] = 1; });
      const tsDocs = await fsBatchGet(Object.keys(need));
      list.forEach((x) => {
        const d = tsDocs['turnStats/' + x.uid + '__' + x.storyId];
        if (d) { const f = dec({ mapValue: { fields: d.fields || {} } }) || {}; const t = Math.max(f.turnCount || 0, f.maxTurn || 0); x.turn = t; x.turnAfter = (f.lastAt || 0) > msOf(x.createdAt) + 60000; x.rel = f.maxRel || 0; x.event = f.maxEvent || 0; }
        delete x.uid;
      });
      list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return ok({ items: list.slice(0, 1000), total: list.length });
    }
    if (A === 'reply' || A === 'fbStatus') {
      const path = unkey(req.ref); const [uid, id] = path.split('/');
      if (!uid || !id || !/^[A-Za-z0-9]+$/.test(uid) || !/^[A-Za-z0-9_-]+$/.test(id)) return bad(400, '어느 글인지 모르겠습니다');
      const name = docName('players/' + uid + '/feedback/' + id);
      if (!(await fsGet('players/' + uid + '/feedback/' + id))) return bad(404, '이용자가 지운 글입니다');
      if (A === 'reply') {
        const text = String(req.text || '').trim().slice(0, 2000);
        if (!text) return bad(400, '답변이 비었습니다');
        const at = new Date().toISOString();
        await fsCommit([{ update: { name, fields: fieldsOf({ reply: text, repliedAt: at, adminStatus: 'done' }) }, updateMask: { fieldPaths: ['reply', 'repliedAt', 'adminStatus'] } }]);
        await writeLog(by, '문의 답변', uid, text.slice(0, 80));
        return ok({ ok: true, repliedAt: at });
      }
      const st = ['new', 'seen', 'done'].includes(req.status) ? req.status : 'seen';
      await fsCommit([{ update: { name, fields: fieldsOf({ adminStatus: st }) }, updateMask: { fieldPaths: ['adminStatus'] } }]);
      await writeLog(by, '문의 상태 ' + st, uid, id);
      return ok({ ok: true, status: st });
    }

    // ===== 12/21 검수 12번(CO-034): 위반·정지 — 목록 / 정지·해제(사유 필수, 기록 남김) =====
    if (A === 'modList') {
      const rows = await runQueryAll({ from: [{ collectionId: 'moderation' }] }); const now2 = Date.now();
      const items = rows.map((r) => { const uid = r.document.name.split('/').pop(); const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {};
        return { who: maskUid(uid), key: 'k:' + keyOf(uid), light: f.light || 0, severe: f.severe || 0, stops: f.stops || 0, warnedAt: f.warnedAt || 0, stopUntil: f.stopUntil || 0, paused: (f.stopUntil || 0) > now2, hold: !!f.hold, banned: !!f.banned, review: !!f.review, reason: f.reason || '', lastAt: f.lastAt || 0, lastStep: f.lastStep || '' }; })
        .sort((a, b) => (Number(b.hold || b.review) - Number(a.hold || a.review)) || (b.lastAt - a.lastAt));
      return ok({ items: items.slice(0, 500), total: items.length });
    }
    if (A === 'modSet') {
      const uid = await resolveUid(req.q); const op = String(req.op || ''); const reason = String(req.reason || '').trim().slice(0, 200);
      if (!uid) return bad(404, '계정을 찾지 못했습니다');
      if (!['ban', 'unban', 'release', 'reset', 'mistake'].includes(op)) return bad(400, '무엇을 할지 모르겠습니다');
      if (!reason) return bad(400, '사유를 적어 주세요');
      const now3 = Date.now(), md0 = await fsGet('moderation/' + uid), m0 = md0 ? (dec({ mapValue: { fields: md0.fields || {} } }) || {}) : {};
      const stopped = !!(m0.banned || m0.hold || (m0.stopUntil || 0) > now3);
      if (op === 'mistake') {   // 12/30 D-76: 앱이 잘못 멈춘 날은 비운 날로 세지 않는다 — 멈춰 있던 때를 이용자 문서에 적어 둔다(앱과 알림이 그만큼 뺀다)
        const from = m0.banned ? (m0.stopFrom || m0.lastAt || 0) : (m0.lastAt || 0);
        const to = (m0.banned || m0.hold) ? now3 : Math.min(now3, m0.stopUntil || 0);
        if (!from || to <= from) return bad(400, '멈춘 기록이 없습니다');
        const pd = await fsGet('players/' + uid); if (!pd) return bad(404, '계정을 찾지 못했습니다');
        const ex = ((dec({ mapValue: { fields: pd.fields || {} } }) || {}).excused || []).filter((x) => x && x.to > now3 - 200 * 86400000 && x.from !== from).concat([{ from, to }]);
        await fsCommit([{ update: { name: docName('players/' + uid), fields: fieldsOf({ excused: ex }) }, updateMask: { fieldPaths: ['excused'] } }]);
      }
      const F = op === 'mistake' ? { banned: false, hold: false, review: false, stopUntil: 0, reason: '', stopFrom: 0 } : op === 'ban' ? { banned: true, hold: false, review: false, reason, stopFrom: stopped ? (m0.stopFrom || m0.lastAt || now3) : now3 } : op === 'unban' ? { banned: false, hold: false, review: false, stopUntil: 0, reason: '' } : op === 'release' ? { hold: false, review: false, stopUntil: 0 } : { light: 0, severe: 0, stops: 0, warnedAt: 0, stopUntil: 0, hold: false, banned: false, review: false, reason: '' };
      await fsCommit([{ update: { name: docName('moderation/' + uid), fields: fieldsOf(F) }, updateMask: { fieldPaths: Object.keys(F) } }]);
      await writeLog(by, { ban: '계정 정지', unban: '정지 해제', release: '멈춤 풀기', reset: '위반 셈 처음으로', mistake: '잘못 멈춤으로 풀기' }[op], uid, reason);
      return ok({ ok: true, op, who: maskUid(uid) });
    }

    // ===== 12/8 코인 직접 주기·회수(C3) — 사유 필수, 기록 남김 =====
    if (A === 'grantCoins') {
      const uid = await resolveUid(req.q);
      const delta = Math.round(Number(req.delta));
      const reason = String(req.reason || '').trim().slice(0, 200);
      if (!uid) return bad(404, '계정을 찾지 못했습니다');
      if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 100000) return bad(400, '코인 수가 이상합니다');
      if (!reason) return bad(400, '사유를 적어 주세요');
      const pdoc = await fsGet('players/' + uid);
      if (!pdoc) return bad(404, '가입 정보가 없는 계정입니다');
      const own = Math.max(0, V((pdoc.fields || {}).coins) || 0);
      const d = delta < 0 ? -Math.min(own, -delta) : delta;
      if (d === 0) return bad(400, '회수할 코인이 없습니다(구독 코인은 건드리지 않음)');
      await fsCommit([{ transform: { document: docName('players/' + uid), fieldTransforms: [{ fieldPath: 'coins', increment: { integerValue: String(d) } }] } }]);
      await writeLog(by, d > 0 ? '코인 지급' : '코인 회수', uid, (d > 0 ? '+' : '') + d + ' · ' + reason);
      return ok({ ok: true, delta: d, coins: own + d, who: maskUid(uid) });
    }

    // ===== 12/8 환불(C4): 적어 두고(선택) 코인 회수 — 매출에서 뺀다 =====
    if (A === 'refunds') {
      const rows = await runQueryAll({ from: [{ collectionId: 'refunds' }] });
      return ok({ items: rows.map((r) => { const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {}; return { at: f.at, who: maskUid(f.uid), orderId: f.orderId || '', usd: f.usd || 0, revoked: f.revoked || 0, note: f.note || '', by: f.by || '' }; }).sort((a, b) => b.at - a.at) });
    }
    if (A === 'addRefund') {
      const uid = await resolveUid(req.q);
      if (!uid) return bad(404, '계정을 찾지 못했습니다');
      const usd = Number(req.usd);
      if (!(usd > 0 && usd < 10000)) return bad(400, '환불 금액(달러)이 이상합니다');
      let revoked = 0;
      const want = Math.max(0, Math.round(Number(req.coins) || 0));
      if (want > 0) {
        const pdoc = await fsGet('players/' + uid);
        const own = Math.max(0, V(((pdoc || {}).fields || {}).coins) || 0);
        revoked = Math.min(own, want);
        if (revoked > 0) await fsCommit([{ transform: { document: docName('players/' + uid), fieldTransforms: [{ fieldPath: 'coins', increment: { integerValue: String(-revoked) } }] } }]);
      }
      const rec = { uid, at: Date.now(), orderId: String(req.orderId || '').slice(0, 80), usd, wanted: want, revoked, note: String(req.note || '').slice(0, 200), by };
      await fsCommit([{ update: { name: docName('refunds/' + newId()), fields: fieldsOf(rec) } }]);
      await writeLog(by, '환불 기록', uid, '$' + usd + ' · 코인 회수 ' + revoked + '/' + want + (rec.note ? ' · ' + rec.note : ''));
      return ok({ ok: true, revoked, unrecovered: want - revoked });
    }

    // ===== 12/8 계정 삭제 요청(C1): 요청 적기 → 삭제 실행 → 처리 기록 =====
    if (A === 'deletions') {
      const [reqs, tombs] = await Promise.all([runQueryAll({ from: [{ collectionId: 'adminDeletions' }] }), runQueryAll({ from: [{ collectionId: 'deletedPlayers' }] })]);
      return ok({
        items: reqs.map((r) => { const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {}; return { id: r.document.name.split('/').pop(), email: f.email || '', receivedAt: f.receivedAt || '', note: f.note || '', status: f.status || 'requested', doneAt: f.doneAt || 0, who: f.uid ? maskUid(f.uid) : '', counts: f.counts || null, by: f.by || '' }; }).sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt))),
        selfDeleted: tombs.length, recentSelf: tombs.map((r) => { const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {}; return { who: maskUid(r.document.name.split('/').pop()), at: f.at || 0, by: f.by || '앱에서 본인' }; }).sort((a, b) => b.at - a.at).slice(0, 30)
      });
    }
    if (A === 'addDeletion') {
      const email = String(req.email || '').trim().toLowerCase();
      if (email.indexOf('@') < 1) return bad(400, '요청한 이메일을 적어 주세요');
      const id = newId();
      await fsCommit([{ update: { name: docName('adminDeletions/' + id), fields: fieldsOf({ email, receivedAt: String(req.receivedAt || new Date().toISOString().slice(0, 10)).slice(0, 25), note: String(req.note || '').slice(0, 200), status: 'requested', by }) } }]);
      await writeLog(by, '삭제 요청 접수', '', email);
      return ok({ ok: true, id });
    }
    if (A === 'runDeletion') {
      const id = String(req.id || '');
      if (!/^[a-z0-9]+$/.test(id)) return bad(400, '요청 번호가 이상합니다');
      const rdoc = await fsGet('adminDeletions/' + id);
      if (!rdoc) return bad(404, '요청을 찾지 못했습니다');
      const rq = dec({ mapValue: { fields: rdoc.fields || {} } }) || {};
      if (rq.status === 'done') return bad(400, '이미 처리한 요청입니다');
      const uid = await resolveUid(rq.email);
      const finish = async (status, extra) => {
        await fsCommit([{ update: { name: docName('adminDeletions/' + id), fields: fieldsOf(Object.assign({ status, doneAt: Date.now(), doneBy: by }, extra || {})) }, updateMask: { fieldPaths: ['status', 'doneAt', 'doneBy'].concat(Object.keys(extra || {})) } }]);
      };
      if (!uid) { await finish('notfound'); await writeLog(by, '삭제 요청 — 계정 없음', '', rq.email); return ok({ ok: true, status: 'notfound' }); }
      const pdoc = await fsGet('players/' + uid);
      const sub = pdoc ? (dec({ mapValue: { fields: pdoc.fields || {} } }) || {}).subscription || {} : {};
      if (sub.active && !sub.reviewer && !req.force) return ok({ ok: false, needForce: true, message: '구독이 켜져 있습니다. 구글 플레이(또는 PayPal)에서 먼저 해지한 뒤 실행하거나, 해지를 확인했으면 [그래도 삭제]를 누르세요.' });
      const counts = { storyStates: 0, feedback: 0, turnStats: 0 };
      const dels = [];
      for (const sub2 of ['storyStates', 'feedback']) {
        const rows = await runQueryAll({ from: [{ collectionId: sub2 }], select: { fields: [{ fieldPath: '__name__' }] } }, 'players/' + uid);
        counts[sub2] = rows.length; rows.forEach((r) => dels.push({ delete: r.document.name }));
      }
      const sn = await runQueryAll({ from: [{ collectionId: 'snaps', allDescendants: true }], select: { fields: [{ fieldPath: '__name__' }] } }, 'players/' + uid);   // 12/21 검수 17번: 되돌리기 보관본
      sn.forEach((r) => dels.unshift({ delete: r.document.name }));
      const ts = await runQueryAll({ from: [{ collectionId: 'turnStats' }], where: { fieldFilter: { field: { fieldPath: 'uid' }, op: 'EQUAL', value: { stringValue: uid } } }, select: { fields: [{ fieldPath: '__name__' }] } });
      counts.turnStats = ts.length; ts.forEach((r) => dels.push({ delete: r.document.name }));
      dels.push({ delete: docName('userUsage/' + uid) }, { delete: docName('players/' + uid) });
      dels.push({ update: { name: docName('deletedPlayers/' + uid), fields: fieldsOf({ at: Date.now(), by: '운영실' }) } });
      while (dels.length > 450) await fsCommit(dels.splice(0, 450));   // 12/21: 한 번에 500개 한도
      await fsCommit(dels);
      // 로그인 계정 자체도 지운다(구글 로그인 연결 끊김). 결제 영수증(purchases)은 거래 기록이라 남긴다.
      let authDeleted = false;
      try {
        const tok = await googleToken(SCOPE_AUTH);
        const r = await fetch('https://identitytoolkit.googleapis.com/v1/projects/' + sa().project_id + '/accounts:delete', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ localId: uid }) });
        authDeleted = r.status === 200;
      } catch (e) { }
      await finish('done', { uid, counts, authDeleted });
      await writeLog(by, '계정 삭제 실행', uid, rq.email + ' · 이야기 ' + counts.storyStates + ' · 의견 ' + counts.feedback + ' · 로그인 계정 ' + (authDeleted ? '삭제' : '못 지움'));
      return ok({ ok: true, status: 'done', counts, authDeleted });
    }

    // ===== 12/8 운영 기록(C13) =====
    if (A === 'log') {
      const rows = await runQueryAll({ from: [{ collectionId: 'adminLog' }] });
      return ok({ items: rows.map((r) => { const f = dec({ mapValue: { fields: r.document.fields || {} } }) || {}; return { at: f.at || 0, by: f.by || '', action: f.action || '', who: f.uid ? maskUid(f.uid) : '', detail: f.detail || '' }; }).sort((a, b) => b.at - a.at).slice(0, 300) });
    }
  } catch (e) {
    return bad(500, String(e && e.message || e).slice(0, 200));
  }

  // ===== 110일차: AI 답변 신고 목록 =====
  // 이용자가 [이 답변 신고하기]로 보낸 글은 players/{uid}/feedback 에 kind=report 로 쌓인다.
  // 컬렉션 그룹을 조건 없이 읽고 여기서 거른다 — 조건을 걸면 콘솔에서 색인을 따로 만들어야 해서.
  if (req.action === 'reports') {
    const rows = await runQueryAll({ from: [{ collectionId: 'feedback', allDescendants: true }] });   // 12/8: 1,000건 한도 풀기
    const list = [];
    (rows || []).forEach(row => {
      if (!row.document) return;
      const f = row.document.fields || {};
      if (V(f.kind) !== 'report') return;
      const parts = row.document.name.split('/');
      const uid = parts[parts.indexOf('players') + 1] || '';
      list.push({ uid: uid.slice(0, 8), storyId: V(f.storyId) || '', createdAt: V(f.createdAt) || '', lang: V(f.lang) || '', build: V(f.build) || '', text: String(V(f.text) || '').slice(0, 1200) });
    });
    list.sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)));
    return ok({ reports: list.slice(0, 200), total: list.length });
  }

  try {
    const now = Date.now();
    const d7 = now - 7 * 86400000;
    // 클라이언트는 유저 기기의 현지 날짜를 freeMsgDate로 저장한다.
    // 서버는 UTC라서 그대로 비교하면 한국 아침 9시 전까지 어제로 계산됨 — 한국 시간 기준으로 맞춘다.
    // 12/2: freeMsgDate 는 이제 '매일 코인을 받은 날'(세계 표준시)이다 — 서버가 적는 날짜라 그대로 견준다.
    const today = new Date(now).toISOString().slice(0, 10);

    // ① 플레이어 집계 (최대 1000명 — 규모 커지면 페이지네이션 추가)
    const players = await runQueryAll({   // 12/8: 1,000명 한도 풀기(나눠 읽기)
      from: [{ collectionId: 'players' }],
      select: { fields: ['freeMsgDate', 'coins', 'gender', 'consentAt', 'funnel', 'stats', 'visitDays', 'subscription', 'lastLang', 'country'].map(k => ({ fieldPath: k })) }
    });
    const usageRows = await runQueryAll({ from: [{ collectionId: 'userUsage' }], select: { fields: [{ fieldPath: 'days' }] } });   // 12/8: 서버가 적은 온 날(세계 표준시)
    const srvDays = {}; usageRows.forEach(r => { srvDays[r.document.name.split('/').pop()] = new Set((((r.document.fields || {}).days || {}).arrayValue || {}).values ? r.document.fields.days.arrayValue.values.map(x => x.stringValue) : []); });
    let totalPlayers = 0, activeToday = 0, newThisWeek = 0;
    const F = { signed: 0, first: 0, m10: 0, m30: 0, day2: 0, d1Base: 0, d1: 0, paid: 0, repaid: 0, subOn: 0, messages: 0, coinsOwn: 0, coinsSub: 0, subPeriods: 0, revenueUsd: 0 };
    const people = {}, groups = { lang: {}, country: {} };
    const genders = {};
    (players || []).forEach(row => {
      if (!row.document) return;
      totalPlayers++;
      const f = row.document.fields || {};
      if (V(f.freeMsgDate) === today) activeToday++;
      if ((V(f.consentAt) || 0) >= d7) newThisWeek++;
      const g = V(f.gender) || '미입력';
      genders[g] = (genders[g] || 0) + 1;
      // 12/2 숫자판: 한 사람이 어디까지 갔는지
      const uid = row.document.name.split('/').pop();
      const mf = (x) => (x && x.mapValue && x.mapValue.fields) || {};
      const fun = mf(f.funnel), sub = mf(f.subscription);
      const msgs = V(mf(f.stats).messages) || 0;
      const days = (f.visitDays && f.visitDays.arrayValue && f.visitDays.arrayValue.values || []).length;
      const p = { first: !!fun.sentFirstMessage || msgs > 0, m10: msgs >= 10, m30: msgs >= 30, day2: days >= 2, subOn: V(sub.active) === true, periods: V(sub.periods) || 0 };
      people[uid] = p;
      // 12/8: 진짜 "다음 날 다시 옴" — 가입한 날 바로 다음 날에 왔는지(다음 날이 다 지난 사람만 센다)
      const ca = V(f.consentAt) || 0;
      if (ca) {
        const sd = dayOf(ca), sdK = dayOf(ca + 9 * 3600000), vd = new Set(((f.visitDays && f.visitDays.arrayValue && f.visitDays.arrayValue.values) || []).map(x => x.stringValue));
        if (addDays(sd, 1) < today) { F.d1Base++; if ((srvDays[uid] && srvDays[uid].has(addDays(sd, 1))) || vd.has(addDays(sdK, 1))) F.d1++; }
      }
      F.signed++; if (p.first) F.first++; if (p.m10) F.m10++; if (p.m30) F.m30++; if (p.day2) F.day2++; if (p.subOn) F.subOn++;
      F.messages += msgs; F.coinsOwn += Math.max(0, V(f.coins) || 0); F.coinsSub += Math.max(0, V(sub.coins) || 0); F.subPeriods += p.periods;
      [['lang', V(f.lastLang) || '?'], ['country', V(f.country) || '?']].forEach(([kind, key]) => {
        const b = groups[kind][key] = groups[kind][key] || { signed: 0, first: 0, m10: 0, day2: 0, paid: 0 };
        b.signed++; if (p.first) b.first++; if (p.m10) b.m10++; if (p.day2) b.day2++; p['g_' + kind] = b;
      });
    });
    // 결제 기록(모든 사람의 purchases) — 누가 몇 번, 얼마
    const PRICE_OF = { coins_100: 0.99, coins_550: 4.99, coins_1200: 8.99, coins_first_200: 0.99 };
    const SUB_PRICE = 9.99;
    const buys = await runQueryAll({ from: [{ collectionId: 'purchases', allDescendants: true }],
      select: { fields: ['type', 'usd', 'product'].map(k => ({ fieldPath: k })) } });
    const buyCount = {};
    (buys || []).forEach(row => {
      if (!row.document) return;
      const parts = row.document.name.split('/'); const uid = parts[parts.length - 3];
      const bf = row.document.fields || {};
      if (V(bf.type) !== 'coins') return;
      buyCount[uid] = (buyCount[uid] || 0) + 1;
      F.revenueUsd += parseFloat(V(bf.usd)) || PRICE_OF[V(bf.product)] || 0;
    });
    F.revenueUsd += F.subPeriods * SUB_PRICE;
    Object.keys(people).forEach(uid => {
      const p = people[uid]; const n = (buyCount[uid] || 0) + p.periods;
      if (n >= 1) { F.paid++; if (p.g_lang) p.g_lang.paid++; if (p.g_country) p.g_country.paid++; }
      if (n >= 2) F.repaid++;
    });

    // ② 스토리별 집계 (모든 유저의 storyStates를 컬렉션 그룹으로)
    const states = await runQueryAll({
      from: [{ collectionId: 'storyStates', allDescendants: true }],
      select: { fields: [{ fieldPath: 'collectionStatus' }, { fieldPath: 'lastTurnAt' }] }
    });
    const stories = {};
    (states || []).forEach(row => {
      if (!row.document) return;
      const parts = row.document.name.split('/');
      const storyId = parts[parts.length - 1];
      if (storyId.indexOf('__') >= 0) return;   // 12/30: 묶은 대화·산 일기책·남긴 선물은 이야기가 아니다
      const f = row.document.fields || {};
      const st = stories[storyId] = stories[storyId] || { started: 0, active: 0, completed: 0, failed: 0, last7d: 0 };
      st.started++;
      const status = V(f.collectionStatus) || 'active';
      if (st[status] !== undefined) st[status]++;
      if ((V(f.lastTurnAt) || 0) >= d7) st.last7d++;
    });

    // ③ 토큰 사용량 집계 (68일차) — 최근 8일치(usageStats/{YYYY-MM-DD}) 문서를 직접 하나씩 읽는다.
    // gemini-3.5-flash-lite 단가(2026-08 기준, 100만 토큰당): 새 입력 $0.30 / 캐시 입력 $0.03 / 출력 $2.50
    const PRICE = { fresh: 0.30, cached: 0.03, out: 2.50 };
    const dayKeys = [];
    for (let i = 0; i < 8; i++) dayKeys.push(new Date(now + 9 * 3600000 - i * 86400000).toISOString().slice(0, 10));
    const usageDocs = await Promise.all(dayKeys.map(async (day) => {
      const tok = await googleToken();
      const url = 'https://firestore.googleapis.com/v1/projects/' + sa().project_id + '/databases/(default)/documents/usageStats/' + day;
      const r = await fetch(url, { headers: { Authorization: 'Bearer ' + tok } });
      if (r.status !== 200) return { day, promptTokens: 0, cachedTokens: 0, candidatesTokens: 0, turns: 0 };
      const j = await r.json();
      const f = j.fields || {};
      return { day, promptTokens: V(f.promptTokens) || 0, cachedTokens: V(f.cachedTokens) || 0, candidatesTokens: V(f.candidatesTokens) || 0, turns: V(f.turns) || 0 };
    }));
    const costOf = (d) => {
      const fresh = Math.max(0, d.promptTokens - d.cachedTokens);
      return fresh * PRICE.fresh / 1e6 + d.cachedTokens * PRICE.cached / 1e6 + d.candidatesTokens * PRICE.out / 1e6;
    };
    const usageDaily = usageDocs.map(d => ({ ...d, costUsd: costOf(d) })).reverse(); // 오래된 날짜부터
    const todayUsage = usageDocs[0];
    const week = usageDocs.reduce((a, d) => ({ turns: a.turns + d.turns, costUsd: a.costUsd + costOf(d) }), { turns: 0, costUsd: 0 });

    // 12/8: 서버 장부(dailyStats, 세계 표준시 날짜) — 실제 모델·저장본·저장 요금 기준 원가. 있으면 화면이 이것을 쓴다.
    const cfgC = (await readConfig()).costs;
    const lDays = []; for (let i = 0; i < 8; i++) lDays.push(dayOf(now - i * 86400000));
    const lDocs = await fsBatchGet(lDays.map(x => 'dailyStats/' + x));
    const ledgerDaily = lDays.map(day => { const f = dec({ mapValue: { fields: ((lDocs['dailyStats/' + day] || {}).fields) || {} } }) || {}; const ai = aiSplit(f); return { day, turns: f.turns || 0, calls: f.calls || 0, fail: f.fail || 0, costUsd: (f.cost || 0) / 1e6, ds: ai.ds, gm: ai.gm, fb: ai.fb, fbR: ai.fbR, dsRetry: ai.dsRetry }; });
    const lw = ledgerDaily.slice(0, 7).reduce((a, d) => ({ turns: a.turns + d.turns, calls: a.calls + d.calls, costUsd: a.costUsd + d.costUsd }), { turns: 0, calls: 0, costUsd: 0 });
    const ledger = { daily: ledgerDaily.slice().reverse(), todayCostUsd: ledgerDaily[0].costUsd, todayTurns: ledgerDaily[0].turns, week7CostUsd: lw.costUsd, week7Turns: lw.turns, week7Calls: lw.calls, krw: cfgC.krw };
    // 12/8 C6: 이번 달(세계 표준시) 장부 원가가 지출 상한의 80%를 넘으면 요약 맨 위에 경고
    const month = dayOf(now).slice(0, 7), mDays = []; for (let i = 1; i <= 31; i++) { const dd = month + '-' + String(i).padStart(2, '0'); if (dd <= dayOf(now)) mDays.push(dd); }
    const mDocs = await fsBatchGet(mDays.map(x => 'dailyStats/' + x));
    // 12/15: 딥시크로 바꾼 뒤엔 제미나이 몫만 센다(모델별 원가 m.<모델>.cost 가 있는 날). 그 전 날은 전체(그땐 전부 제미나이).
    let mMicro = 0; Object.keys(mDocs).forEach(k => { const f = dec({ mapValue: { fields: mDocs[k].fields || {} } }) || {}; mMicro += aiSplit(f).gmCost; });
    const mKrw = mMicro / 1e6 * cfgC.krw;
    const cap = { month, costKrw: mKrw, capKrw: cfgC.capKrw, ratio: cfgC.capKrw ? mKrw / cfgC.capKrw : null, warn: !!(cfgC.capKrw && mKrw >= cfgC.capKrw * 0.8) };
    return ok({ at: now, totals: { players: totalPlayers, activeToday, newThisWeek, genders }, stories, funnel: F, groups, ledger, cap,
      usage: { daily: usageDaily, todayCostUsd: costOf(todayUsage), todayTurns: todayUsage.turns, week7CostUsd: week.costUsd, week7Turns: week.turns } });
  } catch (e) {
    return bad(500, String(e && e.message || e).slice(0, 200));
  }
};
module.exports._test = { storyAgg, kpiAgg, stopBucket, maskUid, enc, dec, aiSplit };   // 12/8 시험용
