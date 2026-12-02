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
  return u.localId;
}

let gTok = null, gTokExp = 0;
function sa() { return JSON.parse(Buffer.from(process.env.FIREBASE_SA_B64, 'base64').toString('utf8')); }
async function googleToken() {
  if (gTok && Date.now() < gTokExp - 60000) return gTok;
  const acct = sa();
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({
    iss: acct.client_email, scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(acct.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + unsigned + '.' + sig
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('google-auth failed');
  gTok = j.access_token; gTokExp = Date.now() + (j.expires_in || 3600) * 1000;
  return gTok;
}

async function runQuery(body) {
  const tok = await googleToken();
  const base = 'https://firestore.googleapis.com/v1/projects/' + sa().project_id + '/databases/(default)/documents:runQuery';
  const r = await fetch(base, {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return await r.json();
}
const V = (f) => f === undefined ? undefined
  : f.integerValue !== undefined ? parseInt(f.integerValue, 10)
  : f.doubleValue !== undefined ? f.doubleValue
  : f.stringValue !== undefined ? f.stringValue
  : f.booleanValue !== undefined ? f.booleanValue : undefined;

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
    return ok({ enabled: on, url: on ? url : '', emails, everyone: on && everyone, appToo: on && appToo });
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
    return ok({ emails });
  }

  // ===== 110일차: AI 답변 신고 목록 =====
  // 이용자가 [이 답변 신고하기]로 보낸 글은 players/{uid}/feedback 에 kind=report 로 쌓인다.
  // 컬렉션 그룹을 조건 없이 읽고 여기서 거른다 — 조건을 걸면 콘솔에서 색인을 따로 만들어야 해서.
  if (req.action === 'reports') {
    const rows = await runQuery({ structuredQuery: { from: [{ collectionId: 'feedback', allDescendants: true }], limit: 1000 } });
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
    const players = await runQuery({ structuredQuery: {
      from: [{ collectionId: 'players' }], limit: 1000,
      select: { fields: ['freeMsgDate', 'coins', 'gender', 'consentAt', 'funnel', 'stats', 'visitDays', 'subscription', 'lastLang', 'country'].map(k => ({ fieldPath: k })) }
    } });
    let totalPlayers = 0, activeToday = 0, newThisWeek = 0;
    const F = { signed: 0, first: 0, m10: 0, m30: 0, day2: 0, paid: 0, repaid: 0, subOn: 0, messages: 0, coinsOwn: 0, coinsSub: 0, subPeriods: 0, revenueUsd: 0 };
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
    const buys = await runQuery({ structuredQuery: { from: [{ collectionId: 'purchases', allDescendants: true }], limit: 5000,
      select: { fields: ['type', 'usd', 'product'].map(k => ({ fieldPath: k })) } } });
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
    const states = await runQuery({ structuredQuery: {
      from: [{ collectionId: 'storyStates', allDescendants: true }], limit: 5000,
      select: { fields: [{ fieldPath: 'collectionStatus' }, { fieldPath: 'lastTurnAt' }] }
    } });
    const stories = {};
    (states || []).forEach(row => {
      if (!row.document) return;
      const parts = row.document.name.split('/');
      const storyId = parts[parts.length - 1];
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

    return ok({ at: now, totals: { players: totalPlayers, activeToday, newThisWeek, genders }, stories, funnel: F, groups,
      usage: { daily: usageDaily, todayCostUsd: costOf(todayUsage), todayTurns: todayUsage.turns, week7CostUsd: week.costUsd, week7Turns: week.turns } });
  } catch (e) {
    return bad(500, String(e && e.message || e).slice(0, 200));
  }
};
