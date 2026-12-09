// LUNIQUE 결제 서버 (PayPal) — 66일차
// 브라우저는 절대 코인을 스스로 지급하지 않는다. 모든 지급은 여기서 PayPal에 진위를
// 확인한 뒤에만 일어난다. npm 의존성 0 — GitHub 웹 업로드만으로 배포된다.
//
// 필요한 Netlify 환경변수 (Site settings > Environment variables):
//   PAYPAL_ENV        "sandbox" 또는 "live"
//   PAYPAL_CLIENT_ID  PayPal 앱의 Client ID
//   PAYPAL_SECRET     PayPal 앱의 Secret
//   PAYPAL_PLAN_ID    구독 플랜 ID (P-로 시작)
//   PAYPAL_WEBHOOK_ID 웹훅 ID (WH-… 아님, 대시보드의 Webhook ID)
//   FIREBASE_WEB_API_KEY  Firebase 웹 API 키 (index.html의 apiKey와 같은 값)
//   FIREBASE_SA_B64   Firebase 서비스 계정 JSON을 base64로 인코딩한 값

const crypto = require('crypto');

// 코인 묶음 — index.html의 COIN_PACKS와 반드시 일치해야 한다.
const PACKS = { 100: '0.99', 550: '4.99', 1200: '8.99' };
const CURRENCY = 'USD';

const PP_BASE = (process.env.PAYPAL_ENV === 'live')
  ? 'https://api-m.paypal.com'
  : 'https://api-m.sandbox.paypal.com';

// ---------- PayPal 토큰 ----------
let ppTok = null, ppTokExp = 0;
async function paypalToken() {
  if (ppTok && Date.now() < ppTokExp - 60000) return ppTok;
  const basic = Buffer.from(process.env.PAYPAL_CLIENT_ID + ':' + process.env.PAYPAL_SECRET).toString('base64');
  const r = await fetch(PP_BASE + '/v1/oauth2/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('paypal-auth: ' + JSON.stringify(j).slice(0, 200));
  ppTok = j.access_token;
  ppTokExp = Date.now() + (j.expires_in || 3600) * 1000;
  return ppTok;
}
async function pp(method, path, body) {
  const tok = await paypalToken();
  const r = await fetch(PP_BASE + path, {
    method,
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await r.text();
  let j = {};
  try { j = text ? JSON.parse(text) : {}; } catch (e) {}
  return { status: r.status, body: j };
}

// ---------- Firebase: 로그인 토큰 → uid ----------
async function verifyUser(idToken) {
  if (!idToken) return null;
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + process.env.FIREBASE_WEB_API_KEY, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken })
  });
  const j = await r.json();
  const u = j.users && j.users[0];
  return u ? u.localId : null;
}

// ---------- Firestore (서비스 계정으로 서버 전용 쓰기) ----------
let gTok = null, gTokExp = 0;
function sa() { return JSON.parse(Buffer.from(process.env.FIREBASE_SA_B64, 'base64').toString('utf8')); }
async function googleToken() {
  if (gTok && Date.now() < gTokExp - 60000) return gTok;
  const acct = sa();
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({
    iss: acct.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600
  });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(acct.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + unsigned + '.' + sig
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('google-auth: ' + JSON.stringify(j).slice(0, 200));
  gTok = j.access_token;
  gTokExp = Date.now() + (j.expires_in || 3600) * 1000;
  return gTok;
}
function fsBase() { return 'https://firestore.googleapis.com/v1/projects/' + sa().project_id + '/databases/(default)'; }
function fsDoc(path) { return 'projects/' + sa().project_id + '/databases/(default)/documents/' + path; }

async function fsCommit(writes) {
  const tok = await googleToken();
  const r = await fetch(fsBase() + '/documents:commit', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes })
  });
  const j = await r.json();
  return { status: r.status, body: j };
}
async function fsGet(path) {
  const tok = await googleToken();
  const r = await fetch(fsBase() + '/documents/' + path, { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status === 404) return null;
  return await r.json();
}
function fInt(n) { return { integerValue: String(n) }; }
function fStr(s) { return { stringValue: String(s) }; }
function fBool(b) { return { booleanValue: !!b }; }

// 구매 1건 = 코인 지급 1번만. purchases 문서를 '없을 때만 생성' 조건으로 함께 커밋해서
// 같은 주문번호로 두 번 지급되는 일을 원천 차단한다.
async function creditCoins(uid, orderId, coins, amount) {
  const res = await fsCommit([
    {
      update: {
        name: fsDoc('players/' + uid + '/purchases/' + orderId),
        fields: { type: fStr('coins'), coins: fInt(coins), usd: fStr(amount), at: fStr(new Date().toISOString()) }
      },
      currentDocument: { exists: false }
    },
    {
      transform: {
        document: fsDoc('players/' + uid),
        fieldTransforms: [{ fieldPath: 'coins', increment: fInt(coins) }]
      }
    }
  ]);
  if (res.status === 200) return 'credited';
  const msg = JSON.stringify(res.body);
  if (msg.indexOf('ALREADY_EXISTS') !== -1 || msg.indexOf('already exists') !== -1) return 'duplicate';
  throw new Error('firestore-commit: ' + msg.slice(0, 300));
}

async function setSubscription(uid, active, subId) {
  const fields = {
    subscription: { mapValue: { fields: {
      active: fBool(active), plan: fStr('premium'),
      paypalSubId: fStr(subId || ''),
      updatedAt: fStr(new Date().toISOString())
    } } }
  };
  // 12/2: subscription 통째로 덮으면 구독 코인(subscription.coins)이 지워진다 — 칸별로만 쓴다.
  const writes = [{ update: { name: fsDoc('players/' + uid), fields }, updateMask: { fieldPaths: ['subscription.active', 'subscription.plan', 'subscription.paypalSubId', 'subscription.updatedAt'] } }];
  if (subId) {
    writes.push({ update: { name: fsDoc('paypalSubs/' + subId), fields: { uid: fStr(uid) } } });
  }
  const res = await fsCommit(writes);
  if (res.status !== 200) throw new Error('firestore-sub: ' + JSON.stringify(res.body).slice(0, 300));
}

// ---------- 12/2 코인 통일 ----------
const DAILY_COINS = 10;          // 접속한 날 한 번(세계 표준시 기준). index.html 의 DAILY_COINS 와 같아야 한다
const SUB_MONTHLY_COINS = 1400;  // 구독 한 달 치
const SUB_COIN_CAP = 2800;       // 구독 코인은 두 달 치까지만 쌓인다
const SPEND_ALLOWED = [1, 2, 20, 30, 60, 80, 90, 120, 150, 200, 300];  // 되돌리기·속마음 1(12/2, 전 2) / 되살리기 30 / 일기책 200 / 선물 20~300
function numOf(v) { return v ? (parseInt(v.integerValue !== undefined ? v.integerValue : v.doubleValue, 10) || 0) : 0; }
function walletOf(doc) {
  const f = (doc && doc.fields) || {};
  const sub = f.subscription && f.subscription.mapValue && f.subscription.mapValue.fields;
  return { own: Math.max(0, numOf(f.coins)), sub: Math.max(0, numOf(sub && sub.coins)) };
}
// 12/8: 코인 숫자는 운영실에서 바꾼다(Firestore config/coins) — 다시 올리지 않아도 된다. 문서가 없거나 값이 이상하면 위 고정값.
const SIGNUP_RULE_COINS = 50;    // 금고 규칙이 가입 때 허락하는 값(앱이 넣는다). 운영실 값과 다르면 첫 매일 코인 때 서버가 차이만큼 보탠다/뺀다
const COIN_LIMITS = { daily: [0, 200], signup: [0, 1000], perMessage: [1, 50], subMonthly: [0, 10000], subCap: [0, 20000] };
async function coinConfig() {
  const c = { daily: DAILY_COINS, signup: SIGNUP_RULE_COINS, perMessage: 2, subMonthly: SUB_MONTHLY_COINS, subCap: SUB_COIN_CAP, signupFrom: 0 };
  try {
    const f = ((await fsGet('config/coins')) || {}).fields || {};
    Object.keys(COIN_LIMITS).forEach((k) => { const v = f[k] ? numOf(f[k]) : NaN; if (f[k] && v >= COIN_LIMITS[k][0] && v <= COIN_LIMITS[k][1]) c[k] = v; });
    if (c.subCap < c.subMonthly) c.subCap = c.subMonthly;
    c.signupFrom = f.signupFrom ? numOf(f.signupFrom) : 0;
  } catch (e) { }
  return c;
}
const publicCfg = (c) => ({ daily: c.daily, signup: c.signup, perMessage: c.perMessage, subMonthly: c.subMonthly, subCap: c.subCap });
// 가입 코인 맞추기: 운영실 값이 정해진 뒤(signupFrom 이후) 가입했고, 아직 맞춘 적 없고, 탈퇴했다 돌아온 사람이 아니면.
function signupAdjust(fields, cfg, tombExists) {
  if (!fields || fields.signupAdj || tombExists) return 0;
  if (!fields.coins) return 0;                       // 가입 코인 없이 만들어진 문서(다시 가입한 사람 등)
  const at = fields.consentAt ? numOf(fields.consentAt) : 0;
  if (!cfg.signupFrom || at < cfg.signupFrom) return 0;
  return cfg.signup - SIGNUP_RULE_COINS;
}
async function grantSubCoins(uid) {
  const cfg = await coinConfig();
  const w = walletOf(await fsGet('players/' + uid));
  const after = Math.min(cfg.subCap, w.sub + cfg.subMonthly);
  const res = await fsCommit([{ update: { name: fsDoc('players/' + uid), fields: { subscription: { mapValue: { fields: { coins: fInt(after) } } } } }, updateMask: { fieldPaths: ['subscription.coins'] } }]);
  if (res.status !== 200) throw new Error('firestore-subcoins: ' + JSON.stringify(res.body).slice(0, 300));
  return after;
}

// ---------- 응답 헬퍼 ----------
const ok = (obj) => ({ statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
const bad = (code, msg) => ({ statusCode: code, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: msg }) });

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return bad(405, 'POST only');
  let req = {};
  try { req = JSON.parse(event.body || '{}'); } catch (e) { return bad(400, 'bad json'); }
  const action = req.action;

  try {
    // ===== 웹훅 (PayPal이 호출 — 로그인 없음, 서명 검증으로 진위 확인) =====
    if (action === undefined && event.headers['paypal-transmission-id']) {
      const h = event.headers;
      const ver = await pp('POST', '/v1/notifications/verify-webhook-signature', {
        auth_algo: h['paypal-auth-algo'],
        cert_url: h['paypal-cert-url'],
        transmission_id: h['paypal-transmission-id'],
        transmission_sig: h['paypal-transmission-sig'],
        transmission_time: h['paypal-transmission-time'],
        webhook_id: process.env.PAYPAL_WEBHOOK_ID,
        webhook_event: req
      });
      if (!ver.body || ver.body.verification_status !== 'SUCCESS') return bad(400, 'bad signature');
      const type = req.event_type || '';
      const resource = req.resource || {};
      if (type === 'BILLING.SUBSCRIPTION.CANCELLED' || type === 'BILLING.SUBSCRIPTION.EXPIRED' || type === 'BILLING.SUBSCRIPTION.SUSPENDED') {
        const subId = resource.id;
        const map = subId ? await fsGet('paypalSubs/' + subId) : null;
        const uid = map && map.fields && map.fields.uid && map.fields.uid.stringValue;
        if (uid) await setSubscription(uid, false, subId);
      }
      return ok({ received: true });
    }

    // ===== 12/8: 로그인 없이 되는 두 가지 =====
    // coin-config: 앱이 화면에 보여 줄 코인 숫자(매일·가입·대화 1번·구독). 운영실이 바꾼 값.
    if (action === 'coin-config') return ok(publicCfg(await coinConfig()));
    // visit: 앱을 연 기기 수(하루 한 번, 앱이 기억해 두고 보낸다). 나라별 방문 → 가입률 계산용. 사람 정보는 없다.
    if (action === 'visit') {
      const cc = String((event.headers && (event.headers['x-country'] || event.headers['X-Country'])) || '').slice(0, 2).toUpperCase().replace(/[^A-Z]/g, '') || 'XX';
      const day = new Date().toISOString().slice(0, 10);
      try { await fsCommit([{ transform: { document: fsDoc('dailyStats/' + day), fieldTransforms: [{ fieldPath: 'visit.all', increment: fInt(1) }, { fieldPath: 'visit.' + cc, increment: fInt(1) }] } }]); } catch (e) { }
      return ok({ ok: true });
    }

    // ===== 이하 유저 요청 — Firebase 로그인 토큰 필수 =====
    const idToken = (event.headers.authorization || '').replace(/^Bearer /, '');
    const uid = await verifyUser(idToken);
    if (!uid) return bad(401, 'login required');

    if (action === 'create-order') {
      const coins = parseInt(req.pack, 10);
      const price = PACKS[coins];
      if (!price) return bad(400, 'unknown pack');
      const r = await pp('POST', '/v2/checkout/orders', {
        intent: 'CAPTURE',
        purchase_units: [{
          amount: { currency_code: CURRENCY, value: price },
          custom_id: uid,
          description: 'LUNIQUE ' + coins + ' coins'
        }]
      });
      if (r.status !== 201 && r.status !== 200) return bad(502, 'paypal create failed');
      return ok({ id: r.body.id });
    }

    if (action === 'capture-order') {
      const orderID = String(req.orderID || '');
      if (!orderID) return bad(400, 'no order');
      const r = await pp('POST', '/v2/checkout/orders/' + orderID + '/capture', {});
      const already = r.status === 422 && JSON.stringify(r.body).indexOf('ORDER_ALREADY_CAPTURED') !== -1;
      let order = r.body;
      if (already) {
        const g = await pp('GET', '/v2/checkout/orders/' + orderID);
        order = g.body;
      } else if (r.status !== 201 && r.status !== 200) {
        return bad(502, 'capture failed');
      }
      if (order.status !== 'COMPLETED') return bad(400, 'not completed');
      const pu = (order.purchase_units && order.purchase_units[0]) || {};
      const cap = pu.payments && pu.payments.captures && pu.payments.captures[0];
      const amount = (cap && cap.amount) || pu.amount || {};
      // 캡처 응답에서는 custom_id가 purchase_unit이 아니라 captures[0]에 실려 온다.
      const cid = (cap && cap.custom_id) || pu.custom_id || '';
      if (cid && cid !== uid) return bad(403, 'order belongs to another account');
      const coins = Object.keys(PACKS).find(c => PACKS[c] === amount.value);
      if (!coins || amount.currency_code !== CURRENCY) return bad(400, 'amount mismatch');
      const result = await creditCoins(uid, orderID, parseInt(coins, 10), amount.value);
      return ok({ credited: result === 'credited', coins: parseInt(coins, 10), duplicate: result === 'duplicate' });
    }

    if (action === 'activate-sub') {
      const subID = String(req.subscriptionID || '');
      if (!subID) return bad(400, 'no subscription');
      const r = await pp('GET', '/v1/billing/subscriptions/' + subID);
      if (r.status !== 200) return bad(502, 'lookup failed');
      const s = r.body;
      if (s.plan_id !== process.env.PAYPAL_PLAN_ID) return bad(400, 'wrong plan');
      if (s.status !== 'ACTIVE' && s.status !== 'APPROVED') return bad(400, 'not active: ' + s.status);
      if (s.custom_id && s.custom_id !== uid) return bad(403, 'subscription belongs to another account');
      await setSubscription(uid, true, subID);
      return ok({ active: true });
    }

    if (action === 'cancel-sub') {
      const doc = await fsGet('players/' + uid);
      const f = doc && doc.fields && doc.fields.subscription && doc.fields.subscription.mapValue && doc.fields.subscription.mapValue.fields;
      const subId = f && f.paypalSubId && f.paypalSubId.stringValue;
      if (subId) {
        const r = await pp('POST', '/v1/billing/subscriptions/' + subId + '/cancel', { reason: 'user request' });
        if (r.status !== 204 && r.status !== 200) {
          const g = await pp('GET', '/v1/billing/subscriptions/' + subId);
          if (!g.body || (g.body.status !== 'CANCELLED' && g.body.status !== 'EXPIRED')) return bad(502, 'cancel failed');
        }
      }
      await setSubscription(uid, false, subId || '');
      return ok({ active: false });
    }

    // ===== 코인 차감 (68일차, 서버화) — 되돌리기(2)·인연 되살리기(30) 전용 =====
    // 브라우저가 직접 코인을 깎던 것을 이 액션으로 옮겼다. 금액은 정해진 두 가지만 받는다.
    if (action === 'spend-coins') {
      const amount = parseInt(req.amount, 10);
      if (SPEND_ALLOWED.indexOf(amount) < 0) return bad(400, 'unknown amount');
      const w = walletOf(await fsGet('players/' + uid));
      if (w.own + w.sub < amount) return ok({ ok: false, coins: w.own + w.sub });
      const fromSub = Math.min(w.sub, amount), fromOwn = amount - fromSub;
      const tr = [];
      if (fromSub > 0) tr.push({ fieldPath: 'subscription.coins', increment: fInt(-fromSub) });
      if (fromOwn > 0) tr.push({ fieldPath: 'coins', increment: fInt(-fromOwn) });
      const res = await fsCommit([{ transform: { document: fsDoc('players/' + uid), fieldTransforms: tr } }]);
      if (res.status !== 200) return bad(502, 'spend failed');
      return ok({ ok: true, coins: w.own + w.sub - amount });
    }

    // ===== 매일 코인 (12/2) — 접속한 날 한 번. 날짜 칸은 예전 무료 대화의 freeMsgDate 를 그대로 쓴다(규칙이 이미 지키는 칸). =====
    // 같은 문서를 읽은 뒤 바뀌지 않았을 때만 쓴다(updateTime 조건) — 두 번 눌러도 한 번만 받는다.
    if (action === 'daily-claim') {
      const doc = await fsGet('players/' + uid);
      if (!doc || !doc.fields || !doc.updateTime) return ok({ granted: 0, reason: 'no-profile' });
      const today = new Date().toISOString().slice(0, 10);
      const w = walletOf(doc);
      const last = (doc.fields.freeMsgDate && doc.fields.freeMsgDate.stringValue) || '';
      // 12/2: 접속한 나라(두 글자) — Netlify 가 붙여 주는 머리말. 숫자판의 나라별 표에만 쓴다.
      const country = String((event.headers && (event.headers['x-country'] || event.headers['X-Country'])) || '').slice(0, 2).toUpperCase().replace(/[^A-Z]/g, '');
      const cfg = await coinConfig();   // 12/8: 운영실 값
      if (last === today) return ok({ granted: 0, coins: w.own + w.sub, reason: 'already', cfg: publicCfg(cfg) });
      // 12/8: 가입 코인 맞추기(한 번만). 빼는 쪽은 가진 코인 아래로 내려가지 않게.
      let adj = 0;
      if (!doc.fields.signupAdj && cfg.signupFrom) {
        let tomb = false;
        try { tomb = !!(await fsGet('deletedPlayers/' + uid)); } catch (e) { }
        adj = signupAdjust(doc.fields, cfg, tomb);
        if (adj < 0) adj = Math.max(adj, -w.own);
      }
      const fields = { freeMsgDate: fStr(today), country: fStr(country) };
      const mask = country ? ['freeMsgDate', 'country'] : ['freeMsgDate'];
      if (adj !== 0) { fields.signupAdj = fInt(adj); mask.push('signupAdj'); }
      const res = await fsCommit([{
        update: { name: fsDoc('players/' + uid), fields },
        updateMask: { fieldPaths: mask },
        updateTransforms: [{ fieldPath: 'coins', increment: fInt(cfg.daily + adj) }],
        currentDocument: { updateTime: doc.updateTime }
      }]);
      if (res.status !== 200) return ok({ granted: 0, coins: w.own + w.sub, reason: 'retry', cfg: publicCfg(cfg) });
      // 12/8 장부(실패해도 코인과 무관): 이 사람이 온 날(세계 표준시) + 나라별 오늘 온 사람 수
      try {
        await fsCommit([
          { update: { name: fsDoc('userUsage/' + uid), fields: { uid: fStr(uid), country: fStr(country || 'XX') } }, updateMask: { fieldPaths: ['uid', 'country'] },
            updateTransforms: [{ fieldPath: 'days', appendMissingElements: { values: [fStr(today)] } }] },
          { transform: { document: fsDoc('dailyStats/' + today), fieldTransforms: [{ fieldPath: 'active.all', increment: fInt(1) }, { fieldPath: 'active.' + (country || 'XX'), increment: fInt(1) }] } }
        ]);
      } catch (e) { }
      return ok({ granted: cfg.daily, signupAdj: adj, coins: w.own + w.sub + cfg.daily + adj, cfg: publicCfg(cfg) });
    }

    // ===== 테스트용 코인 받기 (68일차, 형균님 요청 — 지인 테스트 기간 한정) =====
    // 누구나 쓸 수 있지만 세 겹의 안전장치가 있다:
    //  1) 실결제(live) 전환 시 자동으로 닫힌다 — 끄는 걸 잊어도 안전하다
    //  2) 잔액이 이미 충분하면(500 이상) 주지 않는다 — 무한 클릭으로 쌓을 수 없다
    //  3) 지급은 서버가 한다 — 브라우저 조작으로 액수를 바꿀 수 없다
    if (action === 'test-coins') {
      if (process.env.PAYPAL_ENV === 'live') return bad(403, 'not available in live');
      const GRANT = 500, CEILING = 500;
      const doc = await fsGet('players/' + uid);
      const cf = doc && doc.fields && doc.fields.coins;
      const coins = cf ? (parseInt(cf.integerValue !== undefined ? cf.integerValue : cf.doubleValue, 10) || 0) : 0;
      if (coins >= CEILING) return ok({ granted: 0, coins, reason: 'enough' });
      const res = await fsCommit([{
        transform: { document: fsDoc('players/' + uid), fieldTransforms: [{ fieldPath: 'coins', increment: fInt(GRANT) }] }
      }]);
      if (res.status !== 200) return bad(502, 'grant failed');
      return ok({ granted: GRANT, coins: coins + GRANT });
    }

    // ===== 테스트 구독 켜고 끄기 (68일차) — 샌드박스 환경에서만 작동 =====
    // 실결제(live) 전환과 동시에 이 뒷문은 자동으로 닫힌다.
    if (action === 'test-sub') {
      if (process.env.PAYPAL_ENV === 'live') return bad(403, 'not available in live');
      await setSubscription(uid, !!req.active, '');
      const subCoins = req.active ? await grantSubCoins(uid) : undefined;   // 12/2: 켤 때 한 달 치(상한 2,800)
      return ok({ active: !!req.active, subCoins });
    }

    return bad(400, 'unknown action');
  } catch (e) {
    return bad(500, String(e && e.message || e).slice(0, 300));
  }
};
