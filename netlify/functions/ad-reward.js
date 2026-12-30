// LUNIQUE 보상형 광고(AdMob) 코인 서버 — 12/15. npm 의존성 0.
// 12/12 결정: 광고 1번 = 4코인, 하루 최대 20번, 앱(구글 플레이)에서만. 코인은 서버가 확인한 뒤에만 준다.
//
// 흐름
//   1. 앱 화면(로그인한 이용자)이 POST /api/ad {action:'start'} → 서버가 1회용 표(nonce)를 만들어 돌려준다(오늘 남은 횟수도).
//   2. 화면이 앱 껍데기의 광고 화면을 연다(intent://reward?u=<uid>&n=<nonce>). 껍데기가 AdMob 보상형 광고를 띄우면서
//      '서버 확인(SSV)' 값으로 user_id=uid, custom_data=nonce 를 넣는다.
//   3. 광고를 끝까지 보면 구글(AdMob)이 GET /api/ad-ssv?...&signature=..&key_id=.. 를 부른다.
//      서버는 구글 공개 열쇠로 서명을 확인하고, 거래 번호(transaction_id) 하나에 한 번만, 하루 상한 안에서만 코인을 준다.
//   4. 화면은 앱으로 돌아온 뒤 POST /api/ad {action:'status', nonce} 로 받았는지 확인한다.
//
// 저장 위치(전부 서버 전용 — 금고 규칙의 '그 외 모든 경로 차단'에 걸려 브라우저는 읽지도 쓰지도 못한다. 규칙 고칠 것 없음)
//   adRewards/{거래번호 지문}            거래 하나 = 지급 한 번 (없을 때만 생성)
//   players/{uid}/adClaims/{nonce}       1회용 표: pending → granted
//   players/{uid}/adDaily/{YYYY-MM-DD}   그날 받은 횟수(한국 날짜 기준 — 자정(한국)에 다시 20번)
//
// 환경변수
//   FIREBASE_WEB_API_KEY, FIREBASE_SA_B64 (이미 있음)
//   ADMOB_AD_UNITS   (선택) 받을 광고 단위 ID 목록, 쉼표로. 비우면 아무 단위나 받는다. 예: ca-app-pub-xxxx/yyyy
// 운영실 숫자(선택, Firestore config/coins): adCoins(1~50, 기본 4), adDailyCap(0~100, 기본 20). 0 이면 광고 보상 끔.
const crypto = require('crypto');

const AD_COINS_DEFAULT = 4;
const AD_CAP_DEFAULT = 20;
const KEYS_URL = 'https://www.gstatic.com/admob/reward/verifier-keys.json';
const CLAIM_TTL_MS = 2 * 3600 * 1000;      // 표는 2시간 안에 쓴 광고만 인정(구글이 늦게 다시 보내는 경우 포함)
const MAX_AGE_MS = 3 * 86400 * 1000;       // 3일 넘은 서버 확인 요청은 버린다
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const UID_RE = /^[A-Za-z0-9]{6,128}$/;

// ---------- 날짜(한국) ----------
// 하루 20번을 어느 시계로 셀지 — 지금은 한국 시각(자정에 다시 20번). 형균님 결정 대기(조사_1214_법정책광고 결정 3번): 세계 표준시로 바꾸려면 0.
const AD_DAY_OFFSET_H = 9;
function dayKey(ms) { return new Date((ms === undefined ? Date.now() : ms) + AD_DAY_OFFSET_H * 3600 * 1000).toISOString().slice(0, 10); }

// ---------- Firebase 로그인 확인 ----------
async function verifyUser(idToken) {
  if (!idToken) return null;
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + process.env.FIREBASE_WEB_API_KEY, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
  });
  const j = await r.json();
  const u = j.users && j.users[0];
  return u ? u.localId : null;
}

// ---------- Firestore(서비스 계정) ----------
function sa() { return JSON.parse(Buffer.from(process.env.FIREBASE_SA_B64, 'base64').toString('utf8')); }
let gTok = null, gTokExp = 0;
async function googleToken() {
  if (gTok && Date.now() < gTokExp - 60000) return gTok;
  const acct = sa();
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({ iss: acct.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(acct.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + unsigned + '.' + sig
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('google-auth: ' + JSON.stringify(j).slice(0, 200));
  gTok = j.access_token; gTokExp = Date.now() + (j.expires_in || 3600) * 1000;
  return gTok;
}
function fsBase() { return 'https://firestore.googleapis.com/v1/projects/' + sa().project_id + '/databases/(default)'; }
function fsDoc(path) { return 'projects/' + sa().project_id + '/databases/(default)/documents/' + path; }
async function fsCommit(writes) {
  const tok = await googleToken();
  const r = await fetch(fsBase() + '/documents:commit', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ writes }) });
  let body = {}; try { body = await r.json(); } catch (e) { }
  return { status: r.status, body };
}
async function fsGet(path) {
  const tok = await googleToken();
  const r = await fetch(fsBase() + '/documents/' + path, { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status === 404) return null;
  if (r.status !== 200) throw new Error('firestore-get ' + r.status);
  return await r.json();
}
const fInt = (n) => ({ integerValue: String(n) });
const fStr = (s) => ({ stringValue: String(s) });
const numOf = (v) => v ? (parseInt(v.integerValue !== undefined ? v.integerValue : v.doubleValue, 10) || 0) : 0;
const strOf = (doc, k) => (doc && doc.fields && doc.fields[k] && doc.fields[k].stringValue) || '';
const errOf = (res) => JSON.stringify(res.body || {});
const txKey = (t) => crypto.createHash('sha256').update(String(t)).digest('hex').slice(0, 40);

// 운영실에서 바꾸는 숫자(config/coins) — 없거나 이상하면 기본값
async function adConfig() {
  const c = { coins: AD_COINS_DEFAULT, cap: AD_CAP_DEFAULT };
  try {
    const f = ((await fsGet('config/coins')) || {}).fields || {};
    if (f.adCoins) { const v = numOf(f.adCoins); if (v >= 1 && v <= 50) c.coins = v; }
    if (f.adDailyCap) { const v = numOf(f.adDailyCap); if (v >= 0 && v <= 100) c.cap = v; }
  } catch (e) { }
  return c;
}

// ---------- 구글 공개 열쇠(서명 확인용) ----------
let keyCache = null, keyCacheAt = 0;
async function verifierKeys(force) {
  if (!force && keyCache && Date.now() - keyCacheAt < 12 * 3600 * 1000) return keyCache;
  const r = await fetch(KEYS_URL);
  if (r.status !== 200) throw new Error('admob-keys ' + r.status);
  const j = await r.json();
  const m = {};
  (j.keys || []).forEach((k) => { if (k && k.keyId !== undefined && k.pem) m[String(k.keyId)] = k.pem; });
  keyCache = m; keyCacheAt = Date.now();
  return m;
}

// 서명할 내용 = 받은 주소의 질의 문자열에서 '&signature=' 앞까지(받은 그대로, 순서·인코딩 그대로).
// signature, key_id 는 항상 맨 뒤 두 칸이다(AdMob 문서).
function splitSigned(rawQuery) {
  const q = String(rawQuery || '').replace(/^\?/, '');
  const i = q.indexOf('&signature=');
  if (i < 0) return null;
  const message = q.slice(0, i);
  const tail = new URLSearchParams(q.slice(i + 1));
  const signature = tail.get('signature') || '';
  const keyId = tail.get('key_id') || '';
  if (!signature || !keyId) return null;
  return { message, signature, keyId, params: new URLSearchParams(message) };
}
async function verifySsv(rawQuery) {
  const p = splitSigned(rawQuery);
  if (!p) return { ok: false, why: 'no-signature' };
  let keys = await verifierKeys(false);
  if (!keys[p.keyId]) keys = await verifierKeys(true);   // 구글이 열쇠를 바꿨을 수 있다
  const pem = keys[p.keyId];
  if (!pem) return { ok: false, why: 'unknown-key' };
  let sig;
  try { sig = Buffer.from(p.signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); } catch (e) { return { ok: false, why: 'bad-signature' }; }
  let good = false;
  try { good = crypto.createVerify('SHA256').update(p.message, 'utf8').verify(pem, sig); } catch (e) { good = false; }
  return good ? { ok: true, params: p.params } : { ok: false, why: 'bad-signature' };
}

// ---------- 지급: 거래 하나 = 한 번, 표 하나 = 한 번, 하루 상한 ----------
async function grant(q) {
  const tx = q.get('transaction_id') || '';
  const uid = q.get('user_id') || '';
  const nonce = q.get('custom_data') || '';
  const unit = q.get('ad_unit') || '';
  const ts = parseInt(q.get('timestamp') || '0', 10) || 0;
  if (!tx) return 'no-transaction';
  if (!UID_RE.test(uid) || !NONCE_RE.test(nonce)) return 'no-user';         // AdMob 콘솔의 '확인' 시험 요청도 여기로 온다(200 으로 답한다)
  if (ts && Math.abs(Date.now() - ts) > MAX_AGE_MS) return 'too-old';
  const units = String(process.env.ADMOB_AD_UNITS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (units.length && units.indexOf(unit) < 0) return 'other-unit';
  const cfg = await adConfig();
  const key = txKey(tx);
  const now = new Date().toISOString();
  const day = dayKey(ts || Date.now());
  const record = (state) => fsCommit([{ update: { name: fsDoc('adRewards/' + key), fields: { uid: fStr(uid), nonce: fStr(nonce), unit: fStr(unit), state: fStr(state), coins: fInt(0), day: fStr(day), at: fStr(now) } }, currentDocument: { exists: false } }]);

  for (let attempt = 0; attempt < 5; attempt++) {
    if (await fsGet('adRewards/' + key)) return 'duplicate';
    const claim = await fsGet('players/' + uid + '/adClaims/' + nonce);
    if (!claim) { await record('no-claim'); return 'no-claim'; }
    if (strOf(claim, 'state') !== 'pending') { await record('claim-used'); return 'claim-used'; }
    const claimAt = Date.parse(strOf(claim, 'at')) || 0;
    if ((ts || Date.now()) - claimAt > CLAIM_TTL_MS) { await record('claim-expired'); return 'claim-expired'; }   // 표를 받고 2시간 안에 본 광고만
    const daily = await fsGet('players/' + uid + '/adDaily/' + day);
    const count = daily ? numOf(daily.fields && daily.fields.count) : 0;
    if (cfg.cap <= 0 || count >= cfg.cap) {
      await fsCommit([
        { update: { name: fsDoc('adRewards/' + key), fields: { uid: fStr(uid), nonce: fStr(nonce), unit: fStr(unit), state: fStr('capped'), coins: fInt(0), day: fStr(day), at: fStr(now) } }, currentDocument: { exists: false } },
        { update: { name: fsDoc('players/' + uid + '/adClaims/' + nonce), fields: { state: fStr('capped'), tx: fStr(key), doneAt: fStr(now) } }, updateMask: { fieldPaths: ['state', 'tx', 'doneAt'] }, currentDocument: { updateTime: claim.updateTime } }
      ]);
      return 'capped';
    }
    const res = await fsCommit([
      { update: { name: fsDoc('adRewards/' + key), fields: { uid: fStr(uid), nonce: fStr(nonce), unit: fStr(unit), state: fStr('granted'), coins: fInt(cfg.coins), day: fStr(day), at: fStr(now) } }, currentDocument: { exists: false } },
      { update: { name: fsDoc('players/' + uid + '/adDaily/' + day), fields: { count: fInt(count + 1), day: fStr(day), updatedAt: fStr(now) } },
        currentDocument: daily ? { updateTime: daily.updateTime } : { exists: false } },
      { update: { name: fsDoc('players/' + uid + '/adClaims/' + nonce), fields: { state: fStr('granted'), tx: fStr(key), coins: fInt(cfg.coins), doneAt: fStr(now) } },
        updateMask: { fieldPaths: ['state', 'tx', 'coins', 'doneAt'] }, currentDocument: { updateTime: claim.updateTime } },
      { transform: { document: fsDoc('players/' + uid), fieldTransforms: [{ fieldPath: 'coins', increment: fInt(cfg.coins) }] }, currentDocument: { exists: true } }
    ]);
    if (res.status === 200) return 'granted';
    const m = errOf(res);
    if (m.indexOf('NOT_FOUND') >= 0 || res.status === 404) { await record('no-player'); return 'no-player'; }
    // ALREADY_EXISTS(같은 거래가 동시에) · FAILED_PRECONDITION(다른 광고가 동시에 횟수를 올림) → 처음부터 다시 읽는다
    if (m.indexOf('ALREADY_EXISTS') >= 0 || m.indexOf('FAILED_PRECONDITION') >= 0 || res.status === 409 || res.status === 400) continue;
    throw new Error('firestore-commit: ' + m.slice(0, 300));
  }
  throw new Error('too-much-contention');
}

// ---------- 앱 화면용: 표 받기·확인 ----------
async function todayCount(uid) {
  const d = await fsGet('players/' + uid + '/adDaily/' + dayKey());
  return d ? numOf(d.fields && d.fields.count) : 0;
}
async function startClaim(uid) {
  const cfg = await adConfig();
  const used = await todayCount(uid);
  const left = Math.max(0, cfg.cap - used);
  if (left <= 0) return { ok: true, left: 0, cap: cfg.cap, coins: cfg.coins, nonce: '' };
  const pf = ((await fsGet('players/' + uid)) || {}).fields || {}, sb = pf.subscription && pf.subscription.mapValue && pf.subscription.mapValue.fields;
  if (sb && sb.active && sb.active.booleanValue === true) return { ok: true, left: 0, cap: cfg.cap, coins: cfg.coins, nonce: '' };   // 구독자에게는 광고가 없다
  const nonce = crypto.randomBytes(18).toString('base64url');   // 24자
  const res = await fsCommit([{ update: { name: fsDoc('players/' + uid + '/adClaims/' + nonce), fields: { state: fStr('pending'), at: fStr(new Date().toISOString()) } }, currentDocument: { exists: false } }]);
  if (res.status !== 200) throw new Error('firestore-claim: ' + errOf(res).slice(0, 200));
  return { ok: true, nonce, left, cap: cfg.cap, coins: cfg.coins };
}
async function claimStatus(uid, nonce) {
  const cfg = await adConfig();
  const used = await todayCount(uid);
  const out = { ok: true, left: Math.max(0, cfg.cap - used), cap: cfg.cap, coins: cfg.coins, state: 'none' };
  if (nonce && NONCE_RE.test(nonce)) {
    const c = await fsGet('players/' + uid + '/adClaims/' + nonce);
    if (c) { out.state = strOf(c, 'state') || 'pending'; if (out.state === 'granted') out.granted = numOf(c.fields && c.fields.coins); }
  }
  return out;
}

const json = (code, obj) => ({ statusCode: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(obj) });

function rawQueryOf(event) {
  if (typeof event.rawQuery === 'string') return event.rawQuery;
  if (event.rawUrl) { const i = String(event.rawUrl).indexOf('?'); return i >= 0 ? String(event.rawUrl).slice(i + 1) : ''; }
  return '';
}

exports.handler = async (event) => {
  // AdMob 서버 확인(SSV) — GET
  if (event.httpMethod === 'GET') {
    const raw = rawQueryOf(event);
    if (!raw) return json(200, { ok: true, note: 'admob ssv endpoint' });
    try {
      const v = await verifySsv(raw);
      if (!v.ok) { console.warn('ad-ssv reject', v.why); return json(403, { error: v.why }); }
      const out = await grant(v.params);
      console.log('ad-ssv', out);
      return json(200, { ok: true, result: out });   // 중복·상한·모르는 사용자도 200 — AdMob 이 계속 다시 보내지 않게
    } catch (e) {
      console.error('ad-ssv', e && e.message);
      return json(500, { error: 'server error' });    // 저장소 장애 등 — AdMob 이 나중에 다시 보낸다
    }
  }
  if (event.httpMethod !== 'POST') return json(405, { error: 'GET or POST only' });
  try {
    const uid = await verifyUser(((event.headers && (event.headers.authorization || event.headers.Authorization)) || '').replace(/^Bearer /, ''));
    if (!uid) return json(401, { error: 'login required' });
    let req = {};
    try { req = JSON.parse(event.body || '{}'); } catch (e) { }
    if (req.action === 'start') return json(200, await startClaim(uid));
    if (req.action === 'status') return json(200, await claimStatus(uid, String(req.nonce || '')));
    return json(400, { error: 'unknown action' });
  } catch (e) {
    console.error('ad', e && e.message);
    return json(500, { error: 'server error' });
  }
};

exports._test = { splitSigned, verifySsv, dayKey, txKey, resetKeys: () => { keyCache = null; keyCacheAt = 0; } };
