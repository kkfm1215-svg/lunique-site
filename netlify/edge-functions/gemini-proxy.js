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
// 12/30 5단계: 폰과 PC 에서 거의 같은 때 써도 가진 것보다 더 나가지 않게, 읽은 뒤 바뀌지 않았을 때만 뺀다. 바뀌었으면 다시 읽고 다시 정한다
async function applyCharge(uid, decision, today, readAt) {
  const doc = fsDocName('players/' + uid);
  if (decision.mode === 'coin') {
    const mk = (sign) => {
      const t = [];
      if (decision.fromSub > 0) t.push({ fieldPath: 'subscription.coins', increment: fInt(sign * decision.fromSub) });
      if (decision.fromOwn > 0) t.push({ fieldPath: 'coins', increment: fInt(sign * decision.fromOwn) });
      return [{ transform: { document: doc, fieldTransforms: t } }];
    };
    for (let n = 0; readAt && n < 4; n++) {
      const ws = mk(-1); ws[0].currentDocument = { updateTime: readAt };
      try { await fsCommit(ws); return { rollback: mk(1) }; }
      catch (e) {
        if (!/ (400|409|412)$/.test(String(e && e.message))) throw e;   // 그 사이 바뀐 것이 아니다
        const d = await fsGet('players/' + uid), again = decideQuota(parsePlayerDoc(d), today, decision.cost);
        if (again.mode !== 'coin') return { rollback: null, blocked: true };
        Object.assign(decision, again); readAt = d && d.updateTime;
      }
    }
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
  let buf = '', acc = '', emitted = 0, scanned = 0, safeUpTo = 0, fin = '', usage = null, ended = false, verdictSent = false, langLate = 0, shown = '', redone = false;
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
    if (!o.allowEmpty && !(Array.isArray(r.parsed.beats) && r.parsed.beats.some((b) => b && String(b.text || '').trim()))) return { hit: true, cats: ['empty'], terms: ['beats0'], where: [] };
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
      shown += ob.text + ' ';
      if (o.garbled && !redone && (emitted === 0 || o.canReset) && o.garbled(shown)) return { garbled: true };
      if (o.langOk && emitted > 0 && ob.text.length >= 12) { try { if (!o.langOk(ob.text)) langLate++; } catch (e) { } }
      safeUpTo = scanned;
    }
    return null;
  }
  // 깨진 답: 처음부터 다시 받아 통째로 바꾼다. 두 번까지. 이미 몇 줄 나갔으면 앱에 지우라고 먼저 알린다(o.canReset 인 앱만)
  async function onGarbled(ctrl) {
    redone = true; let sum = usage, last = null;
    for (let i = 0; i < 2; i++) {
      let rt = null; try { rt = await o.redo(); } catch (e) { rt = null; }
      if (!rt || !rt.text) continue;
      sum = diSumUsage(sum, rt.usage);
      let v = null; try { v = JSON.parse(rt.text); } catch (e) { continue; }
      if (!Array.isArray(v.beats) || !v.beats.length || checkAll(rt.text, rt.fin).hit) continue;
      const t = v.beats.map((b) => String((b && b.text) || '')).join(' ');
      if (o.langOk && !o.langOk(t)) continue;
      last = rt; if (!o.garbled(t)) break; last = null;
    }
    if (!last) return false;
    if (emitted > 0) ctrl.enqueue(line({ lqReset: 1 }));
    ctrl.enqueue(textLine(out(diPatchFlags(last.text, o.force)))); ctrl.enqueue(finLine('STOP', sum));
    verdict({ ok: true, garbled: true, refund: false, cats: [] });
    return true;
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
        let hit = scanBeats();
        if (hit && hit.garbled) {
          if (await onGarbled(ctrl)) { ended = true; try { reader.cancel(); } catch (e) { } ctrl.close(); return; }
          safeUpTo = scanned; hit = scanBeats();   // 다시 받지 못했으면 온 답을 그대로 잇는다
        }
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

/*LAT-VOCAB-START*/
const LAT_V = {"en": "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", "de": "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", "fr": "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", "es": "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"};
const latB = {};
function latHas(L, w) { const b = latB[L] = latB[L] || Uint8Array.from(atob(LAT_V[L]), (c) => c.charCodeAt(0)); for (let s = 0; s < 6; s++) { let x = (2166136261 ^ (s * 7919)) >>> 0; for (let i = 0; i < w.length; i++) x = Math.imul(x ^ w.charCodeAt(i), 16777619) >>> 0; x = (x ^ (x >>> 15)) >>> 0; const k = x % 262144; if (!(b[k >> 3] & (1 << (k & 7)))) return false; } return true; }
export const latWords = (t) => String(t || '').toLowerCase().match(/[a-zà-ÿœß]{3,}/g) || [];
export function latOdd(text, lang, seen) { const u = [...new Set(latWords(text))]; return { n: u.length, odd: u.filter((w) => !(seen && seen.has(w)) && !latHas(lang, w)) }; }
// 1/1: 처음 보는 낱말이 몰려 있으면 철자가 무너진 답. seen: 이번 요청 글에 나온 낱말(이용자가 쓴 말, 사람과 땅 이름)
export function latGarbled(text, lang, seen) { if (!LAT_V[lang]) return false; const r = latOdd(text, lang, seen); return r.odd.length >= (lang === 'de' ? 7 : 6) && r.odd.length / r.n >= (lang === 'de' ? 0.09 : 0.075); }
/*LAT-VOCAB-END*/

/*KO-GARBLE-START*/
// 12/30: 메인 AI 의 한국어 답 100개 가운데 3개쯤이 글자가 깨져 온다. 이야기 글에서 본 적 없는 두 글자 짝이 몰려 있으면 깨진 것으로 보고 다시 받는다.
// 표는 _check/step6_1230/patch_garble.py 가 만든다(이야기 글이 크게 바뀌면 다시 돌린다)
const KG_PAIR = '가가간갈감갔객거게겠격계고곤구기긴길까깝꾸꾼끔나난냐네눠느는늘늠능니님다닥당대더던데도독동되될두둔둘둬뒀드득든들듯디뜨라락란람랑래량렛려렸로루르른를리린릴림립마만맥맹며면문물미받방배벼볍보봉부분붙비빠뿐쁜사상서선설세셔셨수스슴습시신실심십쓰씨앉야업에여엾였예오옥온올옴와왔요우운울움워원웠위윤은을의이인입자잖장전정제져졌족죠주죽지진질집짓짜차책처철출츠치파판팔평포표하한할함합해향현혹희 각각거건공과광김까나난날났대도또만반별보부뿐상서선승신에오으은을의이인입자장적정조주지진짜처칼표피하한할합해했 간간강격결계과까꾼다담대데도됐마만미반밤방병보부불뿐사상색섭소식신씩에엔으은을의이인입장절접조주지직질짜째쯤참채처판표하행호 갇혀혔히힌힐 갈걸게겠고기길까나다대도등라래러려렸로리린릴림만매며면문밭비빗색수아았어에을음이자지처치피하한 갉아 감각겨고과귤기긴까나는다당던도독동됐된리물사상색수시실싸싼쌌아았에엔옥원으은을의이인일자점정지쪽처천초추춘출춤춰췄친칠탄표하한했효 갑갑게고과까내네니다도례보부습시에연옷으은을의이인자작지판하한 값과까도만보부비없에으은을의이진 갓길끈난에을일전집 갔거고기나냐네느는니다단더던든습어었으을잖죠지 강가강검공과기까나남단당대도독돌되둑라론료릉만물미바박변보북빈사생석솔수술습식아에연예요원으은을의이인장정제조좌주증차태하학한해화휘 갖게겠고기길느는다지춘춰췄 갗에이 같거고군기네다더던소습아았으은을음이잖죠지 갚겠고기긴느는다던듯아았으은을지 갛게고다 개가같고공관교구기까껍나냐는다던도됐되된될들라로를막만망며면문미바밖받발방별보부비뿐상색서선성수실씩야어업에여였예와요운울원월의이인일입장적점정져졌조지진질집짜째쯤찜찰처척천켜탕털통팅편표하한할항해했 객과까끼님도들사석선실에용으은을의이인일주줏쯤차처터 갠다 갤러리 갯거길마머바배벌소잇짓 갰다 갱도신을이점 갸는웃 걀과노도마말뿐에은을의이인지처 걔가는한 거가간겠고구기긴길까꾸꾼나냐네는니다대도됐되될두둔둘둠둬뒀드든들듭뜬라란랑래려렸로룩르른를름리린릴림릿만면목문뭇미밖보봐부북세센숭스슬시신실야에였예와요우운울움워웠위의인자잖장저절제죠주즈지집짓창처쳐쳤치친칠침포푸품하한할함 걱거과대으을이임정한 건가값강과국너넌널넛넜네넨넬넴넸다데도드들마만물반방배부사설성소수식씩어에엔요우으은을의이인입전져졌조지진처초축하한호휘 걷거게겠고기느는다던듯소습어었으은을음자잖잡지혀혔히힌힐 걸거걸게겠고그기까다더던러렀레려렸로리린릴릿며면상쇠어었요으은을음이자지쳐쳤치친터하한 검객게고과까다댕도돌문사산색수술에열으은을이정지진찰토표하한할해했 겁게고나난났내낸네니다당도먹부습으은을이쟁죠주지진하한함해했 것과까도들마만밖보부뿐아없에엔으은을의이인일임입저조질처 겉과도돌만말모봉에옷으은장절치 겊으을 겋게다 게가구까나냐는다도동든들라로를마만봉부뿐살서석소스시실야에엔였예와요의이인일임입장정져졌조지진찜체탕트핀 겐지 겠고군냐네느는니다단답대더던소습어으음죠지 겨나난날났눈도드라례루룬룰뤄뤘받보본봐봤붙서스야요우울워자져졌주준줄줬지진질짚찾 격게과납당도받시식으은을의이장주증차태투표하한할함했 겪게고는어었은을지 견과뎌뎠도돼됐디딘딜딤란례본사습에우으은을의이인입장적제주준지처하학한할함해했 결같계과교국까단대도돼되된로론리만말문백부산석선승심아에울은을음의이작재절정제책처투판핍하한할합항해했혼희 겸과손에은의이합 겹겹다살씩으이지쳐쳤치친칠칩 겼거고냐네느는니다대더던든소습어었으을잖죠지 경거계고과관광기길까꾼남다도란량력례로리마만매민받백보부북비사석수숙스시아알애양어에영우유으은을의이작쟁적전점조주준줄집찬찰첩청치쾌태테패품하한할해했험 곁들순에엔으은을의이자 계가고곡공급기까나는다단도들라란략량로류를만맥방부사산상서석세셔셨속순술시식신실십씩야약에였예와음의이입자작장적절점정좌주줄지천탑탕통피하한할함해형획 곗돈바줄 고가개객갯고관구국궁글급기깃까깔나난냐는다닦단대도독동됐되된두드든들등라란랑래려로료르른를름리립마만맙메명모무문물민받발방백별본부분비빙뿔삐사산살생서성소속수스슴시식아압야약양에엔여였영예와요용운원은을음의이인자장재전정죠지집짜차참처철쳐쳤추춘춧충층치친칠칩태택티파판팔편표풍프픈플픕하한함합해했향형혜흥 곡가과도마만면물부뿐사선식씩에으은을의이입집하한히 곤거도돌드란은을증충하한할함해했 곧게고다대던바아은이잘장 골격과길끼님당대던동든들라랐레렘로목무밥뱅분살손식아았어에을의이인지집짜처키판프함 곯아 곰방을의이탕팡 곱게고부빼새슬씹아에으의이째창 곳간곳과까도들마만부에엔으은을의이인처하 공가간갈감개격고공과구국군권기깃께놀님다도동들룡립만말명모무문방백범보복부빛뿐사산서소손수순시식심암약양에연영예온용우원유으은을의이익인자작장적점정존주중증지짜책처청체태터평포하한항해했훈휴 곶감자 과가거금급기까꽃나녁는다대도됐된드라로료를만망메목묵문물반방밭보부상서속수습식실야에엔예와외요용위음의인일잉자잠장점정제주태표하학한할함해했 곽길두미세순을의이 관객계공과광극까님대도되된들람령례료리만문방복부비뿐사상석소식실심아없에엔용원으은을음의이인일자장전절점제중찰처총측하한할함해했 괄로이호 광객경고년대둥등맥물버보부산수안에역열용을이장주지창채택판펜한해호화 괘를씸 괜찬찮한히 괴고로롭물상어 괸다 괼지 굉장 교가각감계과관구까내는님단당대도되량로류를리민배범복본사수실양에였와외용육의재적정제지차체촌탁토통포폭표하한할해환회 구가간게겨겼경고공구근급긴김까꽃끼나내냐네누느는니다단담답대덩도독동두둣든들라랑레려령례로룡르른를름리립릿마만매먼멍며면명미민별보복본부분비사상색서석성세소수슬시실애야에역열였영예옥와우운울움워원웠의이인일입자장전절점정제조좌지차창처청체쳐치탑탕태팀판하한할함합해했햠형호회획휼 국가거경공과군궁그까내도들떡립만말면문물밥방밭부뿐세솥수숫식심악어에엔으은을의이인입자장적제집차처축태토통투하학한해했행화 군가거것고과관기내님다단대댄더데락량로마만말밤번법복사산수악에영요율으은의이인절졸주중지청할 굳게고기는던어었으은을이지힌 굴가고과국까꾼도들뚝러레려로리린만며면방보부빛수어었에엔은을의이인일전절지찜착 굵게기다어은직 굶겠겼고는다던어었으은을주지 굼떠 굽게겠고기는다던쇠실어었으은을이지혀히힌 굿즈 궁과궐금까녀동률리문방사서설솔수시에율을의이인장전정준중찬택하한합해현혜 궂게고다던어었으은음 궈요원져진집쯔 권고과기다담도력리만면부뿐사성속수순씩양에유으은을의이자장지칠태투패하한할해했 궐에을 궤짝 귀가갓걸게고국금기까끝나냐느는다던도든뚜띔라려례로를마만며면밑보본부성숙신양어었에여엽와의인자족지찜찮촌퉁포하한합해환 귄다은 귈래지 귑니시 귓가바불속 규가격는도동를모민범수슈어에의정직칙카하현 균과관열은의이일형 귤과껍나도로만밭부색은을의이일 그가간거건걸것게겠고곳기길까나날냥네녀놈는늘니다달대더도동들때땐라락란랑랗래랜램랬러럭런럴럼럽렇레렌려렸로루룹를름릇리린릴림립만맣머며면물믐보분사셨아어었에와으은을의이입자잔저전제중즈지집쪽쯤쳐쳤쵸치친칠타토해 극과단도복세에으은을의이작장적진행형 근거과교길깨다대데도력로린만무밭버복속슬시심엄에위육으은을의이자쟁질차처친하한할함해했현형히 글거게공과귀까날대도동라랜램러렀로루마만맞몰벙보빙서쎄쓰쓴씨어에엔우은을의이인자피한형 긁는다어었으은적혀혔히힌 금갈값고과구군기까단대도동례리만말물박밖반발방밭배봉부붕빛빵살상색서선세소속쇠숙순술슬시씩액업없에연요욕원융으은을의이인일입자장정제조지찜처테통팔하한할함해했형혼화환 급과관금기날대도료류반받보부속수식실에여으은을의이정제차처체품하한할함합해했행히 긋거게고기나난날남났는다던듯자지하한함해했형 기가간거건게겠견계고공관교구국권그근기길까꺼꾼끼나난내냐네념놀농느는능니님다답대댄댈댐댔더덕던덮도동되둥드든들듯라랑래러려력로록르른를름리린마막만머며면모미밖반발밥밭별병보본봉부분불뻐뿐쁘쁜쁠쁨사상색서석선성세셔셨소수숙순술슬슭습시신실심십씨아암압야약양어억업에엔여연였예오옥온와요용우운울웁웃워원윤은의이인일임자잖잡장잼저적전절점정존종죠주죽준증지집짬찜차착찬찻책처척철축춘침타태통판편포표하한할합항해했향현형호화회획희 긴가급다대데말이장팔 긷고는던 길가거게겠고과까눈다대더도동드든들래러렀로리마만면명모목민바버보부뿐손수순숲어었에엔영옥은을의이인일입자잡장조지쭉태하한 김가경과덮도만매받밥부새없에으은을이장집치칫포 깁니스 깃거꼬꾸든만발밥배부에을의이줄집털펜한해 깅하 깊게다숙어었으은음이지 까고기까눌는다닭던도딱래를마만망맣매머먹며면발보부분불서시였요우운울워웠이져지진짓치칠탈 깍거두듯딸이인지째한 깎고기는다더던아았여였으은을음이인자지 깐깐다만씩요이하한형 깔개고과깔끔대댄던려로리린만모별아았을이창표 깜깜박빠빡짝하한해 깝게고다던든잖지 깠니다 깡통 깥과길세양에으이쪽 깨가강고기까꽃끈끗너느는니다닫달더던도동든뜨라래러려로를만며면무문물부비뼈서선수알어에예와우운울워웠의자져졌지진질짐친칼 깬다 깹니 깻가잎 깼고느다든어으을 깽이 꺼내낸낼냈니도뜨리번비서야요운울움워이져졌지진질풀 꺽꿀 꺾고는어었여였은이인 껄껄끄 껌이 껍게데질 껐고는다어 껑과도마만부삼에으은을이째충 께끼는도라로를부서에와요하한할했 껴가도서안요입져지질 꼈고네는다어지 꼬고깃는대드들듯르를리마막맹면물박아여였이인장집치 꼭꼭대두이지 꼰다 꼴깍로은이찌 꼼꼼장지짝하한함해히 꼽고는던아으은을힌 꼿꼿이하한했 꽁꽁다해 꽂고기는다아았으은을이혀힌힐 꽃가값게과구길까꽂나놀눈다담도들마만말망모무물바방밭병보봉비빙송시씨에으은을의이인잎장줄집처축향 꽈배 꽝스이 꾀가로를부 꾄다 꾸거겠고기깃나느는다던든라러려로를리린릴며면몄미민밈벅세었옥자죠준중지짖하한했 꾹꾹질 꾼다들에으은을이처 꿀게과까꺽떡물병에은을이지집차 꿇고는었으은을 꿈과꾸꾼꿀꿨대만보속에은을의이자쩍치틀풀 꿉친 꿋꿋이함 꿍이집 꿔도바서야요 꿨네느는다단더습어으 꿰고기는다뚫려매맨맬맸어여 꿴다 뀌거게고기나는니더도며면어었자지 뀐다 뀔까 뀝니 끄겠고기는니다더덕던라러럼럽려며면셨시자지트 끈거과기까다만부에으은을의이질하한했 끊거겠겨겼고기긴길느는다더던어었으은을음이자지 끌게고과기까다던라려렸로리린릴림며면벅어었을지질 끓고기는어었여였은이인일임 끔거벅뻑은찍하한해히 끗이하한할해했 끙끙대댄댈댔 끝과까나난날남납났내낸낼냄냅냈단도마만말맺부선손없에엔으은을의이인일입자장줄하 끼가게겠고기느는니다던도들라려로를리만며면부뿐세손시씩어얹었에여와우운울움워웠이인일임자줄지처쳐쳤치칠 낀다 낄까 낌새없을이표 낑낑대댄 나가간갈감갑갔같거게겠결경고귀그긋기긴길까나냐네누눈눌눔눠눴뉘뉜느는니님다더던데도되둘드든들듯라란랑래러려로루룻르른를름리린마만머며면무물뭇미밖방보봄부붙비빠빴뻘뿐쁘쁜쁩사서석선설섰세셨수스시신실십씩아았야에여연였예오옥온올옴옵와왔요우운윤으은을의이인일입자잖전절죠중지직짜쯤처쳐쳤치친칠침카타토트폴하한흘 낙곱관방서안엽이지찰타하향 낚시싯아은 난가간감겨과구기꾸날다달데도독들로롯리만밤방번봄부삼스시아에여으은을의이인장쟁전주처초치친칠특하한해히 날개갯것게고과그기까던도들디따뛰라락랐래려렸로리린릴마만밤벌보부수식씨아았에엔용은을음의이인일입자지짜째쭉쯤처카통파 낡아았으은 남거게겠겨겼고과궁극기긴길김까녀는다던도동든들만매명몰문보복부북산새색서성시쌈아았어에우원윤으은을음의이자작잖정지짓쪽처편한항해 납고골기니다대된득땜선용원은을작장품하한할해했 낫게겠고기네는다습을죠지 났거겠고나네느는다더던든습어으을잖지 낭과당독만비시신에여은을의이 낮게고과까네다마부아았에엔으은을음의이인일잠지처추춘춤춰췄 낯가간빛선설을이익 낱낱말이장 낳고는던아았으은 내가거건걸게겠견고과구기길까나내냐네년놓놔놨느는니다대더던데도든들듯등디딛딸라러려력렸로륙를리린릴림만맡며면모문미민밀밂받뱉버보복부비색서선세센셔셨소쉬쉰시식신심십아악야어에여역였오온올옴와왔외요용원음읍의인일입자장전져졌주준줄줌줘줬지진질쫓처추치친키판포하한할해화 낸다답 낼게까래지 냄비새 냅니시킨 냇가동물 냈거겠고냐네느는다단대더던소습어으을잖죠지 냉동랭면방우이장전정철탕 냐가거고는다로며면에와키 냥개과요으은을이하한함해 너가간갈게겠고구그기까나냐네는님다덜도들뛰뛴뜨라랑럭로를리만머며면무밖보부분비뿐서셨스야에엔였오온올와왔의인자져졌지진질트편한희 넉넉살하한합히 넋을 넌다방지 널고과다던려로리린며목어었에은을이컬판 넓게고다어은혀히 넘거게겨겼고기긴길나는다도든습어었으은을이자지쳐쳤치친칠 넛마을집 넜는다 넝쿨 넣겠고기느는다던어었으은을음자지 네가게고기길까냐는니다던덜도들라려로를마며면모받발방서스시씩야어에온와요의이일임잎자주준즈지진처코터트팔 넥만타 넨다 넬과다리에은을의이지 넷과까부에으은을의이인째쯤 넸고다을 녀가간갔고구는님다도들라로를만상서석에예오온올와왔요의이인입장처한회 녁거과까도때마만반밥부빛상에엔으은을의이인처 년간과까대도들마만부생씩에엔요으은을의이인짜째쯤처치퇴필회 념곱도병사소식에으을이인일장치통패품하할회 녔고는다던어잖지 녕하 녘까마에엔이 노가견과관교기나년노는도동들라란랑랗래랜랫량레려력련렸로르른를름릇리린만면묘무미바병보부비사상새선슈신실아에엘연예와우유윤은을의이인자잣재점정죠질처천출크클트포피하해후 녹기는두색슨아았여원으은을음이인자지차화 논다두둑리문밭습에의이일쟁하한할해 놀게겠고기다던라란랄랍랐래러려렸리린릴림면아았음이잇자 놈들만부으은을이한 놋그대방쇠수 농가게구기담로부사산업원을의이인장촌학협 높게낮다습아았여였은음이인일임지 놓거게겠고기나느는다더던든아았여였으은을음이인일자지쳐쳤치친칠 놔도두둘둬라야요준 놨거고냐느는다대더던습어었으응지 뇌더어졸 뇐다 뇨를리키 누가각겠고구군굴기길나는다던도라락런렁렇려룩룽르른를리릴마며면명수시아어에우운울워웠이인자적정지 눅눅하한해 눈가과금길까꺼꼬꽃높다대더덩도동뜨만맞매물뭉바발밭보부빛사송싸썰썹앞에엔여오웃으은을의이인짓처총치투티화 눌까러렀레려렸리린어지해 눔과에을이 눕겠고는다더던듯자지혀히힌 눗물방 눠도서야 눴고는다소어 뉘는며신어었엘 뉜다 뉴가까는도라로를스얼에욕잉판 늉을 느그긋껴꼈끼낀낄낌냐네니다닷라러려렸리린림릿새슨질티 늑대 는가구군까다단대데디서요지 늘값게고과구귀길까꽂다던도따땀려렸로리린릴막만면바밖밭부빛빵뿐색섬수아어었에여요은을의이인일자정지진질처축하한함항해했 늙고는어었으은을자지 늠한 능글동력사선성소숙을의이청하한함합 늦가거게겠겨고기깎네느는다던도둥봄습어었여으은을잠지추춘춤춰췄 늬가네는다로를만별야에와의인 니가거건게겠고골구군기긴길까께끼나냐네느는니다더던도든들때라란래로를마만메며면바발보부뿐석세셜스시아야어언얼없었에엘열오와요의인입자잖저죠즈지째처카콘큐탕터테트티폼피한 닉과네에은을의이 닌가다단데지 닐곱까도라로봉에을이지창하 님과까께네다도들마만맞방보상에용으은을의이인입처판하한 닙니 닛을 닝머복에용크화 닢을이 다가거고곤과관그급기길까나낚낭녀녔느는니닌닐다달답대더던도독드든들듬라락란람랑랗래랭려렸로롭루룬룰뤄르른를름리린릴림립만메며면못무문물미발방보본볼봐봤부빈빵섯세소솜수순스슬시신실쓰애야언에엔연였예오온올와요용운원유육율은음의이인입자잖저정주준줄줘줬지진짐짜처체쳐쳤치친칠침카큐테투툰툴툼퉈퉜트하한할해행현희 닥과까나만부분불씩에으을의이쳐쳤치친 닦거게겠고기느는다달던아았여으은을지 단가것계골과관기길까내다단답대데도독둘력련마만말맛면무문받발배백번보봉부비사상서속수순숨시식신실씩아양어에역영오옷우원위으은을음의이일입작장점정종지짜짝참체추축층칸칼테톡팥편평표풍하한함해했호히 닫거게겠고기는다던습아았으은을음이자지혀혔히힌힐힘힙 달가간걀게고과구궈그기까내다더던도동됐되된떡라란랐랑래랜랠랬러려력렸로록리린릴링마만맞며면무밖밤보봉부비빛산시싹쏭씩아았에엔여였용원은을음의이인입자지집짜째쯤차처콤큰토팽하한할 닭가갈강고곰과구꼬도똥만발볶부에으은을이집칼한 닮게아았은음 닳게고는더도아았으은을 담가겨겼고과그근글긴길까는다담당던도동료만밖받방배백벼보부비사센소스실아았양에엔요용우원월으은을의이인임입장쟁조지집처하한할함해했호회히 답게과글기까니다답대도례만방변보부사안에으은을의이인입장지처하한할해했 닷가길물바새속없 당가게겨겼과구귀극근기긴길김께나뇨님당도들만면무미번보부분사산시신에연으은을의이인일입자장직집첨포표하한할해했황히 닻을줄 닿게고기는던아았으은을자지 대가각갈감강같개거걸게겠견결경고골공관구군권궐극금기길까꾸나낮네놓느는니다단담답대더던도동된드든들듯등떡뜸라러려련령로료륙를릉리마만며면모목무문미밑박받밭보볶본부비빗사상서섬성세수숲시식신십안앉야어에엔여역열였예와왕요용웅원위응의이인일자잖장전접정조주중지진째쪽찌창책처천청체추출충칸타판패팻편포폰폿표피필하학한할합해했행형호홍화회 댁에으은의이 댄다서스 댈게수지 댓국글말 댔고는다던습어을지 댕기을이 더가구군그기나냐는니다더덕도들듬라러럽로를링만미십에요우욱운울워위의이자지치하한해했 덕구규길담배분빵사션수순스에여였으은을의이인일임장질집출피해 덖다 던가다데스에으을의전져졌지진질짐트하행 덜거고그기너다대댄댈댔덜란렁미어컥컹 덟부에이 덤덤벙벨볐불에으은을이지하한히 덥고다석수지 덧그니대댄댔문바발붙쓴칠하 덩굴달방어이치 덮개거게고곤기는다던밥어었여였으은을음읍이인일자죠지쳤치친 데가간고군기까나네는니님도라레려로를리릭만면모미부뷔서선스씩야어없었에엔였예와요우운울워웠의이인일잖지쯤처쳐크클피 덴가다서의이 델리베보에은을의이하 뎃손 뎅바 뎌도서요 뎠다 도가감같개겸경계고공관괜교구국권그까깨꼭나났널넛네느는다담대데도동둑라란랑래련로록롱를리마만말망맡매면무문미박발밭배변보봉부블사상서석선성세송수순슨시식실심씩야약어에엔여열영예와왔요용우운울움원윤율의이인일자장쟁저적전주중지직진짓착책처철청치칸쿄키토트특팀판표풀피하한할해현화회훈희 독가감고과관님단대도료립무백사살서석성실약에오용으은을의이인일자종주증차채초촉특판하한해했회후 돈가값과까다도되된만밖보부어에으은을의이주쯤 돋는보우운이친 돌가거게겠계고기긴길까다담더던덩돌들라려렸로리린릴림만멩며면무문바박발벤보본볼봄봐봤뼈산색솥식아았에은을의이자잔잡지집처탁탑턱풍해 돔이 돕겠고기느는다던자지 돗가개물자 동가감갑거경고과굴궁그글기길나남냥네대도동딸래료만맹명무문물반방백벨복부사산삼상생석선세센수술시식실아안양업에여영요용율으은을의이인자작장전정제조주지집짓쪽차창처철체킥태텃트품풍피하한해행헌현호화회 돛단에을이 돼도서야요지 됐거고나냐네느는다단대던든습어으을음잖죠지 되감거게겠고기긴길나냐네뇌뇐느는니더던도돌든레려며면묻물받사살새세시신십어었오자잖죠지짚찾파판팔풀 된다대데장 될게까수지 됨에이 됩니 됫박 두가거건게겠고곤과구근기길까꺼껍께나냐느는니다더던도되드든듯라러렁레려렵로루르른를름리막만말머며면물밥부색세셔셨소솔쇠시식신십약어었에였와우운워웠유의자전절지질집처커통툼피하화 둑과길맞방어에으은을의이판 둔갑다덕산치 둘게과기까도둘라러렀레로리만밖보뿐씩에엔은을의이인일지짜째 둠과에으을이전튀 둡게고니다지 둣가국방집 둥과굴근글대댄댈둥실어에오을의이지한 둬도들라서야요져 뒀고냐는다대던습어으을 뒤가고까꽂꿈나는늦다덮도돌따뚱뜰라로론를마만면바부섞야엎에엔였예요의인일적져졌죽지진집쪽차채처척축치크통틀판편풀 뒷거걸계고골길다담마말맛머면모목문바받발방복부사산수이일자장전절정좌주줄창칸 뒹군 듀로 드가거게계그글긴까나냐너네놀느는니님다도드득들디라란랑랜랩러럭럼럽레려렸로르를름리릭린릴림립만맨머먼몽무문물민반백볼부브뿐섬세셋셔셨숍시식신실십업에엔예와워웨위윈의인점줄즈집짜째커타트티판폰 득거구대도되될은이점하한할해했히 든가다든버에요을의이지하한함해혼히 듣거게겠고기네느는다더던도되든습자잖지 들가갑강거것게겠고과국기길까깨깻께꽃끼다더던도든떠뜨뜬뜰라락래러렀레렌려렸로르른를리린릴림립만먹며면목반보부뻘수썩아어었에여였용으은을음의이인일임입잎자잖죠지진쭉처쳐추춘춰췄켜켰키킨킬통판하한했흔 듦과은이 듬감거게고기는다더던떠뿍어었으은을이잇자지직한해히 듭공돼되만에으은을이장지짓해 듯이하한할함해했 등갈감과교급기까나단대도록롱만반받버부분불뿐산성어에으은을의이인일잔장졌조지진짐짝판포하학한항히 디가건겠고광기까나냐네는님다던뎌뎠도든디딘딜딤라렉로룸를마만며면밭밴보부뿐서석선션스씩아야어언에예오와의인일입자저제지짜쯤처카케테트퓨화 딘가다지 딛는지 딜방 딤돌섬스에은을의입 딧불에 딨어 딩과동에은을이집케플한해홀 딪는쳐쳤치친칠혀혔히힌힐 따가개고구금기끈내낸네는님다돌뜻라랐려로르른를리며서옴요자져지진질짐 딱거단따딱밤이인지하한해했히 딴다말사생소집짓청판 딸과기깍꾹나네도랑려로린만보에은을의이지처 땀과까마만범에으은을이 땄다어 땅도속에으은을의이치콩하한해 땋는아았여은인 때가그까나는다도라랑려렸로를리린릴마만맞면문밖보부뿐서야에와요우운의인조쯤처표 땐다 땔감 땜선을질했 땠냐느는어을 땡땡 떠가나난날남납났내냐넘는니다도돈돌드든들듬맡먹민밀보본서세셨안야오올져졌주진 떡갈값과국꼬도만메방보볶부살에으은을의이인집카판하할해 떤다데지 떨결고구군기까다던떨려렸리린릴림며면어었이지치해 떫은 떳떳하한할 떴고는다어을음 떻게다던든습 떼가겠고기는다더던라러려를며면목서세어었요인일자지 뗀다 뗄게지 뗐다소음 또각는다랑래렷박야 똑같딱똑바부히 똠얌 똥말머별이집해 뚜껑라렷막 뚝거까딱뚝배에을의이하한함해형 뚤게고다비빼삐수어었지한했 뚫는다던렸어을지 뚱뒤하한함해 뛰게고기놀는니다던듯라려며면세셨어었자지쳐 뛴다 뛸게래지 뜨개거겁겠고기끈느는니다더던러려렸리린릴며면자지 뜬금다대소하한 뜯겨겼고기긴는다더던어었으은을자지 뜰까로에지히 뜸상을이하한할해했 뜹니 뜻과대도만밖부에으은을의이인일입하한할함해했 띄게는어엄우운울워웠지 띈다 띔한해 띠가기를며에 띵해 라가간갈갑갔거게고구군그극기길나난남내낸네노놓느는니다당더던데도드든들디또라려로르를리마만멘며면모미바박반벤벨보볶본볼봤부붙블산상샹서석선설섰세셨솔스신십앉야에영예오온올와왔요우운워유의이인일임잉자잡점져졌줘지진질짐집처체카커켄켓코크타탄탕테토톤트티틴파펠하한희 락가거과기까날눈달대도되뒤마만말모문받방부실에엔으은을의이인입지질째처칼통하한할해했형 란과군궁길나다데도드로만말바불빵뿐색스에은을의이인찜처체츠트하한할해했히 랄까린지 람개객과권길까끼네답대도됨들마막만맞보부분뿐석선슈실씩에요용으은을음의이인일임입자쥐증차창처탑통하한회 랍게과니다도만에엔은을의이장지초 랏빛 랐거고군기네느는다더던소습어었으을죠지 랑감거게과글나니도또만말받방보부분블비스어에엔요으은을의이인일주채처천틴하한할해했형 랖이 랗게다 래가간걸고까꽃끼나냐너는니다대던도동됐되된든들디떡라러려로를만면바방밭버부사색서선성스시식야에엔였예와요의인자전졌조주줄지진질집째쪽처층클터턱톱통판퍼폭피픽하한할해했형 랙스에엔은을이커터 랜다드디만서지치턴테트 랠지 램과실에펄프핑 랩을 랫감길돌마목방사소입줄집폼 랬거고구기나냐네느는다단던듯소습어으음잖죠지 랭도에이커크할했 랴가나는를에오와의 략기본 량과관기까대도리만부사스용으은을이진컵표품 러가간갔게겠고공그글기나난날남났내낸낼냄냈냐너네누눕느는니닝다대댄댈댔더던덩도둔드든들디떨뜨라래려로를리만맨머멜면미바보본볼부분붙브서선설섰세셨스시실싸싼썼쓰쓴앉야에였온와요우운울움워웠의자장져졌죠지진질짐코핑하 럭거과바스에으은을의이인집 런가과다던데보볼스에은을의이지치칭트하한함히 럴게까듯수지파 럼니블없요을통틀 럽게겠고공기냐다던식에은을이지하히 럿과을이일 렀고냐네는다단더던소습어으을죠 렁거길다대댄에이인일쩌차찬크탕하한해했 렇게고구군다대듯습죠지 레가고국기길꽃나느는니다도드들디딧라로르를만며면모몬바박밥방벌보부비뿐소쇼스슨슬시씩아안알에엔예오온옹와의이인일임지집째차츠칭코크킹탄턴테트파패페펠학해 렉상션스터 렌과다드딩스으은의이즈지치터펠 렐과레이 렘도은이인 렛을 렜던 려가간갈갔견고기나난날났내낸놓놔놨는니다더던도동두둔드든들라로를면받보본서선심앉야예오온올옴와왔요우운울움워원웠인입져졌주준줄줌줘줬지진질짐하한해했 력감거계과기단도돼만물발부사서석에엔으은을의이인자창한할해 련과님대도됐되된사센소시에용으은을의이장하한할해 렬로을이하한해 렴으은을풋 렵게겠고네다던부습에엔으을의이지 렷이하한해 렸거겠고구나냐네느는다단대더던든소습어었으을음잖죠지 령과관대도들받부새서석술시에왕은을의이장조지처하한했형 례가길나날냐네는니다대더도라로를만명복상식야에엔여였예와의인입자청품하한합했 롄과으이 로가게고구그까나냐네놈는니다답당대도드든들등딘따라란렌로를리마막만맨면미바반받배버변봇부브비뿐사서세소수스아야에여연였예와요우운울움워웠웬의이인입잉자잡장저젝조죠주즈지질집짜채챈챌챘처체치컬터테텐통트티퍼펌페표프플피필하학한할해회 록과관금기까달대도되마만물보부불빛뿐상색서시실에엔연우원으은을의이입자장증지코판표하한할해했 론가문부에용으은을의이자장칭테하한해회 롤님러을이 롬과바이 롭거게고네다던지히힌힘 롯가된불 롱나뇽면보에은을이차코패 뢰가감고다로를서성에와인하 뢴다 료가고관기까나는다대도됐되된들라로를받복비사상센소수식실야에예와원음의이인일입증처품하한해헤 룡의이포화 루가강거걸게고기까나냐노눈는니다더던도든라려로룩를마만멘며면뭉미바버부뿐셨셰스시씩아안야어에엘였와원의이자잖장즈지짜째쯤치카키타터틴페프하한함해했 룩과까달말시으은을의이입진하한해 룬과다 룰게까래로북지 룸과메미서에으은을의이 룹시의이 룻바밤배 룽바지 뤄도서야요져졌지진 뤘거고기는다던든습어으 뤼즈 류가강건결기까나는다달도됐되든로를마만밭별보부상생선성세센시식안알에엔예와요의인장점조줄지진처철층타하한함합해 륙선시의장하할 륜당은이 률과로사상은을이 륨만부을 륭하한함 르가간거게겠고골그기길나낭내냐네느는니다담대더던덴도되든듯딘라러렀려로르륵를마막며면모무바반벤부사샹세셀셔셨슬시식신에였오와의익자잖죠준지쳐쳤치친칠침케크키타테텐툠투트튼티페푸하 른과까께네넷눈다답대데도두둘들말바발빛세셋손스아안에여오으은을의이인일자지쪽처팔풀하한행 를게교까로린수요지타 름값과길까꾼난날다달답도돈들때떡마만망밖밤방보부비빚뿐없에엔옷으은을의이인입장조종진째쯤처칠카통투판표하한휴 릅니 릇가과까대도마만밖부씩에엔으은을의이인입장째처 릉과도에역원으은을의이파행 릎과길까담만부에으은을의이 리가감개거게겠고공관광구국굽그극글금기길깅까깔꾼끈끝끼낌나날내냐네넨노뇨느는니닉님다단대더던도돼되된두드든들듬듯뜬띠라란랑래랜러려로를마막만말맡며면모묵문물미박밖밥방밭배버번법베벽병보복본부뷰브비뿐사산색서석세셔셨소수스슬시신실씩아안앙앵야어에엔역였예오옹와요우운울움워원웠위의이인일입자잖장저적점정제조죠주죽즈지진집짜짝째차창책처쳐쳤축춤치친칠카칼커케켓켜켰클키킨킬토트팀파판팩퍼포폰표품프핀필핑하학한할합해했행허후히 릭과스은이터풀 린공과관까나넨다대데덴드리만메보뿐수스아애에위으은을의이지처천턴 릴걸게까란래수에은을이지 림감값과길까꽃당대도들막만머문받보부빵뿐살색없에엔엽욕웨으은을음의이인자질집책처철체치판표프한해 립공과금기니다만문미민박밭보서성스식에영은을의이인작잡적주지출하한해했 릿감느만빛세속에을이집하한해 링공과에워은을장크핀화 마가감개거건겨계공광구귀금기김까꾼나냐네녀농누뉘느는늘니님다당대데도동드득든들디땅라랑레렌력련로루룻르른를릅리만머면무물밭뱀법보복부비사산서석세셔셨솥쇼순술스시신실심십애야어에예와왕요우운울움워웠을음의이인일자작장저제조족종주중지짜째쭈쯤차찬찰찻처철쳐쳤추취치친칠침카커케켓탑태터테토트티포하한할했흔 막간걸겠고과국길까내냇는다대더도례막만배비사상스시식아았에엔으은을의이인일지집차창하한해했혀혔횟히힌힐힘힙 만기나난날남났년다덕데두둔둘둣둬뒀드든들료류만병복색석성세수식실약에요우원으은을의이인일입있적져졌조족중지진질찬체춘치큼하학한할합해했형호화히 많고길네다더아았으은을음이지 맏딸아언이 말가고과기까꼬끔끝녀농다대더던도동든들똥뚝뜻라락란랐랑래랬레려렸례로리린릴마만맛며면문밖반발버벗보부뿐소솜수순실싸썽쑥씀씨씩아안았어없에엔은을의이인일입잇있자장재쟁정조지짜짱차참처총투풍하한할함해했희 맑게고다더던아았으은음 맘대때 맙게고기네다단대습시지 맛과도만보본볼봐부비없에으은을의이인있자집 망가각간갈갔고과길까대도둑루만미보부사생석선설스시신실아에용울원으은을이인주진쳐쳤초층치친칠칸탑토퇴하한할함해했 맞게겠고기나네느는다닿대댄던물바받벌붙서선설섰세소수습아았으은을이자잖잡장절죠지추춘출춤춥춰췄혀혔히힌힐 맡거게겠겨겼고기긴길김느는다더던든아았에으은을자지 맣게니다죠 매가각겠겨겼고기긴길까끄끈나너년뉴느는니님다단달대던듭라랑로료를만매며면무물미번부사상서섭소시실안어에여였와용우운워원웠의이인일입자장쟁점정주직진질집처출칭콤키트팀표품하한할화 맥과나만부씨은을이주줏집 맨날눈다땅리말머몸발밥살손얼을투틱해 맬지 맴도돈돌 맵게기네다습 맷돌자 맸고는다단 맹만맹물선세소수약에영은을이장점지 맺고기는어었으은을음지혀혔히힌힐 머가그금까네는니님다드로를리릿만무문물뭇스슴신쓱에였의지진턴플 먹거게겠고구글기길냐느는다더던든만먹물밥부빛습어었여였으은을음읍의이인일자잖재줄지태통하한할해히 먼드바저지트 멀다대뚱리면미어었죠지쩡찍티 멈추춘출춤춰췄칫 멋대보을이있쟁져지진쩍 멍가들만석에으은을이하할해 멎고는어었은을자지 메가고그기긴뉴는다달라러르를리면모밀서스슬시신아어우운울워웠이인일종타트 멕시 멘다소의집터트헤 멜로버을 멤버 멥쌀 멧도돼을이 멨는 멩이 며느드든들시칠 멱살 면과까담당대데도들를마만목무밀박받보부사서세손실에엔역요으은을의이인장전접제지집째하한허회 멸종치 몄다 명가과구기길까단당대도동되드란랑령록료륜만문보봉부분뿐사상서석선세소순스식실씩암에예옥용으은을의이인일자장재절조짜쯤찰채처천체쾌판패품하한할함해했화회희히 몇만백뿐십이인천 모가건경교국금기나내네노는니님다닥델두둠드든들라락란래레렐로루르른를름릅리마만먼바반범복부뻘사상서설셔셨순스습시신실아안았양없에엔여였영와욕으은을음의이인일임자장재전종지직진질집찌차창처칠컨태턴텔토퉁티판하한함해험형호 목가걸검격공과길깃까단대덜도동련례록마만받발밴베부뼈뿐사살소수숨시신에엔요욕원윤으은을의이인장재적전점조줄처청초캔판포폴표해 몫과까도만부뿐에으은을의이인입 몬다도드밤밭으은을이지테트 몰게고골다던된두라락랐래려렸리린릴면비아입지트 몸과놀단담만무살소에으은을의이인입조종짓통푸 몹시 못가값과나난났다도됐되된될마박부생에으은을의이인입처판하한할함합해했 몽고골과당데돌땅룡술에으은을의이인 묏자 묘길를목사안에음지판한 무가거겁것게겸경계고과관국급기길김까껍꽃나난너논느는늬니님다답대더던덤도두들등디딘뚝라란래렇려력렵렸례로료르른를릎리린만명모문법복부빙사산새색서선설섭성세소쇠술숲슨승시식신실심십아안알언얼엇에역열였영예와용원음의인일입자작장적전제져조줄중지진집차채척쳐친침토트튼틀팀판표한해했현화효 묵게겠고과기까는던만묵바밥었에으은을의이자주지직집하한했혀호히힌 묶게겠고기느는다던어었여였으은을음이인일지 문가간갑객결고과관구군기까난날났내다단대도드득들래루만묘밖받방법별병보부사살상서설성세소손시신실씩안양어에엔영예오으은을의이인입자장재점제중지진질집짝차창처탑태턱틀틈패풍하학한할해했현혜화회 묻거게겠고곤기긴느는다더던되든듯습어었으은을자잖지혀혔히힌힐 물가감값거건게겠결고과관교구국그기길까꼬끄난냉네넷놀다닭던덮도동두둘드든들때떡량러럭레려렸로론류리린릴마만망맞매머며면물미밑받밥방벼병보복부뿌살상새선세센셋소속쇠수시실아안약어없었에엔여역열용웅원으은을음의이인일자잔장전점정조주줄지질집짓짬쭈찜차처총컵코탕탱터통티파패품하학한함해회횟 묽어 뭇가거댄잎조해 뭉개게술쳐쳤치텅 뭍는사에으을이 뭐가게고냐니더든라래랬로를부야였예요 뭔가데지 뭘로요 뮤지 므라로리 믈렛리 믐까달밤에을이 미가간경고구국군궁끄끼나널네는니님다닫대더덥도동드디라란래러련령례로롭루룬룰룹뤄뤘르를리만묘발밥방보복볶부뿐사상선세션소수숙술숫스시신쓰아안야약어엄없에역였예와완용운움워웠유의이있자적정제줄즈지진집처쳤축츠치터테트팅하학한해호 믹스 민간경공과규네다도들만망무물박방서석센속아에오요원으은을의이재짜채턴트폐하한할해했혁호회후 믿거게겠고기긴냐느는던습어었으은을음지 밀가감거게겠고과국기까꽃다당대던도라랍려렸로리린릴림만며면묵물번상색소수어었은을이인자전지짚착코크키하한함해 밈없이 밉게고긴네다보지 밋밋한 밌거게겠네다어었을잖지 밍까더은을이장 밑그까단도만면바부에엔으은을의이줄집창칠판 바가강게견구까깥꾸꾼꿀꿈꿔꿨뀌뀐뀔뀜뀝나느는늘닐다닥닷도둑들디라란랄람랍랐래랜랴렌로르른를름리바보브비빠빴쁘쁜쁠삭스슬싹야에엔오와요우위윗의이일자지질집짓짝쳐치친칠코퀴타탕텐토피하 박게고구권꼬넝눈는다던도동또람로물비빛사세수스아았업에여였옥용으은을음이인임자전종주죽준쥐지집차채하한할해했혀히힌 밖까만에으은을의이인처 반가갑값걸겨과기긴까나납년다닫달대도드들듯디딧란려론만말명미바박밖반백복부사색서석세송숙실씩에엔역열영올용원유으은을음응의이인일입자장전점정존주죽지짇집짝째쪽쯤차찬창출칙팔포품하한함해했환 받거게겠고기길네느는다더던되든습아았으은을음이자지쳐쳤치친침히 발가갛걸견과광굴굽권그급길까끈끝대도동된뒤등라랑레렌령로리릭만매머목밑바받부사상색선소시신실아언에역은을음의이자장전제주지집짓짝차처쳐층치코탄톱틀판표하한할합해했효 밝게고기다도아았으은을음지혀혔히힌힐 밟고기는다아았으은을자지히힌 밤거과기길까꽃나낮눈늦도들마만바보부뿐사산새색샐샘샜송시씩아에엔으은을의이인일잠조중짜참처하 밥값과그까도때만맛물부상솥숟에엔으은을의이줄집판하 밧줄 방갈값객과관구금기길까끈네님대도되득로마만말망면명문물바법보본부비사산색서석솔송수순식아앗어에엔역염용울위으은을음의이인입자장재적전점접져조준지차처철청촌충치콕탈파패풍학한해했향형호황 밭과길두만보부에으은을의이일협 배가겨경고관구기까꼽꽃나낭네는님다달당도드들라려로롱를마만면번부불사상석송수숙순식신심야어었에역열였와우운울움웅워원웠윤의이인전정제준즙지짱쯤차처추춧치터트틀팅편표하한함합현 백강과기꽃나단도령로릉마만무미반받보사색숙승실아야업에엔여열엽유은을의이작조지질팀패하한할해했혈화 밴다드을쿠 밸런리브 뱀을이처파 뱃고길노놀머사삯일전 뱄다 뱅뱅이 뱉고는어었은 버가거겁그금까너는님다드들랜러려렸로른를릇리린릴림몬무블사선섯스실에와의이인전젓지진터텨텼트튼티틴틸팀풀하행 벅꾸이인적지차찬하한 번갈개거과까다대댄데도듯리마만밖번보부뿐식씩아에엔역영요으은을의이인져졌줄지진질째쩍쯤처표호화 벌갰거건겋게과금기도들떡러렁레려렸로리린릴만며받뿐써씩어었에여였은을이인주준지집처초칙침통 범과까님도만벅부사서에위으을이인종죄준채택퍼하한해 법경과까당대도등률만무부사상서식약에왕원으은을의이인적전정주진책학 벗거게겠겨고기긴길는다던든어었으은을의이자지 벙거글긋대댄어 벚꽃나 베개갯고껴꼈끼낀낄드라란로르른를버스어었여였이인키테트푸푼 벤가다더션치트 벨까데도라로벳부소에을이지트파 벵후 벼가도락랑려루룩르른를린슬우운움워 벽같걸과길까난녘닭돌들등란마만면바반밥보부빛새색시에엔으은을의이인장주지처하한해형화히 변경공광귀금기길까단덕도동두론명미방세수시신에옥요은을의이재지하한할함해했호화 별가개거것과관길나난당대되똥로리만말명밖받법빛사생서아에은을의이일자장전점주지채처표하한할했회히 볍게고다 볏짚 볐다 병간과까다단대도동두든들따뚜리마만목문밖부비뿐사상서실아약에역원으은을의이인입자장조지집철태통풍하한했 볕과에으은을이 보가거건게겠경고공관글금급기길까나내낸낼냄냅냈냐너네느는니닛다대더던도드든듯디따라란람랏러려령로류를름리만며면문물미법보부살상석성세셔셨수스슬시신실십쌈아안았야에여였영예온와육음의이인일임입자잔잖잘장정제조존좌죠증지직집찬청초충칠컬타태탠탤탰통트틀팀폭풀하한할해했행험호 복고과구국권귀까날도되된례리만무받보분사수순숭식싱약에용원으은을의이인임잡점제조주죽지직집층판하한합해했형희 볶고느는던아았으은을음이인자 본가강과관국기능다도떠떴래론명모문부사색소식심어업에용으은을의이인장점제채책체편하한휘 볼걸게과까더드래로록룸륨링만멘에은을이일장지코트펜품 봄과교까꽃나날내마맞바받밤부비아에엔옷으은을의이표 봅니시 봇대에이일짐청 봉가과구군급녀놋다당대례만사석선소쇄수순숭에오우으은을이인장재정지진태투틀하한해했헌황 봐도라서야요주준줄줘줬 봤거고구기냐네느는다대더던소습어으을자잖죠지 봬도요 뵈러면 뵙겠고기는 부가고관교기김까끄끼나냐네녀는님다단담당대도동두둣드들디딪뚜라랑래러럼럽려렸로르른를름리린마만면모민방보부분뿐사산상샤서셔속수순숴스시식신실심싯싸안양어업었엉엌에엔여였예와요욕용위유윤으은을의이인임자잣장재적전절점젓정조족주지직집쩍찌차채처쳐쳤초추축츠치친칠침케탁터턴티팀평표푼풀품하학한할해했화활 북도돋동디만문받부북서소아에을이적쪽촌카토하한 분가간갈과군기까께노다대도된들량류리마만명모밖보부뿐석소쇄수식실씩야에위으은을의이인임입자장증짜째쯤초칠침필하한함합해홍히 붇는 불가같거고과교구규금기길까꽃나난능다닭대던덩도똥량러렀려렸로룩리린릴마만멍며면발법부빛사새신쌍쑥씨안양어었에으은을의이자장재죠집참처축침켜쾌타탄탔퉁판편평필하합행화확 붉게고다어은히힌 붐벼비빈빌 붓감고과글끝는다부에으을이자 붕과괴대어에으은을의이 붙게고기는다던드든들습어었여였으은을이인일임자잖잡지 뷔가까를시작페한할 뷰가는도를에파 브가골나는도라란람래랜런레로론루룩룬르를리릭스에영와인차클해 븐과에은을이 블과라랙랜러럼레렌로록루릿석에은을의이카타티 비가건겁게결계고공과교구군극기긴까껴꼬꼰꼴나난네넥녀누눗는늘니닐님닛다단대도됐되된될됨둘든들뚤라로롯를리만매며면명물밀바번법벼보부비빈빔뽑사상서석성소수스슷실싸싼아야약어었에였예오옷와요용우운울웃워원웠위유율의일자잖전조즈지질집째찜책처쳐추춘출춰치친칠커켜켰큐키킨킬타탈탕테튼틀판평품프하학한할해했행 빅토 빈과다대도리말방백속손스에으은의이자집쯤칸터틈티 빌딩라러려렸리린릴면바어었지포 빔국냉밥프 빗겨과금기긴길나는대댄던듯맞물발방소속어었은을자장줄질집 빙글긋기벽빙선수워차판하 빚거고과기까는다던만보어에으은을의이인졌지진 빛가과광구깔꽃나난날낸도들만무바부약에오으은을의이인입줄축 빠가나냐뉴는도들듯뜨라랑로르른를름릅만보삭서야에예와요의일져졌지진질짐집처한 빡거여였이인하한해했 빤다히 빨간강갛개갰거고기대라랐래랫러리며아이지 빳빳하한 빴고나는다어죠 빵값과댄도마만빵사삽에으은을의이집학 빻거고기는아으은 빼게겠고곡기꼼내낸놓는다더던도돌든뚤라래려먹며면물미서세시신앗야어요자지 빽빽이하한해 뺀다 뺄게까지 뺏기긴길는듯어으은지 뺐고느는다습어으잖 뺨에은을의이 뻐근꾸서요하한할함해했 뻑뻑인하해 뻔뻔하한할해했히 뻗고는다던어었으은을지쳤친 뻘게이 뻣뻣하한했 뻤어 뻥튀 뼈가대를에인칼해 뼉까부으을 뼘도만씩에은을이쯤 뼛거 뽀드득얗 뽁뽁이 뽐내낸 뽑겠고기는다던아았으은을자지혀혔히힌 뽕집 뾰로루족 뿌듯려렸리린릴연옇 뿐이인일입 뿔로에을인테 뿜는 쁘게고냐네니다대더면시잖지진 쁜갑데지 쁠수 쁨과도을 쁩니 삐걱끗딱뚠뚤를었져졌죽지쳐쳤치친 삑삑 사가각간감거건게겠격경계고곡공과관교구권귀귄귈귑그극금기까꾼나납내냐냥노느는니님다단답당대댄던도돈동드든들또띠라람랑래러레려령로료를리린립막만말망며면모무문물박밖받발방백범법별병보복본부분뿐사상생샤서석선설세소수슴시식신실십야양업에엔여역연열였예옥와요용우운원위유육은의이인일잇자장적전절점정제조죠주지직진집짓찰채처천초촌추춘치카케쿠키탕태택토투팀파판포표하한할합항해했헌협형활회후흘히 삭감아였은이인임제한 삯에으은을 산가간객골과기길까꼭꽂나다대더도동됐되들등딸로림마만말망맥문물미밖복봉부불비뿐사산살서성소속수시식신실악어에역용울원으은을음의이일자장적전제조중지채책처천촌토팀표품하한할항해했행허호화 살가갑갗거게겠고과구금기길까님다더던도든뜰라래려렸로롱리린릴림며면문부사살아았얼에엔은을의이인일입자장지집짝처통팀펴표피핀필핌형 삶까는다도아에으은을의이 삼가각거겹계고는대랑루만백분사색수순스십아았으은자지척천촌층켜켰키킨킬합행 삽날니으은을의이 삿갓길날대돈바짐포 샀겠고네느는다대어으지 상가감값객견경계과관구궁금길까께냥단달담답대도되된드들등력류마만무문박방버병보복부비사상석선설센소속쇠스식실안암액약어에엔여연영예용원윤으은을의이인일입자작장절점정주집징차착처철청추치캐태택통팀패표품하학한할합해했행현형호화환황회 새가거것겨겼고기긴길까끼나난내냐는다댁도들라로롬롭를마만면미밖밭벽봄부빨삼색소순싹알어언에예온와요우운울워웠의인잎자장지집짜째참축치침콤털파한해 색고과깔내다대도됐마만부빛사상색소시실안야약에연요유으은을의이인일조종처칠하한할함해 샌다드들 샐러 샘까낸물에엔으은을의이터플하 샛길문 샜냐다어 생각강겨겼계과굴기긴길김까님답도동됐된두들루마맥머면명물방복분뿐사산색선수시식신쌀업에요으은을의이인일전존주증채처체초크태토하한해했협화활회 샤가는란르를부야에오와워의프 샬럿 샴페푸 샹궈그들은젤 서가각간갈갔강거걱게겠경고관귀글기까나낭너네느는늘니다단당대더던도두둘드든들등라란랍래러럽려렸로류른를리린림마만먹며면명모문미받방버번보부비빙뿐사상생서성세셨술슴신실아안야약양얼에엔연였영예온와요용우운울움워원웠윤율은의이인입있자재적전점정져죠준지진쪽찰책처초촌출투툰툴툶툽트포표풍프핑하한할함해했화후희히 석가강고공과구규까날다달대도등떡라류마만무문미방버부뿐사상실아에엔영원으은을의이자장조주지진탄탑판표하한함해했호회희 섞고는다던어었여였으은을이인일임지진 선가감거계고곡공과교구권글길까내녀다대도동된두들뜻로루만물미박반발방배베별보봤불비뿐사살상생선소수술식실심안언에여영용우원유율으은을의이인임자장재적정조주지집착채택터표풍하한할해호화황희 섣달불 설가거건게계고과교까날다도득렁레렌렐렘렜로마만면명모무문보비빔사수아악어에엔여였우위은을의이인일임입자적전정주지차쳐쳤치친탕태팀팅퍼프픈하한해희 섬과까들마별사세에으은을의이집행 섭거게고과기네니다던섭소습외은을의이정지하한해했 섯까부에을의이인일전집째 섰고네느는다더던든어으을지 성가강거검격경공과곽관교구귀균극금기길까깔껏냥녀당대되된루마모목묘문물벽별복북분빈사산소수숙실아악안에영완우으은을의이인일자장재적전조주질채처취큼탄태터표하한할함해했향호화회훈 섶다을 세가게겠계고곡공관구금기나놓는다답대더던데도드듯라러련례로르를린만먼며면미바발배버보부브사상서세션손수시신심아야어에연영온옷와요우운울워월웠유은의이인일입자점제져졌족지진집차책츠코쿼탁터테트포품하한함합해했헌화훈히 센다서터트티 셀게래러로룰이지프 셈과만에으은을이하한할해했 셋과까도만방부뿐씩에으은을의이인일집째쯤 셌냐는다소습어죠지 셔다도서액야요의츠터틀하 션과마뷰센에은을의이학 셜리을 셨거고구군나냐네느는다대던습어으을잖죠지 셰어이프 셴지 소가갈감개거견곤곱곳공국규극금기까꿉나녀년농는다달당대도독동돼됐되된될들라란래량로를리마만망매맷머면목문믈민바박방범병보복부분불비설셜소속송수스시식아야에엔연예와외요용원월유윤율은음의이인작장재전절정주준줏중지진집처콜토통파포폰표품풍프피하한할해했현형홀화환회희 속감공과기까내눈는담대도된뜻마만말박받버보부사삭상선셈식아았에여열였옷요원으은을음의이인임죄주지처철초촌충테표하한할해했활 솎고는 손가거과글금길까깍꼽끝난녀놀님대댄도들등때뜨마만말맛목바발방버보본볼봐봤부빈뼉뿐사세수쉽써쓸에으은을의이인입자잡재전주질짓짜차처톱팻편필하한함해히 솔게과기길꽂네도랑로매목방뿐섬숲아에은을의이입잎자직질트희 솜과사씨에옷은을의이털 솟구는아은을자 송가곳과광구국금기길나년댄도되된될만반별보부분비사실아에엔용으은을의이인일입장정지진처편하한할합해 솥과단뚜만밥비에은을이째 쇄가골기는돼되된를물박빙소한해 쇠가고공까는다도라로를마만망부붙뿔야약에와의전창테판함 쇳가소 쇼는룸를바와윈의인체케쿠팽핑 숄과도을 숍에은을 숏컷 수가간감강거건경고공광교구국군금기길까께꾼나난납네녀놓는능니님다단달담답당대도돗동됐된들라락랑량레련령로록롭료룩를리마막만많맥면목몰문박밖방백법변병보복부북분비빈뿐사산상색생석선설셨셰소속송수술스습식신십씨씩아안압액야양어업없에엔역연염였영예온와요욕용원위유육의이인일입자장저전점정제조족종죠준줍중증지직진질집차채처천첩초출취치칙타터틀팀판펀평표풀프플하학한할함해했험현협호화확 숙객과답대려박방부비사성소에여연였으은을의이인일자재제지직집하한함해했회 순간까네다대댓덕데두라례번살서세수순식애에옥위으은을의이임자전정직진찰천타풍하한해화환회히 숟가갈 술가감값과관기꾼대도독래렁로마만맛받버병보비빨사상술실에영은을의이자잔재집축친팀품하학한할함해했 숨거겨결겼고과기긴길김까는던도듯만부소어었에으은을이죽지진짓차찬통 숫가기자집 숭아어이 숯가도불으을이처 숲과길속에으을의이 쉬거게겠고기길느는다더던도듯라러려며면세셔셨시신어었우운울움워웠자잔지질청 쉰다두아에 쉴게래지 쉼을의터표 쉽게네니다더지 슈란를미에즈크타트퍼 슐을호 슝은이 스가강개갯건계고공까꺼꽃꽝나널네노는님다데듬등라락란러럭럼럽레렸로루룸르른를름리릭링마만메며모몰무물미민본부비뿐석센스승식실앤야어에역였예와요운울워웠웨위윙의입장정집처쳐치친칠카캐커컨컬케코콘쿠쿨쿼크클키킨킷킹타탄태탠터턴텀테텔템토톡튜트티틱틴팀팅파판팔패퍼페포표푼프피핏하한행호 슨과비용은이트하한해 슬거곱과그금기도라랙랭러레려로리린링머며슬아에우은을의이쩍처퍼프픈픔피하한 슭의이 슴까께도살속아없에으을의이줄처팍 습게곡과관기까니님다대도만복부생시실에용으은을의이인작장제지체탑표하한할해했 슷하한해했 승강객계과교구권급님달대동들마만무미부선센아에역용윤으은을의이인장재전정주지진차처하한할합헌화훈 시가각간개거게겠경계곗고골공관구군그기길까꾼끄끌나내냐네녀농뇨누늉느는니다달답당대더던도동돼되된드든들듯등라락란래러럽려력로료루를리린립마만멜며면문물미민밀바반방범보부비뻘뿐사상서선설세소스승시식신실씩아안야어얼에엔역연였예오온와외요용우운워원월위음의인입자작잖장적전절제조종죠준중즌지진집째쯤차찰처첩청치칠침카켜켰코콜크큰큼키킨킬킴탑터테트티판퍼품풍피픽필하한할합해했행향헌험현형회후 식가간값객거고곤과구권기까날는단당대도들량료마만물박방부비빵사상솔습실안어었에엔용으은을음의이인일자장재적점중지집처초층카탁통판품핀하한했혀혜회후히힌 신각간감강같거건겨경고곡과관구규기길까께나난났네년념는다당대던도되들랑려뢰료만맛메문밖발밟방보부분붓비뿐사상서석선설성세식아안앙약어없었에여용월위윤으은을의이인임입자작재저전제주중지질차채청체촌축춘탁표하한할함해했행호혼 싣겠고기느는다던든습잖지 실감값거게과기까내눈대도동랑래려력렸례로리린릴링마만망무물밥비성수습시어업없었에엔연외으은을의이인장적제족종주지질처천청측층컷크타토패하한함합해험히 싫고기네다대더던소습어었으은을지 심각값겨고과귀규길내네는다던도돼때려리마만문박받부사상센술스시실심야어었에엔요원으은을의이인일장조지천코판풀하한할함해했호효히 십니몇사삼시오육은이일자칠팔 싯대돌배줄 싱가거겁글싱으장지크클한 싶고긴냐네다대더던소습어었으은을음지 싸개게고기는늘다던락러려매맨며면서안야여요우운울움워웠인전지 싹싹였은을이인일튼하한 싼가값다단 쌀가게과국도독떡래로부빵쌀알은을이집통한해 쌈밥을이지집 쌌고느다어을 쌍과둥무안에은의이인짜하한해화히 쌓고기는던아여였으은을이인일자 쌤은이한 써넣는도라먹서야요져졌지 썩는었였은이인일지하한해히 썬다 썰다던렁려매물미어자 썸에을의이 썹과만부에은을이 썼고냐는다더습어으을잖지 썽꾸이일 쎄요 쏘고기는러아일 쏜다 쏟고는더아았으은을지 쏠리린릴 쏭달한 쐬고는러며면어자 쐰다 쑤고다라셔셨시신어 쑥갓과색스을이하 쓰거게겠고구기길나냐느는다더던동되든라러럽레려리며면세셔셨시신십에여였이인임자지케 쓱쓱하한해 쓴다단대맛소웃이 쓸게고까다더던데래려렸린며면모수쓸어었지하한함 씀대드은을이입하해 씁니쓸 씌우운워웠 씨가구까나냐네는다답도들라랑로를름마만별부뿐앗야에였와요을의이인일죠처체판한 씩거대만씩에요은을의이하한함해했 씸하 씹고기느는다던어었으은힌 씻겠겨겼고기긴는다던어었으은을 아가간갈감갔계과교군궁귀기까깝껴꼈끌끼낀낄낌나낙난날남났내낸냈냐넘넣네노뇨누눕느는니닌닐님닙다당대델도동두둔드든듣들따떨라람래랫려로뢰뢴르를름리린림마만말맞먹메몬무물바버보본볼봄봐봤붓붙브비빠상서선설섰세셨손순쉬쉽스슬시신실십쓰쓴씨아앉암야어엎에연영예오온올옴옵와왔요우울웃원윤의이인일입저젤져졌주준줄줘쥐쥔지직진질찌찔차채챈챌챘쳐치친칠침카케코쿠킬타탄탈토트틀티파팠프픈플픔픕하한할함합해했행홉흐 악감과구기단당대도력마만몽물보부분사산수실에역열원으은을이자장천플한회 안감개건검게겨경고과기긴길까끼내녕느는다달대던도동된될뜰렌례리마만면목무민받방병보부사산상색서소수승심쓰아았에엔여열유으은을읍의이인일장전절정주지쪽창채처치타팎판핑하한할함합해했허 앉거게겠고기느는니다더던든아았으은을음자지혀혔히힌힐 않거게겠고군기길냐네느는다더던도되든소습아았으은을음자지 알감게겠고과기더던도라람레렉려렸로록리린릴림만맞맹면바밤베뿌심쏭씩아았에은을이자잖제죠지코탕토파 앓고는다던아았으은을 암공과나동막문반벽산실으을이자전절행호 압계길니대도력류박수을이축하해형 앗간겨겼고기긴길는아았은을의이인지 았거게겠고구나냐네느는니다단대더던든소쇼습어었으을음잖제죠지 앙과광동마버숙을차코 앞가길까날니다당도두둔둘뒀뒤뜰마만말머면문바발보부사서선섶세에엔유으은을의이인일자장절접좌주줄지질집쪽차채처치코 애가겠견고교기냐는니다도들라랑려로를리만매물벌불비사스시써썼쓰쓴쓸야에엔였예와운월의인자잖정죠지착처칭편프플하한할해호 액땜막세에을의이자정형 앤다젤 앨리버범지 앱도보에은을의이 앳된 앵거과글무이초커 야가간겠경광구근금기깃까나네는도드라로를마만무물버부생서석시식야약에역영와외위유의자장전제죠지차채키행 약간값곡과관국금까대도돌된력령룸만방병보봉사서석속수실에연으은을의이일자장재저점정제주지직초탕판포표풀품하한할합해했혼 얀과센은의이지 얄미밉 얇게다아은 얌꿍전 양가간갈갱경고과관구군궁꼬냉념대도돌동됐된될떼력림만말박반방배버보복봉부사생서섬성소손솥수시식신심양어에옆원으은을의이인자제조주쪽철춘치탄털파팔평푼피하한할해했화 얕보은 얗게고다던 얘가기긴길나는들랑야요져졌지진한 얬고다 어가간갈갑갔겨겼경고구귀그금긋기긴김깨나난날났내낸낼냄냈넘넣노놓눌느는님닝다달당덮도두둠둡드든들디딘딜딨때땠떠떡떤떨떻뜨뜯라랑려렴렵렸로록르른를리린릴림링마막만맨머먹모묵물미박받버보볶본볼봐봤부붙빵사삼색서선설섰세소수숙순스시싱써썼쓰쓴씌씩아안야어에오온올와왔요울음의이입잡장재적전정젖제젯져졌조주준줄중줬지진질짐집쨌쩌쩐쩔찌차찬처체촌치컨쿠크탕태터턴트판팩포폰하학한할합항해횟휴 억거과나난누대도되력만보부새압양에울으은을의이지하한할해했 언가과급니대덕도만서성쇼어에으은을의이자저제젠짢하한해했 얹고기는다더던어었으은을자지혀힌 얻거고느는어었으은을음지 얼거결과굴대떨려렸룩른린마만버샤싸어얼었은을음이중지한 얽매힌 엄격기두띄마복살숙시옥유은을정지찬청쳐쳤친칠태하해했 업가계고과관기까는대데도등라료마만무물반방병복부상소스시식신실어었에엔용운원으은을의이인일자작장지체치트팀하한할해했혀화훈히 없거게겠고구군기네느는니다단답더던도든소습애앤앨어었으을음이자잖죠지 엇갈나도보부에으을이인일 었거겠고구군기나냐네누느는니다단답당대더던든듯소습어으을음잖제죠지 엉거덩뚱망성을이켜켰키킨킬터 엊그 엌과까만문에으은을의이 엎고는다드어었지치 에가게겐고그나너는다도드든라레렌로르를릭마만밀버서선스야어에였오와요의이일있코타트티 엔딩시위을이지진초 엘과도라렌리베뿐에은을의이프피 여가각객겨겼과관교권금기긴길김나넣놓놨느는니다단닫대덟도동드든러럿려로를름맨며명문물미민방백벌보부분비사상서석섯성소수시신실씨야에오와왕요우운울원위유은의읜인자전점져주지진쭐쭙쭤채탕태한할해했행형 역가과관교국기까내님도들로마만무버병부사시식아업에원으은을의이인입자장전졸참특표풍하학한할했향 엮는다어으은이 연가거결계고과구규극금기길까꽃날남다단달대덕도되두들등락료립마만말못미발병보봉부분사상서세속수순스습시신실심아안애어에엔예우으은을의이인잎자작장재정주줄진차처청체초출탄팀필하한합해했화환회휴희히 열거게겠고과기까나네다닷대더던도된두둘든등라람량려렸로리린릴림립망매면병사세셋쇠심아어었에여은을음이일자장정제죠지차창판하한흘 염가과복색소에으을정주치태화 엽게니도만상서수아으을이전죠 엾게어 엿가듣새을장 였거고구군기나냐네느는다단더던든습어으을음잖죠지 영감강객과관광구국기길까네도되등리만모문반배법본사상수숙순식실심아안양어업에엔역영용웅원위으은을의이일입자작장재정종주지진책처통팀표하한할항해향화회 옅게어은 옆과구길까머면문방선얼에엔옆으은을의이입자주줄집판 옇게다 예가고금는능닐다단라란를매문물민반방배법보복불비뻐뻤쁘쁜사산상서선성솔순술슬습식실심약어언에연와외요용원은의인전정지찬초측품학행 옛것길날말사이일정집 오가간갈감갔거게겠경고곤그글금기길까나냐너네느는늘니다답더덕던델뎅도독돌되두든디라락래랜렌려로룽류르른를름리린마만메며면명목묶므믈미민밍반배백버보부브븐빠사선세셔션셨소솔수순스시신실십아야언에였예오와월위유의이일자잖전죽즈지진징차처천청체층칠카케코쿠키타탈태토페프피하한해했후히 옥가과금나남단도련마말분상선션수순스승신에외은의이자좌타탑해희 온갖결계과기다단대데도돌라만몸병보사새수실아에열유은을의이입장전종천통하한할화 올가갱게겨까도드라랐래레려렸리린릴림립봄빼수씩에여은을이지챙컷케해 옮겨겼기긴길김는았은지 옳고다았으은 옴표 옵니 옷가감걸고과깃까날단더도들마만매본부뿐소에엔으은을의이자장째차핀 옹기벵에으은의이주 와는도드든라락르만서아야요의이인작주준줄줘줬집플 왁스 완결과납도료만벽성어은의이전주치탕행화 왔거고구기나냐네느는다단대더던든소습어었으을잖죠지 왕관국군궁대덕도두릉립문복비산성세소순신실암에위은을의이자정좌진처 왜가냐요인 왠지 외가감고과곽교국근길는도동딴로롭를며면모버부삼상석손식아야양에엔여영우운울워웠의자장전주지쳐쳤출치친침톨투하할 왼다발뺨손쪽팔 요가거구금나네는도라란령로를리만망바받보부사새소수시야약양에연오와원의인일점정즘지천청체크트하한할함해했 욕가과구까도먹부식실심에으은을이인장조탕하한해했 용감객건관구궁권기단달담당대도돈돌돼되량문물법병사상새서석세소수실암어없에역왕으은을의이인자족차철팀품하학한할함해했히 우가개거게겠겨경고구글기긴나내냐네느는니다대더던도동두드든들듯등뚱라람러렁레려로롱루르를리린릴림마만며면물미박병부비뿐산석선세셨소수스습승시신십쑤아야에연열예옌와울위유육의이인자재적절정제주즈지직진쭐처천체츠치케태테트편표하한혁현회 욱여요한 운갈경곡과다단닭대데뎃도동드맛명몽물반서선세송에영용율으은을의이임자전지탕터트틴하한할함합항해했행 울가값게겠고과기까눈다더던도든란래렁렛려렸로릉리린릴림마만말먹며면문물미바밤방보볼부비산살상서수숲시씩어었에엔여역였옷용은을음의이인일자잠증지처컥타토퉁하한할함해했행 움과도막만받보부에으은을의이인일직집쪽찔츠켜큼터푹 웁니 웃거게겨겼고과기긴길김끼나네느는다더던도돈되든들듯마만보분어었에옷으은을음의이인자죠지집처하한해했 웅덩들만성얼에은을이전크하한할해했 워기다더도동드를서셔스야요장져졌지진질짐크터털프하한할해했 원가격경고과금길까끼녹님단대데도동되두들등래로료룸마만망목무문반받버본봉부분비뿐사색생서석선센수숙술숭슝시실씩아양에엔역예위으은을의이인입자작장재전정주증지집짜찮채처치칙탁터투팀파판패피하한할함합해했형호화활회히 월간과급까남대도동랑로마만말매미부사세셋수식아에엔요은을의이인지째쯤풀 웠거고구기나냐느는다단더던든소습어으을음잖죠지 웡구은 웨딩브어이터 웬만일 웹툰 위가고급기까나는니님다대도독로루를만면무바반병보부산생서선성소스시아안어엄에엔였와원의인정중질쪽천축층치칭크탁태터트틈판패표하한해했험협 윈과네도린에윈은을의이 윌슨 윗길부사옷입자줄집 윙거댄윙을크 유가겸경골공기까나낙난는능니다단달도독동두등라란람래럽려령로롭료를리림만망머명모물병보부사산생서석선성센소수스실심아야약언에예오와요욕용원의일자적전정주지진차찬창채출치쾌통투튜품하학한행화회효 육각개과관교대두류만매면복볶봉사상선성수순식십에원은을의이장점정지철팀혜회 윤강과곽기까다도리막만문뿐새서석성세소슬시아에오으은을의이재전정종지채철하해희 율과네도로리만무보사아에은을의이입자쟁하한할해 융과드복창화회 윷가놀을판 으겠고기깨깬냐는니다던뜸라래러려로론름마며면세셔셨스시신실십쓱자켜켰키킨 은가결과근글다덩데도따땀마만박반발방비빛사살새색서성세솔수아어에염요우유은을의이인일자잔장재접지찬채체침커키태테퇴판편평품하한해행혜호후휘 을거걸게과까남대들래렸로린마밤버부비빛색성수아압었에엔요은을음의이지회 읊거고는다어은 음값거걸계과국굴기까껏꽃낚단당대도된력료마막만매먹면문물미바반밥방번벽보부색성소속수쉼식실썰씩아악에엔옥용으은을의이인일입장절정조주직질집쯤처치친컵탕테파판표하한해했향회 읍내성시에의이 응게급께답대모석시어에우원을이접하할해했 의가견고관금기까나녀논는다대도동라례로록뢰료류를리마만무보복부사상서식실심암어었에였와외용원의이인입자장전점젓정존주지찬처하학한할해했회 이가값거건걸겁것게겠겨겼경고곧곳공구국군그글기긴길깁까끄끈끌끼나난날냐너네논놈느는니닝다닥달담대댄더던덩데델도돌동되된드득든들듬디딩따때띠라란랄랑래랬러런럴렇레렌려력로루룬뤄뤘륙르른를름리마만말맘머먼며면모몽무문미민밀밍바반받발방배백버번벌베벤변별보볼봉봐부분불브블비빗빙빨뼈사삭살삿상새서석섬성세셔션셨소솔송쉬쉰스슨슬시식신십싱쑤씩아안야어언얼없었엉에엔여역염였예오온올와완요용웃원월위윈유으을음의이익인일입있잉자잖장재저전정제젠젤조졸종좋죠주준중즈즐지직집징째쪽쯤차참처천체첼츠층치친칠침카커컵켠콘쾰크클킬킹탈태터테통트튿틀팅파판팝패팬퍼페포폰프플핀핑하학한할해했헌현혼후힐 익네는다명산선숙어었에으은을의이지혀혔히힌힐힘 인가간강계공과구권근기까끼내노님다답대댄더덕데도돌됐되된될두드들디라란력리만맥명물바반받보부분사상생서석선세솔쇄숍수숙스승시식신실심아애어에연왕용원으은을의이인일자장재적전절점정제조족종주증지집차채처천출츠칭택터턴테트팀파편피하한할함합해했형화회 일가감값거걸게곱공과관구군굴궈그기까꾼날단당대도드들등라락래랜러럿렁로루리마만모바반방벌별보본부빙뿐상손솜숍수식쑤어에엔요으은을의이인일입자잔장정제주지짜째쯤찍처청출층터하한할함해했행화회흔 읽게겠고기냐느는다더던듯습어었으은을음자지혀히힌힐 잃게겠고기나네는다던어었으은을지 임가간감계과규금기님대덕도딱라마말무박방보상새성세소수스시식에엔용원으은을의이자장졌종지진질집쪽차처카캡토펜하한해 입가간게겠고과구국금기김까꼬나네는니다단담대던덧도력만맛맞매문반버번보부사생서석성술시식신실씩안양어었에영원으은을의이인자장적주증지질찰춘패학한함해했혀형히힌 잇감겠고기길는다달돌되몸배에으을이조지 있거게겠고곤구기길나냐네느는니다대더던도든소습어었으은을음응자잖죠지 잉게그글머어요크 잊게고기는던어었으은을지히힌힐 잎값과꽃도만밥에으은을의이장째클 자가갈감값개객게겠격고골공국궁극금기까껍꾸끼나냐네녀놀느는니님다답대더던도동두든들등라락란랄람랐랑레려로료루르른를름리림립릿마막만매메며면명못무물밭백벨별보복부분비빈뿐사살상서석선세수시식신심씩아야에엔여연였예오와왈요용우욱원위유율의이인일입자작잖잘장재전점정존주줏지집짜째차책챙처청체축춤취치친카코키탈탕투튀판하한할함했회 작가거게고곡과까나네년님다대더도돼됐되된될만명별보부불빵사성소스아았약업에와위으은을음의이인일입자저전점정지진패품하한할합해했 잔과광금까다도돈들디뜩마만머받부소씩액에요으은을의이잔존주째치칫하한합해향히 잖게고니다습아은음 잘것게까나난났도돼됐되된될라랐려렸린릴만못생하한할해했 잠가갔겨결겼과그근글금기긴길깐꼬도드든들부수시실에옷용으은을이자잠하 잡거게겠고기길느는니다더던든수아았역으은을음이자지초하한해혀혔히힌힐힙 잣거나는대돈말을집 잤고네는다소습어지 장가간갑객거검게고과관교구국군권기길까꼬꾼난날남내녀님단담대도독돼되된들라래례로롱마막만맛면모미민바밖밥벽병보봤부비뿐사삿서석선섰성세소수승시식신실씩아악안암애어에엔용우원위으은을의이인입자작장전점조지집짜째쯤찌차처철치칼탕터통팀판품하학한할함해했현형화 잦기다아은 재가감강개건게겠결겸경계고교기나난느는능다단답던도듯등라래러려로료를마만며면무물미민밌발방배봉빨산상생석성소수시실심어에역연오와요우운울워원웠윤율의익인입작정주중즈지진질채처철첩촉치킷택투판풍하함해헌현혼활회훈 잰다 잼을이 잿빛 쟀고어 쟁반심에은을의이자작터하한 쟈는 쟤가네는를한 저가거건걸것게고귀귄금기나네녁놈는니님다당도라랄랑래랬러런렇려로를리린마만문물민버번보부분상수스슬씨앉야어었에였예와요울으을음의인일입자잣장절주지쪽축층택통트하한함혈희히 적갈거게겠고과국군극금기는니다당대댄더던도되립막만받별병보부서성셔습시신어었에용으은을의이인일자장재지처표하한혀혔히힌 전갈거격골공과관광교구국그기깃까나날남놀단달담당대도동돼됐되된등띠라란람략력령리마만망면모목문벨병보복봇부북사산상생석선설성세센셋소속송수시신실안야어에엔역영요용우원위으은을의이인일입자장쟁제조주줄증지직진집차참처철체초축취칠통파판포하학한할함합해했행혀화환후히 절과구기까단당대도됐되들뚝로리마만망면못미반밥버법벽별부상씩약에엔옷은을의이인임정제집째쯤차처충터판하학한할해했 젊어은을 점가검과괘까도례만방보부수순술심에역원으은을의이입자잖장쟁점주집짜찍치토퍼포표프필하한해 접객거게겠고관근기는니다대던도등받붙속수시실안어었에으은을음이자장적종지질촉하한혀혔히힌힐 젓가갈겠고기느는다던이자하한해 정각갈강거겨경공과관교구군규기길까꽃년다답당대덕도돈동돼됐되된될됩드든들란략렬령례류리림마만말면문미민밀박반받밭법보복본부비빙사산살상색서석선성소쇄수숙스시식신실심아악애어에엔역오온요용우원월육으은을음의이임입자작장재적전정제주중지직집쩡차착찰책처체판표핀하한할함합해했향형호혼화확훈희히 젖고기는먹어었으은을자지혀히힌 제가각갈값게경고공과광국기까나냐는다단대도되된든들때라례로를리만말맛맥멋면목미민방버법보복본부분비빙빵뿐사삼삿선설소수습시실안야약없에엔였예옵옷와요육윤읍의이인일임입자작장재점조주진집쯤처천철청출큐탑풀품하한할함향형화히힘 젝터트 젠가간과데에은을의이장틀 젤까라레리은을의이 젯밤 져가간갈갔나다도라만서야오온올와왔요진 졌거겠고나네는다대더던든습어으을잖죠지 조가각간감개건견경교그금급기깅까끼나는다대도되된라랑련로롱류르른를리림립마망메명목문물바배별부사상색석선수시식실심안약언에여역연였와왕요용운원율은의이인일입작잔잖장재절정제조종준지직차청촐출카타트판표하한할합항해향형회 족과관구끼대도들력마만발보분사에욕원으은을의이자저족집처한해했형회 존경과다대댓되실심은이자재중처하형 졸고기다던데라려리린릴면아았업음이인졸중 좀요처 좁고다습쌀아은히힌 종가각간갓걸게과교구까님도돼됐된로료루류만목밭보본사삽석소아안양업에은을이인일잇장점족종주지착탑하합 좇는다 좋게겠고기길냐네다대더던습아았으은을음자잖죠지 좌관는대로를석식에우은읍의장절탁판표하 죄가는다로를명목송예인지짓책 죗값 주가간거걱게겠경고곤과관교근급기길까꾸나냐네년노눅느는니님다더던도되된든들듯라랑래량러려례로루류르를름리린마막만말머먹며면모목무문물민박방변보복봉부사삿상색석선세셔셨소스시식신실십씩아악안야어었에엔역연였옥와완우운워원웠위유은의인일임입자잔잖장재저전점정제중지집짓짜째쯤차창처천체쳐쳤최축춤치친칠침택통팀파판하한할함해행홀황회 죽게겠고공과기녹는대더던도만박비신어었에여였으은을음이인일자죽지집처하한해 준과기다단답대도만부비서석아안어에영으은을의이하함혁히 줄감거것게고곧과기까넘눈다더도래로마만며무보부뿐수씩어었에여였은을의이인일임입자줄지질짜째쯤처타투 줌과도만씩을 줍게겠고기나느는니다던은음자지 줏대빛집 중간개견계고과교구국궁그급단대도독동되랑량력령립매목문받보부비산석섬성소순시식심앙얼에엔요으은을의이인입장재정진천추태턱퇴하학한할함해했화히 줘도라서야요 줬거고구네느는다던든소어으을잖지 쥐가거겠고구는다던라려며면어었여지포 쥔다 쥘리지 즈가노는니다댄데로를마메바베선업에와웨음의인지축칭케태한 즉석시위흥 즌권만부에엔으을이째 즐거겁겨기긴길에은을의 즘도은처 즙을주 증거과권금기도류명상서센손식언에엔으은을의이인자조처표하한할합해했 지가각갈갑값강개거게겠겨견겹경고공과관구국근글금급기길까깽껍께꿈끈나난날났내낸낼냅냈냐네느는능니닌다단대더던데도독되두둥든들듯라락란랑랖래러런럽렁레려로루르른를름리마막만망먼며면명못무문므밀방배백별보볶부분붕뿐사상서석성셔셨소속손숍수승시식신실씩아안않압야어었에엔여역연였예오옥와완요우운울워원웠위유윤율으은을의이익인일입자작잖장저적전점정제조죠중지직진질째찜참처쳐쳤출치친칠침카컬켜켰키킨킬킴타턱털통투판팡퍼폐푸풀품프피하한할함해했혁혜호환휘 직거결과구금급까녀당도매무박서선설성속스실업에여였영요원위으은을의이인일임입자장전접진통판포표하한할함해했형후히 진가곡과관국군금급기길까다단달담대도돗동된들땀력로료리마만말맥무보복부뿐사상서설센소수시실심아압에엔열영옥용우유으은을의이인입작전정주중지집짜찰창채책척첩토통표하학한해했행혁형호화회흙 짇고 질감거게겨과관기긴까끈대도동된래러렀려렸로린만문박방병부색서수식어었에였은을의이인적지째처척투판팩하한할해환 짊어 짐값과까꾼도만받배벌보부수승없에으은을의이입자작짓칸하했 집가간갈갔개게고과국기까꾼는니다단던도들라례마만매무문밖밥배본부사세숍실씩안어업었에엔오와왔요위으은을의이인입자장전주중지집쯤착처터품하한할해혀혔회히힌힐 짓고과궂기까나날누눌느는다단달던만말수에으은을의이인잉자지코하한할해 징검계덕어크 짖기는 짙다어은 짚거게고기는다단더되라모신어었으은을인자지 짜가게겠고기길까나냐네는다대더던도들듯라려로를리마만며면별보부서순야에엔였예와요의인임자장죠증지진집처표 짝과꿍도만반부사수신씩아에여으은을의이인일입지짝처하 짠다데 짢은 짤게깍랑지한 짧게고네다아았으은지 짬뽕 짭짤 짰고네는다어지 짱을이하 째가고까깍냐네는다도라로를부야에엔였예요의이인잖쯤처 쨌든 쨍쨍하한 쩌고나냐다렁려면자지 쩍게도어은이인하 쩐더지 쩔매맨맸쩔 쩡하한해했히 쪄요 쪘어 쪼개갠그는르 쪽같과까도마만머문물부빛수씩에엔으은을의이인일입잠저지짜한 쫄깃딱면 쫑긋 쫓겨고기길는다던아았으은을자지 쬐는 쬔다 쭈그는물뼛 쭉날이정한 쭐게댄해 쭙겠니 쭤도보볼봐봤 쯔헝 쯤만에요으은의이인 찌가개고그기네는다라로르른를의푸합 찍거게겠고기느는다더던듯부어었으은을이자지찍하혀혔히힌힐 찐만빵 찔끔렀레려리린하한해했 찜기닭도은을질집통했 찡그긋했 찢고기긴는다어었으은지 찧고는던은 차가갑강게겠고권극근기까나네는니다단담대더던도돌들듯라량려렸례로를리린릴림만며면무문미민박밭벨별보부분비서선수액야양에엔역였오옥온올와요원은의이인임자잖장정주지찬창츰탁터통트편표피하한할형홈회 착각과기륙순시신역오용은이장즙지하한할함합해했 찬가거과까다데도만모물바받밥부사성송아양에엔영율으은을의이인장지집찬텡통하한할함합해했호히 찮거게겠고냐네니다대더습아았으은을잖죠지 찰과관구나대랑력로병사서선싹에원은을음의이장차창칵하한 참가겠견고과관기까나느는다던도모배새석선아았에여외으은을의이지치하 찹니쌀 찻길물숟잎자잔주집통 찼는다던어 창가고과구길까단답덕동들때록립마만문밖배백볶살수업에원으은을의이인일작전제조집턱틀틈포피하한해호회 찾거게겠고기느는니다더던도든습아았으은을음자지 채가강경고곱광굴권근기꽃널는다도듯란려령로를린만면무민밀봉부비뿐색석소송식아업에였오옥와용우운울움워원웠유윤의이자잖점지질집처택팅하호화희 책가갈감값객거과궤길까꽂날도들등로마만밖방보부사상시에엔용위으은을의이인임자장점처쾌하한할 챈다 챌까 챘다습을지 챙겨겼기긴길김을이 처가까나녀는다도드라럼로를리마만먹박받방부분소에연와요음의제져지진질참치하한할함해형 척과당도들만에으은을의이일입집쯤척촌하한할해했 천거공과굴궁길도둥마막만문물받변복봉사서슈어에역연오왕원으은을의이장재진처천체카탕하한해했호후히 철거골공과교구길도들렁로마만문물벽봉사새소수아없에엔역원은을의이인자저제조쭉창책판하학해호회 첨가과됐되된부성에자 첩과국에엔으은을의이장 첫날눈마말머물발사서소인째차해 청거계곡과교구국기껏나난년담도둥량력록마바받보북사서석설소송스아약언에원으은을음의이인자재주진첩취팀하한할합해했혼홍회 체가감격계구국념는됐되들라력로료류를만면방복부사석성스야어에엔온와왕육의이인적전제조중질코크통투하한할했험형호 첼로리 쳇바 쳐감나내다도들라만본서야요져졌지진질 쳤거고기나네는다대던습어으을음죠지 초가겠겨경고과급기까꾼나년는다대더도동등라례로록롱를막만면반밥방밭보봄부사상소승시씩안에여연였와원음의이인입장점정조지짜쯤청침코콜크티파판하한 촉감도으은을이촉하한할해했 촌계과끼들러마스에은의이한 촐하 촘촘하해히 촛농대불 총각괄독무성소에으을처축학회 촬영 최고근대보선소온원종진후 추가거게겠경고기긴길까나느는니다더던든듯라락러럴려로론를리린만말며면모무민방밭부새석성세수스신심아어억에와우운울워웠위윤의이임자잖잠절죠지진차천첨출측켜 축가과구났내낸도물받번복사에으을의이제주척키팩하해 춘기다보심에으의이자천향 출가게고구국근기까납님대동됐렁력로료만발복봉사산생석세소시신에연은을의이입자장전조지처출택퇴팀판표품하한항해 춤꾼도만법에으은을의이점집처추춘출췄판패 춥냐다대시죠지 춧가잎 충고껑남동류만망무북분안요이전주직청 춰도서야요져지진질 췄고네느는다던습어을 췌장 취가감객급기다를미방사소식업에인자재직침하한해했향 츄러 츠가는다동러로를린만머에와의집케키 측객도량실에을이정표하해 츤데 층간과까마버별부수씩에요용으은을의이입장집짜쯤 치가거게겠고과관구국기길까껏꼬나냉네느는니님다대더던도됐든듯라락러렀레려로료르른를릅마만맛매맥며면몬문미밀발밥볶볼부북뿐세셨솟수시심십아안앙약어없에엔여였예오와우운울워웠유의이인자작잖조죠즈지진질집쯤찌채챈챌챘초켜코킨통파페표하한할했회 칙과대도마만보상서에엔으은을의이인입적주처표하 친교구근길김다대데밀부분어엄오이자절정척하한할해했형 칠게고기까다도라로리링만백보복석성수순씩어었에은을이입지째판하한할해했 칡즙 침개고과구까낭내대도돌마만목묵밖반밥방번부사상서실약없에엔엽으은을의이인잠쟁저전질집착표핀하한형 칩니 칫국날상솔하한해했 칭과에으은을의이찬칭하 카가고나네노누는니데드들디라락레렐로롭롱르를리메모미바성세스시식심야약에엘오와우운의이일처츠키탈탸트페포프피 칵테하 칸과까님도마막만방보부뿐씩에엔으은을의이인짜째 칼같과국끝도라럼로리만보슘싸에은을의이입자제질집처칼퇴하 캄보캄하한해 캐기나내너노는러리릭멀모묻물비서스시어지치 캔다들디만맥버에으은을이커 캘리 캠코퍼프핑 캡슐처 캣타 커가녕는니다도런로룸를리버부브서스에와요의져졌지진질처튼폰프플피 컥한해했 컨디벤부설시에은을이테트 컬러레렉링에은을이푸 컴퓨 컵과까도라마만받밥에엔으은을이째케 컷에은을이 컸고는다습어 컹거대댄덜임하 케가는다도를만멘미바밥세스어에오와의이일줄즈집치터팅 켈리빈트 켓볼에을의이 켜게겠고기나난날내는다던도두든러려며면보본볼봅봐봤서선섰세야올요자져졌쥔지진질 켠다 켤게레 켰고구네느는다든소어으을잖지 코가까끝끼너네넷노는니다더도듀드디러로르를리만말맹모미밑백부샤스식아앞야에올와우웃의인집치칭코트틀프피 콕이 콘과덴도만부서센솔웨은을이텐 콜드랭로록릿은을이콜키택 콤을플한 콧구노등소 콩가고과국나떡물식알에으은을의이콩쿠팥하 콸이콸 쾅쾅 쾌가남속차하한함해 쾰른 쿄로에의행 쿠라르무버션스아오키킹터폰 쿨데라에의장하한 쿵거쿵 쿼시이트 퀘벡 퀴가까나는도를만벌부살씩에의즈째쯤 퀸스 큐가는대레를멘시어인집티 크가게고골기까나냐네는니닉다대더던도라럼레려로론루를리린릴림만며면바병보부셔숍스아에엔와의이인잖죠지집처티한했호 큰고길누대데돈둥맘물방불비소아애어언일지집한 클고기라래램런럽로리립링수어 큼만씩요은을의이지직해했 큽니 킁거댄킁 키가거게겠고곤기나넌네느는다더던되드든듯라러려로를링만며면바보색세셨스식신십야에예오와우운울움워웠의자장지질집칠토트퍼 킥거보복킥판 킨과다라만십에으은을의이집호 킬게까라래레로지 킴이 킷과에을이 킹과사스용 타가거게겠격고기까깝나난날났냐는다던도라래러려로르를리만며면무민밀바박브비뿐색서석세시실야에였예오올요운워율의이인일임자잖종주지집코투트파페프학 탁건경과구기까나대도드마만명문물받발방보본부상서선소송순실에엔연용윤으은을의이인입자재주채탁하한할합해했회 탄공과광구금내다로면불사산생성으을이자재절탄하한 탈것게과길락래레로루리마만색스에은을의이자지진출춤탈하해 탐난내낸문방사색정조지 탑과니돌방승에으을의이차처 탓도만부에으은을이인입하한할합해 탔고나네는다던어었으을지 탕과관기까만면물부비수에으은을의이집하한함화후 태가겠격경고공관구국권규균그기느는다도든로롭료륜를며면몽백복블비산석섭수슬습시식안야양어언에연엽오온와우운울웁웅워원웠윤의자주준중지진찌탕풍프피하한해호후희 택가근만받배부시에으은을의이지한할했형 탠다드딩 탤지 탬버 탭룸 탰다으 탱고크 탸가는 터가기까나널네넷놓눈는님다도디뜨라로를리링만무미보부뷰석스슬앉야에였와요우의이인입져졌주줏즈지진질짜카키파폰프 턱과까내낸부선시에으은을의이인짓 턴가다에으은을의이장지테 털고공과구다려로루만며면모부실썩어외은을이자장조지털하한 텀블 텃밭 텄다어 테가까나네는니도두디라랑러로르른를리마만보서스아에오온요의이인일크킬헤 텐더데동부츠트 텔까라레로리에은을의이 템스이펠플 텡에 텨도서야요 텼고느다어으 톈궁무 토가기끼나너네노는닉도독라란랑로록론르를리마막만머미바박방비사스씨양어에였와요월의자존종지처카캠크테하한해 톡방브은이톡 톤에을일 톨게도이 톱과까깎니만밥에으을이질 톳길불 통계과근금기나난닭도로마만보부비뿐사수시신씩약업에역열영유으은을의이일장정제주지째차창치친카통편하한할해했행화 퇴근나사식실원임직하한해했 툇마 투가갈거게고구기까느는다던덜도라로루르를름리마만맨며면명박보본부성수숙어었에엔였영와요우의인입자정지째치투표하한해했호 툭툭하한 툰다데이 툴게과다대댄러렀루지툴 툼과뿐으은을의이하한 툽니 퉁명불이퉁한 퉈도 퉜고다으을 튀겨고기긴길김는르며어었자지 튄다 튈까 튕겨기긴 튜디브어 튤립 트가강고곡기까나남냐너는니님다대데도들라랑래랙램랩러럭럴렁레렐로록롤룸를리림마만머면바밸보볼부북생셀아업에엔였예와용의이인입잇장집째처칠콤타판팔페푸피하해홀 특강급기별산수실으파한혜훈히 튼까다만에은을이인콜튼하한합해 튿날 틀거고곡기까다대댄던데랜려렸로리린릴림마만며면버비숍어었에은을의이자지째쯤콕했 틈까만새없에으은을의이틈 틔우워 티가거게격고기나는니다더던도드라려로룸를마만며면백벌브셔션셨숍슈스시씩아에오와용의자장지커켓콘크투툴파풀플 틱으이 틴과다브어에은을의이 틸게지 팀과대도마목별뿐에엔원으은을의이인장 팁을 팅과도룸마에엔용은을이창팀 파가견고기낸는다도라란람랑랗래랬러로루르른를리링마묻방병사산서석센쇄수스시야업에엘여열였오와요우운울원의이인일장전제주질처출충카크킹트티편하한할헤혼 팍에 팎에의 판결과관구권기길다단대도된례마만매물별본부사서석소씩야에엔요원으은을의이인자장재지집쯤처촉타하화 팔각걸게겠고공과굽기까꿈다던든뚝라래러레려렸로리린릴만며면목베부순씨아았에은을의이자지짱찌츠트 팝나업콘 팟타 팠겠고는다던습어을잖지 팡이 팥만물빙빵으을이죽칼 패가나너널는드들딩라러로를만밀밥배부브삼션스어에였예와의인작질처키킹턴트티하한할해했 팩과스으은을이 팬다에을이케트 팻말밥 팽을이지팽해 퍼가는덕도드뜨레를마먹붓서센스시에였와의져즐지진질카티팅하할 퍽을 펀은 펄과도럭린에은을의이쩍펄 펌프 펍에으을의이 펑위크톈펑 페가나낭냐는다달라로르를리린브석스어에와의이인트 펜과던도만부션싱에으은을의이팔 펠로릭집트호 펭귄 펴겠고기내는다던라려며보본볼봐서야요자져지진 편강견과까다도동두든들마만말물백번부분새성씩안애없에영윤으은을의이인입전지집찮처하한할함해했휘히 펼까지쳐쳤치친칠침 폈는다어잖 평가계구균대론면민범상생서선소안양에온으은을의이일점지창탄판평하한할함해했행화회히 폐가간강공관광교기는를막백병쇄업역유장점창채하허 포가개갠겔구근기까나는니다대도동든라로르를만목물부상수스에역였옹의이장졸지질차천츠케켓크터토트함항 폭력로만발삭설언에염우을이죽탄포풍 폰과도만부에으은을의이 폴대더라레리짝 폼까에은을이 폿집 표가결경까나네는님다대도들라로를마만면문민부뿐소승시식실아안야에엔였영와원은의이인자장적정주준지진째처첩하한할해했현회 푯말 푸근껫꾸념느는다던드딩라려르른리린릴며성 푹신 푼다도에을이 풀게겠고과기다더던라러려렸로리린릴림만며면무물밭벌빌사색샷숲썩씨어었에은을이잎자지처코 품값게격계고과관권기대도돼들마만보삯상숍실앗어업없에위으은을의이인입자전절점정종질집째처평표하한할해했행회 풋감살이 풍경과기길나날년랑력류림물부선속스습어에으을의이잎지차처축향 퓌츠 퓨저터 프가거게계고기나냐네는니님닝다던도든들라란랄랑랭런레렌로록루를리린면브사세셨스시식실에였예오와용의인잖장종죠주지진집째채처타터톱트팅 픈데지 플까라래랜랫러레렉로리링번스에이파 픔과도보에엔은을이 픕니 피가값거겠겨고곤구규그기나난냐네느는니닝다던도동드듯디라란랑로를리마만머며면미부소숍순스승시식아어었에예옥와우운워웠의인자잔재정종지집처커콩크트팅포하한할해했 픽업 핀과다셋으을이잔처치쿠 필경과기깎도드라로름리만명밖뿐사수심에연요은을의이적지집터통하 핌은을 핏기빛줄 핑객계만몰보숍용으을장카 하가객거게겠결경고군궁기긴길나남냐네녀느는늘늬니다담대더던도되드든들듯라란람랑래러려령로록루룻르를린만며면무물므미민받버보비빈사산상서선성세셔셨소수숙시신실십야얀얗얘얬에역연였영오옥와우윤율은을의이인일임자잖장점젤죠주준즈지진차찮천철층치코키트품필하한할합해현회 학가계과관교금기년당대도력로병부비사상생술습식업에여예우원위으을의이자장점창한할했회 한가강겨결계곳과구국글기까꺼껏나날남낮내눈다단대데도동두둘때라루리마만맛발밤방번보복부빈뼘산서선소솥순술숨시식아약양없에여연영옥우울유윤율으은을의이인입자잔적정지진집쪽참창철턱테텐파편해 할걸게과극까래로만말매머미부수아에은을이인지 핥는아 함과기까께꽂덕도류만바박보부색선성승없에예으은을의이인장정주초치한흥 합건격계과기니대도동디류리문병상석쇼숙승시실안에원으은을의이작정주차창처쳐치친칠택한환회 핫도초팩 항공과구까도된로만목버복뿐상아암에엔으은을의이일자장정처철표하한할해 해가강결겸경고군그까나내낸낼냈넘녀놓는다담당도독돋돼된될든라람랑로롭를리림마만맑맞머먹명무물미민바받발방변보복부사산상서석선설소솔송수시식씩안야양에엔열였예온와외요용우운원의인잖장저제져졌조주지진질집째체치크튼파프하한할함합해했 핵심 핸드들 핼럿리 햄만버스 햅쌀 햇감곡땅밤볕빛살수차포 했거겠고구기나냐네느는니다단대더던든소습어었으을음잖죠지 행가각객거과교군궁권글기길나도동된랑렬로만물방복비사서선섬성세시어에연열요용운원으은을의이인입잎자장전정주증지진차착책표하한할합해했 향과교긋기까낭냄단대도만미보사수신실에으은을의이인일전점제주지집차초토하한할해했 허가공기다당둥들락를리무물밍벅브설세수술에옇용우원전점증탈투풍허 헌것과대신에은을의이집책혈 헐값거겁떡뜯렁레려렸리린릴어 험가공과관기까대도방밭배사실심에엔용으은을의이인자작장점주체표하한할해했형 헛간걸것기나눌돈돌되디바소손스일짚치친 헝겊과은의이클 헤드라란매맨맬브아어엄이일자집쳐타프헤 헨리 헬가게기멧스 헷갈 헹구궈 혀가도라를살서야와요져졌지진펴 혁도명에은을의이 현가감경과관금네다달대도무미상서석수실씨악에오우은을의이인장재지하한 혈당병압액을의하 협곡동력문박상약업의이재탁회 혔거고네는다던어으을잖 형감견과광극네님대됐들마만물방보부뽑사서수식에외용으은을의이인제조차처태편하한 혜가는도란련로를민성에와원인진 호가감객구기까나네는다대도되두들등떡라랑령로루를마막만명박반받벽복빵뿐사삼성소수숫스신실야에였와요위의이인입자잖적점주지차처초출칭탕텔통판패퍼표프하한할함항호회흡히 혹시은평한 혼고과기까나난날났내낸낼녀담도동란례만반밥보부사삿서수술시식약에여으은을의이인자잣주집처하한할합해했혈 홀가더렸로수씨어에은을의이짝했 홈경구런시에을카패 홉까부에이인 홋카 홍당대문보빛살색성수시어이재지차천콩 홑이 화가거과관구기까꽃나난났내낸낼냈네는다단대덕도동돼든라려력롄로롯를마만면목문물박받방백번법벨병보부분뿐산살상생서석성센승실야약어에였영예와요원유음의이인장재전점제주지질집차채책초친카칼탕톳투표풀하한할해했형환훼휴 확답대률보성신실을이인장정철하한함합해했히 환갑경과급기길대버불상석수승에영용우은을이일자전점주풍하학한해형호 활고과기도동로마만병비사습시실쏘어에엔옷용은을의이자절주짝체터판하 홧김 황갑궁금급기동리민보봉빛색성송순스실야에을의이제조즈태토톳하한할해했효 횃불 회가갑견계고공관극까나는님담당덮도된라랑로를마면복부비사삿색소수식신실에오와용원의인자장전중집차처청피하한할합해했 획과까단대도력만보본부사서실안에위으은을이자전처팀표하한했형 횟감수집 횡단령설 효가과대력로린림빵신실였율통해 후가각감견계궁기년는다드들렴로루를마면문미반방배보부사생속식앗에엔연였와원의인임추쿠하한회후 훈과련수에연은을의이입장한훈 훌렁륭쩍 훑고는다어었으 훔베쳐쳤치친칠 훗날 훠궈 훤하히 훨씬 휘가관낭는두둘를말어었에영와의자저젓청트파하한했 휜다 휠체 휩싸쓸 휴가게관대를무식양업에의일재전정지직학 휼원 흉갑내년보볼봐을이터 흐레려렸르른를름리린릴림릿지트 흑돼맥발백연염철 흔날다두드든들아에여이일적하한했히 흘과끔끗러렀려렸리린릴림마만보씩에은을의이짜째쯤 흙과그길냄담만물빛에으은을의이인집탕투 흠도부뻑을이잡집처흠 흡과씩에을이 흥극냉덕미분성얼에으이적정 흩어 희가곡귀끗끼나네는다도라를만망면미보뿐생야에와의한 흰머색여옷죽 히가거게겠고기냐네느는다던도라려만메며면빈셨스시실야요자지터트 힌다들트 힐까끔끗수은을이지 힘껏내드든들듦만센쓰쓸없에으을이줄 힙니합';
const KG_CHAR = '가각간갇갈갉감갑값갓갔강갖갗같갚갛개객갠갤갯갰갱갸걀걔거걱건걷걸검겁것겄겉겊겋게겐겔겠겨격겪견결겸겹겼경곁계곗고곡곤곧골곰곱곳공곶과곽관괄광괘괜괴괸교구국군굳굴굵굶굽굿궁궂궈권궐궤귀귄귈귑귓규균귤그극근글긁금급긋기긴긷길김깁깃깅깊까깍깎깐깔깜깝깡깥깨깬깻깼꺼꺽꺾껄껌껍껏껐껑께껴꼈꼬꼭꼰꼴꼼꼽꼿꽁꽂꽃꽈꽉꽝꽤꾀꾸꾹꾼꿀꿇꿈꿉꿋꿍꿔꿨꿰꿴뀌뀐뀔뀝끄끈끊끌끓끔끗끙끝끼낀낄낌낏낑나낙낚난날낡남납낫났낭낮낯낱낳내낸낼냄냅냇냈냉냐냥너넉넋넌널넓넘넛넜넝넣네넥넨넬넴넷넸녀녁년념녔녕녘노녹논놀놈놋농높놓놔놨뇌뇨누눅눈눌눔눕눠눴뉘뉜뉴늉느는늘늙늠능늦늬니닉닌닐님닙닛닝닢다닥닦단닫달닭닮닳담답닷당닻닿대댁댄댈댐댓댔댕더덕던덜덟덤덥덧덩덮데덴델뎃뎅뎌뎠도독돈돋돌돎돔돕돗동돛돼됐되된될됨됩됫두둑둔둘둠둡둣둥둬뒀뒤뒷드득든듣들듦듬듭듯등디딘딛딜딤딧딨딩딪따딱딴딸땀땄땅땋때땐땜땠땡떠떡떤떨떫떳떴떻떼뗀뗄뗐또똑똘똥뚜뚝뚤뚫뚱뛰뛴뛸뜨뜩뜬뜯뜰뜸뜹뜻띄띈띌띔띠라락란랄람랍랏랐랑랖랗래랙랜램랩랫랬랭랴략량러럭런럴럼럽럿렀렁렇레렉렌렐렘렛려력련렬렴렵렷렸령례롄로록론롤롬롭롯롱뢰료룡루룩룬룰룸룹룻룽뤄뤘류륙륜률륨륭르륵른를름릅릇릉릎리릭린릴림립릿링마막만많맏말맑맘맙맛망맞맡맣매맥맨맬맴맵맷맸맹맺머먹먼멀멈멋멍멎메멕멘멜멤멥멧멩며면멸몄명몇모목몫몬몰몸몹못몽묘무묵묶문묻물뭇뭉뭍뭐뭔뭘뮤므믈믐미믹민믿밀밂밈밉밌밍밑바박밖반받발밝밟밤밥밧방밭배백밴밸뱀뱃뱄뱅뱉버벅번벌범법벗벙벚베벡벤벨벵벼벽변별볍병볕보복볶본볼봄봅봇봉봐봤봬뵐뵙부북분붇불붉붐붓붕붙뷔뷰브븐블비빅빈빌빔빗빙빚빛빠빡빤빨빳빴빵빻빼빽뺀뺄뺏뺐뺨뻐뻑뻔뻗뻘뻣뼈뼉뼘뽀뽑뽕뾰뿌뿍뿐뿔뿜쁘쁜쁠쁨삐삑사삭삯산살삶삼삽삿샀상새색샌샐샘샛샜생샤샴샹서석섞선섣설섬섭섯섰성섶세센셀셈셋셌셔션셜셨셰셴소속손솔솜솟송솥쇄쇠쇳쇼숄숍숏수숙순숟술숨숫숭숯숲숴쉬쉰쉴쉼쉽슈슐슝스슥슨슬슭슴습슷승시식신싣실싫심십싯싱싶싸싹싼쌀쌈쌌쌍쌓쌤써썩썬썰썸썹썼썽쎄쏘쏙쏜쏟쏠쐬쐰쑤쑥쓰쓱쓴쓸씀씁씌씨씩씬씰씸씹씻아악안앉않알앎앓암압앗았앙앞애액앤앨앱앳앵야약얀얄얇얌양얕얗얘얬어억언얹얻얼얽엄업없엇었엉엌엎에엔엘여역엮연열염엽엾엿였영옅옆옇예옌옛오옥온올옮옳옴옵옷옹와왁완왔왕왜외왼요욕용우욱운울움웃웅워원월웠웡웨웬웹위윈윌윗윙유육윤율융윷으윽은을읊음읍응의읜이익인일읽잃임입잇있잉잊잎자작잔잖잘잠잡잣잤장잦재잰잴잼쟀쟁쟤저적전절젊점접젓정젖제젝젠젤젯져졌조족존졸좀좁종좇좋좌죄죠주죽준줄줌줍줏중줘줬쥐쥔쥘즈즉즌즐즘즙증지직진짇질짊짐집짓징짖짙짚짜짝짠짤짧짬짰짱째쨍쩌쩍쩐쩔쩡쪼쪽쫄쫓쬔쭈쭉쭐쭙쭤쯔쯤찌찍찐찔찜찡찢찧차착찬찮찰참찹찻찼창찾채책챈챌챘챙처척천철첨첩첫청체첼쳐쳤초촉촌촘촛총촬최추축춘출춤춥춧충춰췄취츠측츤층치칙친칠침칫칭카칵칸칼캄캐캔캘캠캡커컥컨컬컴컵컷컸컹케켈켓켜켠켤켰코콕콘콜콤콧콩콸쾅쾌쾰쿄쿠쿨쿵쿼퀘퀴퀸큐크큰클큼큽킁키킥킨킬킴킷킹타탁탄탈탐탑탓탔탕태택탠탬탭탰탱탸터턱턴털텀텃텄텅테텐텔템텡텨텼톈토톡톤톨톱톳통퇴툇투툭툰툴툼퉁퉈퉜튀튄튕튜튤트특튼튿틀틈티틱틴틸팀팅파팎판팔팝팠팡팥패팩팬팻팽퍼퍽펀펄펌펍펑페펜펠펫펭펴편펼폈평폐포폭폰폴폼표푸푹푼풀품풋풍퓨프픈플픔픕피픽핀필핍핏핑하학한할함합핫항해핸핼햄햇했행향허헌헐험헛헝헤헨헬헷혀혁현혈협혔형혜호혹혼홀홈홉홋홍홑화확환활홧황횃회획횟횡효후훈훌훑훔훤훨훼휘휜휠휩휴휼흉흐흑흔흘흙흠흡흥흩희흰히힌힐힘힙';
let kgP = null, kgC = null;
// 일본어: 작은 っ·ゃ 가 큰 글자로, 신자체가 옛 글자로 뒤섞여 나온 답 (이야기 글 15,521개에서 잘못 잡은 것 0)
const JA_BAD = /[一-龥](?<![一二三四五六七八九十])つて|じや(?:ない|ん|あ)|つちや|どつち|だつた|かつた|なつた|ちよつと|さつき|やつぱ|[聲輕氣樣當餘覺澤圖實會學國體對發變讀賣廣邊點轉續總經爲處應聽單將從戰攝數亂戀戲擴顯驛驗髮鐵黑沒溫眞緣]/g;
// 1/1: 일본 글자표(JIS)에 없는 한자가 한 글자라도 있으면 깨진 것(鼼, 皅, 啊). 땅 이름과 물건 이름 몇 자는 뺀다
let jisSet = null;
export function jaStray(text) {
  if (!jisSet) { jisSet = new Set('囍檔埗弽萊埕'); try { const d = new TextDecoder('shift_jis'); for (let a = 0x88; a < 0xfd; a++) { if (a > 0x9f && a < 0xe0) continue; for (let b = 0x40; b < 0xfd; b++) if (b !== 0x7f) for (const c of d.decode(new Uint8Array([a, b]))) jisSet.add(c); } } catch (e) { } }
  return jisSet.size > 5000 && (String(text || '').match(/[一-龥]/g) || []).some((c) => !jisSet.has(c));
}
export function jaGarbled(text) { return (String(text || '').match(JA_BAD) || []).length >= 2 || jaStray(text) || strayScript(text, 'ja'); }
// 다른 나라 글자가 섞여 나온 답
export function strayScript(text, lang) { const t = String(text || ''), n = (re) => (t.match(re) || []).length; if (/[Ѐ-ӿ]/.test(t) || /<\/?#|#_#|[#_]{4,}/.test(t)) return true; if (!/^(ko|ja|zh)/.test(String(lang || '')) && /(?<![A-Za-zÀ-ÿ])[A-Z]?[a-zà-ÿ]{3,}I(?![A-Za-zÀ-ÿ])/.test(t)) return true; return n(/[가-힣]/g) >= 4 || (!/^(ja|zh)/.test(String(lang || '')) && n(/[一-龥ぁ-んァ-ヶ]/g) >= 4); }
// 12/30: 앱이 뒤에서 하는 확인(큰 사건이 벌어졌나, 청혼에 답했나, 날과 사이가 맞나)은 이용자가 시킨 일이 아니라 코인을 받지 않는다.
//   대화를 공짜로 하는 데 쓰지 못하게 종류, 길이, 답 길이를 함께 본다.
export function isFreeSide(tag, meta, body) {
  if (tag !== 'blocked-line' || !meta || !/^(judge|langfix)$/.test(String(meta.k || ''))) return false;
  const b = String(body || ''), m = b.match(/"maxOutputTokens":(\d+)[,}]/g) || [];
  return b.length < 7500 && m.length === 1 && parseInt(m[0].replace(/\D/g, ''), 10) <= 400 && !/"beats"/.test(b);
}
export function koGarbled(text) {
  if (/<\/?#|#_#|[#_]{4,}/.test(String(text || ''))) return true;
  if (!kgP) { kgP = new Map(KG_PAIR.split(' ').map((w) => [w[0], w.slice(1)])); kgC = new Set(KG_CHAR); }
  let n = 0, u = 0, r = 0;
  for (const w of String(text || '').match(/[가-힣]+/g) || []) for (let i = 0; i < w.length; i++) {
    if (!kgC.has(w[i])) r++;
    if (i) { n++; if ((kgP.get(w[i - 1]) || '').indexOf(w[i]) < 0) u++; }
  }
  return n > 0 && ((u >= 6 && u / n >= 0.1) || (r >= 2 && u >= 4 && u / n >= 0.04));
}
/*KO-GARBLE-END*/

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
  if (!v.beats.some((b) => b && String(b.text || '').trim()) && !allowEmptyBeats) return { ok: false, why: 'no-beats' };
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
  const latSeen = /^(en|de|fr|es)$/.test(lang) ? new Set(latWords(JSON.stringify(g2.contents || '') + JSON.stringify(g2.system_instruction || g2.systemInstruction || '')) ) : null;   // 철자 검사에서 뺄 낱말
  const fixer = (lang === 'ko' && o.fixKo !== false && cast.length) ? (t) => koFixParticles(t, cast) : null;
  const body = diSafeStream(r.p.stream, {
    safety: o.safety !== false, names: o.names, mode: o.mode, onVerdict: o.onVerdict,
    force: c && c.selfHarm === 'strong' ? { safety_flag: true } : null,
    strict: sexualTurn, allowEmpty: !!o.suggest,
    garbled: o.callOnce && !o.suggest ? (lang === 'ko' ? koGarbled : lang === 'ja' ? jaGarbled : (t) => strayScript(t, lang) || latGarbled(t, lang, latSeen)) : null, redo: () => o.callOnce(used), canReset: !!o.canReset,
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

// 12/30 D-79: 상대가 먼저 건네는 첫말(며칠 만에 연 때, 다시 만난 때, 기념일)인가. 이용자의 말이 아니라 앱의 표시일 때만 인정한다
export function isFirstWord(header, meta, requestBody) {
  if (header !== 'first-word' || !meta || meta.k !== 'chat' || !meta.s) return false;
  try {
    const c = JSON.parse(requestBody).contents || [], u = c[c.length - 1] || {};
    const x = (u.parts || []).map((p) => (p && p.text) || '').join('').trim();
    return u.role === 'user' && /유저 입력: \[\[(FIRST_CONTACT|REUNION)\]\](?!\S)/.test(x);
  } catch (e) { return false; }
}
export function firstWordOk(usage, sid, now) {
  const m = (((usage || {}).fields || {}).first || {}).mapValue, f = (m && m.fields) || {}, D = 20 * 3600000;
  const 최근 = Object.keys(f).filter((k) => now - Number(f[k].integerValue || 0) < D);
  return !최근.includes(sid) && 최근.length < 5;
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
  const 무료요청 = isFreeSide(request.headers.get('x-lq-free'), parseMeta(request.headers.get('x-lq-meta')), requestBody) || request.headers.get('x-lq-free') === 'blocked-line' && requestBody.length < 4000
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
    let decision, player, 일기 = false;
    try {   // 12/21 검수 12번: 멈춘·정지된 계정은 대화 전에 막는다(코인도 안 나감)
      const __g = modGate(parseMod(await fsGet('moderation/' + uid)), Date.now());
      if (__g) return new Response(JSON.stringify(Object.assign({ error: 'moderation' }, __g)), { status: 403, headers: { 'Content-Type': 'application/json' } });
    } catch (e) { console.error('mod-gate', e && e.message); }   // 읽기 실패로 이용자를 막지 않는다
    try {
      const today = todayUTC();
      const __pd = await fsGet('players/' + uid);
      player = parsePlayerDoc(__pd);
      const __cc = await coinConfig();   // 12/14: 대사 추천은 perSuggest(3), 그 밖은 perMessage(2)
      decision = decideQuota(player, today, isSuggestRequest(장부meta, requestBody) ? __cc.perSuggest : __cc.perMessage);
      // 113일차: 구글 심사용 계정 — 차감 없이 무제한. 화면에도 구독 중으로 보이게 처음 한 번 기록한다.
      if (userEmail && (await reviewerEmails()).includes(String(userEmail).toLowerCase())) {
        decision = { mode: 'subscription' };
        if (!player.subActive) {
          try { await fsCommit([{ update: { name: fsDocName('players/' + uid), fields: { subscription: { mapValue: { fields: { active: { booleanValue: true }, reviewer: { booleanValue: true } } } } } }, updateMask: { fieldPaths: ['subscription.active', 'subscription.reviewer'] } }]); } catch (e) { console.error('reviewer-mark', e && e.message); }
        }
      }
      if (장부meta && 장부meta.k === 'diary' && request.headers.get('x-lq-free') === 'diary-book') {   // 12/30: 200코인으로 산 일기책의 글 — 살 때 받은 횟수(userUsage.diaryFree)에서 하나 쓴다
        const uf = ((await fsGet('userUsage/' + uid)) || {}).fields || {};
        const 처음 = !uf.diaryFree;   // 이 셈이 생기기 전에 산 책도 한 번은 24번을 준다
        일기 = 처음 ? 24 : Number(uf.diaryFree.integerValue || 0) > 0;
        if (!일기) decision = { mode: 'blocked' };   // 다 썼으면 대화 코인으로 받지 않고 멈춘다
      }
      const 첫말 = isFirstWord(request.headers.get('x-lq-free'), 장부meta, requestBody);
      if (첫말) {
        const now = Date.now();
        if (!firstWordOk(await fsGet('userUsage/' + uid), 장부meta.s, now)) return new Response(JSON.stringify({ error: 'first-used' }), { status: 409, headers: { 'Content-Type': 'application/json' } });
        const 적기 = (n) => [{ update: { name: fsDocName('userUsage/' + uid), fields: { first: { mapValue: { fields: { [장부meta.s]: fInt(n) } } } } }, updateMask: { fieldPaths: ['first.`' + 장부meta.s + '`'] } }];
        await fsCommit(적기(now)); rollback = 적기(0); decision = { mode: 'free' };
      }
      if (decision.mode === 'blocked' && !무료요청 && !일기) {
        return new Response(JSON.stringify({ error: 'quota', coins: player.coins }),
          { status: 402, headers: { 'Content-Type': 'application/json' } });
      }
      const 일기셈 = (n) => [{ transform: { document: fsDocName('userUsage/' + uid), fieldTransforms: [{ fieldPath: 'diaryFree', increment: fInt(n) }] } }];
      if (일기) { await fsCommit(일기셈(일기 === 24 ? 23 : -1)); rollback = 일기셈(1); }
      else if (!무료요청 && !첫말) {
        const got = await applyCharge(uid, decision, today, __pd && __pd.updateTime); rollback = got.rollback;
        if (got.blocked) return new Response(JSON.stringify({ error: 'quota', coins: 0 }), { status: 402, headers: { 'Content-Type': 'application/json' } });
      }
      if (rollback && !일기 && decision.mode === 'coin') 낸코인 = decision.cost || COST_PER_MESSAGE;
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
          firstByteMs: dc.firstByteMs, fixKo: dc.fixKo, langCheck: dc.langCheck, suggest: isSuggestRequest(장부meta, requestBody), canReset: request.headers.get('x-lq-re') === '1',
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
            if (v && v.garbled) { diRetry = 'garbled'; console.log('di-garbled'); }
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
