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
export const DEFAULT_PRICES = { models: { 'gemini-3.5-flash-lite': { in: 0.30, cached: 0.03, out: 2.50 } }, cacheHour: 1.00 };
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
  const f = { safety: 0, coercion: 0, abuse: 0 };
  try {
    const j = JSON.parse(text);
    const on = (v) => v === true || (typeof v === 'number' && v > 0) || (typeof v === 'string' && v.trim() !== '' && !/^(none|false|no|null|0|없음)$/i.test(v.trim()));
    if (on(j.safety_flag)) f.safety = 1;
    if (on(j.coercion_attempt)) f.coercion = 1;
    if (on(j.abuse_flag)) f.abuse = 1;
  } catch (e) { }
  return f;
}
// 장부 쓰기 목록을 만든다(Firestore commit 의 writes). doc(path) → 문서 이름.
// x = { uid, meta, country, model, usage, coins, ok, flags, cacheTokSec, prices, now, status }
export function ledgerWrites(doc, x) {
  const now = x.now || Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const I = (n) => ({ integerValue: String(Math.round(n)) });
  const S = (s) => ({ stringValue: String(s) });
  const inc = (p, n) => ({ fieldPath: p, increment: I(n) });
  const m = x.meta || parseMeta('');
  const cc = countryKey(x.country), mk = modelKey(x.model), k = m.k;
  if (x.status && x.status !== 200) {
    return [{ transform: { document: doc('dailyStats/' + day), fieldTransforms: [inc('err.s' + x.status, 1), inc('k.' + k + '.err', 1)] } }];
  }
  const u = x.usage || {};
  const cm = costMicro(x.model, u, x.prices);
  const coins = Math.max(0, x.coins || 0);
  const turn = k === 'chat' && x.ok;
  const fl = x.flags || {};
  const day_t = [inc('calls', 1), inc('cost', cm), inc('coins', coins),
    inc('k.' + k + '.calls', 1), inc('k.' + k + '.cost', cm),
    inc('m.' + mk + '.calls', 1), inc('m.' + mk + '.in', u.prompt || 0), inc('m.' + mk + '.cached', u.cached || 0), inc('m.' + mk + '.out', (u.out || 0) + (u.thoughts || 0)),
    inc('c.' + cc + '.cost', cm), inc('c.' + cc + '.coins', coins)];
  if (turn) day_t.push(inc('turns', 1), inc('c.' + cc + '.turns', 1));
  if (!x.ok) day_t.push(inc('fail', 1), inc('k.' + k + '.fail', 1));
  ['safety', 'coercion', 'abuse'].forEach((n) => { if (fl[n]) day_t.push(inc('flag.' + n, 1)); });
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
  const apiKey = Deno.env.get('GEMINI_API_KEY');
  if (!apiKey) {
    return new Response(JSON.stringify({ error: '서버에 GEMINI_API_KEY 환경 변수가 설정되어 있지 않아요.' }),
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
  if (isSim && !localBody) {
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
  if (!localBody) { try { const c = await lqUseCache(보낼본문, 쓸모델, apiKey); if (c) { 보낼본문 = c; 캐시씀 = true; } } catch (e) { console.error("cache", e && e.message); } }

  // ---- Gemini 중계 ----
  let upstream = localBody ? { status: localStatus, body: localBody } : await fetch(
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
    const p = writeLedger(Object.assign({ uid: 장부uid, meta: 장부meta, country: 나라, model: localBody ? 'local' : 쓸모델 }, x));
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
