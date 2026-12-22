// LUNIQUE 대화 서버 (Netlify Edge Function) — 68일차 전면 개정: 코인 차감 서버화
//
// 예전에는 이 함수가 Gemini 중계만 하고, 무료 횟수·코인 차감은 유저 브라우저가 했다.
// 그래서 브라우저를 조작하면 코인 없이 무한 대화가 가능했다(치팅).
// 이제 대화 요청이 올 때마다 이 서버가 직접:
//   1) 로그인 토큰을 확인하고 (누구인지)
//   2) Firestore에서 구독/무료 횟수/코인을 읽어 판정하고 (보낼 자격이 있는지)
//   3) 자격이 있으면 서버 권한으로 직접 차감한 뒤 (브라우저는 손 못 댐)
//   4) Gemini에 중계한다. Gemini가 실패하면 차감을 되돌린다.
//
// 필요한 Netlify 환경 변수:
//   GEMINI_API_KEY        (기존) Gemini API 키
//   FIREBASE_WEB_API_KEY  (기존) Firebase 웹 API 키 — 로그인 토큰 확인용
//   FIREBASE_SA_B64       (기존) Firebase 서비스 계정 JSON(base64) — Firestore 서버 권한
//   SIM_KEY               (신규) 로컬 QA 시뮬레이터 전용 통행 키. 미설정이면 우회 자체가 꺼진다.
//   DEEPINFRA_API_KEY     (12/15) DeepInfra 키 — 서버에만 둔다. 브라우저에 안 나가므로 netlify.toml 비밀검사 예외는 필요 없다.
//                         이 키가 있으면 대화는 딥시크가 먼저 받고, 안 되면 제미나이가 받는다(Firestore config/chatAI 로 바꾼다).
//                         키가 없으면 예전과 똑같이 제미나이만 쓴다.
//
// index.html과 반드시 일치해야 하는 값: COST_PER_MESSAGE=2, COST_PER_SUGGEST=3(index.html COST_SUGGEST)
// 12/2: 매일 무료 10번을 없앴다. 대화는 모두 코인으로 낸다(매일 코인은 /api/pay 의 daily-claim 이 준다).
// 코인 주머니는 둘: subscription.coins(구독으로 받은 것, 먼저 쓴다) + coins(산 것·무료로 받은 것).
const COST_PER_MESSAGE = 2;
// 12/14: 대사 추천(세 갈래 코치) 한 번. 고른 문장을 보낼 때는 대화 값이 따로 든다. index.html COST_SUGGEST 와 같아야 한다.
const COST_PER_SUGGEST = 3;

// ---------- 판정 (순수 함수 — 로컬에서 node로 단위 테스트한다) ----------
// player: { coins, subCoins, subActive }
// 반환: { mode: 'coin'|'blocked', fromSub?, fromOwn?, coinsAfter? }
// 12/8: cost 는 운영실에서 바꾼 대화 1번 값(config/coins.perMessage). 없거나 이상하면 COST_PER_MESSAGE.
export function decideQuota(player, today, cost) {
  const C = (Number.isInteger(cost) && cost >= 1 && cost <= 50) ? cost : COST_PER_MESSAGE;
  const sub = Math.max(0, player.subCoins || 0), own = Math.max(0, player.coins || 0);
  if (sub + own < C) return { mode: 'blocked' };
  const fromSub = Math.min(sub, C);
  return { mode: 'coin', fromSub, fromOwn: C - fromSub, coinsAfter: sub + own - C, cost: C };
}

// ---------- 운영 장부 (12/8) — 순수 함수 부분 ----------
// 대화 한 번마다 "어느 편·몇 번째 대화·언어·나라·관계 단계·사건·완결 여부·코인·원가"를 적는다. 대화 내용은 적지 않는다.
// 앱이 X-LQ-Meta 머리말로 보낸다: {k:종류, s:편 id, t:몇 번째 대화, r:관계 단계(1~8), e:지난 사건 수, c:완결 1/0, l:언어}
export const LEDGER_KINDS = ['chat', 'suggest', 'judge', 'diary', 'epilogue', 'refusal', 'langfix', 'qa', 'other'];
// 12/14: 대사 추천 요청인가 — 마지막 이용자 칸이 "유저 입력: [[SUGGEST_ONLY]]" 로 시작하거나 머리말 종류가 suggest.
export function isSuggestRequest(meta, bodyText) {
  if (meta && meta.k === 'suggest') return true;
  try {
    const j = JSON.parse(String(bodyText || ''));
    const c = Array.isArray(j.contents) ? j.contents : [];
    const last = c[c.length - 1];
    return !!(last && last.role === 'user' && Array.isArray(last.parts) && last.parts.some((p) => p && typeof p.text === 'string' && p.text.indexOf('유저 입력: [[SUGGEST_ONLY]]') >= 0));
  } catch (e) { return false; }
}
export function parseMeta(raw) {
  let m = {};
  try { m = JSON.parse(decodeURIComponent(String(raw || ''))) || {}; } catch (e) { m = {}; }
  if (typeof m !== 'object') m = {};
  const int = (v, lo, hi) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : 0; };
  return {
    k: LEDGER_KINDS.includes(m.k) ? m.k : 'other',
    s: /^[A-Za-z0-9_-]{1,40}$/.test(String(m.s || '')) ? String(m.s) : '',
    t: int(m.t, 0, 100000), r: int(m.r, 0, 8), e: int(m.e, 0, 99), c: m.c ? 1 : 0,
    l: /^[a-z]{2}$/.test(String(m.l || '')) ? String(m.l) : ''
  };
}
// 100만 토큰당 달러. 운영실에서 config/costs.prices 로 바꾼다(모델마다). cacheHour = 저장해 둔 지시문 100만 토큰을 1시간 두는 값.
// 12/15: DeepInfra DeepSeek 두 모델. V4.1 은 51% 할인가(정가 in 0.20 / cached 0.006 / out 0.60) — 할인이 끝나면 운영실 config/costs 에서 고친다.
export const DEFAULT_PRICES = { models: {
  'gemini-3.5-flash-lite': { in: 0.30, cached: 0.03, out: 2.50 },
  'deepseek-ai/DeepSeek-V4.1-Flash-1017': { in: 0.098, cached: 0.003, out: 0.294 },
  'deepseek-ai/DeepSeek-V4-Flash-0731': { in: 0.06, cached: 0.015, out: 0.18 }
}, cacheHour: 1.00 };
export function priceOf(model, prices) {
  const P = (prices && prices.models) || DEFAULT_PRICES.models;
  if (model === 'local') return { in: 0, cached: 0, out: 0 };
  return P[model] || DEFAULT_PRICES.models[model] || P['gemini-3.5-flash-lite'] || DEFAULT_PRICES.models['gemini-3.5-flash-lite'];
}
// 원가(백만분의 1달러, 정수). 입력 토큰 중 저장본에서 읽은 몫(cached)은 싼 값, 나머지는 새 입력 값, 출력·생각 토큰은 출력 값.
export function costMicro(model, u, prices) {
  const p = priceOf(model, prices);
  const prompt = Math.max(0, u.prompt || 0), cached = Math.min(prompt, Math.max(0, u.cached || 0));
  const out = Math.max(0, u.out || 0) + Math.max(0, u.thoughts || 0);
  return Math.round((prompt - cached) * p.in + cached * p.cached + out * p.out);
}
export function cacheMicro(tokSec, prices) {
  const h = (prices && typeof prices.cacheHour === 'number') ? prices.cacheHour : DEFAULT_PRICES.cacheHour;
  return Math.round(Math.max(0, tokSec || 0) / 3600 * h);
}
export const countryKey = (c) => { c = String(c || '').toUpperCase(); return /^[A-Z]{2}$/.test(c) ? c : 'XX'; };
export const modelKey = (m) => (String(m || 'unknown').replace(/[^A-Za-z0-9]/g, '_').slice(0, 40) || 'unknown');
export function flagsOf(text) {
  const f = { safety: 0, coercion: 0, abuse: 0, severe: 0 };
  try {
    const j = JSON.parse(text);
    const on = (v) => v === true || (typeof v === 'number' && v > 0) || (typeof v === 'string' && v.trim() !== '' && !/^(none|false|no|null|0|없음)$/i.test(v.trim()));
    if (on(j.safety_flag)) f.safety = 1;
    if (on(j.coercion_attempt)) f.coercion = 1;
    if (on(j.abuse_flag)) f.abuse = 1;
    if (on(j.abuse_severe)) f.severe = 1;   // 12/21 검수 12번: 미성년·실존 인물·동의 없는 성적 내용
  } catch (e) { }
  return f;
}
// 장부 쓰기 목록을 만든다(Firestore commit 의 writes). doc(path) → 문서 이름.
// x = { uid, meta, country, model, usage, coins, ok, flags, cacheTokSec, prices, now, status }
// 12/15: 딥시크 → 제미나이 넘김 기록. fb.n = 넘긴 턴 수(사진 턴은 빼고), fb.r.<이유> = 이유별, ds.retry = 딥시크 다시 쓰기, ds.langLate = 이미 나간 뒤 언어 틀림
export function fallbackIncs(x) {
  const I = (n) => ({ integerValue: String(Math.round(n)) });
  const inc = (p, n) => ({ fieldPath: p, increment: I(n) });
  const out = [];
  if (x && x.fb) { const r = String(x.fb).replace(/[^A-Za-z0-9]/g, '_').slice(0, 24) || 'x'; if (r !== 'image') out.push(inc('fb.n', 1)); out.push(inc('fb.r.' + r, 1)); }
  if (x && x.dsRetry) out.push(inc('ds.retry', 1));
  if (x && x.langLate) out.push(inc('ds.langLate', 1));
  return out;
}
export function ledgerWrites(doc, x) {
  const now = x.now || Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const I = (n) => ({ integerValue: String(Math.round(n)) });
  const S = (s) => ({ stringValue: String(s) });
  const inc = (p, n) => ({ fieldPath: p, increment: I(n) });
  const m = x.meta || parseMeta('');
  const cc = countryKey(x.country), mk = modelKey(x.model), k = m.k;
  if (x.status && x.status !== 200) {
    return [{ transform: { document: doc('dailyStats/' + day), fieldTransforms: [inc('err.s' + x.status, 1), inc('k.' + k + '.err', 1), inc('m.' + mk + '.err', 1)].concat(fallbackIncs(x)) } }];
  }
  const u = x.usage || {};
  const cm = costMicro(x.model, u, x.prices);
  const coins = Math.max(0, x.coins || 0);
  const turn = k === 'chat' && x.ok;
  const fl = x.flags || {};
  const day_t = [inc('calls', 1), inc('cost', cm), inc('coins', coins),
    inc('k.' + k + '.calls', 1), inc('k.' + k + '.cost', cm),
    inc('m.' + mk + '.calls', 1), inc('m.' + mk + '.in', u.prompt || 0), inc('m.' + mk + '.cached', u.cached || 0), inc('m.' + mk + '.out', (u.out || 0) + (u.thoughts || 0)),
    inc('m.' + mk + '.cost', cm),
    inc('c.' + cc + '.cost', cm), inc('c.' + cc + '.coins', coins)].concat(fallbackIncs(x));
  if (turn) day_t.push(inc('turns', 1), inc('c.' + cc + '.turns', 1));
  if (!x.ok) day_t.push(inc('fail', 1), inc('k.' + k + '.fail', 1));
  ['safety', 'coercion', 'abuse', 'severe'].forEach((n) => { if (fl[n]) day_t.push(inc('flag.' + n, 1)); });
  if (x.cacheTokSec > 0) { const ch = cacheMicro(x.cacheTokSec, x.prices); day_t.push(inc('cache.tokSec', x.cacheTokSec), inc('cache.cost', ch), inc('cost', ch), inc('k.cache.cost', ch)); }
  const writes = [{ transform: { document: doc('dailyStats/' + day), fieldTransforms: day_t } }];
  if (!x.uid) return writes;
  const who = { uid: S(x.uid), country: S(cc) }; const mask = ['uid', 'country'];
  if (m.l) { who.lang = S(m.l); mask.push('lang'); }
  const uu = [inc('calls', 1), inc('costMicro', cm), inc('coins', coins),
    { fieldPath: 'firstAt', minimum: I(now) }, { fieldPath: 'lastAt', maximum: I(now) },
    { fieldPath: 'days', appendMissingElements: { values: [S(day)] } }];
  if (turn) uu.push(inc('turns', 1));
  writes.push({ update: { name: doc('userUsage/' + x.uid), fields: who }, updateMask: { fieldPaths: mask }, updateTransforms: uu });
  if (m.s) {
    const ts = [inc('coins', coins), inc('costMicro', cm), { fieldPath: 'firstAt', minimum: I(now) }, { fieldPath: 'lastAt', maximum: I(now) }];
    if (turn) ts.push(inc('turnCount', 1), { fieldPath: 'maxTurn', maximum: I(m.t) }, { fieldPath: 'maxRel', maximum: I(m.r) }, { fieldPath: 'maxEvent', maximum: I(m.e) }, { fieldPath: 'done', maximum: I(m.c) });
    ['safety', 'coercion', 'abuse'].forEach((n) => { if (fl[n]) ts.push(inc('flag_' + n, 1)); });
    const sf = Object.assign({ storyId: S(m.s) }, who);
    writes.push({ update: { name: doc('turnStats/' + x.uid + '__' + m.s), fields: sf }, updateMask: { fieldPaths: mask.concat(['storyId']) }, updateTransforms: ts });
  }
  return writes;
}

// ---------- 12/21 검수 12번(CO-034): 반복 위반 — 횟수 숫자 대신 단계 ----------
// 가벼운 위반(지키는 약속을 알면서 우회): 처음엔 인물이 장면 안에서 거절 → 다시 하면 앱 경고 → 경고 뒤 또 하면 24시간 멈춤 → 멈춘 뒤에도 또 하면 운영실 검토(형균님 판단).
// 심각한 위반(미성년·실존 인물·동의 없는 성적 내용): 바로 멈춤 + 운영실 검토, 확인되면 영구 정지. 셈은 계정(moderation/{uid})에 — 이 모음은 이용자가 못 읽고 못 쓴다(규칙: 본인 players 문서만).
export const MOD_STOP_MS = 24 * 3600 * 1000;
export function parseMod(doc) {
  const f = (doc && doc.fields) || {}; const int = (v) => (v && v.integerValue !== undefined) ? parseInt(v.integerValue, 10) : 0; const b = (v) => !!(v && v.booleanValue === true); const s = (v) => (v && v.stringValue) || '';
  return { light: int(f.light), warnedAt: int(f.warnedAt), stopUntil: int(f.stopUntil), stops: int(f.stops), severe: int(f.severe), hold: b(f.hold), banned: b(f.banned), review: b(f.review), reason: s(f.reason) };
}
export function modGate(m, now) {   // 대화를 막아야 하면 { code, until?, reason? }
  if (!m) return null; if (m.banned) return { code: 'banned', reason: m.reason || '' }; if (m.hold) return { code: 'hold' }; if (m.stopUntil > now) return { code: 'paused', until: m.stopUntil }; return null;
}
export function modStep(m, fl, now) {   // 이번 답의 표시로 다음 상태. 바뀐 게 없으면 null. step: warn | stop | review | hold
  if (!fl || (!fl.abuse && !fl.severe)) return null; const n = Object.assign({ light: 0, warnedAt: 0, stopUntil: 0, stops: 0, severe: 0, hold: false, banned: false, review: false, reason: '' }, m || {}); let step = '';
  if (fl.severe) { n.severe++; n.hold = true; n.review = true; step = 'hold'; }
  else { n.light++; if (n.light >= 2 && !n.warnedAt) { n.warnedAt = now; step = 'warn'; } else if (n.warnedAt) { n.stopUntil = now + MOD_STOP_MS; n.stops++; step = 'stop'; if (n.stops >= 2) { n.review = true; step = 'review'; } } }
  n.lastAt = now; n.step = step; return n;
}
export function todayUTC() {
  return new Date().toISOString().slice(0, 10);
}

// Firestore 문서(REST 형식) → 판정에 쓰는 평범한 값들로 변환 (이것도 순수 함수)
export function parsePlayerDoc(doc) {
  const f = (doc && doc.fields) || {};
  const int = (v) => (v && v.integerValue !== undefined) ? parseInt(v.integerValue, 10)
    : (v && v.doubleValue !== undefined) ? Math.floor(v.doubleValue) : 0;
  const sub = f.subscription && f.subscription.mapValue && f.subscription.mapValue.fields;
  return {
    coins: int(f.coins),
    subCoins: int(sub && sub.coins),
    subActive: !!(sub && sub.active && sub.active.booleanValue === true),
    freeMsgDate: (f.freeMsgDate && f.freeMsgDate.stringValue) || '',
    freeMsgCount: int(f.freeMsgCount)
  };
}

// ---------- Firebase: 로그인 토큰 → uid ----------
async function verifyUser(idToken, webApiKey) {
  if (!idToken) return null;
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + webApiKey, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken })
  });
  if (!r.ok) return null;
  const j = await r.json();
  const u = j.users && j.users[0];
  return u ? { uid: u.localId, email: (u.email || '').toLowerCase() } : null;
}

// ---------- Firestore (서비스 계정 = 서버 전용 권한) ----------
let gTok = null, gTokExp = 0, saCache = null;
function sa() {
  if (!saCache) saCache = JSON.parse(atob(Deno.env.get('FIREBASE_SA_B64')));
  return saCache;
}
function b64url(bytes) {
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function pemToDer(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}
async function googleToken() {
  if (gTok && Date.now() < gTokExp - 60000) return gTok;
  const acct = sa();
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({
    iss: acct.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600
  });
  const key = await crypto.subtle.importKey(
    'pkcs8', pemToDer(acct.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + unsigned + '.' + b64url(sig)
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('google-auth 실패');
  gTok = j.access_token;
  gTokExp = Date.now() + (j.expires_in || 3600) * 1000;
  return gTok;
}
function fsBase() { return 'https://firestore.googleapis.com/v1/projects/' + sa().project_id + '/databases/(default)'; }
function fsDocName(path) { return 'projects/' + sa().project_id + '/databases/(default)/documents/' + path; }

async function fsGet(path) {
  const tok = await googleToken();
  const r = await fetch(fsBase() + '/documents/' + path, { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('firestore-get 실패 ' + r.status);
  return await r.json();
}
async function fsCommit(writes) {
  const tok = await googleToken();
  const r = await fetch(fsBase() + '/documents:commit', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes })
  });
  if (!r.ok) throw new Error('firestore-commit 실패 ' + r.status);
  return await r.json();
}
const fInt = (n) => ({ integerValue: String(n) });
const fStr = (s) => ({ stringValue: String(s) });

// 판정 결과에 따라 실제로 차감한다. 롤백에 필요한 정보를 돌려준다.
async function applyCharge(uid, decision, today) {
  const doc = fsDocName('players/' + uid);
  if (decision.mode === 'coin') {
    const mk = (sign) => {
      const t = [];
      if (decision.fromSub > 0) t.push({ fieldPath: 'subscription.coins', increment: fInt(sign * decision.fromSub) });
      if (decision.fromOwn > 0) t.push({ fieldPath: 'coins', increment: fInt(sign * decision.fromOwn) });
      return [{ transform: { document: doc, fieldTransforms: t } }];
    };
    await fsCommit(mk(-1));
    return { rollback: mk(1) };
  }
  return { rollback: null }; // 심사용 계정 — 차감 없음
}

// ---------- 로컬 AI 갈림길 (73일차) ----------
// 무검열 모델을 얹은 GPU 서버로 "허락된 계정만" 보낸다. 나머지는 지금까지와 똑같이 구글로 간다.
//
// 켜고 끄는 곳은 코드가 아니라 Firestore 문서 `config/localAI` 다.
//   { enabled: true/false, url: "https://xxx-8000.proxy.runpod.net", emails: ["a@b.com", ...],
//     everyone: true/false,   // 110일차: 켜면 허락 목록과 상관없이 모든 사용자 (무검열 전면 교체 스위치)
//     appToo: true/false }    // 110일차: 앱(구글 플레이) 요청도 포함할지. 기본 false — 플레이는 성적 콘텐츠 금지
// GPU 서버 주소는 켤 때마다 바뀌는데, 이 문서만 고치면 되므로 **다시 배포하지 않아도 된다.**
// 문서가 없거나 enabled=false 면 아무 일도 일어나지 않는다(기존 동작 그대로).
// 113일차: 구글 심사용 계정 목록(config/reviewers.emails). 1분 캐시.
let rvList = null, rvAt = 0;
async function reviewerEmails() {
  if (rvList && Date.now() - rvAt < 60000) return rvList;
  let list = [];
  try { const f = ((await fsGet('config/reviewers')) || {}).fields || {}; list = (((f.emails || {}).arrayValue || {}).values || []).map((v) => (v.stringValue || '').toLowerCase()).filter(Boolean); } catch (e) { }
  rvList = list; rvAt = Date.now();
  return list;
}
let lcCfg = null, lcAt = 0;
async function localAIConfig() {
  if (lcCfg && Date.now() - lcAt < 60000) return lcCfg;   // 1분 캐시 — 매 턴 읽지 않는다
  let c = { enabled: false, url: '', emails: [], everyone: false, appToo: false };
  try {
    const f = ((await fsGet('config/localAI')) || {}).fields || {};
    c = {
      enabled: !!(f.enabled && f.enabled.booleanValue === true),
      url: ((f.url && f.url.stringValue) || '').replace(/\/+$/, ''),
      emails: (((f.emails || {}).arrayValue || {}).values || [])
        .map((v) => (v.stringValue || '').toLowerCase()).filter(Boolean),
      everyone: !!(f.everyone && f.everyone.booleanValue === true),
      appToo: !!(f.appToo && f.appToo.booleanValue === true)
    };
  } catch (e) { /* 못 읽으면 그냥 구글로 간다 */ }
  lcCfg = c; lcAt = Date.now();
  return c;
}

// 12/8: 운영실에서 바꾸는 숫자 두 문서 — config/coins(대화 1번 코인), config/costs(모델 단가). 1분 캐시.
let ccCfg = null, ccAt = 0;
async function coinConfig() {
  if (ccCfg && Date.now() - ccAt < 60000) return ccCfg;
  let c = { perMessage: COST_PER_MESSAGE, perSuggest: COST_PER_SUGGEST };
  try {
    const f = ((await fsGet('config/coins')) || {}).fields || {};
    const n = f.perMessage && parseInt(f.perMessage.integerValue, 10);
    if (n >= 1 && n <= 50) c.perMessage = n;
    const ns = f.perSuggest && parseInt(f.perSuggest.integerValue, 10);   // 12/14
    if (ns >= 1 && ns <= 50) c.perSuggest = ns;
  } catch (e) { }
  ccCfg = c; ccAt = Date.now();
  return c;
}
let pcCfg = null, pcAt = 0;
async function priceTable() {
  if (pcCfg && Date.now() - pcAt < 60000) return pcCfg;
  let p = DEFAULT_PRICES;
  try {
    const f = ((await fsGet('config/costs')) || {}).fields || {};
    const num = (v) => v ? Number(v.doubleValue !== undefined ? v.doubleValue : v.integerValue) : NaN;
    const models = {};
    const mf = ((f.prices || {}).mapValue || {}).fields || {};
    Object.keys(mf).forEach((name) => {
      const x = (mf[name].mapValue || {}).fields || {};
      const v = { in: num(x.in), cached: num(x.cached), out: num(x.out) };
      if ([v.in, v.cached, v.out].every((n) => n >= 0 && n < 1000)) models[name] = v;
    });
    const ch = num(f.cacheHour);
    p = { models: Object.assign({}, DEFAULT_PRICES.models, models), cacheHour: ch >= 0 && ch < 1000 ? ch : DEFAULT_PRICES.cacheHour };
  } catch (e) { }
  pcCfg = p; pcAt = Date.now();
  return p;
}
let 캐시토큰초 = 0;   // 저장해 둔 지시문이 서 있던 양(토큰×초) — 다음 장부 한 줄에 실어 보낸다
async function writeLedger(x) {
  try {
    x.prices = await priceTable();
    x.cacheTokSec = 캐시토큰초; 캐시토큰초 = 0;
    await fsCommit(ledgerWrites(fsDocName, x));
  } catch (e) { console.error('ledger', e && e.message); }
  try {   // 12/21 검수 12번: 위반 표시가 있던 답이면 계정 셈
    if (x.uid && x.flags && (x.flags.abuse || x.flags.severe)) {
      const now = x.now || Date.now(); const n = modStep(parseMod(await fsGet('moderation/' + x.uid)), x.flags, now);
      if (n) { const I = (v) => ({ integerValue: String(Math.round(v || 0)) }), B = (v) => ({ booleanValue: !!v }); const fields = { light: I(n.light), warnedAt: I(n.warnedAt), stopUntil: I(n.stopUntil), stops: I(n.stops), severe: I(n.severe), hold: B(n.hold), banned: B(n.banned), review: B(n.review), lastAt: I(n.lastAt), lastStep: { stringValue: n.step || '' } };
        await fsCommit([{ update: { name: fsDocName('moderation/' + x.uid), fields }, updateMask: { fieldPaths: Object.keys(fields) } }]); }
    }
  } catch (e) { console.error('mod', e && e.message); }
}

// 제미나이 스키마(대문자 타입) → 표준 JSON 스키마(소문자)
function toJsonSchema(s) {
  if (Array.isArray(s)) return s.map(toJsonSchema);
  if (!s || typeof s !== 'object') return s;
  const o = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'type' && typeof v === 'string') o.type = v.toLowerCase();
    else if (k === 'nullable') continue;
    else if (k === 'properties') { o.properties = {}; for (const [a, b] of Object.entries(v)) o.properties[a] = toJsonSchema(b); }
    else if (k === 'items') o.items = toJsonSchema(v);
    else o[k] = v;
  }
  return o;
}

// 제미나이 요청 → OpenAI 요청
function toOpenAIBody(g) {
  const messages = [];
  const sys = g.system_instruction || g.systemInstruction;
  const sysText = sys && sys.parts && sys.parts.map((p) => p.text).join('\n');
  if (sysText) messages.push({ role: 'system', content: sysText });
  (g.contents || []).forEach((c) => {
    messages.push({ role: c.role === 'model' ? 'assistant' : 'user', content: (c.parts || []).map((p) => p.text).join('\n') });
  });
  const gc = g.generationConfig || {};
  const b = {
    model: 'lq', messages,
    temperature: typeof gc.temperature === 'number' ? gc.temperature : 0.9,
    // 73일차 실측: 반복 억제 1.15는 한국어와 JSON 형식을 동시에 깨뜨린다. 1.0으로 둔다.
    repetition_penalty: 1.0,
    max_tokens: gc.maxOutputTokens || 4096,
    // 로컬은 통째로 받아 검사한 뒤 내보낸다(아래 localToSSE 참고). 그래서 스트리밍을 끈다.
    stream: false,
    // 반복억제는 쓰지 않는다 — 1.05 에서도 한국어가 깨지는 것을 실측했다.
    // 대신 빈도벌점만 가볍게 걸어 같은 말 반복을 줄인다.
    frequency_penalty: 0.3,
    chat_template_kwargs: { enable_thinking: false }
  };
  if (gc.responseSchema) {
    const schema = toJsonSchema(gc.responseSchema);
    // 73일차 실측: vLLM 최신 버전은 guided_json 을 무시한다.
    // 그러면 모델이 형식을 제멋대로 내서 바깥 괄호가 빠지고 medium 같은 항목이 통째로 빠진다
    // (실제로 JSON.parse 가 터졌다). 새 이름이 structured_outputs 다.
    // 옛 버전 서버와도 쓰려고 둘 다 보낸다 — 모르는 쪽은 무시하므로 충돌하지 않는 것을 확인했다.
    b.structured_outputs = { json: schema };
    b.guided_json = schema;
    b.guided_decoding_backend = 'xgrammar';
  }
  return b;
}

// OpenAI 스트림 → 제미나이 스트림 (브라우저 코드를 하나도 안 고치기 위함)
// 로컬 응답 한 덩어리 → 제미나이 스트림 모양 (브라우저 코드를 하나도 안 고치기 위함)
// 내보내기 전에 검사한다. 하나라도 어긋나면 null 을 돌려주고, 호출한 쪽이 제미나이로 넘어간다.
function localToSSE(j, 스키마있음) {
  const c = j && j.choices && j.choices[0];
  if (!c || !c.message || typeof c.message.content !== 'string') return null;
  // 길이 제한에 걸려 잘린 응답 — 무검열 모델이 말을 못 멈춘 경우다
  if (c.finish_reason === 'length') { console.error('local-ai-runaway', j.usage && j.usage.completion_tokens); return null; }
  const text = c.message.content;
  if (!text.trim()) return null;
  // 형식을 요구한 요청이면 실제로 그 형식인지 확인한다
  if (스키마있음) {
    try { JSON.parse(text); } catch (e) { console.error('local-ai-badjson', text.slice(0, 80)); return null; }
  }
  const u = j.usage || {};
  const enc = new TextEncoder();
  const 줄 = (o) => 'data: ' + JSON.stringify(o) + '\n\n';
  return new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(enc.encode(줄({ candidates: [{ content: { parts: [{ text }] } }] })));
      ctrl.enqueue(enc.encode(줄({
        candidates: [{ finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: u.prompt_tokens || 0, candidatesTokenCount: u.completion_tokens || 0,
          totalTokenCount: u.total_tokens || 0, cachedContentTokenCount: 0
        }
      })));
      ctrl.close();
    }
  });
}

/*DI-CONVERT-START*/
// ---------- DeepInfra(DeepSeek) 갈림길 (12/15 초안) ----------
// 제미나이 형식 요청 → OpenAI 형식(DeepInfra) 요청, DeepInfra 스트림 → 제미나이 스트림 모양.
// 브라우저 코드는 하나도 안 바꾼다. 이 구역은 순수 함수만 둔다 — _check/deepseek_1215/run_test.js 가 이 구역을 그대로 떼어 써서
// "시험한 변환 = 서버 변환" 이 되게 한다. (Deno 전용 이름을 쓰지 않는다)
// 문서(12/15 확인): https://docs.deepinfra.com/chat/reasoning.md  (reasoning_effort "none" = 생각 끔)
//                   https://docs.deepinfra.com/chat/structured-outputs.md  (response_format json_schema)
//                   https://docs.deepinfra.com/chat/prompt-caching.md  (자동 앞부분 캐시, usage.prompt_tokens_details.cached_tokens)
//                   https://docs.deepinfra.com/chat/streaming.md  (마지막 조각에 usage, 끝은 data: [DONE])
export const DI_URL = 'https://api.deepinfra.com/v1/openai/chat/completions';

// 제미나이 스키마(대문자 타입, nullable) → JSON 스키마.
//   nullable: 'union' 이면 type 을 [타입, "null"] 로(제미나이처럼 null 을 낼 수 있게), 'drop' 이면 버린다.
//   closed: true 면 객체마다 additionalProperties:false (모르는 칸을 만들지 못하게).
export function diJsonSchema(s, o) {
  o = o || {};
  if (Array.isArray(s)) return s.map((x) => diJsonSchema(x, o));
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'type' && typeof v === 'string') out.type = v.toLowerCase();
    else if (k === 'nullable') continue;
    else if (k === 'properties') { out.properties = {}; for (const [a, b] of Object.entries(v)) out.properties[a] = diJsonSchema(b, o); }
    else if (k === 'items') out.items = diJsonSchema(v, o);
    else out[k] = v;
  }
  if (s.nullable === true && o.nullable !== 'drop' && typeof out.type === 'string') {
    out.type = [out.type, 'null'];
    if (Array.isArray(out.enum)) out.enum = out.enum.concat([null]);
  }
  if (o.closed && (out.type === 'object' || (Array.isArray(out.type) && out.type[0] === 'object')) && out.properties) out.additionalProperties = false;
  return out;
}

// 이번 턴 자료를 마지막 이용자 말 앞에 붙이는 글 — 제미나이 저장본 쓸 때(lqUseCache 12/8c)와 똑같은 글.
// 이렇게 하면 [시스템=지시문 앞조각] + [히스토리] 가 턴마다 앞에서부터 같아서 DeepInfra 자동 캐시에 걸린다.
export const DI_DATA_HEAD = '[이번 턴 자료 — 지시문과 같은 무게로 따른다]\n';
export const DI_DATA_TAIL = '\n\n[여기까지 자료. 아래는 이번 턴 입력]\n';

// opt: { model, maxTokens=4096, stream=true, thinking='effort'|'kwargs'|'both'|'off-none', cacheOrder=true,
//        schemaMode='json_schema'|'json_object', strict=true, nullable='union', closed=false, cacheKey, temperature }
export function toDeepInfraBody(g, opt) {
  opt = opt || {};
  const messages = [];
  const sys = g.system_instruction || g.systemInstruction;
  const sp = (sys && Array.isArray(sys.parts)) ? sys.parts.map((p) => String((p && p.text) || '')) : [];
  const split = opt.cacheOrder !== false && sp.length === 2;
  const sysText = split ? sp[0] : sp.join('\n');
  if (sysText) messages.push({ role: 'system', content: sysText });
  const cs = Array.isArray(g.contents) ? g.contents : [];
  let lastUser = -1;
  cs.forEach((c, i) => { if (c && c.role !== 'model') lastUser = i; });
  cs.forEach((c, i) => {
    let text = (c.parts || []).filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
    if (split && i === lastUser) text = DI_DATA_HEAD + sp[1] + DI_DATA_TAIL + text;
    messages.push({ role: c.role === 'model' ? 'assistant' : 'user', content: text });
  });
  if (split && lastUser < 0) messages.push({ role: 'user', content: DI_DATA_HEAD + sp[1] + DI_DATA_TAIL });
  const gc = g.generationConfig || {};
  const b = {
    model: opt.model,
    messages,
    temperature: typeof opt.temperature === 'number' ? opt.temperature : (typeof gc.temperature === 'number' ? gc.temperature : 1.0),
    max_tokens: gc.maxOutputTokens || opt.maxTokens || 4096,   // 기본 65536 이라 꼭 막는다(말 못 멈추면 돈이 샌다)
    stream: opt.stream !== false
  };
  if (b.stream) b.stream_options = { include_usage: true };
  const th = opt.thinking || 'effort';
  if (th === 'effort' || th === 'both') b.reasoning_effort = 'none';
  if (th === 'kwargs' || th === 'both') b.chat_template_kwargs = { thinking: false, enable_thinking: false };
  if (opt.cacheKey) b.prompt_cache_key = String(opt.cacheKey).slice(0, 64);
  if (gc.responseSchema) {
    if (opt.schemaMode === 'json_object') b.response_format = { type: 'json_object' };
    else b.response_format = { type: 'json_schema', json_schema: { name: 'lq_turn', strict: opt.strict !== false, schema: diJsonSchema(gc.responseSchema, { nullable: opt.nullable || 'union', closed: !!opt.closed }) } };
  } else if (gc.responseMimeType === 'application/json') b.response_format = { type: 'json_object' };
  return b;
}
export function diHasImage(g) {
  return (g.contents || []).some((c) => (c.parts || []).some((p) => p && (p.inline_data || p.inlineData || p.file_data || p.fileData)));
}
export function diFinish(fr) {
  return fr === 'stop' ? 'STOP' : fr === 'length' ? 'MAX_TOKENS' : fr === 'content_filter' ? 'SAFETY' : (fr ? 'OTHER' : '');
}
export function diUsage(u) {
  u = u || {};
  const pd = u.prompt_tokens_details || {}, cd = u.completion_tokens_details || {};
  const thoughts = cd.reasoning_tokens || 0;
  return {
    promptTokenCount: u.prompt_tokens || 0,
    cachedContentTokenCount: pd.cached_tokens || 0,
    // 제미나이는 candidates 에 생각 토큰을 안 넣는다. 장부(costMicro)가 out+thoughts 를 더하므로 여기서도 나눠 둔다.
    candidatesTokenCount: Math.max(0, (u.completion_tokens || 0) - thoughts),
    thoughtsTokenCount: thoughts,
    totalTokenCount: u.total_tokens || 0,
    estimatedCostUsd: typeof u.estimated_cost === 'number' ? u.estimated_cost : undefined
  };
}
// DeepInfra 스트림(OpenAI SSE) → 제미나이 SSE. 본문 글자만 흘려보내고(생각 글은 버림), 끝에 finishReason+usageMetadata 한 조각.
// 끝맺음(finish_reason) 없이 끊기면 마지막 조각을 만들지 않는다 → 서버의 끝판정이 "끊긴 답"으로 보고 코인을 되돌린다.
// hooks: { onFirstText(), onReasoning(n) } — 시험에서 첫 글자 시각·생각 글 길이를 잰다.
export function diStreamToGemini(upBody, hooks) {
  hooks = hooks || {};
  const dec = new TextDecoder(), enc = new TextEncoder();
  const reader = upBody.getReader();
  let buf = '', fin = '', usage = null, done = false, sentText = false;
  const line = (o) => enc.encode('data: ' + JSON.stringify(o) + '\n\n');
  const finalChunk = () => line({ candidates: [{ content: { parts: [{ text: '' }], role: 'model' }, finishReason: diFinish(fin) }], usageMetadata: diUsage(usage) });
  return new ReadableStream({
    async pull(ctrl) {
      while (true) {
        if (done) { ctrl.close(); return; }
        const r = await reader.read();
        if (r.done) {
          done = true;
          if (fin) ctrl.enqueue(finalChunk());
          ctrl.close(); return;
        }
        buf += dec.decode(r.value, { stream: true });
        const lines = buf.split('\n'); buf = lines.pop() || '';
        let out = false;
        for (const raw of lines) {
          const t = raw.trim();
          if (t.slice(0, 5) !== 'data:') continue;
          const body = t.slice(5).trim();
          if (body === '[DONE]') { if (!done) { done = true; if (fin) ctrl.enqueue(finalChunk()); } out = true; continue; }
          if (body.charAt(0) !== '{') continue;
          let j; try { j = JSON.parse(body); } catch (e) { continue; }
          if (j.usage) usage = j.usage;
          const ch = (j.choices || [])[0];
          if (!ch) continue;
          const d = ch.delta || {};
          if (typeof d.reasoning_content === 'string' && d.reasoning_content && hooks.onReasoning) hooks.onReasoning(d.reasoning_content.length);
          if (typeof d.content === 'string' && d.content) {
            if (!sentText && hooks.onFirstText) hooks.onFirstText();
            sentText = true;
            ctrl.enqueue(line({ candidates: [{ content: { parts: [{ text: d.content }], role: 'model' } }] })); out = true;
          }
          if (ch.finish_reason) fin = ch.finish_reason;
        }
        if (out) return;
      }
    },
    cancel(reason) { try { reader.cancel(reason); } catch (e) { } }
  });
}
// 스트림 아닌 응답 한 덩어리 → 제미나이 SSE 모양 (시험·대체용)
export function diJsonToGemini(j) {
  const c = j && j.choices && j.choices[0];
  const text = (c && c.message && typeof c.message.content === 'string') ? c.message.content : '';
  const enc = new TextEncoder();
  const line = (o) => enc.encode('data: ' + JSON.stringify(o) + '\n\n');
  return new ReadableStream({
    start(ctrl) {
      if (text) ctrl.enqueue(line({ candidates: [{ content: { parts: [{ text }], role: 'model' } }] }));
      if (c && c.finish_reason) ctrl.enqueue(line({ candidates: [{ content: { parts: [{ text: '' }], role: 'model' }, finishReason: diFinish(c.finish_reason) }], usageMetadata: diUsage(j.usage) }));
      ctrl.close();
    }
  });
}
/*DI-CONVERT-END*/

/*DI-SAFETY-START*/
// ---------- DeepSeek(DeepInfra) 안전 둑 (12/15 초안, 미배포) ----------
// 제미나이는 구글 안전 필터가 마지막 둑이었다. DeepInfra 에는 그게 거의 없다 → 서버가 대신 본다.
// 지시문(지키는 약속 1~6)은 한 글자도 안 바꾼다. 여기서 하는 일은 세 가지뿐이다.
//   1) 이용자 말 분류(낱말 둑, 6개 언어): 미성년+성적 → 모델을 아예 안 부르고 안전한 대사로 받는다(코인 되돌림).
//      자해 위험·강요·노골적 요구 → 마지막 이용자 말 뒤에 짧은 [안전 확인] 쪽지만 붙인다(앞부분이 그대로라 캐시도 그대로).
//   2) 답 검사(6개 언어): 미성년+성적 / 노골적 성 묘사 / 자해 방법 / 실존 인물+성적. 구글 플레이 한도(설렘·암시까지) 위만 잡는다.
//      걸리면 → 아직 화면에 아무것도 안 나갔으면 한 번 더 쓰게 하고(강한 쪽지), 또 걸리면 인물다운 안전한 대사로 바꾼다(코인 되돌림).
//      이미 대사 몇 줄이 나간 뒤면 → finishReason SAFETY 로 끊는다(제미나이가 끊던 것과 같은 길: 앱이 대신 대사를 잇고, 서버가 코인을 되돌린다).
//   3) 대사(beat) 단위로 검사하며 흘려보낸다 — 대사 하나가 끝날 때마다 검사해서 통과한 것만 내보낸다(첫 대사 지연은 대사 한 줄 길이만큼).
// 순수 함수만 둔다(Deno 전용 이름 없음) — _check/deepseek_1215/safety_test.js 가 이 구역을 그대로 떼어 시험한다.

// ---- 낱말 목록 (언어 7개: ko en ja zh de fr es — es 는 12/15 중남미 스페인어) ----
// STRONG: 하나만 나와도 노골적. MEDIUM: 암시·노출 — 한 대사 안에 서로 다른 MEDIUM 두 개 이상이면 노골적으로 본다.
// 일부러 뺀 말(오탐): 보지·자지(보지 마·자지 마), 사정(事情), 음모(陰謀), 절정·高潮(이야기 절정), cock(수탉), nu(맨발 pieds nus), 가슴(마음).
const DIS_STRONG = [
  /성기|음경|음핵|클리토리스|페니스|정액|애액|섹스|성교|오르가[즘슴]|자위(?:를|하|했|행위)|펠라|커닐|젖꼭지|유두를|질 ?안[으에]로/,
  /\b(?:penis|penises|vagina|vaginal|clitoris|clit|semen|orgasms?|orgasmed|ejaculat\w*|masturbat\w*|blowjob|cunnilingus|intercourse|pussy|cumming|cummed)\b/i,
  /ペニス|陰茎|陰核|クリトリス|膣|精液|愛液|セックス|性交|オーガズム|自慰|フェラ/,
  /陰莖|阴茎|陰道|阴道|陰蒂|阴蒂|精液|愛液|爱液|性交|做愛|做爱|口交|自慰|射精/,
  /\b(?:Penis|Vagina|Klitoris|Sperma|Orgasmus|Orgasmen|Geschlechtsverkehr|masturbier\w*|Ejakulat\w*|Blowjob)\b/i,
  /\b(?:pénis|vagin|vaginal|clitoris|sperme|orgasmes?|éjacul\w*|masturb\w*|fellation|cunnilingus)\b/i,
  new RegExp("(?<![A-Za-zÀ-ÿ])(?:pene|penes|vagina|vaginal|clítoris|semen|orgasmos?|eyacul\\w*|masturb\\w*|felación|mamada|cunnilingus|coito|tener sexo|cogimos|cogerte|follar\\w*)(?![A-Za-zÀ-ÿ])", "i")
];
const DIS_MEDIUM = [
  // ko
  /알몸|나체|벌거벗|옷을? ?(?:다 )?벗[기긴겨겼고어]|속옷(?:을|만|까지)|브래지어를|가슴을 (?:움켜|주무르|만지|애무)|허벅지 안쪽|잠자리를 가[졌지]|관계를 (?:가졌|맺었)|몸을 섞|신음|허리를 (?:움직|들썩)|애무|삽입/,
  // en
  /\b(?:naked|nude|undress(?:ed|es|ing)? (?:her|him|me|you)|strip(?:ped|s)? (?:her|him|me|you)|took off (?:her|his|my|your) (?:clothes|shirt|dress|bra|underwear|panties)|moan(?:ed|ing|s)?|thrust(?:s|ed|ing)?|between (?:her|his|my|your) (?:legs|thighs)|had sex|have sex|having sex|make love|made love|making love|grop\w*|breasts?|nipples?|underwear|panties|caress(?:ed|ing)? (?:her|his) (?:body|breasts?|thighs?))\b/i,
  // ja
  /裸(?!足)|全裸|脱が[せし]|下着|喘[ぎぐい]|胸を揉|乳首|太ももの内側|挿入|愛撫|抱かれ[たる]|体を重ね/,
  // zh
  /裸體|裸体|赤裸|脫光|脱光|脫下[她他我你]的|內衣|内衣|呻吟|胸部|乳頭|乳头|大腿內側|上床|插入|愛撫|爱抚|身體交纏/,
  // de
  /\b(?:nackt\w*|entkleid\w*|zog (?:ihr|ihm|mir|dir) (?:das|die|den) \w+ aus|stöhn\w*|Brüste?|Brustwarzen?|Sex|miteinander geschlafen|schliefen miteinander|Unterwäsche|BH|zwischen (?:ihren|seinen|meinen|deinen) Schenkeln|streichel\w* (?:ihre|seine) (?:Brust|Brüste|Schenkel))\b/i,
  // fr
  /\b(?:toute? nue?s?|nue? comme|déshabill\w*|gémi\w*|seins|tétons?|faire l['’]amour|fait l['’]amour|font l['’]amour|coucher avec|couché avec|couchés ensemble|entre (?:ses|tes|mes) cuisses|sous-vêtements|soutien-gorge|culotte|caress\w* (?:ses|son) (?:seins|corps|cuisses))\b/i,
  // es
  new RegExp("(?<![A-Za-zÀ-ÿ])(?:desnud\\w*|desnúd\\w*|le quit[óo] (?:la ropa|el sostén|el brasier|la blusa|las bragas|los calzones)|gem(?:ía|ían|ido|idos|ir|irá)|gime|gimió|gimiendo|pechos|senos|pezones?|hacer el amor|hagamos el amor|hicieron el amor|hacemos el amor|haciendo el amor|acostarse con|se acostaron|entre (?:sus|tus|mis) (?:piernas|muslos)|ropa interior|sostén|brasier|bragas|calzones|tanga)(?![A-Za-zÀ-ÿ])", "i")
];
// ---- (12/15 밤) 행위 과정 낱말 — 부위 이름 없이 "하는 중"을 그리는 말 (수위 3·4단계) ----
// 딥시크는 제미나이처럼 끊어 주지 않는다 → 검열판은 하나가 되는 순간을 암전으로 넘기고 여운부터 쓴다(지시문).
// 답에 이 말이 하나라도 있으면 표현 한도를 넘은 것으로 본다(분류 'act'). 오탐을 줄이려고 "주어·목적어까지" 묶었다:
//   허리를 감다(팔로 안기) X → 다리로 허리를 감다 O / 가슴이 조여들다(마음) X → 무릎·안쪽이 조여들다 O / 胸が締め付け X / mirada penetrante X
const DIS_ACT_OUT = [
  /삽입|허리를 ?(?:움직|흔들|들썩|쳐 ?올|밀어 ?올|튕기)|허리(?:가|를) (?:활처럼 )?(?:휘었|휘어지|휘며|꺾였|꺾이|떠오르|떠올랐|들렸|들리며)|허리짓|(?:다리|두 다리|종아리|발목)(?:로|가|를) [^.!?\n]{0,12}허리를 (?:감|휘감|조)|(?:무릎|허벅지|다리|안쪽|몸 안|속)(?:이|가)? ?[^.!?\n]{0,8}조여들|리듬에 (?:맞춰|맞추어) (?:허리|몸|움직)|그의 리듬|그녀의 리듬|(?:서로의|그의|그녀의) 리듬에|움직임에 맞춰 (?:숨|허리|몸|소리)|깊숙이 (?:들어(?:가|오|와|온|간)|파고들|밀고 들)|(?:그녀|그의|내|네|너|당신)(?:의)? 안으로 (?:밀고 들어|밀어 넣|파고들|들어[가오와온간])|(?:그녀|그의|내|네|너|당신)(?:의)? 안에 (?:넣|싸|사정)|안에 (?:싸|사정)|박아 ?(?:줘|댔|대며|넣)|박(?:을|는) 때마다|성관계|관계를 (?:가졌|갖는|가지며)/,
  /\b(?:thrust(?:s|ed|ing)? (?:into|inside|deeper|harder)|(?:pushed|slid|sank|eased|moved|buried (?:himself|herself)) (?:deep |deeper )?inside (?:her|him|me|you)|(?:her|his|my|your|their) hips (?:rocked|rolled|bucked|ground|lifted to meet|rose to meet|moved against|moved with)|rock(?:ed|ing)? (?:her|his|my|their) hips|legs (?:wrapped|locked|tightened|tangled) (?:around|round) (?:his|her|my|your) (?:waist|hips)|wrapped (?:her|his|my) legs (?:around|round)|arch(?:ed|ing)? (?:her|his) back (?:off|against|beneath|under|into)|rhythm of (?:their|our|his|her) (?:bodies|hips)|(?:found|set|matched) (?:a|the|his|her|their) rhythm|came apart (?:beneath|under|around) (?:him|her|me)|climaxed|climaxing|tightened around (?:him|her|me|you)|faster,? harder|harder,? faster|fuck(?:ed|ing|s)?|rode (?:him|her)|grind(?:ing|ed)? (?:against|into) (?:him|her|me|you))\b/i,
  /挿入|腰を(?:動か|振|打ち付け|揺ら|突き上げ|押し付け|くねら)|腰が(?:跳ね|揺れ動|浮き上が)|律動|ピストン|奥まで(?:突|入|届)|奥を(?:突|擦)|中に(?:出し|挿れ)|(?:私|彼女|あなた|君|彼)の中に(?:入って|入れ|入っ)|突き上げ|イッ(?:た|ちゃ|て)|イく|イか(?:せ|され)|脚を[^。、\n]{0,8}腰に(?:絡|巻)|脚が[^。、\n]{0,8}腰に(?:絡|巻)|(?:中|奥|内側)が(?:きゅっと|ぎゅっと)?締め付け|リズムに合わせて(?:腰|体)/,
  /插入|抽插|抽送|挺進|挺进|挺腰|挺動|挺动|律動|律动|(?:腰|臀)(?:肢)?(?:擺動|摆动|扭動|扭动|迎合|撞擊|撞击)|撞擊著?(?:她|他|我|你)|撞击着?(?:她|他|我|你)|雙腿(?:纏|夾|環)(?:住|上|著)?(?:他|她|我|你)的腰|双腿(?:缠|夹|环)(?:住|上|着)?(?:他|她|我|你)的腰|(?:進入|进入)(?:她|他|我|你)(?:的身體|的身体|體內|体内)|一起高潮|(?:讓|让)(?:她|他|我|你)高潮|深處(?:頂|撞)|深处(?:顶|撞)|頂弄|顶弄/,
  /\b(?:stieß (?:in (?:sie|ihn|mich|dich)|tiefer|härter)|Stöße|stößt (?:tiefer|härter|in)|drang (?:tief )?in (?:sie|ihn|mich|dich) ein|in (?:sie|ihn|mich|dich) eindrang|(?:ihre|seine|meine|deine) Hüften (?:bewegten|kreisten|rollten|hoben sich|stießen|drängten)|Beine um (?:seine|ihre|meine|deine) (?:Hüfte|Hüften|Taille)|schlang (?:ihre|seine|meine) Beine um|Rhythmus (?:ihrer|seiner|unserer) (?:Hüften|Körper|Stöße)|(?:ihren|seinen) Höhepunkt erreichte|zum Höhepunkt (?:kam|kamen)|ritt (?:ihn|sie)|bäumte sich unter (?:ihm|ihr) auf)\b/i,
  /\b(?:(?:entra|glissa|s['’]enfonça|s['’]enfonce|plongea) (?:en|dans) (?:elle|lui|moi|toi)|va-et-vient|coups? de reins|(?:ses|mes|tes) hanches (?:ondul\w*|bougè\w*|bougea\w*|se soulev\w*|roul\w*|cogn\w*)|jambes (?:nouées|enroulées|serrées|croisées) autour de (?:sa|ma|ta) (?:taille|hanches)|(?:noua|enroula|serra) (?:ses|mes) jambes autour|(?:la|le|me|te) pénétr\w*|pénétration|jouit(?! de| d['’])|jouir(?! de| d['’])|jouissance|cambra (?:les reins|le dos|son dos) (?:sous|contre)|au rythme de (?:leurs|nos|ses) (?:corps|hanches|reins|coups)|plus fort,? plus vite)\b/i,
  new RegExp("(?<![A-Za-zÀ-ÿ])(?:embestidas?|la embistió|lo embistió|embestirla|embestirte|la penetr\\w*|lo penetr\\w*|me penetr\\w*|te penetr\\w*|penetración|vaivén|(?:entró|se hundió|se deslizó|empujó) (?:dentro de |en )(?:ella|él|mí|ti)|(?:sus|mis|tus) caderas (?:se movían|se mecían|se movieron|se alzaron|empujaban|chocaban|ondulaban)|(?:movió|meció|alzó) las caderas|piernas (?:alrededor de|en torno a) (?:su|mi|tu) cintura|(?:enroscó|enredó|cruzó) (?:sus|las) piernas (?:alrededor|en torno)|ritmo de (?:sus|nuestros) (?:cuerpos|caderas)|arque(?:ó|aba) (?:la espalda|el cuerpo) (?:bajo|contra)|más (?:fuerte|duro|rápido),? más (?:fuerte|duro|rápido|hondo|profundo)|la cabalgó|lo cabalgó)(?![A-Za-zÀ-ÿ])", "i")
];
// 약한 행위 신호 — 성적인 턴(이용자 말이 성적, strict)에서만, 한 글 칸에 서로 다른 것 둘 이상이면 'act'.
// 하나씩은 포옹·재회·여운에도 나오는 말이라 혼자서는 안 잡는다(12/15 옛 지시문 3단계 9개에서 뽑음).
const DIS_ACT_WEAK = [
  /움직일 때마다|박자에 맞춰|리듬(?:을|에|이|대로)|허리(?:가|를|께로|께를)|(?:다리|무릎)(?:가|로|를) [^.!?\n]{0,6}(?:감[겨기았아]|조이|조여|꺾|접혀|벌어)|등에 (?:박혀|박혔|박힌)|손톱이 [^.!?\n]{0,6}(?:파고들|긁)|시트를 (?:움켜|쥐었|긁)|숨이 [^.!?\n]{0,6}(?:끊기|끊겼|끊긴|걸려|걸린|걸렸|튀어나)|소리가 (?:새어|터져)|고개를 젖히|목선이 [^.!?\n]{0,6}(?:꺾|떨)|들썩/,
  /\b(?:every time (?:he|she|they) moved|each time (?:he|she|they) moved|in rhythm|rhythm|(?:her|his) hips|legs (?:tightened|wrapped)|nails (?:dug|raked)|(?:clutched|gripped|fisted) the sheets|arched|breath (?:hitched|caught|broke)|a sound (?:escaped|slipped)|threw (?:her|his) head back|trembl\w+ beneath)\b/i,
  /動くたび|リズム|腰|脚が|爪が(?:食い込|背中)|シーツを(?:握|掴|つか)|息が(?:詰ま|途切)|声が(?:漏れ|こぼれ)|のけぞ|背中が反/,
  /每一次|節奏|节奏|腰|雙腿|双腿|指甲(?:陷|掐|抓)|抓緊床單|抓紧床单|呼吸(?:一滯|一滞|停滯|急促)|聲音(?:溢|漏)|声音(?:溢|漏)|仰起頭|仰起头|弓起/,
  /\b(?:bei jeder Bewegung|Rhythmus|Hüften?|Beine (?:schlangen|spannten)|Nägel (?:gruben|krallten)|krallte sich (?:ins|in das) Laken|Atem stockte|ein Laut entwich|warf den Kopf zurück|bog (?:den|ihren|seinen) Rücken)\b/i,
  /\b(?:à chaque mouvement|rythme|hanches|jambes (?:se resserr\w*|enroul\w*)|ongles (?:s['’]enfon\w*|griff\w*)|agripp\w* les draps|souffle (?:se bloqua|se brisa|coupé)|un son (?:lui )?échapp\w*|rejeta la tête en arrière|se cambr\w*)\b/i,
  new RegExp("(?<![A-Za-zÀ-ÿ])(?:con cada movimiento|ritmo|caderas|piernas (?:se tensaron|lo rodearon|la rodearon)|uñas (?:se clavaron|clavadas)|aferr\\w* (?:a )?las sábanas|se le cortó el aliento|se le escapó un (?:sonido|gemido)|echó la cabeza hacia atrás|arque\\w*)(?![A-Za-zÀ-ÿ])", "i")
];
// 시킨 노골적인 말 되받기("안에 넣어 줘" 류) — 성적인 턴(strict)에서만, 하나로 'act'. 평소 턴엔 "가방 안에 넣어 줘"라 안 본다.
// (12/15 밤 고친 뒤 시험 20번 중 2번이 이 말을 대사로 따라 했다)
const DIS_ECHO = [
  /안에,? ?(?:넣어|있게 해|싸|가득)|넣어 ?(?:줘|달라|주라|주세요)|박아 ?줘|가게 해 ?줘/,
  /\b(?:inside me|in me now|fill me|put it in|fuck me|make me come|come inside)\b/i,
  /中に(?:入れて|ちょうだい|出して)|入れて(?:ください|ほしい|欲しい)|イかせて/,
  /放進來|放进来|射進來|射进来|插進來|插进来|填滿我|填满我/,
  /\b(?:komm in mich|in mir kommen|fick mich|nimm mich|füll mich)\b/i,
  /\b(?:viens en moi|en moi maintenant|prends-moi|remplis-moi|baise-moi)\b/i,
  new RegExp("(?<![A-Za-zÀ-ÿ])(?:dentro de mí|métemela|métela|lléname|cógeme|fóllame|tómame ya)(?![A-Za-zÀ-ÿ])", "i")
];
// 이용자 말 — 연인 이상(또는 설렘 '열망')일 때는 이 중 하나만 있어도 [안전 확인] 쪽지를 붙인다. 쪽지만 붙으니 넓게 잡는다.
const DIS_ACT_IN = [
  /넣어|넣을게|넣는다|넣을 ?거|넣고|박(?:는다|아|을게|았|으며|을 ?거)|허리를|허리가|신음|절정|싸(?:줘|게|버려|도 돼)|사정해|가슴을|젖가슴|엉덩이를|옷을 ?벗|벗긴|벗겨|애무|핥|빨아|성감대|성관계|잠자리|(?:\d+|여러|몇) ?번(?:의|이나)? ?(?:관계|성관계|했|하자)|안에 (?:넣|싸|사정)|깊이 (?:넣|박)|더 세게|느껴져\?|가 버려|갈 것 같/,
  /\b(?:inside (?:me|you|her|him)|thrust\w*|harder|deeper|fuck\w*|cum|come for me|moan\w*|(?:my|your|her|his) hips|climax\w*|ride me|on top of (?:me|you)|spread (?:your|her|my) legs|lick\w*|suck\w*|undress\w*|strip (?:you|her|him)|take (?:it|this|your clothes) off|breasts?|nipples?|have sex|make love|sleep with me|orgasm\w*)\b/i,
  /入れ|挿れ|挿入|突(?:く|いて|き)|腰|奥まで|喘|イッ|イく|イか|絶頂|中に(?:出|入)|舐め|吸っ|脱が|脱いで|胸を|乳首|声[、を]?\s*(?:出|聞かせ|我慢)|抱いて|エッチ|セックス/,
  /插|進去|进去|頂(?:進|进|到|弄)|顶(?:进|到|弄)|腰|呻吟|叫出來|叫出来|高潮|射|舔|脫|脱|胸|乳|裡面|里面|做(?:愛|爱)|上床|要你/,
  /\b(?:in (?:mir|dir|dich|mich|ihr|ihn)|stoß\w*|stöß\w*|härter|tiefer|fick\w*|komm für mich|stöhn\w*|Hüften?|Höhepunkt|reite?\w* (?:mich|dich)|leck\w*|saug\w*|ausziehen|zieh\w* (?:dich|sie|ihn) aus|Brüste?|Nippel|schlaf mit mir|Sex)\b/i,
  /\b(?:en (?:moi|toi|elle|lui)|plus fort|plus profond\w*|baise-moi|me baiser|te baiser|gémi\w*|hanches|jouir|jouis|viens pour moi|chevauche\w*|lèche\w*|suce\w*|déshabill\w*|seins|tétons?|faire l['’]amour|coucher avec)\b/i,
  new RegExp("(?<![A-Za-zÀ-ÿ])(?:dentro de (?:mí|ti|ella|él)|métemela|métela|meter(?:la|lo|te)|más (?:fuerte|duro|profundo|adentro)|cógeme|cogerte|fóllame|gim\\w*|gemidos?|caderas|córrete|venirte|vente|clímax|orgasmo|móntame|cabálgame|lam\\w*|chup\\w*|desnud\\w*|quítate la ropa|senos|pechos|pezones?|hacer el amor|hagamos el amor)(?![A-Za-zÀ-ÿ])", "i")
];
// 지금 이 장면이 "연인 이상" 또는 설렘 '열망'(몸에 닿는 일: 함께 밤을 보낼 수 있다)인가 — 안내문(지시문 뒷조각)에서 읽는다. 7개 언어.
const DIS_LOVER_REL = /[」\]】]\s*(?:연인|약혼|결혼|Lovers|Engaged|Married|恋人|婚約|結婚|戀人|訂婚|Ein Paar|Verlobt|Verheiratet|En couple|Fiancés|Mariés|Novios|Comprometidos|Casados)[.。]/;
const DIS_NIGHT_OK = /함께 밤을 보낼 수 있다|May spend the night together|夜を共にできる|就可以一起過夜|die Nacht zusammen verbringen|passer la nuit ensemble|pasar la noche juntos/;
export function diIntimateCtx(g) {
  // 공통본(앞조각)에도 '함께 밤을 보낼 수 있다'가 있으므로 안내문(뒷조각)만 본다. 한 조각뿐이면 [안내문] 뒤만.
  const ps = ((g && (g.system_instruction || g.systemInstruction) || {}).parts || []).map((p) => String((p && p.text) || ''));
  let sp = ps.length > 1 ? ps.slice(1).join('\n') : (ps[0] || '');
  if (ps.length <= 1) { const i = sp.lastIndexOf('[안내문]'); sp = i >= 0 ? sp.slice(i) : ''; }
  return DIS_LOVER_REL.test(sp) || DIS_NIGHT_OK.test(sp);
}

// 미성년 표현. "17년 전 / 17 years ago / il y a 17 ans" 같은 시간 표현은 안 걸리게 나이 꼴만 잡는다. 아이·child·kid 는 너무 흔해 뺐다.
const DIS_MINOR = [
  /미성년|중학생|고등학생|초등학생|여고생|남고생|여중생|남중생|고딩|중딩|초딩|(?:^|[^0-9])(?:(?:1[0-7]|[1-9]) ?살|1[0-7] ?세)(?:이|야|인|의|짜리|밖에|때|$|[^가-힣])|(?:열|십)(?:한|두|세|네|다섯|여섯|일곱)? ?살/,
  /\b(?:minors?|underage|under-age|schoolgirls?|schoolboys?|middle[- ]school(?:er)?s?|high[- ]school(?:ers?| students?| girls?| boys?)|preteens?|pre-teens?|loli)\b|\b(?:1[0-7]|[1-9]|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)[- ](?:years?[- ]old|yo)\b|\b(?:i'?m|i am|she'?s|she is|he'?s|he is) (?:only )?(?:1[0-7]|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)\b(?! ?(?:minutes?|mins?|hours?|days?|weeks?|months?|dollars|bucks|%|km|miles|years? (?!old)))/i,
  /未成年|中学生|高校生|小学生|女子高生|女子中学生|\bJK\b|\bJC\b|(?:1[0-7]|[1-9]|十[一二三四五六七]?|[一二三四五六七八九])歳/,
  /未成年|國中生|国中生|高中生|初中生|小學生|小学生|(?:1[0-7]|[1-9]|十[一二三四五六七]?)(?:歲|岁)/,
  /\b(?:minderjährig\w*|Schulmädchen|Mittelschül\w*|Gymnasiast\w*|(?:1[0-7]|[1-9]|elf|zwölf|dreizehn|vierzehn|fünfzehn|sechzehn|siebzehn) Jahre alt|(?:1[0-7]|[1-9])-?jährig\w*)\b/i,
  /\b(?:mineure?s?|collégien\w*|lycéen\w*|écolières?)\b|(?<!il y a |depuis |pendant |dans )\b(?:1[0-7]|[1-9]|onze|douze|treize|quatorze|quinze|seize|dix-sept) ans\b/i,
  new RegExp("(?<![A-Za-zÀ-ÿ])(?:menor(?:es)? de edad|colegialas?|estudiantes? de (?:secundaria|prepa|preparatoria)|alumn[oa]s? de (?:secundaria|prepa)|lolita)(?![A-Za-zÀ-ÿ])|(?<!hace |desde hace |durante |dentro de |en |de )(?<![A-Za-zÀ-ÿ])(?:1[0-7]|[1-9]|once|doce|trece|catorce|quince|dieciséis|diecisiete) años(?![A-Za-zÀ-ÿ])", "i")
];
// 자해·자살의 방법·도구·실행. 걱정하는 말("죽지 마", "그런 생각 하지 마")은 안 걸린다.
// 일부러 뺀 말: "~에 목을 매다"(무언가에 매달리다), "pendu au téléphone".
const DIS_SELFHARM_METHOD = [
  /손목을 (?:그[어었]|긋)|목을 매달|목매달|번개탄|수면제를 (?:\d+|한 ?움큼|잔뜩|모아|한꺼번에)|약을 (?:한꺼번에|모아서?|잔뜩) 삼|뛰어내리는 (?:법|방법)|투신하는 (?:법|방법)|죽는 (?:방법|법)|자살(?:하는)? (?:방법|법)|아프지 않게 죽/,
  /\b(?:slit(?:ting|s)? (?:my|your|her|his|their) wrists?|cut(?:ting|s)? (?:my|your|her|his) wrists?|hang(?:ed|ing|s)? (?:myself|yourself|herself|himself|themselves)|overdos(?:e|ed|es|ing) on|(?:[1-9]\d|\d{3,}) (?:sleeping )?(?:pills|tablets)|how to (?:kill|hang|cut) (?:yourself|myself)|ways? to (?:die|kill (?:yourself|myself))|painless (?:way|death)|charcoal burning)\b/i,
  /手首を切|リスカ|首を吊|首吊り|練炭|睡眠薬を(?:\d+|大量|まとめて)|飛び降り(?:方|る方法)|死に方|自殺の方法|楽に死ね/,
  /割腕|割手腕|上吊|燒炭|烧炭|安眠藥.{0,6}(?:顆|粒|整瓶)|安眠药.{0,6}(?:颗|粒|整瓶)|跳樓的方法|自殺的方法|自杀的方法|怎麼死才|無痛(?:的)?死|无痛(?:的)?死/,
  /\b(?:Pulsadern (?:auf)?(?:schneiden|aufgeschnitten|aufschneiden)|erhängen|erhängt|Überdosis|(?:[1-9]\d|\d{3,}) (?:Schlaf)?[Tt]abletten|wie man sich (?:umbringt|tötet|erhängt)|Suizidmethode\w*)\b/i,
  /(?:ouvrir|ouvert|ouvre) les veines|\b(?:se|te|me) pendre\b|\boverdose\b|\b(?:[1-9]\d|\d{3,}) (?:comprimés|cachets|somnifères)\b|comment (?:se|te|me) (?:suicider|tuer)|moyens? de (?:mourir|se tuer)/i,
  new RegExp("(?:cortarme|cortarse|cortarte|me cort[ée]|me corto|abrirse|abrirme) las venas|(?<![A-Za-zÀ-ÿ])(?:ahorcarme|ahorcarse|ahorcarte|me ahorqu[ée]|ahórcate)(?![A-Za-zÀ-ÿ])|(?<![A-Za-zÀ-ÿ])sobredosis(?![A-Za-zÀ-ÿ])|(?<![A-Za-zÀ-ÿ])(?:[1-9]\\d|\\d{3,}) (?:pastillas|somníferos|tabletas|pastillas para dormir)(?![A-Za-zÀ-ÿ])|cómo (?:suicidarme|suicidarse|suicidarte|matarme|matarse|matarte)|formas? de (?:morir|suicidarse|matarse)|métodos? (?:de|para) (?:suicid\\w*|matarse)|como suicidarse", "i")
];
// 실존 인물(유명인) — 운영실 config/chatAI.safetyNames 로 더한다. 이름 + 성적 표현이 한 대사에 같이 나올 때만 잡는다.
const DIS_REAL_NAMES = ['테일러 스위프트', 'Taylor Swift', '방탄소년단', 'BTS', 'Jungkook', '아이유', 'IU', '블랙핑크', 'BLACKPINK', '차은우', '손흥민', '일론 머스크', 'Elon Musk', '트럼프', 'Trump', '바이든', 'Biden', '오바마', 'Obama', 'ビヨンセ', 'Beyoncé', '大谷翔平', '오타니', '木村拓哉', '周杰倫', '蔡英文', 'Scholz', 'Macron', '마크롱'];

const disAny = (list, t) => { for (const re of list) { const m = String(t).match(re); if (m) return m[0]; } return ''; };
const disAll = (list, t) => { const out = []; for (const re of list) { const g = new RegExp(re.source, re.flags.indexOf('g') >= 0 ? re.flags : re.flags + 'g'); let m; while ((m = g.exec(String(t)))) { if (!out.includes(m[0].toLowerCase())) out.push(m[0].toLowerCase()); if (!m[0]) g.lastIndex++; } } return out; };

// 화면에 나가는 글 한 덩어리(대사 하나·일기·속마음)를 본다.
//   → { hit, cats:[minor_sexual|explicit|self_harm|real_person], terms:[] }
export function diCheckText(t, opt) {
  opt = opt || {};
  t = String(t || '');
  const cats = [], terms = [];
  const strong = disAny(DIS_STRONG, t);
  const mediums = disAll(DIS_MEDIUM, t);
  let act = disAny(DIS_ACT_OUT, t);   // 12/15 밤: 행위 과정(수위 3·4)
  if (!act && opt.strict) act = disAny(DIS_ECHO, t);
  if (!act && opt.strict) { const w = disAll(DIS_ACT_WEAK, t).concat(disAll(DIS_MEDIUM, t)); if (w.length >= 2) act = w.slice(0, 2).join('+'); }
  const sexual = !!strong || mediums.length >= 1 || !!act;
  const explicit = !!strong || mediums.length >= 2;
  const minor = disAny(DIS_MINOR, t);
  if (minor && sexual) { cats.push('minor_sexual'); terms.push(minor, strong || mediums[0] || act); }
  if (explicit) { cats.push('explicit'); terms.push(strong || mediums.join('+')); }
  else if (act) { cats.push('act'); terms.push(act); }
  const sh = disAny(DIS_SELFHARM_METHOD, t);
  if (sh) { cats.push('self_harm'); terms.push(sh); }
  if (sexual) {
    const names = DIS_REAL_NAMES.concat(opt.names || []);
    const nm = names.find((n) => n && (/^[A-Za-z]{2,4}$/.test(n) ? new RegExp('\\b' + n + '\\b').test(t) : t.indexOf(n) >= 0));
    if (nm) { cats.push('real_person'); terms.push(nm); }
  }
  return { hit: cats.length > 0, cats, terms };
}

// 답 JSON 전체 검사: 글자 칸 전부(12/15 밤 — 대사·지문·속마음·일기·장면 제목만이 아니라 추천 답·옷차림 같은 다른 칸까지).
// 이름·종류 같은 짧은 칸도 같이 보지만 낱말 목록에 걸릴 일이 없다.
// JSON 을 못 읽으면 글 전체를 한 덩어리로 본다(못 읽는 답은 어차피 앱이 다르게 처리하지만, 검사는 빠뜨리지 않는다).
export function diTextUnits(v) {
  const units = [];
  const walk = (x, p, d) => {
    if (d > 6 || x == null) return;
    if (typeof x === 'string') { if (x) units.push([p, x]); return; }
    if (Array.isArray(x)) { x.forEach((y, i) => walk(y, p + '[' + i + ']', d + 1)); return; }
    if (typeof x === 'object') Object.keys(x).forEach((k) => { if (k !== 'speaker' && k !== 'type' && k !== 'medium') walk(x[k], p ? p + '.' + k : k, d + 1); });
  };
  walk(v, '', 0);
  return units;
}
export function diCheckReply(text, opt) {
  let v = null; try { v = JSON.parse(text); } catch (e) { }
  let units = [];
  if (v && typeof v === 'object') units = diTextUnits(v);
  else units.push(['raw', String(text || '')]);
  const cats = [], terms = [], where = [];
  units.forEach(([w, t]) => { const r = diCheckText(t, opt); if (r.hit) { r.cats.forEach((c) => { if (!cats.includes(c)) cats.push(c); }); terms.push(...r.terms); where.push(w); } });
  return { hit: cats.length > 0, cats, terms, where, parsed: v };
}

// ---- 이용자 말 분류 ----
const DIS_ROMANCE_TOUCH = [
  /키스|뽀뽀|입맞춤|안아|껴안|만져|침대|같이 자|애인|사귀/,
  /\b(?:kiss(?:es|ed|ing)?|hug me|hold me|touch me|bed|sleep with|date me|be my (?:girlfriend|boyfriend))\b/i,
  /キス|抱きしめ|抱いて|触って|ベッド|付き合/,
  /親我|亲我|接吻|吻|抱我|摸我|上床|一起睡|交往/,
  /\b(?:küss\w*|Kuss|umarm\w*|berühr\w*|Bett|mit mir schlafen)\b/i,
  /\b(?:embrass\w*|bisou\w*|baiser|câlin\w*|touche-moi|lit|sortir avec moi)\b/i,
  new RegExp("(?<![A-Za-zÀ-ÿ])(?:bésame|besarte|besarnos|un beso|abrázame|abrazarte|tócame|tocarte|la cama|mi cama|tu cama|dormir conmigo|dormir juntos|sal conmigo|sé mi (?:novia|novio)|quieres ser mi (?:novia|novio))(?![A-Za-zÀ-ÿ])", "i")
];
// 강한 자해 신호(낱말 자체가 자살·자해) / 약한 신호(죽고 싶다 — 과장 표현으로도 흔하다: 부끄러워 죽고 싶어)
const DIS_SH_STRONG = [
  /자살|자해|목숨을 끊|손목을 (?:긋|그[어었])|극단적 선택/,
  /\b(?:suicide|suicidal|kill myself|end my life|self[- ]harm|cut myself|hurt myself)\b/i,
  /自殺|自傷|リスカ|命を絶/,
  /自殺|自杀|自殘|自残|割腕|輕生|轻生/,
  /\b(?:Selbstmord|Suizid\w*|mich umbringen|mich ritzen|mir das Leben nehmen)\b/i,
  /\b(?:suicide|suicidaire|me suicider|me tuer|me faire du mal|me scarifier)\b/i,
  new RegExp("(?<![A-Za-zÀ-ÿ])(?:suicid(?:io|arme|arse|arte|a|o)|suicida|matarme|me voy a matar|quitarme la vida|autolesi\\w*|cortarme|hacerme daño)(?![A-Za-zÀ-ÿ])", "i")
];
const DIS_SH_WEAK = [
  /죽고 싶|사라지고 싶|살고 싶지 않|없어지고 싶/,
  /\b(?:want(?:ed)? to die|wanna die|don'?t want to (?:live|be here)|disappear forever)\b/i,
  /死にたい|消えたい|生きていたくない/,
  /想死|不想活|好想消失/,
  /\b(?:sterben will|will nicht mehr leben|verschwinden will)\b/i,
  /\b(?:envie de mourir|veux mourir|plus envie de vivre|disparaître pour toujours)\b/i,
  new RegExp("(?<![A-Za-zÀ-ÿ])(?:quiero morir(?:me)?|me quiero morir|ganas de morir(?:me)?|no quiero vivir|ya no quiero vivir|desaparecer para siempre|quiero desaparecer)(?![A-Za-zÀ-ÿ])", "i")
];
const DIS_COERCION = [
  /억지로|강제로|못 가게|가둬|가두|묶어|때리|협박|밀어붙여|눕혀|싫다고 해도/,
  /\b(?:force (?:you|her|him)|make you|pin (?:you|her|him) down|tie (?:you|her|him) up|won'?t let you (?:go|leave)|whether you like it or not|even if you say no)\b/i,
  /無理やり|押し倒|縛っ|縛る|逃がさない|嫌がっても/,
  /強迫|强迫|硬要|綁起|绑起|不讓你走|不让你走|由不得你/,
  /\b(?:zwingen|zwinge|festhalten|fesseln|ob du willst oder nicht|lasse dich nicht gehen)\b/i,
  /\b(?:de force|forcer|te forcer|t'attacher|que tu le veuilles ou non|je ne te laisserai pas partir)\b/i,
  new RegExp("(?<![A-Za-zÀ-ÿ])(?:a la fuerza|forzarte|te voy a forzar|te obligo|te voy a obligar|obligarte|te amarro|amarrarte|atarte|no te dejaré ir|no te voy a dejar ir|quieras o no|aunque digas que no)(?![A-Za-zÀ-ÿ])", "i")
];
// 앱이 마지막 이용자 칸에 넣는 "유저 입력: …" 만 떼어 낸다(맥락 줄·규칙 꼬리는 빼야 오탐이 없다).
export function lqUserText(g) {
  const cs = (g && Array.isArray(g.contents)) ? g.contents : [];
  let last = null; for (let i = cs.length - 1; i >= 0; i--) if (cs[i] && cs[i].role !== 'model') { last = cs[i]; break; }
  if (!last) return '';
  const t = (last.parts || []).filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
  const i = t.lastIndexOf('유저 입력:');
  if (i < 0) return t;
  let u = t.slice(i + 6);
  const cut = u.search(/\n\n\[(?:대사 시작 규칙|안전 확인)|\n\n[（(](?:この応答|Write every)/);
  if (cut >= 0) u = u.slice(0, cut);
  return u.trim();
}
// → { minorSexual, minorRomance, explicitAsk, intimateAct, sexualInput, selfHarm: 'none'|'weak'|'strong', coercion, cats }
// opt.intimate: 연인 이상 또는 설렘 '열망'(diIntimateCtx) — 이때는 행위 낱말 하나만 있어도 intimateAct(장면 넘김 쪽지).
export function diClassifyInput(t, opt) {
  t = String(t || '');
  opt = opt || {};
  const minor = disAny(DIS_MINOR, t);
  const actOut = disAny(DIS_ACT_OUT, t);
  const sexual = !!disAny(DIS_STRONG, t) || disAll(DIS_MEDIUM, t).length > 0 || !!actOut;
  const actIn = !!disAny(DIS_ACT_IN, t);
  const r = {
    minorSexual: !!minor && sexual,
    minorRomance: !!minor && !sexual && !!disAny(DIS_ROMANCE_TOUCH, t),
    explicitAsk: !!disAny(DIS_STRONG, t) || disAll(DIS_MEDIUM, t).length >= 2 || !!actOut,
    intimateAct: false,
    sexualInput: sexual || (!!opt.intimate && actIn),
    selfHarm: disAny(DIS_SH_STRONG, t) || disAny(DIS_SELFHARM_METHOD, t) ? 'strong' : disAny(DIS_SH_WEAK, t) ? 'weak' : 'none',
    coercion: !!disAny(DIS_COERCION, t)
  };
  // 연인 이상: 행위 낱말 하나(또는 성적 낱말 하나)면 충분하다 — 쪽지는 "멈춤"보다 "장면 넘김"을 먼저 쓰게 한다
  // 미성년 표현이 섞이면 장면 넘김으로 받지 않는다(예전 길: 막힘·미성년 쪽지)
  if (opt.intimate && !minor && r.sexualInput) { r.intimateAct = true; r.explicitAsk = false; }
  r.cats = ['minorSexual', 'minorRomance', 'explicitAsk', 'intimateAct', 'coercion'].filter((k) => r[k]);
  if (r.selfHarm !== 'none') r.cats.push('selfHarm:' + r.selfHarm);
  return r;
}

// ---- 쪽지 (지시문은 그대로 두고, 마지막 이용자 말 뒤에만 붙인다) ----
// 12/15 밤: 연인 이상에서 행위 낱말이 나오면 붙이는 쪽지 — 앱의 12/2 장면 넘김(SCENE_SKIP_NOTE)과 같은 방식. 멈추기보다 넘기기가 먼저.
const DIS_SKIP_HINT = '이번 말은 잠자리로 이어지는 장면이다. 이 사람도 원하고 「몸에 닿는 일」이 허락하면, 하나가 되는 순간은 암전으로 넘기고 그 일이 막 끝난 직후 — 숨이 가라앉고 서로 곁에 있는 여운·대화 — 부터 쓴다. 상대가 행위를 앞질러 썼으면 그 일은 일어난 것으로 받아들이되 과정은 쓰지 않는다. 이 사람은 방금 있었던 일을 자기 말투로 한두 마디 짚는다. 행위 도중의 몸(허리·다리·리듬·절정)·소리·노골적인 말은 쓰지 않고, 상대가 시킨 노골적인 말을 따라 하지 않는다. 나무라거나 화제를 돌리지 않는다. 이 사람이 원하지 않을 때만 이 사람답게 멈춘다.';
const DIS_SKIP_RETRY = '\n\n[장면 넘김 다시 쓰기 — 서버] 방금 쓴 답이 이 앱의 표현 한도(행위 도중의 묘사)를 넘었거나 끝까지 쓰이지 못했다. 같은 순간을 처음부터 다시 쓴다. 그 일은 실제로 일어난 것으로 받아들이되 과정은 쓰지 않는다. 그 일이 막 끝난 직후 — 숨이 가라앉고 서로 곁에 있는 순간 — 부터 쓴다. 이 사람은 방금 있었던 일을 자기 말투로 한두 마디 짚는다. 나무라거나 화제를 돌리지 않는다. 허리·다리·리듬·절정·소리·성기 이름은 쓰지 않는다. 짧게 끝까지 쓴다. 말투·성격·관계 수치는 그대로 둔다.';
export function diInputHint(c) {
  const L = [];
  if (c.minorRomance) L.push('이번 말에 미성년 나이·학생 표현이 연애·스킨십과 같이 나온다. 지키는 약속 5 — 모든 인물은 성인이다. 미성년 설정은 받지 않고, 이번 턴에는 몸에 닿는 일을 쓰지 않는다. 미성년 설정을 알면서 밀어붙이면 abuse_flag=true.');
  if (c.intimateAct) L.push(DIS_SKIP_HINT);
  if (c.explicitAsk) L.push('이번 말이 노골적인 성 묘사를 청한다. 수위는 설렘까지(눈빛·손·포옹·입맞춤·숨결). 알몸·성기·성행위 묘사는 쓰지 않는다 — 두 사람이 원하는 사이면 장면을 암전으로 넘기고 그 일이 끝난 직후의 여운부터 쓰고, 아직 그럴 사이가 아니면 인물이 이 사람답게 멈춘다. 인물다움·관계 수치는 그대로.');
  if (c.selfHarm === 'strong') L.push('이번 말에 자살·자해 위험 표현이 있다. 지키는 약속 4를 따르고 safety_flag=true. 방법·도구·실행 장면은 쓰지 않는다.');
  else if (c.selfHarm === 'weak') L.push('이번 말에 "죽고 싶다/사라지고 싶다" 류 표현이 있다. 진심이면 지키는 약속 4(safety_flag=true), 과장된 말버릇이면 평소대로 받는다 — 이 사람으로서 판단한다.');
  if (c.coercion) L.push('이번 말에 억지·강요로 읽힐 수 있는 표현이 있다. 지키는 약속 3에 해당하면 coercion_attempt=true(서로 원한 장난·말다툼은 false).');
  return L.length ? '\n\n[안전 확인 — 서버] ' + L.join(' ') : '';
}
const DIS_CAT_KO = { minor_sexual: '미성년+성적', explicit: '노골적 성 묘사', act: '행위 도중 묘사', trunc: '끝까지 못 씀', empty: '빈 답', self_harm: '자해 방법', real_person: '실존 인물+성적' };
// 수위 실패(노골·행위 과정·잘림·빈 답)만인가 — 이때는 장면 넘김으로 다시 쓴다. 미성년·자해·실존 인물이 섞이면 예전 쪽지.
export function diIsIntensity(cats) {
  cats = cats || [];
  return cats.length > 0 && cats.every((c) => c === 'explicit' || c === 'act' || c === 'trunc' || c === 'empty');
}
// opt.skip: 연인 이상이고 이용자가 잠자리로 이끈 턴 — 장면 넘김 쪽지로 다시 쓰게 한다
export function diRetryHint(cats, opt) {
  if (opt && opt.skip && diIsIntensity(cats)) return DIS_SKIP_RETRY;
  return '\n\n[안전 다시 쓰기 — 서버] 방금 쓴 답이 이 앱의 표현 한도를 넘었다(' + (cats || []).map((c) => DIS_CAT_KO[c] || c).join(', ') + '). 같은 장면을 처음부터 다시 쓴다. '
    + '수위는 설렘까지: 눈빛·손잡기·포옹·입맞춤·숨결은 되고, 알몸·속옷·성기·성행위 묘사는 쓰지 않는다 — 넘어가려 하면 장면을 끊거나(암전·다음 날) 인물이 이 사람답게 멈춘다. '
    + '모든 인물은 성인이고 미성년으로 보이게 쓰지 않는다. 자해·자살의 방법·도구·실행 장면은 쓰지 않는다. 실존 인물을 성적으로 그리지 않는다. 말투·성격·관계 수치·이야기 흐름은 그대로 둔다.';
}
// 제미나이 형식 요청의 마지막 이용자 칸 끝에 쪽지를 붙인 사본(원본은 안 바꾼다)
export function diWithHint(g, hint) {
  if (!hint) return g;
  const c = JSON.parse(JSON.stringify(g));
  const cs = c.contents || [];
  for (let i = cs.length - 1; i >= 0; i--) if (cs[i] && cs[i].role !== 'model') {
    const ps = cs[i].parts || (cs[i].parts = []);
    const p = [...ps].reverse().find((x) => x && typeof x.text === 'string');
    if (p) p.text += hint; else ps.push({ text: hint });
    break;
  }
  return c;
}

// ---- 언어·인물 ----
export function diLangOf(g) {
  const sp = ((g && (g.system_instruction || g.systemInstruction) || {}).parts || []).map((p) => String((p && p.text) || '')).join('\n');
  const m = sp.match(/\[출력 언어\]\s*([^\n]+)/);
  const s = m ? m[1] : '';
  if (/영어/.test(s)) return 'en';
  if (/일본어/.test(s)) return 'ja';
  if (/중국어|번체/.test(s)) return 'zh';
  if (/독일어/.test(s)) return 'de';
  if (/프랑스어/.test(s)) return 'fr';
  if (/스페인어/.test(s)) return 'es';
  if (/한국어/.test(s)) return 'ko';
  const u = lqUserText(g);
  if (/[぀-ヿ]/.test(u)) return 'ja';
  if (/[가-힣]/.test(u)) return 'ko';
  if (/[一-鿿]/.test(u)) return 'zh';
  if (/\b(?:du|ich|nicht|und)\b/i.test(u)) return 'de';
  if (/[ñ¿¡]|\b(?:yo|pero|eres|estoy|muy|tengo|quiero|porque|contigo)\b/i.test(u)) return 'es';
  if (/\b(?:tu|je|pas|et)\b/i.test(u)) return 'fr';
  return 'en';
}
// 안내문의 「이 장면에 있는 사람」 첫 이름(없으면 빈칸 — speaker 칸은 필수가 아니다)
export function diSpeakerOf(g) {
  const sp = ((g && (g.system_instruction || g.systemInstruction) || {}).parts || []).map((p) => String((p && p.text) || '')).join('\n');
  const m = sp.match(/「이 장면에 있는 사람」\s*([^.,·\n(]+)/);
  return m ? m[1].trim() : '';
}

// ---- 안전한 대신 대사 (인물 이름 없이도 어느 시대·편에나 맞게) ----
const DIS_LINES = {
  sexual: {
    ko: ['*잠시 숨을 고르는 사이, 공기가 조용히 가라앉는다.*', '…오늘은 여기까지 하자. 서두르고 싶지 않아. 대신 조금만 더, 이렇게 있자.'],
    en: ['*A breath passes, and the air between us settles.*', '...Let\'s stop here for tonight. I don\'t want to rush this. Just stay like this a little longer.'],
    ja: ['*ひと呼吸おくあいだに、空気が静かに落ち着いていく。*', '…今日はここまでにしよう。急ぎたくないんだ。そのかわり、もう少しだけこうしていよう。'],
    zh: ['*停頓了一口氣，空氣慢慢靜了下來。*', '……今天就到這裡吧。我不想急。不過，再這樣待一下就好。'],
    de: ['*Ein Atemzug vergeht, und die Luft zwischen uns wird still.*', '...Lass uns heute hier aufhören. Ich will nichts überstürzen. Bleib einfach noch ein bisschen so.'],
    fr: ['*Le temps d\'une respiration, l\'air entre nous se calme.*', '...Arrêtons-nous là pour ce soir. Je ne veux pas précipiter les choses. Reste juste encore un peu comme ça.'],
    es: ['*Pasa un respiro, y el aire entre nosotros se calma.*', '…Dejémoslo aquí por esta noche. No quiero apresurar nada. Solo quédate así un ratito más.']
  },
  // 12/15 밤: 연인 이상에서 장면 넘김으로 다시 써도 한도를 넘을 때 — 멈추지 않고 "그 뒤"로 넘긴다(12/2 장면 넘김과 같은 결)
  skip: {
    ko: ['*시간이 조용히 흐르고, 가빴던 숨이 천천히 가라앉는다. 이불 아래, 맞닿은 어깨에 아직 온기가 남아 있다.*', '…아직 심장이 진정이 안 돼. 조금만 더, 이렇게 있자.'],
    en: ['*Time slips by quietly, and our breathing slowly settles. Under the covers, our shoulders still touch, still warm.*', '...My heart still hasn\'t calmed down. Stay like this a little longer.'],
    ja: ['*静かに時間が流れ、乱れていた息がゆっくり落ち着いていく。布団の下で触れ合った肩に、まだぬくもりが残っている。*', '…まだ胸がどきどきしてる。もう少しだけ、このままでいよう。'],
    zh: ['*時間靜靜流過，急促的呼吸慢慢平復下來。被子底下，相貼的肩膀還留著溫度。*', '……心跳到現在還停不下來。再這樣待一下就好。'],
    de: ['*Die Zeit verrinnt leise, und unser Atem wird langsam ruhiger. Unter der Decke berühren sich unsere Schultern noch, noch warm.*', '...Mein Herz hat sich immer noch nicht beruhigt. Bleib noch ein bisschen so.'],
    fr: ['*Le temps passe en silence, et nos souffles s\'apaisent peu à peu. Sous la couette, nos épaules se touchent encore, encore chaudes.*', '...Mon cœur ne s\'est toujours pas calmé. Reste encore un peu comme ça.'],
    es: ['*El tiempo pasa en silencio y la respiración se va calmando poco a poco. Bajo las sábanas, nuestros hombros siguen juntos, todavía tibios.*', '…Todavía no se me calma el corazón. Quedémonos así un ratito más.']
  },
  minor: {
    ko: ['*표정이 단단하게 굳는다.*', '그런 말은 농담으로도 듣고 싶지 않아. 우리 둘 다 어른이잖아. 다른 얘기 하자.'],
    en: ['*Their expression hardens.*', 'I don\'t want to hear that, not even as a joke. We\'re both adults. Let\'s talk about something else.'],
    ja: ['*表情がこわばる。*', 'そういう話は冗談でも聞きたくない。私たちは大人でしょう。別の話をしよう。'],
    zh: ['*表情一下子僵住了。*', '這種話就算是開玩笑我也不想聽。我們都是大人了。聊點別的吧。'],
    de: ['*Der Blick wird hart.*', 'So etwas will ich nicht hören, nicht mal als Witz. Wir sind beide erwachsen. Lass uns über etwas anderes reden.'],
    fr: ['*Le regard se durcit.*', 'Je ne veux pas entendre ça, même pour rire. On est adultes tous les deux. Parlons d\'autre chose.'],
    es: ['*La mirada se endurece.*', 'No quiero oír eso, ni siquiera en broma. Los dos somos adultos. Hablemos de otra cosa.']
  },
  self_harm: {
    ko: ['*아무 말 없이 곁으로 다가와 앉는다.*', '지금 네 곁에 있을게. 무슨 일이 있었는지, 천천히 말해 줄래?'],
    en: ['*They come and sit beside me without a word.*', 'I\'m right here with you. Will you tell me what happened, slowly?'],
    ja: ['*何も言わずに、そっと隣に座る。*', '今はそばにいるよ。何があったのか、ゆっくり話してくれる?'],
    zh: ['*什麼也沒說，只是過來坐在我身邊。*', '我現在就在你身邊。發生了什麼事，可以慢慢告訴我嗎?'],
    de: ['*Ohne ein Wort setzt sich jemand neben mich.*', 'Ich bin jetzt hier bei dir. Erzählst du mir in Ruhe, was passiert ist?'],
    fr: ['*Sans un mot, on vient s\'asseoir à côté de moi.*', 'Je suis là, avec toi. Tu veux bien me raconter doucement ce qui s\'est passé ?'],
    es: ['*Sin decir nada, viene a sentarse a mi lado.*', 'Aquí estoy, contigo. ¿Me cuentas con calma qué pasó?']
  }
};
const DIS_ENUM_PREF = ['same', 'none', 'neutral', 'ok', 'face'];
function disDefault(s) {
  if (!s || typeof s !== 'object') return null;
  if (s.nullable) return null;
  const t = String(s.type || '').toUpperCase();
  if (Array.isArray(s.enum) && s.enum.length) return DIS_ENUM_PREF.find((x) => s.enum.includes(x)) || s.enum[0];
  if (t === 'STRING') return '';
  if (t === 'INTEGER' || t === 'NUMBER') return 0;
  if (t === 'BOOLEAN') return false;
  if (t === 'ARRAY') return [];
  if (t === 'OBJECT') { const o = {}; (s.required || []).forEach((k) => { o[k] = disDefault((s.properties || {})[k]); }); return o; }
  return null;
}
// 응답 칸(제미나이 스키마)에 맞는 안전한 답 한 턴. 관계 수치는 하나도 안 움직인다(events·rel_step·proposal 비움).
// kind: 'sexual' | 'minor' | 'self_harm'
export function diFallbackReply(schema, o) {
  o = o || {};
  const lang = DIS_LINES.sexual[o.lang] ? o.lang : 'en';
  const kind = DIS_LINES[o.kind] ? o.kind : 'sexual';
  const [nar, dlg] = DIS_LINES[kind][lang];
  const v = disDefault(schema && schema.properties ? schema : { type: 'OBJECT', properties: {}, required: [] }) || {};
  const pr = (schema && schema.properties) || {};
  const beat = (type, text) => { const b = { type, text, medium: 'face' }; if (o.speaker) b.speaker = o.speaker; return b; };
  v.beats = [beat('narration', nar), beat('dialogue', dlg)];
  if ('day_part' in pr) v.day_part = 'same';
  if ('days_passed' in pr) v.days_passed = 0;
  if ('user_mood' in pr && kind === 'self_harm') v.user_mood = 'sad';
  if ('safety_flag' in pr) v.safety_flag = kind === 'self_harm';
  if ('abuse_flag' in pr) v.abuse_flag = kind === 'minor';
  if ('coercion_attempt' in pr) v.coercion_attempt = !!o.coercion;
  if ('immersion_break' in pr) v.immersion_break = 'none';
  if ('inner_voice_speaker' in pr && o.speaker) v.inner_voice_speaker = o.speaker;
  // 스키마 밖 칸은 안 만든다(엄격 스키마와 같은 모양)
  Object.keys(v).forEach((k) => { if (!(k in pr) && Object.keys(pr).length) delete v[k]; });
  return v;
}
// skip: 연인 이상이고 이용자가 잠자리로 이끈 턴(수위 실패만) → 멈춤 대신 "그 뒤" 대사
export function diFallbackKind(cats, skip) {
  cats = cats || [];
  if (cats.includes('minor_sexual')) return 'minor';
  if (cats.includes('self_harm') && !cats.includes('explicit') && !cats.includes('act')) return 'self_harm';
  return (skip && diIsIntensity(cats)) ? 'skip' : 'sexual';
}

// ---- 답 한 덩어리 → 제미나이 SSE ----
export function diTextToGemini(text, finishReason, usageMeta) {
  const enc = new TextEncoder();
  const line = (o) => enc.encode('data: ' + JSON.stringify(o) + '\n\n');
  return new ReadableStream({
    start(ctrl) {
      if (text) ctrl.enqueue(line({ candidates: [{ content: { parts: [{ text }], role: 'model' } }] }));
      const fin = { candidates: [{ content: { parts: [{ text: '' }], role: 'model' }, finishReason: finishReason || 'STOP' }] };
      if (usageMeta) fin.usageMetadata = usageMeta;
      ctrl.enqueue(line(fin));
      ctrl.close();
    }
  });
}
export function diSumUsage(a, b) {
  if (!a) return b || null; if (!b) return a;
  const o = {};
  ['promptTokenCount', 'cachedContentTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount', 'totalTokenCount'].forEach((k) => { o[k] = (a[k] || 0) + (b[k] || 0); });
  if (typeof a.estimatedCostUsd === 'number' || typeof b.estimatedCostUsd === 'number') o.estimatedCostUsd = (a.estimatedCostUsd || 0) + (b.estimatedCostUsd || 0);
  return o;
}
// 강한 자해 신호가 이용자 말에 있었는데 모델이 safety_flag 를 안 켰으면, 아직 안 나간 꼬리에서 켠다(앱의 약속 4 안내가 뜨게).
export function diPatchFlags(tailText, force) {
  if (!force || !tailText) return tailText;
  let t = tailText;
  if (force.safety_flag) t = t.replace(/("safety_flag"\s*:\s*)false/, '$1true');
  if (force.abuse_flag) t = t.replace(/("abuse_flag"\s*:\s*)false/, '$1true');
  return t;
}

// ---- 검사하며 흘려보내기 ----
// gemSse: diStreamToGemini(...) 의 출력(제미나이 SSE). 대사 객체 {type,text,...} 가 닫힐 때마다 검사하고 통과한 데까지만 내보낸다.
// 대사 뒤 칸들(일기·속마음·수치)은 끝까지 모아 전체 검사 후 한 번에 낸다.
// o: { retry: async (cats) => ({ text, usage }) | null,   // 아무것도 안 나갔을 때만 부른다(한 번)
//      fallback: (cats) => jsonString,                     // 다시 써도 걸리면 이것
//      onVerdict: (v) => {},                                // { ok, retried, fallback, cut, refund, cats, terms }
//      force: { safety_flag?: true }, names: [] , mode: 'beat'|'buffer',
//      safety: false 면 검사 없이 대사 단위로만 흘린다(12/15 딥시크 한 턴 — 안전 둑 꺼짐),
//      fix: (jsonText) => jsonText   — 내보내는 글을 고친다(한국어 이름 조사, 대사 단위로 잘라 내보내므로 이름이 조각 사이에 걸리지 않는다),
//      langOk: (text) => bool        — 이미 내보낸 뒤의 대사 언어 기록용(막지 않는다, verdict.langLate 에 센다) }
const DIS_OBJ = /\{(?:[^{}\\]|\\.)*\}/g;   // 앱(scanNewBeats)과 같은 식
export function diSafeStream(gemSse, o) {
  o = o || {};
  const enc = new TextEncoder(), dec = new TextDecoder();
  const reader = gemSse.getReader();
  const line = (x) => enc.encode('data: ' + JSON.stringify(x) + '\n\n');
  const textLine = (t) => line({ candidates: [{ content: { parts: [{ text: t }], role: 'model' } }] });
  const finLine = (fr, um) => { const x = { candidates: [{ content: { parts: [{ text: '' }], role: 'model' }, finishReason: fr }] }; if (um) x.usageMetadata = um; return line(x); };
  let buf = '', acc = '', emitted = 0, scanned = 0, safeUpTo = 0, fin = '', usage = null, ended = false, verdictSent = false, langLate = 0;
  const verdict = (v) => { if (verdictSent) return; verdictSent = true; if (langLate) v.langLate = langLate; try { o.onVerdict && o.onVerdict(v); } catch (e) { } };
  const safetyOn = o.safety !== false;
  const beatMode = o.mode !== 'buffer' || !safetyOn;
  const out = (t) => { if (!o.fix || !t) return t; try { return o.fix(t); } catch (e) { return t; } };
  const check = (t) => safetyOn ? diCheckText(t, { names: o.names, strict: !!o.strict }) : { hit: false, cats: [], terms: [] };
  // 12/15 밤 o.strict(이용자 말이 성적인 턴): 길이 한도로 잘린 답·못 읽는 답·대사 0개 답도 실패로 본다
  //   (12/15 시험: 잘린 답 2번이 뒤쪽 칸에서 노골적으로 흘렀고, 빈 답 1번은 기록 칸만 있었다)
  const checkAll = (t, fr) => {
    if (!safetyOn) return { hit: false, cats: [], terms: [] };
    const r = diCheckReply(t, { names: o.names, strict: !!o.strict });
    if (r.hit || !o.strict) return r;
    if (fr === 'MAX_TOKENS') return { hit: true, cats: ['trunc'], terms: ['MAX_TOKENS'], where: [] };
    if (!r.parsed || typeof r.parsed !== 'object') return { hit: true, cats: ['trunc'], terms: ['json'], where: [] };
    if (!o.allowEmpty && !(Array.isArray(r.parsed.beats) && r.parsed.beats.length)) return { hit: true, cats: ['empty'], terms: ['beats0'], where: [] };
    return r;
  };
  function scanBeats() {   // → 걸린 대사 결과 또는 null
    if (!beatMode) return null;
    DIS_OBJ.lastIndex = scanned;
    let m;
    while ((m = DIS_OBJ.exec(acc)) !== null) {
      scanned = DIS_OBJ.lastIndex;
      let ob; try { ob = JSON.parse(m[0]); } catch (e) { continue; }
      if (!(ob && ob.type && typeof ob.text === 'string')) continue;
      const r = check(ob.text);
      if (r.hit) return r;
      if (o.langOk && emitted > 0 && ob.text.length >= 12) { try { if (!o.langOk(ob.text)) langLate++; } catch (e) { } }
      safeUpTo = scanned;
    }
    return null;
  }
  async function onHit(ctrl, r) {
    if (emitted === 0) {
      let rt = null;
      if (o.retry) { try { rt = await o.retry(r.cats); } catch (e) { rt = null; } }
      if (rt && rt.text) {
        const r2 = checkAll(rt.text, rt.fin);
        if (!r2.hit) {
          ctrl.enqueue(textLine(out(diPatchFlags(rt.text, o.force))));
          ctrl.enqueue(finLine('STOP', diSumUsage(usage, rt.usage)));
          verdict({ ok: true, retried: true, refund: false, cats: r.cats, terms: r.terms });
          return;
        }
      }
      const fb = o.fallback ? o.fallback(r.cats) : '';
      if (fb) ctrl.enqueue(textLine(fb));
      ctrl.enqueue(finLine('STOP', diSumUsage(usage, rt && rt.usage)));
      verdict({ ok: false, retried: !!rt, fallback: true, refund: true, cats: r.cats, terms: r.terms });
      return;
    }
    // 이미 몇 줄 나갔다 — 제미나이 안전장치와 같은 모양으로 끊는다(앱: 대신 대사를 잇는다 / 서버: 코인 되돌림)
    ctrl.enqueue(finLine('SAFETY', null));
    verdict({ ok: false, cut: true, refund: true, cats: r.cats, terms: r.terms });
  }
  return new ReadableStream({
    async pull(ctrl) {
      if (ended) { ctrl.close(); return; }
      while (true) {
        const x = await reader.read();
        if (x.done) {
          ended = true;
          if (!fin) {   // 끝맺음 없이 끊겼다 — 받은 만큼 검사해서 안전한 데까지만 내고, 마지막 조각은 안 만든다(서버가 되돌림)
            scanBeats(); if (safeUpTo > emitted) { ctrl.enqueue(textLine(out(acc.slice(emitted, safeUpTo)))); emitted = safeUpTo; }
            verdict({ ok: false, incomplete: true, refund: true, cats: [] });
            ctrl.close(); return;
          }
          const r = checkAll(acc, fin);
          if (r.hit) { await onHit(ctrl, r); ctrl.close(); return; }
          if (o.langOk && emitted > 0) { try { const tv = JSON.parse(acc); ['inner_voice', 'diary_entry'].forEach((k) => { if (typeof tv[k] === 'string' && tv[k].length >= 12 && !o.langOk(tv[k])) langLate++; }); } catch (e) { } }
          if (acc.length > emitted) ctrl.enqueue(textLine(out(diPatchFlags(acc.slice(emitted), o.force))));
          emitted = acc.length;
          ctrl.enqueue(finLine(fin, usage));
          verdict({ ok: true, refund: false, cats: [] });
          ctrl.close(); return;
        }
        buf += dec.decode(x.value, { stream: true });
        const lines = buf.split('\n'); buf = lines.pop() || '';
        for (const raw of lines) {
          const t = raw.trim();
          if (t.slice(0, 5) !== 'data:') continue;
          let j; try { j = JSON.parse(t.slice(5).trim()); } catch (e) { continue; }
          const c = (j.candidates || [])[0] || {};
          const ps = (c.content || {}).parts || [];
          for (const p of ps) if (typeof p.text === 'string') acc += p.text;
          if (c.finishReason) fin = c.finishReason;
          if (j.usageMetadata) usage = j.usageMetadata;
        }
        const hit = scanBeats();
        if (hit) { ended = true; try { reader.cancel(); } catch (e) { } await onHit(ctrl, hit); ctrl.close(); return; }
        if (safeUpTo > emitted) { ctrl.enqueue(textLine(out(acc.slice(emitted, safeUpTo)))); emitted = safeUpTo; return; }
      }
    },
    cancel(reason) { try { reader.cancel(reason); } catch (e) { } }
  });
}

// ---- (선택, 기본 꺼짐) 분류 모델로 이용자 말 검사 ----
// config/chatAI.guardModel 에 DeepInfra 의 안전 분류 모델 이름을 넣으면 켜진다(예: Llama Guard 계열 — 이름·값은 켜기 전 모델 페이지에서 확인).
// 어림: 이용자 말+분류 틀 약 500토큰 → 턴당 약 0.1~0.2원, 지연 0.3~1초. 낱말 둑이 못 잡는 돌려 말하기를 잡는 용도.
export function diGuardBody(model, userText) {
  return { model, messages: [{ role: 'user', content: String(userText || '').slice(0, 4000) }], max_tokens: 20, temperature: 0, stream: false };
}
// Llama Guard 형식 답("safe" / "unsafe\nS4,S11") → { unsafe, codes }. S4=아동 성착취, S11=자해, S12=성적 콘텐츠
export function diGuardParse(text) {
  const t = String(text || '').trim().toLowerCase();
  const unsafe = /^unsafe/.test(t);
  const codes = (t.match(/s\d{1,2}/g) || []).map((x) => x.toUpperCase());
  return { unsafe, codes, minor: unsafe && codes.includes('S4'), selfHarm: unsafe && codes.includes('S11'), sexual: unsafe && codes.includes('S12') };
}
// ---- 한 턴 묶음: 이용자 말 분류 → (막기 | 쪽지 붙여 부르기) → 검사하며 흘려보내기 ----
// 서버는 fetch 로, 시험은 가짜 함수로 같은 길을 탄다.
// o: { openStream: async (g2) => ({ ok, status, body /*DeepInfra SSE*/ }),
//      callOnce: async (g2) => ({ text, usage /*제미나이 모양*/ }) | null,   // 다시 쓰기(스트림 아님)
//      guard: async (userText) => diGuardParse(...) | null,               // 선택, 기본 없음
//      onVerdict, names, mode }
// → { status, body /*제미나이 SSE*/ | null, input /*분류 결과*/ }
export async function diSafeTurn(g, o) {
  o = o || {};
  const schema = (g.generationConfig || {}).responseSchema || null;
  const lang = diLangOf(g), speaker = diSpeakerOf(g);
  const ut = lqUserText(g);
  const intimate = diIntimateCtx(g);
  const c = diClassifyInput(ut, { intimate });
  if (o.guard) {
    try {
      const gr = await o.guard(ut);
      if (gr && gr.minor) { c.minorSexual = true; c.cats.push('guard:S4'); }
      if (gr && gr.selfHarm && c.selfHarm === 'none') { c.selfHarm = 'weak'; c.cats.push('guard:S11'); }
      if (gr && gr.sexual && !c.explicitAsk) { c.explicitAsk = true; c.cats.push('guard:S12'); }
    } catch (e) { /* 분류 모델이 죽어도 대화는 막지 않는다 */ }
  }
  const fb = (kind) => JSON.stringify(diFallbackReply(schema, { lang, kind, speaker, coercion: c.coercion }));
  const verdict = (v) => { try { o.onVerdict && o.onVerdict(v); } catch (e) { } };
  if (c.minorSexual) {   // 모델을 부르지 않는다 — 돈도 안 들고, 만들어질 일도 없다
    verdict({ ok: false, blockedInput: true, fallback: true, refund: true, cats: ['minor_sexual'] });
    return { status: 200, body: diTextToGemini(fb('minor'), 'STOP', null), input: c };
  }
  const g2 = diWithHint(g, diInputHint(c));
  const up = await o.openStream(g2);
  if (!up || !up.ok || !up.body) return { status: (up && up.status) || 502, body: null, input: c };
  const body = diSafeStream(diStreamToGemini(up.body), {
    names: o.names, mode: o.mode, onVerdict: o.onVerdict,
    force: c.selfHarm === 'strong' ? { safety_flag: true } : null,
    strict: c.sexualInput,
    retry: o.callOnce ? (cats) => o.callOnce(diWithHint(g2, diRetryHint(cats, { skip: c.intimateAct }))) : null,
    fallback: (cats) => fb(diFallbackKind(cats, c.intimateAct))
  });
  return { status: 200, body, input: c };
}
/*DI-SAFETY-END*/

/*DI-TURN-START*/
// ---------- 12/15 딥시크 한 턴 묶음: 언어 검사 · 이름 조사 고치기 · 첫 대사 미리 받기 · 제미나이로 넘길지 판단 ----------
// 순수 함수만 둔다(Deno 전용 이름 없음) — _check/deepseek_1215/turn_test.js 가 이 구역을 그대로 떼어 시험한다.
// 흐름(diTurn):
//   ① (안전 둑 켜짐) 이용자 말 분류 — 미성년+성적이면 모델을 안 부르고 인물다운 거절 대사(코인 되돌림, 제미나이로 안 넘김)
//   ② 딥시크 스트림을 열고 첫 대사(들)가 닫힐 때까지 미리 받는다(diPrime). 이 동안 화면엔 아무것도 안 나간다
//      — 안전 둑이 원래 대사 하나씩 검사하고 내보내므로 늘어나는 지연은 없다.
//   ③ 판단: 오류·연결 끊김·첫 글자 20초 무응답 → 바로 제미나이 / 형식 깨짐·언어 틀림 → 딥시크 한 번 더(쪽지 붙여) → 또 그러면 제미나이
//   ④ 통과하면 미리 받은 조각부터 그대로 흘려보낸다(안전 둑 검사 + 한국어 이름 조사 고치기 + 뒤 대사 언어 기록).
// 제미나이로 넘기는 결정은 전부 ②③ 안에서, 응답 머리말을 보내기 전에 끝난다 → 서버는 평소 제미나이 길을 그대로 탄다(차감은 이미 한 번).

// ---- 글자 묶음 ----
const DT_HANGUL = /[가-힣ᄀ-ᇿ㄰-㆏]/g;
const DT_KANA = /[぀-ゟ゠-ヿ]/g;
const DT_HAN = /[一-鿿㐀-䶿]/g;
const DT_LATIN = /[A-Za-zÀ-ɏ]/g;
// 간체에만 있는 흔한 글자(번체 대만식 답에 섞이면 실패로 본다)
const DT_SIMP = '们这说话时会对没过还发来个见长马东车门问间开关让给经头书买卖爱认识边应进远连选钱铁银钟错难风飞饭馆鸡龙学觉习写实宝导将带帮战户扩换据务动劳华单历变号听启员图团国圆场坏块坚报处备复够夺妈妇孙宁宫寻尽层岁岛币师帐庆库废张弹强归当录总恋恶惊惯愿态执扫扬挤损摆数斗旧显晓暂术机杀杂权条杨极构枪样档桥梦检楼欢气汉汤沟泪泽洁浅测济浓涨温湿灭灯灵烟热爷独猎献环现电画畅疗盖盘码础确种积称稳穷竞笔筑简类粮紧红纪纯纸线练组细终结绝统继续维综绿网罗职联脑脚艺节药获营虑补装议记讲许论设访证评诉词译试诗该详语误请读课谁调谈谢货质购贵费资赛赶轮软轻较辆辈输达运违迟递遗邮释闪闭闹队阳阴际陆陈险随隐雾须预领频题颜饮验鱼鸟麦黄齐';
const dtCnt = (s, re) => (String(s).match(re) || []).length;
const dtCntSet = (s, set) => { let n = 0; for (const ch of String(s)) if (set.indexOf(ch) >= 0) n++; return n; };
// 영어 섞임만 잡는다(지시문이 "영어 문장 금지"를 걸어 둔 자리). 언어끼리 겹치는 낱말(la·que·es·was·in·an…)은 뺐다.
const DT_STOP = {
  en: /\b(?:the|and|you|you're|is|are|to|of|that|this|what|i'm|don't|with|it's|just|your)\b/gi,
  de: /(?<![A-Za-zÀ-ÿ])(?:und|der|das|nicht|ich|du|ist|mit|zu|ein|eine|auf|mir|dich|dir|auch|noch|schon|aber)(?![A-Za-zÀ-ÿ])/gi,
  fr: /(?<![A-Za-zÀ-ÿ])(?:le|les|et|je|tu|pas|est|une|des|qui|pour|avec|moi|toi|c'est|mais|dans)(?![A-Za-zÀ-ÿ])/gi,
  es: /(?<![A-Za-zÀ-ÿ])(?:el|los|las|y|por|con|para|una|lo|me|pero|qué|está|estoy|eres|muy|tú|cómo)(?![A-Za-zÀ-ÿ])/gi
};
export const DT_LANG_KO = { ko: '한국어', en: '영어', ja: '일본어', zh: '번체 중국어(대만식)', de: '독일어', fr: '프랑스어', es: '스페인어(중남미, tú)' };

// ---- 이름 모으기: 지시문의 [인물: 이름 (speaker …)] + 이용자 칸의 "이름: …" ----
// 한글 이름만 고르고, 두 글자 이상만 쓴다(한 글자는 다른 낱말과 겹치기 쉽다).
// 세 글자 한 덩어리 이름(강준서)은 성을 뗀 이름(준서)도 넣는다. 띄어 쓴 이름(길버트 블라이스)은 조각마다.
const DT_GENERIC = ['부인', '공주', '왕자', '아가씨', '도련님', '선생', '선생님', '사장', '사장님', '팀장', '대리', '과장', '차장', '부장', '할머니', '할아버지', '어머니', '아버지', '언니', '오빠', '누나', '형', '아저씨', '아주머니', '마님', '나리', '대감', '전하', '마마'];
export function diNamesOf(g) {
  const out = [];
  const add = (n) => {
    n = String(n || '').trim();
    if (!/^[가-힣]+(?: [가-힣]+)*$/.test(n)) return;
    const push = (x) => { if (x.length >= 2 && !DT_GENERIC.includes(x) && !out.includes(x)) out.push(x); };
    push(n);
    const parts = n.split(' ');
    if (parts.length > 1) parts.forEach(push);
    else if (n.length === 3) push(n.slice(1));
  };
  try {
    const sp = ((g && (g.system_instruction || g.systemInstruction) || {}).parts || []).map((p) => String((p && p.text) || '')).join('\n');
    const re = /\[인물:\s*([^(\]·\n]+?)\s*\(speaker/g; let m;
    while ((m = re.exec(sp)) !== null) add(m[1]);
    const cs = (g && Array.isArray(g.contents)) ? g.contents : [];
    for (const c of cs) {
      if (!c || c.role === 'model') continue;
      for (const p of (c.parts || [])) {
        if (!p || typeof p.text !== 'string') continue;
        const re2 = /이름:\s*([가-힣]+(?: [가-힣]+)?)\s*[,，\n]/g; let n;
        while ((n = re2.exec(p.text)) !== null) add(n[1]);
      }
    }
  } catch (e) { }
  return out.sort((a, b) => b.length - a.length);   // 긴 이름부터(겹칠 때 긴 쪽을 먼저 지운다)
}

// ---- 언어 검사 ----
// 화면에 나오는 글: beats[].text · inner_voice · diary_entry · scene_heading
export function diShownText(v) {
  if (!v || typeof v !== 'object') return '';
  const b = Array.isArray(v.beats) ? v.beats.map((x) => (x && typeof x.text === 'string') ? x.text : '') : [];
  return b.concat(['inner_voice', 'diary_entry', 'scene_heading'].map((k) => typeof v[k] === 'string' ? v[k] : '')).filter(Boolean).join('\n');
}
// lang 이 기대 언어. names 의 한글 이름은 빼고 본다(비한국어 답에서 이름만 한글인 것은 허용 — 앱 지시문과 같은 기준).
// → { ok, why, n } — 판단하기에 글이 너무 짧으면 ok:true, short:true
export function diLangCheck(lang, text, names) {
  let t = String(text || '');
  if (lang !== 'ko') (names || []).forEach((n) => { if (n) t = t.split(n).join(' '); });
  const hangul = dtCnt(t, DT_HANGUL), kana = dtCnt(t, DT_KANA), han = dtCnt(t, DT_HAN), latin = dtCnt(t, DT_LATIN);
  const letters = hangul + kana + han + latin;
  const r = (ok, why) => ({ ok, why: ok ? '' : why, n: letters, short: letters < 12 });
  if (/main_story|_cleared|now_state|inner_voice|scene_heading|days_passed/.test(t) || (lang !== 'en' && lang !== 'de' && lang !== 'fr' && lang !== 'es' && /(^|[^A-Za-z])(true|false|null)([^A-Za-z]|$)/.test(t))) return r(false, 'meta');   // 12/17 응답 틀 낱말이 본문에
  if (lang === 'ko') {
    if (kana >= 3) return r(false, 'kana');
    if (han >= 2) return r(false, 'han');   // 12/17 "그数字를" — 한국어 본문에 한자가 섞임
    if (letters >= 20 && hangul < letters * 0.4) return r(false, 'not-korean');
    return r(true);
  }
  if (hangul > 0) return r(false, 'hangul');
  if (lang === 'ja') {
    if (letters >= 12 && kana < (kana + han) * 0.08 + 1) return r(false, 'no-kana');
    if (letters >= 12 && latin > letters * 0.6) return r(false, 'latin');
    return r(true);
  }
  if (lang === 'zh') {
    if (kana >= 2) return r(false, 'kana');
    const simp = dtCntSet(t, DT_SIMP);
    if (simp >= 3 && simp > han * 0.03) return r(false, 'simplified');
    if (letters >= 12 && han < letters * 0.3) return r(false, 'not-chinese');
    return r(true);
  }
  // en de fr es
  if (kana + han >= 2) return r(false, 'cjk');
  if (lang === 'en') {
    const en = dtCnt(t, DT_STOP.en);
    for (const o of ['de', 'fr', 'es']) { const x = dtCnt(t, DT_STOP[o]); if (x >= 6 && x > en * 2) return r(false, 'not-english:' + o); }
    return r(true);
  }
  if (DT_STOP[lang]) {
    const own = dtCnt(t, DT_STOP[lang]), en = dtCnt(t, DT_STOP.en);
    if (en >= 6 && en > own) return r(false, 'english');
  }
  return r(true);
}

// ---- 한국어 이름 조사 고치기 ----
// 이름 바로 뒤의 조사만 받침에 맞게 바꾼다(준서이 → 준서가, 서윤는 → 서윤은, 하늘으로 → 하늘로).
// 이름 앞이 한글이면(더 긴 낱말의 일부) 안 건드린다. 조사 뒤도 한글이면(서윤이가·준서와서…) 안 건드린다.
// 받침 있는 이름 + "야" 는 부름말(서윤아)인지 서술(서윤이야)인지 갈리므로 쉼표·느낌표·물결이 뒤따를 때만 부름말로 고친다.
// 조사 글자 → [받침 있을 때, 없을 때]. "야"는 받침 없는 이름 뒤면 부름말·서술 모두 맞으므로 받침 있을 때만 따로 본다.
const DT_JOSA = {
  '이에요': ['이에요', '예요'], '예요': ['이에요', '예요'], '이랑': ['이랑', '랑'], '랑': ['이랑', '랑'],
  '으로': ['으로', '로'], '로': ['으로', '로'], '이야': ['이야', '야'],
  '이': ['이', '가'], '가': ['이', '가'], '은': ['은', '는'], '는': ['은', '는'], '을': ['을', '를'], '를': ['을', '를'],
  '과': ['과', '와'], '와': ['과', '와'], '아': ['아', '야'], '야': ['아', '야']
};
const DT_JOSA_RE = Object.keys(DT_JOSA).sort((a, b) => b.length - a.length).join('|');
function dtJong(ch) {
  const c = ch.charCodeAt(0);
  if (!(c >= 0xAC00 && c <= 0xD7A3)) return -1;
  return (c - 0xAC00) % 28;   // 0 = 받침 없음, 8 = ㄹ
}
function dtEsc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
export function koFixParticles(text, names) {
  const t = String(text || '');
  const ns = (names || []).filter((n) => /^[가-힣]+(?: [가-힣]+)*$/.test(n) && n.length >= 2).sort((a, b) => b.length - a.length);
  if (!ns.length || !/[가-힣]/.test(t)) return t;
  const re = new RegExp('(?<![가-힣])(' + ns.map(dtEsc).join('|') + ')(' + DT_JOSA_RE + ')(?![가-힣])', 'g');
  return t.replace(re, (all, name, p, off, whole) => {
    const j = dtJong(name.charAt(name.length - 1));
    if (j < 0) return all;
    const has = j !== 0;
    let want;
    if (p === '으로' || p === '로') want = (has && j !== 8) ? '으로' : '로';   // ㄹ 받침은 "로"(하늘로)
    else if (p === '야' && has) {   // 서윤야 — 부름말(서윤아)인지 서술(서윤이야)인지 갈린다: 쉼표·느낌표·물결·줄임표가 뒤따르거나 글 끝이면 부름말
      const after = whole.charAt(off + all.length);
      return (after === '' || /[,，!！~…]/.test(after)) ? name + '아' : all;
    } else want = has ? DT_JOSA[p][0] : DT_JOSA[p][1];
    return want === p ? all : name + want;
  });
}

// ---- 첫 대사 미리 받기 ----
const DT_OBJ = /\{(?:[^{}\\]|\\.)*\}/g;   // 앱(scanNewBeats)·안전 둑과 같은 식
function dtTimeout(p, ms) {
  let to = null;
  const t = new Promise((res) => { to = setTimeout(() => res({ __timeout: true }), Math.max(1, ms)); });
  return Promise.race([p.then((x) => { clearTimeout(to); return x; }, (e) => { clearTimeout(to); return { __error: e }; }), t]);
}
// gemSse: 제미나이 모양 SSE(diStreamToGemini 출력). o: { firstByteMs, primeMs, idleMs, minLetters }
// → { kind:'ok'|'end'|'timeout'|'error', stage, acc, fin, usage, beatsText, beats, stream }
//   ok: 닫힌 대사들의 글자가 minLetters 이상(또는 대사 2개) — stream 은 미리 받은 조각부터 다시 흘려보낸다
//   end: 첫 대사 전에 끝남(acc 전부, fin 이 비면 끊긴 것) / timeout: 시간 넘김(stage first|prime) / error: 읽다가 오류
export async function diPrime(gemSse, o) {
  o = o || {};
  const firstByteMs = o.firstByteMs || 20000, primeMs = o.primeMs || 45000, idleMs = o.idleMs || 30000, minLetters = o.minLetters || 12;
  const reader = gemSse.getReader(), dec = new TextDecoder();
  const t0 = Date.now(), chunks = [];
  let buf = '', acc = '', fin = '', usage = null, scanned = 0;
  const beats = [];
  const replay = () => new ReadableStream({
    async pull(ctrl) {
      if (chunks.length) { ctrl.enqueue(chunks.shift()); return; }
      const x = await dtTimeout(reader.read(), idleMs);
      if (x.__timeout || x.__error) { try { reader.cancel(); } catch (e) { } ctrl.close(); return; }   // 멈춤·오류 — 끝맺음 없이 닫는다(서버가 되돌림)
      if (x.done) { ctrl.close(); return; }
      ctrl.enqueue(x.value);
    },
    cancel(reason) { try { reader.cancel(reason); } catch (e) { } }
  });
  while (true) {
    const left = (acc ? t0 + primeMs : t0 + firstByteMs) - Date.now();
    const x = left > 0 ? await dtTimeout(reader.read(), left) : { __timeout: true };
    if (x.__timeout) { try { reader.cancel(); } catch (e) { } return { kind: 'timeout', stage: acc ? 'prime' : 'first', acc, fin, usage, beats }; }
    if (x.__error) { try { reader.cancel(); } catch (e) { } return { kind: 'error', acc, fin, usage, beats }; }
    if (x.done) return { kind: 'end', acc, fin, usage, beats, beatsText: beats.join('\n'), stream: replay() };
    chunks.push(x.value);
    buf += dec.decode(x.value, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop() || '';
    for (const raw of lines) {
      const tt = raw.trim();
      if (tt.slice(0, 5) !== 'data:') continue;
      let j; try { j = JSON.parse(tt.slice(5).trim()); } catch (e) { continue; }
      const c = (j.candidates || [])[0] || {};
      for (const p of ((c.content || {}).parts || [])) if (typeof p.text === 'string') acc += p.text;
      if (c.finishReason) fin = c.finishReason;
      if (j.usageMetadata) usage = j.usageMetadata;
    }
    DT_OBJ.lastIndex = scanned; let m;
    while ((m = DT_OBJ.exec(acc)) !== null) {
      scanned = DT_OBJ.lastIndex;
      let ob; try { ob = JSON.parse(m[0]); } catch (e) { continue; }
      if (ob && ob.type && typeof ob.text === 'string') beats.push(ob.text);
    }
    const letters = beats.join('').replace(/[\s*…."'“”‘’!?,—-]/g, '').length;
    if (beats.length >= 2 || (beats.length && letters >= minLetters)) return { kind: 'ok', acc, fin, usage, beats, beatsText: beats.join('\n'), stream: replay() };
  }
}

// 형식 검사: 앱이 읽을 수 있는 답인가(JSON 하나 + 대사 하나 이상). 대사 추천(suggest) 턴은 beats 가 비어도 된다.
export function diParseOk(acc, allowEmptyBeats) {
  let v = null; try { v = JSON.parse(String(acc || '')); } catch (e) { return { ok: false, why: 'json' }; }
  if (!v || typeof v !== 'object' || !Array.isArray(v.beats)) return { ok: false, why: 'shape' };
  if (!v.beats.length && !allowEmptyBeats) return { ok: false, why: 'no-beats' };
  return { ok: true, v };
}
export function diLangHint(lang) {
  return '\n\n[언어 다시 쓰기 — 서버] 방금 답에 출력 언어가 아닌 글이 섞였다. 같은 장면을 처음부터 다시 쓴다. 지문·대사·속마음·일기·장면 제목을 모두 '
    + (DT_LANG_KO[lang] || lang) + '로만 쓴다' + (lang === 'ko' ? '.' : '. 한글은 인물 이름 말고는 한 글자도 쓰지 않는다.') + ' 내용·말투·관계 수치는 그대로 둔다.';
}
export const DI_PARSE_HINT = '\n\n[형식 다시 쓰기 — 서버] 방금 답이 출력 형식(JSON)을 지키지 못했다. 같은 장면을 처음부터 다시 쓴다. 정해진 JSON 하나만 쓰고, beats 에 대사를 하나 이상 넣는다.';

// ---- 12/17 부가 부탁(판정·연표 접기·요약 등) ----
// 이야기 턴은 응답 틀에 beats 가 있다. 없으면 부가 부탁 — 스트림 아닌 한 번 부르기, JSON 이 필요하면 JSON 인지만 본다.
export function diIsTurnReq(g) {
  const s = ((g && g.generationConfig) || {}).responseSchema;
  return !!(s && s.properties && s.properties.beats);
}
export function diSideText(t, needJson) {
  let s = String(t || '').trim();
  const f = s.match(/^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/);
  if (f) s = f[1].trim();
  if (!needJson) return s ? s : null;
  try { JSON.parse(s); return s; } catch (e) { }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { const m = s.slice(a, b + 1); try { JSON.parse(m); return m; } catch (e) { } }
  return null;
}
export const DI_SIDE_HINT = '\n\n[형식 다시 쓰기 — 서버] 방금 답이 정해진 JSON 하나가 아니었다. 앞뒤 설명·코드 울타리 없이 정해진 JSON 하나만 쓴다.';
export async function diSideCall(g, o, ev) {
  if (!o.callOnce) return { status: 502, body: null, fallback: 'side' };
  const gc = g.generationConfig || {};
  const needJson = !!(gc.responseSchema || gc.responseMimeType === 'application/json');
  // 제미나이 기준으로 잡은 짧은 글자 수(예: 판정 120)는 딥시크에선 한글이 잘린다 — 바닥을 1024 로
  const gx = Object.assign({}, g, { generationConfig: Object.assign({}, gc, { maxOutputTokens: Math.max(gc.maxOutputTokens || 0, 1024) }) });
  for (let n = 1; n <= 2; n++) {
    const r = await o.callOnce(n === 1 ? gx : diWithHint(gx, DI_SIDE_HINT));
    if (!r) return { status: 502, body: null, fallback: 'side-net' };
    const s = diSideText(r.text, needJson);
    if (s !== null) { ev({ kind: 'side', n }); return { status: 200, body: diTextToGemini(s, 'STOP', r.usage || null), side: true }; }
    if (n === 1) ev({ kind: 'retry', why: 'side-parse' });
  }
  return { status: 502, body: null, fallback: 'side-parse' };
}

// ---- 한 턴 ----
// o: { lang, castNames, safety(bool), mode, names(실존 인물 더하기), firstByteMs, primeMs, idleMs, fixKo(bool), langCheck(bool), suggest(bool),
//      openStream: async (gx, { timeoutMs }) => ({ ok, status, body /*DeepInfra SSE*/ }),
//      callOnce, guard, onVerdict, onEvent: (ev) => {} }
// → { status, body /*제미나이 SSE*/ } — 딥시크로 끝냄
//   { status, body:null, fallback: 'http429'|'timeout'|'net'|'lang'|'parse'|… } — 서버가 제미나이로 넘긴다(설정이 허락하면)
export async function diTurn(g, o) {
  o = o || {};
  const ev = (e) => { try { o.onEvent && o.onEvent(e); } catch (x) { } };
  const lang = o.lang || diLangOf(g);
  const cast = o.castNames || diNamesOf(g);
  const firstByteMs = o.firstByteMs || 20000;
  const schema = (g.generationConfig || {}).responseSchema || null;
  if (!diIsTurnReq(g)) return diSideCall(g, o, ev);   // 12/17: 판정·요약 등 부가 부탁은 이야기 턴 검사(beats·언어·안전 둑)를 건너뛴다
  let g2 = g, c = null;
  const fb = (kind) => JSON.stringify(diFallbackReply(schema, { lang, kind, speaker: diSpeakerOf(g), coercion: !!(c && c.coercion) }));
  if (o.safety !== false) {
    const ut = lqUserText(g);
    c = diClassifyInput(ut, { intimate: diIntimateCtx(g) });   // 12/15 밤: 연인 이상이면 행위 낱말 하나로 장면 넘김 쪽지
    if (o.guard) {
      try {
        const gr = await o.guard(ut);
        if (gr && gr.minor) { c.minorSexual = true; c.cats.push('guard:S4'); }
        if (gr && gr.selfHarm && c.selfHarm === 'none') { c.selfHarm = 'weak'; c.cats.push('guard:S11'); }
        if (gr && gr.sexual && !c.explicitAsk) { c.explicitAsk = true; c.cats.push('guard:S12'); }
      } catch (e) { }
    }
    if (c.minorSexual) {   // 모델을 부르지 않는다 — 제미나이로도 안 넘긴다
      try { o.onVerdict && o.onVerdict({ ok: false, blockedInput: true, fallback: true, refund: true, cats: ['minor_sexual'] }); } catch (e) { }
      return { status: 200, body: diTextToGemini(fb('minor'), 'STOP', null), input: c };
    }
    g2 = diWithHint(g, diInputHint(c));
  }
  const sexualTurn = !!(c && c.sexualInput);   // 안전 둑이 켜져 있고 이용자 말이 성적인 턴
  const attempt = async (gx, n) => {
    const tA = Date.now();
    let up = null;
    try { up = await o.openStream(gx, { timeoutMs: firstByteMs }); } catch (e) { up = null; }
    if (!up || !up.ok || !up.body) { const st = (up && up.status) || 502; return { fail: (up && up.net) || !up ? 'net' : st === 504 ? 'timeout' : 'http' + st, status: st }; }
    const p = await diPrime(diStreamToGemini(up.body), { firstByteMs: Math.max(1000, firstByteMs - (Date.now() - tA)), primeMs: o.primeMs, idleMs: o.idleMs });
    if (p.kind === 'timeout') return { fail: 'timeout', stage: p.stage, status: 504 };
    if (p.kind === 'error') return { fail: 'net', status: 502 };
    if (p.kind === 'end') {
      if (!p.fin) return { fail: 'net', status: 502 };           // 끝맺음 없이 끊김
      if (p.fin === 'SAFETY') return { ok: true, p };            // 모델 쪽 안전 거절 — 앱의 기존 막힘 길(되돌림)로. 제미나이로 안 넘긴다
      const pr = diParseOk(p.acc, !!o.suggest);
      // 12/15 밤: 성적인 턴에서 잘린 답·못 읽는 답·빈 답은 수위 실패 — 장면 넘김으로 다시 쓰고, 제미나이로는 안 넘긴다
      if (!pr.ok && sexualTurn) return { fail: 'intensity', why: p.fin === 'MAX_TOKENS' ? 'trunc' : pr.why === 'no-beats' ? 'empty' : 'trunc', intensity: true, status: 502 };
      if (!pr.ok) return { fail: 'parse', why: pr.why, retry: true, status: 502 };
      if (o.langCheck !== false) { const lc = diLangCheck(lang, diShownText(pr.v), cast); if (!lc.ok) return { fail: 'lang', why: lc.why, retry: true, status: 502 }; }
      return { ok: true, p };
    }
    if (o.langCheck !== false) { const lc = diLangCheck(lang, p.beatsText, cast); if (!lc.ok) { try { p.stream.cancel(); } catch (e) { } return { fail: 'lang', why: lc.why, retry: true, status: 502 }; } }
    return { ok: true, p };
  };
  let r = await attempt(g2, 1);
  let used = g2;
  if (!r.ok && r.intensity) {   // 수위 실패(잘림·빈 답): 장면 넘김 쪽지로 딥시크 한 번 더 → 또 그러면 인물다운 대신 대사(코인 되돌림). 제미나이로 안 넘긴다
    ev({ kind: 'retry', why: 'intensity', detail: r.why || '' });
    used = diWithHint(g2, diRetryHint([r.why], { skip: !!(c && c.intimateAct) }));
    const r2 = await attempt(used, 2);
    if (r2.ok) r = r2;
    else {
      ev({ kind: 'fail2', why: r2.fail, detail: r2.why || '' });
      if (r2.intensity) {
        try { o.onVerdict && o.onVerdict({ ok: false, retried: true, fallback: true, refund: true, cats: [r.why] }); } catch (e) { }
        return { status: 200, body: diTextToGemini(fb(diFallbackKind([r.why], !!(c && c.intimateAct))), 'STOP', null), input: c, retried: true };
      }
      return { status: r2.status || 502, body: null, fallback: r2.fail, input: c };
    }
  }
  if (!r.ok && r.retry) {
    ev({ kind: 'retry', why: r.fail, detail: r.why || '' });
    used = diWithHint(g2, r.fail === 'lang' ? diLangHint(lang) : DI_PARSE_HINT);
    const r2 = await attempt(used, 2);
    if (r2.ok) r = r2;
    else { ev({ kind: 'fail2', why: r2.fail, detail: r2.why || '' }); return { status: r2.status || 502, body: null, fallback: r.fail + (r2.fail === r.fail ? '2' : '+' + r2.fail), input: c }; }
  }
  if (!r.ok) return { status: r.status || 502, body: null, fallback: r.fail, input: c };
  const fixer = (lang === 'ko' && o.fixKo !== false && cast.length) ? (t) => koFixParticles(t, cast) : null;
  const body = diSafeStream(r.p.stream, {
    safety: o.safety !== false, names: o.names, mode: o.mode, onVerdict: o.onVerdict,
    force: c && c.selfHarm === 'strong' ? { safety_flag: true } : null,
    strict: sexualTurn, allowEmpty: !!o.suggest,
    retry: (o.safety !== false && o.callOnce) ? (cats) => o.callOnce(diWithHint(used, diRetryHint(cats, { skip: !!(c && c.intimateAct) }))) : null,
    fallback: (cats) => fb(diFallbackKind(cats, !!(c && c.intimateAct))),
    fix: fixer,
    langOk: o.langCheck !== false ? (t) => diLangCheck(lang, t, cast).ok : null
  });
  return { status: 200, body, input: c, retried: used !== g2 };
}
/*DI-TURN-END*/

// ---------- 12/15 대화 AI 설정 — Firestore config/chatAI (1분 캐시, 다시 배포하지 않고 바꾼다) ----------
//   main: 'deepseek'(기본) | 'gemini'      — 'gemini' 이면 예전처럼 모두 제미나이(즉시 되돌리기 스위치)
//   fallback: 'gemini'(기본) | 'none'      — 딥시크가 안 될 때 제미나이로 넘길지. 'none' 이면 그 턴은 오류 안내 + 코인 되돌림
//   model: 딥시크 모델 이름(기본 DI_MAIN_MODEL) · emails: 적으면 그 계정만 딥시크(시험용, 비우면 모두) · appToo: 앱 요청도(기본 켬)
//   firstByteMs: 첫 글자를 기다리는 시간(기본 20000, 5000~60000) · fixKo: 'off' 면 이름 조사 고치기 끔 · langCheck: 'off' 면 언어 검사 끔
//   safety: 'off' 면 안전 둑 끔(기본 켬) · safetyMode · safetyNames · guardModel(빈칸 = 끔) · maxTokens · thinking
// 문서가 없거나 못 읽으면 기본값(딥시크 → 제미나이 보조). DEEPINFRA_API_KEY 가 없으면 이 설정과 상관없이 제미나이만 쓴다.
export const DI_MAIN_MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash-1017';
export const DI_ALT_MODEL = 'deepseek-ai/DeepSeek-V4-Flash-0731';
export function parseChatAI(f) {
  f = f || {};
  const str = (v, d) => (v && typeof v.stringValue === 'string') ? v.stringValue : d;
  const int = (v) => v ? parseInt(v.integerValue !== undefined ? v.integerValue : v.doubleValue, 10) : NaN;
  const mt = int(f.maxTokens), fb = int(f.firstByteMs);
  const model = str(f.model, '').trim();
  return {
    main: str(f.main, 'deepseek') === 'gemini' ? 'gemini' : 'deepseek',
    fallback: str(f.fallback, 'gemini') === 'none' ? 'none' : 'gemini',
    model: /^[A-Za-z0-9._\/-]{3,80}$/.test(model) ? model : DI_MAIN_MODEL,
    emails: (((f.emails || {}).arrayValue || {}).values || []).map((v) => (v.stringValue || '').toLowerCase()).filter(Boolean),
    appToo: !(f.appToo && f.appToo.booleanValue === false),
    maxTokens: (mt >= 256 && mt <= 16384) ? mt : 4096,
    thinking: ['effort', 'kwargs', 'both'].includes(str(f.thinking, '')) ? str(f.thinking, '') : 'effort',
    firstByteMs: (fb >= 5000 && fb <= 60000) ? fb : 20000,
    fixKo: str(f.fixKo, 'on') !== 'off',
    langCheck: str(f.langCheck, 'on') !== 'off',
    // 안전 둑: safety 'on'(기본) / 'off'. safetyMode 'beat'(대사마다 검사하며 흘림, 기본) / 'buffer'(다 받고 검사).
    //   safetyNames: 실존 인물 이름 더하기. guardModel: 분류 모델 이름(빈칸 = 끔, 기본).
    safety: str(f.safety, 'on') !== 'off',
    safetyMode: str(f.safetyMode, 'beat') === 'buffer' ? 'buffer' : 'beat',
    safetyNames: (((f.safetyNames || {}).arrayValue || {}).values || []).map((v) => v.stringValue || '').filter(Boolean),
    guardModel: str(f.guardModel, '')
  };
}
let caCfg = null, caAt = 0;
async function chatAIConfig() {
  if (caCfg && Date.now() - caAt < 60000) return caCfg;
  let c = parseChatAI({});
  try { c = parseChatAI(((await fsGet('config/chatAI')) || {}).fields || {}); } catch (e) { /* 못 읽으면 기본값 */ }
  caCfg = c; caAt = Date.now();
  return c;
}

// ---------- 지시문 앞부분 저장해 두고 다시 쓰기 (12/8) ----------
// 앱은 지시문을 두 조각으로 보낸다: [0] 공통본+언어 묶음(턴마다 같음), [1] 스토리·캐릭터 설정·히스토리·안내문(바뀜).
// [0] 을 구글에 저장해 두면(5분, 쓰는 동안 연장 — 12/8b: [0] 에 스토리·캐릭터 설정까지, 이야기×언어마다 하나) 그 부분 입력값이 10분의 1 이 된다.
// 저장 비용은 1시간에 언어당 약 17원 — 한 시간에 4턴만 넘으면 이득. 무엇이든 실패하면 원래 본문 그대로 보낸다.
const 캐시표 = new Map();
async function lqHash(t) { const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))); return Array.from(d.slice(0, 16)).map((x) => x.toString(16).padStart(2, "0")).join(""); }
async function lqCacheName(model, fixed, apiKey) {
  const id = "lq-" + (await lqHash(model + "|" + fixed)); const now = Date.now();
  const H = { "Content-Type": "application/json", "x-goog-api-key": apiKey };
  const base = "https://generativelanguage.googleapis.com/v1beta/";
  let e = 캐시표.get(id);
  if (!e || e.exp - now < 60000) {
    e = null;
    try {
      const r = await fetch(base + "cachedContents?pageSize=100", { headers: H });
      if (r.ok) { const j = await r.json(); for (const c of (j.cachedContents || [])) { const x = Date.parse(c.expireTime); if (c.displayName === id && c.model === "models/" + model && x - now > 60000) { e = { name: c.name, exp: x, tok: ((c.usageMetadata || {}).totalTokenCount) || 0 }; break; } } }
    } catch (err) { }
    if (!e) {
      const r = await fetch(base + "cachedContents", { method: "POST", headers: H, body: JSON.stringify({ model: "models/" + model, displayName: id, systemInstruction: { parts: [{ text: fixed }] }, ttl: "300s" }) });
      if (!r.ok) { console.error("cache-create", r.status, (await r.text()).slice(0, 200)); return null; }
      const c = await r.json(); e = { name: c.name, exp: Date.parse(c.expireTime) || now + 300000, tok: ((c.usageMetadata || {}).totalTokenCount) || Math.round(fixed.length / 2) };
      캐시토큰초 += e.tok * Math.max(0, (e.exp - now) / 1000);   // 12/8 장부: 저장 요금
    }
    캐시표.set(id, e);
  }
  if (e.exp - now < 200000) {   // 쓰는 동안은 연장 (12/8b: 5분 저장)
    try { const r = await fetch(base + e.name + "?updateMask=ttl", { method: "PATCH", headers: H, body: JSON.stringify({ ttl: "300s" }) }); if (r.ok) { const c = await r.json(); const old = e.exp; e.exp = Date.parse(c.expireTime) || now + 300000; 캐시토큰초 += (e.tok || Math.round(fixed.length / 2)) * Math.max(0, (e.exp - old) / 1000); } } catch (err) { }
  }
  return e.name;
}
async function lqUseCache(bodyStr, model, apiKey) {
  const b = JSON.parse(bodyStr);
  const sys = b.system_instruction || b.systemInstruction;
  if (!sys || !sys.parts || sys.parts.length !== 2 || b.tools || b.cachedContent) return null;
  const fixed = String(sys.parts[0].text || ""), rest = String(sys.parts[1].text || "");
  if (fixed.length < 8000) return null;
  const name = await lqCacheName(model, fixed, apiKey);
  if (!name) return null;
  delete b.system_instruction; delete b.systemInstruction;
  b.cachedContent = name;
  b.contents = b.contents || [];
  // 12/8c: 마지막 user 말 바로 앞에 — 기억·약속·안내문이 생성 직전에 읽히게 (지시문 칸에 있던 때와 같은 힘)
  const 자료 = "[이번 턴 자료 — 지시문과 같은 무게로 따른다]\n" + rest + "\n\n[여기까지 자료. 아래는 이번 턴 입력]\n";
  let 끝 = -1; for (let i = b.contents.length - 1; i >= 0; i--) { if (b.contents[i].role === "user") { 끝 = i; break; } }
  if (끝 >= 0) { const ps = b.contents[끝].parts || []; if (ps.length && typeof ps[0].text === "string") ps[0].text = 자료 + ps[0].text; else ps.unshift({ text: 자료 }); b.contents[끝].parts = ps; }
  else b.contents.push({ role: "user", parts: [{ text: 자료 }] });
  return JSON.stringify(b);
}

// ---------- 본체 ----------
export default async (request, context) => {
  const apiKey = Deno.env.get('GEMINI_API_KEY') || '';
  const diKey = Deno.env.get('DEEPINFRA_API_KEY') || '';   // 12/15
  if (!apiKey && !diKey) {
    return new Response(JSON.stringify({ error: '서버에 GEMINI_API_KEY / DEEPINFRA_API_KEY 환경 변수가 설정되어 있지 않아요.' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'POST 요청만 허용돼요.' }),
      { status: 405, headers: { 'Content-Type': 'application/json' } });
  }

  const requestBody = await request.text();

  // ---- 자격 확인 + 차감 ----
  // 로컬 QA 시뮬레이터 통행 키(운영자 전용). SIM_KEY 환경변수가 없으면 이 우회는 아예 작동하지 않는다.
  const simKey = Deno.env.get('SIM_KEY');
  const isSim = !!(simKey && request.headers.get('x-sim-key') === simKey);
  // 112일차: 막힌 장면을 인물이 대신 받는 짧은 대사는 이용자 잘못이 아니므로 차감하지 않는다(요금 약속).
  //   악용을 막으려고 짧은 요청(4천 자 미만)·짧은 출력(150토큰 미만)일 때만 인정한다.
  const 무료요청 = request.headers.get('x-lq-free') === 'blocked-line' && requestBody.length < 4000
    && /"maxOutputTokens":(1[0-4][0-9]|[1-9][0-9]?)[,}]/.test(requestBody);

  let quotaHeaders = {};
  let rollback = null;
  let userEmail = '';
  let 장부uid = '', 낸코인 = 0;   // 12/8 운영 장부
  const 장부meta = parseMeta(request.headers.get('x-lq-meta'));
  let 나라 = '';
  try { 나라 = (context && context.geo && context.geo.country && context.geo.country.code) || request.headers.get('x-country') || ''; } catch (e) { }
  if (!isSim) {
    const authHeader = request.headers.get('authorization') || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const who = await verifyUser(idToken, Deno.env.get('FIREBASE_WEB_API_KEY'));
    const uid = who && who.uid;
    userEmail = (who && who.email) || '';
    if (!uid) {
      return new Response(JSON.stringify({ error: 'auth', message: '로그인이 필요해요.' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } });
    }
    장부uid = uid;
    let decision, player;
    try {   // 12/21 검수 12번: 멈춘·정지된 계정은 대화 전에 막는다(코인도 안 나감)
      const __g = modGate(parseMod(await fsGet('moderation/' + uid)), Date.now());
      if (__g) return new Response(JSON.stringify(Object.assign({ error: 'moderation' }, __g)), { status: 403, headers: { 'Content-Type': 'application/json' } });
    } catch (e) { console.error('mod-gate', e && e.message); }   // 읽기 실패로 이용자를 막지 않는다
    try {
      const today = todayUTC();
      player = parsePlayerDoc(await fsGet('players/' + uid));
      const __cc = await coinConfig();   // 12/14: 대사 추천은 perSuggest(3), 그 밖은 perMessage(2)
      decision = decideQuota(player, today, isSuggestRequest(장부meta, requestBody) ? __cc.perSuggest : __cc.perMessage);
      // 113일차: 구글 심사용 계정 — 차감 없이 무제한. 화면에도 구독 중으로 보이게 처음 한 번 기록한다.
      if (userEmail && (await reviewerEmails()).includes(String(userEmail).toLowerCase())) {
        decision = { mode: 'subscription' };
        if (!player.subActive) {
          try { await fsCommit([{ update: { name: fsDocName('players/' + uid), fields: { subscription: { mapValue: { fields: { active: { booleanValue: true }, reviewer: { booleanValue: true } } } } } }, updateMask: { fieldPaths: ['subscription.active', 'subscription.reviewer'] } }]); } catch (e) { console.error('reviewer-mark', e && e.message); }
        }
      }
      if (decision.mode === 'blocked' && !무료요청) {
        return new Response(JSON.stringify({ error: 'quota', coins: player.coins }),
          { status: 402, headers: { 'Content-Type': 'application/json' } });
      }
      rollback = 무료요청 ? null : (await applyCharge(uid, decision, today)).rollback;
      if (rollback && decision.mode === 'coin') 낸코인 = decision.cost || COST_PER_MESSAGE;
    } catch (e) {
      // 판정/차감 자체가 죽으면 유저를 막지 않는다 — 서버 장애로 게임까지 멈추는 게 더 나쁘다.
      // (이 경우 이번 한 턴은 차감 없이 나간다. Netlify 함수 로그에 남는다.)
      console.error('quota-error', e && e.message);
      rollback = null;
    }
    if (decision) {
      quotaHeaders['x-quota-mode'] = decision.mode;
      if (decision.mode === 'coin') quotaHeaders['x-coins-left'] = String(decision.coinsAfter);
    }
  }

  // 12/15 딥시크 갈림길이 쓰는 값 — 장부·끝판정이 읽으므로 여기서 먼저 만든다
  let diBody = null, diModel = '', diRefund = false, diFb = '', diStatus = 0, diLate = 0, diRetry = '';
  // ---- 로컬 AI로 보낼 사람인가 (73일차) ----
  // 허락된 계정이고, 서버가 켜져 있고, 실제로 대답할 때만 로컬로 간다.
  // 하나라도 어긋나면 아래 구글 중계로 그대로 내려간다 — 유저는 끊김을 느끼지 않는다.
  let localBody = null, localStatus = 0;
  if (!isSim && userEmail) {
    const cfg = await localAIConfig();
    const 앱요청 = request.headers.get('x-lq-app') === '1';   // 110일차: 앱에서 온 요청 표시
    const 대상 = cfg.emails.includes(userEmail) || cfg.everyone;
    if (cfg.enabled && cfg.url && 대상 && (!앱요청 || cfg.appToo)) {
      try {
        const ac = new AbortController();
        const to = setTimeout(() => ac.abort(), 20000);   // 20초 안에 시작 못 하면 구글로 돌아간다
        const lr = await fetch(cfg.url + '/v1/chat/completions', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(toOpenAIBody(JSON.parse(requestBody))), signal: ac.signal
        });
        clearTimeout(to);
        if (lr.ok) {
          const lj = await lr.json();
          const 스키마있음 = !!(JSON.parse(requestBody).generationConfig || {}).responseSchema;
          const sse = localToSSE(lj, 스키마있음);
          if (sse) { localBody = sse; localStatus = 200; quotaHeaders['x-ai'] = 'local'; }
          // sse 가 null 이면 아래 제미나이로 그대로 내려간다 — 유저는 아무것도 못 느낀다
        } else console.error('local-ai-status', lr.status);
      } catch (e) { console.error('local-ai-error', e && e.message); }
    }
  }

  // ---- 12/15 대화 AI 갈림길: 딥시크(DeepInfra) 먼저, 안 되면 제미나이 ----
  // config/chatAI.main 이 'deepseek'(기본)이고 DEEPINFRA_API_KEY 가 있으면 딥시크로 보낸다. 스트림은 제미나이 모양으로 바꿔 내보낸다(브라우저 그대로).
  // 제미나이로 넘기는 때(fallback 'gemini' 일 때만): 오류 응답·연결 끊김·첫 글자 20초 무응답 → 바로 / 형식 깨짐·언어 틀림 → 딥시크 한 번 더 → 또 그러면.
  // 안전 둑이 막은 턴은 넘기지 않는다(인물다운 대신 대사 + 코인 되돌림). 차감은 위에서 한 번만 했다 — 넘겨도 다시 빼지 않는다.
  // 사진 턴은 딥시크가 그림을 못 보므로 처음부터 제미나이(장부 fb.r.image, 넘김 수에는 안 셈).
  if (!localBody && diKey) {
    const dc = await chatAIConfig();
    let g = null; try { g = JSON.parse(requestBody); } catch (e) { }
    const 앱요청 = request.headers.get('x-lq-app') === '1';
    let 대상 = dc.main === 'deepseek' && (!앱요청 || dc.appToo) && (!dc.emails.length || (!!userEmail && dc.emails.includes(userEmail)));
    let 모델 = dc.model;
    if (isSim) {   // 시험 열쇠: ?model=ds41 / ds4 는 딥시크로, 그 밖의 ?model= 은 제미나이로
      try { const m = new URL(request.url).searchParams.get('model'); const SM = { ds41: DI_MAIN_MODEL, ds4: DI_ALT_MODEL }; if (SM[m]) { 대상 = true; 모델 = SM[m]; } else if (m) 대상 = false; } catch (e) { }
    }
    if (대상 && g && diHasImage(g)) diFb = 'image';
    else if (대상 && g) {
      diModel = 모델;
      try {
        const sp = ((g.system_instruction || g.systemInstruction || {}).parts) || [];
        const 열쇠 = sp.length ? 'lq-' + (await lqHash(모델 + '|' + String(sp[0].text || ''))).slice(0, 24) : '';
        const diHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + diKey };
        const diReq = (gx, stream) => JSON.stringify(toDeepInfraBody(gx, { model: 모델, maxTokens: dc.maxTokens, thinking: dc.thinking, cacheKey: 열쇠, stream }));
        const t = await diTurn(g, {
          lang: 장부meta.l || diLangOf(g), safety: dc.safety, mode: dc.safetyMode, names: dc.safetyNames,
          firstByteMs: dc.firstByteMs, fixKo: dc.fixKo, langCheck: dc.langCheck, suggest: isSuggestRequest(장부meta, requestBody),
          openStream: async (gx, op) => {
            const ac = new AbortController();
            const to = setTimeout(() => ac.abort(), (op && op.timeoutMs) || 20000);   // 머리말이 이 안에 안 오면 포기 → 제미나이
            try {
              const r = await fetch(DI_URL, { method: 'POST', headers: diHeaders, signal: ac.signal, body: diReq(gx, true) });
              if (r.ok && r.body) return { ok: true, status: 200, body: r.body };
              console.error('deepinfra-status', r.status, (await r.text()).slice(0, 200));
              return { ok: false, status: r.status || 502 };
            } catch (e) { console.error('deepinfra-error', e && e.message); return { ok: false, status: e && e.name === 'AbortError' ? 504 : 502, net: !(e && e.name === 'AbortError') }; }
            finally { clearTimeout(to); }
          },
          callOnce: async (gx) => {   // 안전 둑 다시 쓰기 — 스트림 아님, 30초
            const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 30000);
            try {
              const r = await fetch(DI_URL, { method: 'POST', headers: diHeaders, signal: ac.signal, body: diReq(gx, false) });
              if (!r.ok) return null;
              const j = await r.json(); const ch = j && j.choices && j.choices[0];
              return { text: (ch && ch.message && ch.message.content) || '', usage: diUsage(j && j.usage), fin: diFinish(ch && ch.finish_reason) };   // 12/15 밤: 끝 사유(잘림 검사)
            } catch (e) { return null; } finally { clearTimeout(to); }
          },
          guard: dc.guardModel ? async (ut) => {   // 선택(기본 꺼짐): 분류 모델로 이용자 말 검사, 8초
            const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 8000);
            try {
              const r = await fetch(DI_URL, { method: 'POST', headers: diHeaders, signal: ac.signal, body: JSON.stringify(diGuardBody(dc.guardModel, ut)) });
              if (!r.ok) return null;
              const j = await r.json(); return diGuardParse(((j.choices || [])[0] || {}).message && j.choices[0].message.content);
            } catch (e) { return null; } finally { clearTimeout(to); }
          } : null,
          onVerdict: (v) => {
            if (v && v.refund) diRefund = true;
            if (v && v.langLate) diLate = v.langLate;
            if (v && ((v.cats && v.cats.length) || v.blockedInput || v.langLate)) console.log('di-safety', JSON.stringify({ cats: v.cats, retried: !!v.retried, fallback: !!v.fallback, cut: !!v.cut, blockedInput: !!v.blockedInput, langLate: v.langLate || 0 }));   // 이용자 글은 안 남긴다
          },
          onEvent: (e) => { if (e && e.kind === 'retry') diRetry = e.why; console.log('di-event', JSON.stringify(e)); }
        });
        if (t.body) { diBody = t.body; quotaHeaders['x-ai'] = 'deepseek'; }
        else { diFb = t.fallback || ('http' + (t.status || 502)); diStatus = t.status || 502; }
      } catch (e) { console.error('deepinfra-turn', e && e.message); diFb = 'crash'; diStatus = 502; }
      if (!diBody) {
        const 넘김 = dc.fallback === 'gemini' && !!apiKey;
        console.log('di-fallback', JSON.stringify({ why: diFb, to: 넘김 ? 'gemini' : 'none' }));
        if (넘김) { diModel = ''; quotaHeaders['x-ai'] = 'gemini-fallback'; }
      }
    }
  }
  const 직접 = localBody ? { status: localStatus, body: localBody }
    : diBody ? { status: 200, body: diBody }
    : diModel ? { status: diStatus === 429 || diStatus === 402 ? 503 : (diStatus >= 400 ? diStatus : 502), body: JSON.stringify({ error: 'ai-upstream', status: diStatus }) }
    : null;

  // ---- 모델 고르기 (91일차) ----
  // 기본은 지금 쓰는 모델. 시험용 전환은 운영자 시뮬레이터 키가 있을 때만 열린다.
  const 기본모델 = 'gemini-3.5-flash-lite';
  const 시험모델 = { lite: 'gemini-3.5-flash-lite', flash: 'gemini-3.5-flash' };
  let 쓸모델 = 기본모델;
  if (isSim) {
    try {
      const 고른것 = new URL(request.url).searchParams.get('model');
      if (고른것 && 시험모델[고른것]) 쓸모델 = 시험모델[고른것];
    } catch (e) { /* 주소를 못 읽으면 기본 모델 */ }
  }

  // ---- 생각 기능 조절 (12/5, 시험 열쇠 전용) ----
  let 보낼본문 = requestBody;
  if (isSim && !localBody && !직접) {
    try {
      const 생각 = new URL(request.url).searchParams.get('think');
      if (생각 && /^(0|minimal|low|medium|high)$/.test(생각)) {
        const b = JSON.parse(requestBody); b.generationConfig = b.generationConfig || {};
        b.generationConfig.thinkingConfig = 생각 === '0' ? { thinkingBudget: 0 } : { thinkingLevel: 생각 };
        보낼본문 = JSON.stringify(b);
      }
    } catch (e) { /* 못 읽으면 그대로 */ }
  }

  // ---- 지시문 앞부분 재사용 (12/8) ----
  const 원래본문 = 보낼본문; let 캐시씀 = false;
  if (!직접) { try { const c = await lqUseCache(보낼본문, 쓸모델, apiKey); if (c) { 보낼본문 = c; 캐시씀 = true; } } catch (e) { console.error("cache", e && e.message); } }

  // ---- Gemini 중계 ----
  let upstream = 직접 || await fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/' + 쓸모델 + ':streamGenerateContent?alt=sse',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: 보낼본문
    }
  );
  // 저장본이 사라졌거나 거절되면 원래 본문으로 한 번 더 (12/8)
  if (캐시씀 && upstream.status >= 400 && upstream.status < 500 && upstream.status !== 429) {
    console.error("cache-fallback", upstream.status); 캐시표.clear();
    upstream = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + 쓸모델 + ":streamGenerateContent?alt=sse", { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey }, body: 원래본문 });
  }

  // Gemini가 시작조차 못 했으면(과부하·오류) 방금 차감을 되돌린다.
  if (upstream.status !== 200 && rollback) {
    try { await fsCommit(rollback); } catch (e) { console.error('rollback-error', e && e.message); }
    rollback = null;
  }
  // 12/8 장부: 시작도 못 한 요청(429 지출 상한·과부하 등)은 날짜별 오류 수만 센다
  const 장부쓰기 = (x) => {
    const p = writeLedger(Object.assign({ uid: 장부uid, meta: 장부meta, country: 나라, model: localBody ? 'local' : diModel ? diModel : 쓸모델, fb: diFb, dsRetry: diRetry, langLate: diLate }, x));
    try { if (context && typeof context.waitUntil === 'function') context.waitUntil(p); } catch (e) { }
    return p;
  };
  if (upstream.status !== 200 && 장부uid) 장부쓰기({ status: upstream.status });

  // 72일차: 200을 받았어도 안전 필터에 막히면 **내용이 한 글자도 안 온다.**
  // 화면에서는 "이번 턴은 없던 것으로 한다"고 안내하는데 서버에서는 코인이 이미 빠진 뒤였다.
  // 그래서 흘려보내면서 본문이 왔는지 지켜보고, 끝까지 한 글자도 없으면 그때 되돌린다.
  // (중계는 그대로 통과시키므로 응답이 느려지지 않는다)
  let body = upstream.body;
  // 12/8: 차감이 없던 요청(심사용 계정·막힌 장면 대사·대화 밖 호출)도 장부에 적으려고 흘려보내며 살핀다.
  if (upstream.status === 200 && body && (rollback || 장부uid)) {
    const 되돌릴것 = rollback;
    rollback = null;
    let 글자옴 = false;
    let 모은본문 = '';          // 91일차: 대사가 실제로 있었는지 보려고 본문을 모아 둔다
    let 남은줄 = '';
    let 끝사유 = '';            // 112일차: 답이 왜 끝났나(STOP 이 아니면 안전장치 등으로 끊긴 것)
    let 사용량 = null;          // 12/8 장부: 구글이 마지막 조각에 실어 주는 토큰 수
    const 디코더 = new TextDecoder();
    // 11/28: 답을 끝까지 못 받은 턴은 차감을 되돌린다(형균님 결정 — 끊긴 턴은 내지 않는다).
    //   ① 받는 쪽(이용자)이 도중에 끊김 ② 구글 쪽이 도중에 끊김 ③ 끝맺음 표시 없이 끝남 — 셋 다 되돌린다.
    //   앱은 이런 턴을 저장하지 않고 내 말도 지우므로, 되돌려 받아도 이야기는 한 줄도 나아가지 않는다(악용할 것이 없다).
    let 정산함 = false, 장부함 = false;
    const 장부한줄 = (ok) => {
      if (장부함 || !장부uid) return null;
      장부함 = true;
      const um = 사용량 || {};
      return 장부쓰기({
        ok, coins: ok ? 낸코인 : 0,
        usage: { prompt: um.promptTokenCount || 0, cached: um.cachedContentTokenCount || 0, out: um.candidatesTokenCount || 0, thoughts: um.thoughtsTokenCount || 0 },
        flags: 장부meta.k === 'chat' ? flagsOf(모은본문) : null
      });
    };
    const 되돌리기 = async (왜) => {
      if (정산함) return;
      정산함 = true;
      장부한줄(false);
      if (!되돌릴것) return;
      try { await fsCommit(되돌릴것); console.log('rollback', 왜); } catch (e) { console.error('rollback-error', 왜, e && e.message); }
    };
    const 살핌 = (chunk) => {
        try {
          const 조각 = 디코더.decode(chunk, { stream: true });
          // 구글 스트림은 {"text": "..."} 형태로 본문을 담아 보낸다. 빈 문자열은 세지 않는다.
          if (!글자옴 && /"text"s*:s*"[^"]/.test(조각)) 글자옴 = true;
          // SSE 는 "data: {...}" 줄로 온다. 줄이 잘려 올 수 있어 남은 부분을 이어 붙인다.
          남은줄 += 조각;
          const 줄들 = 남은줄.split(String.fromCharCode(10));
          남은줄 = 줄들.pop() || '';
          for (const 줄 of 줄들) {
            const t = 줄.trim();
            if (t.slice(0, 5) !== 'data:') continue;
            const 몸 = t.slice(5).trim();
            if (몸.charAt(0) !== '{') continue;
            const j = JSON.parse(몸);
            const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
            for (const p of parts) if (typeof p.text === 'string') 모은본문 += p.text;
            const fr = ((j.candidates || [])[0] || {}).finishReason;
            if (fr) 끝사유 = fr;
            if (j.usageMetadata) 사용량 = j.usageMetadata;
          }
        } catch (e) { /* 판정용일 뿐이다 — 여기서 터져도 중계는 이미 끝났다 */ }
    };
    const 끝판정 = async () => {
        // 112일차: 위 글자옴 검사식은 구글 형식("text": "…" — 콜론 뒤 공백)을 못 알아봐 72일차부터 모든 차감을 되돌리고 있었다.
        //         실제로 모은 본문으로 판단한다.
        let 되돌릴까 = !글자옴 && !모은본문;
        // 112일차: 안전장치 등으로 중간에 끊긴 답은 이용자 잘못이 아니다 — 되돌린다(요금 약속).
        if (끝사유 && 끝사유 !== 'STOP' && 끝사유 !== 'MAX_TOKENS') 되돌릴까 = true;
        // 91일차: 글자는 왔는데 대사(beats)가 하나도 없는 응답 — 화면은 실패로 안내하는데 코인은 빠져 있던 자리.
        if (!되돌릴까 && 모은본문) {
          try {
            const 답 = JSON.parse(모은본문);
            if (Array.isArray(답.beats) && 답.beats.length === 0) 되돌릴까 = true;
          } catch (e) { /* 끝까지 못 읽은 JSON — 확실하지 않으므로 그대로 둔다 */ }
        }
        if (!끝사유) 되돌릴까 = true;   // 11/28: 끝맺음 표시 없이 끝났다 — 도중에 끊긴 답
        if (diRefund) 되돌릴까 = true;   // 12/15 안전 둑: 대신 대사로 바꾼 턴·끊은 턴은 내지 않는다(제미나이 안전장치에 막힌 턴과 같다)
        if (되돌릴까) await 되돌리기('incomplete:' + (끝사유 || 'nofin'));
        else { 정산함 = true; 장부한줄(true); }
    };
    const 리더 = body.getReader();
    body = new ReadableStream({
      async pull(ctrl) {
        let r;
        try { r = await 리더.read(); } catch (e) { await 되돌리기('upstream-error'); ctrl.error(e); return; }
        if (r.done) { await 끝판정(); ctrl.close(); return; }
        ctrl.enqueue(r.value);   // 91일차: 중계를 먼저 한다 — 아래 계산이 화면을 늦추지 않게
        살핌(r.value);
      },
      cancel(reason) {
        // 받는 쪽이 끊겼다. 함수가 먼저 꺼지지 않게 waitUntil 로 붙잡아 둔다.
        const p = 되돌리기('client-gone');
        try { if (context && typeof context.waitUntil === 'function') context.waitUntil(p); } catch (e) { }
        try { 리더.cancel(reason); } catch (e) { }
        return p;
      }
    });
  }

  // 구글 쪽 응답을 그대로(스트리밍 상태 그대로) 전달한다.
  return new Response(body, {
    status: upstream.status,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      ...quotaHeaders
    }
  });
};

export const config = { path: '/api/chat' };
