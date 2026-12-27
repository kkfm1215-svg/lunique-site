// LUNIQUE 구글 플레이 결제 서버 — 113일차(2026-10-18) 준비, 11/24 보강(v2), 12/15 netlify/functions 로 옮김(v3). npm 의존성 0.
// 주소: /api/play (netlify.toml). 시험: node _check/test_play_billing.js
// v3(12/15): 구글 결제 확인용 서비스 계정을 따로 둘 수 있다 — PLAY_SA_B64 가 있으면 그것으로 구글 결제 API 를 부르고,
//            없으면 FIREBASE_SA_B64(Firebase 서비스 계정)를 그대로 쓴다. Firestore 쓰기는 늘 FIREBASE_SA_B64.
// 앱(TWA)이 Digital Goods API 로 결제하면 purchaseToken 을 여기로 보낸다.
// 서버가 Google Play Developer API 로 진위를 확인한 뒤에만 코인을 주거나 구독을 켠다(브라우저는 절대 스스로 지급하지 않는다).
//
// v2(11/24) 보강 — 두 AI 검토(사업_2026-11-24/구글수익화_순서검토.md)에서 나온 것:
//   1. 같은 결제 토큰은 계정 하나에만, 한 번만 지급(전역 장부 playPurchases/{토큰}) — 다른 계정으로 토큰을 다시 보내도 막힌다.
//   2. 결제 대기(현금 결제 등 purchaseState=2)는 지급하지 않고 '대기'로 기록 → 완료되면 실시간 알림(RTDN)으로 지급.
//   3. 실시간 알림(RTDN, Pub/Sub 푸시)을 같은 함수에서 받는다: 구독 갱신·해지·만료·보류, 대기 결제 완료, 환불·취소(voided).
//   4. 환불·취소된 코인은 남은 만큼 회수(0 아래로는 내리지 않고, 못 거둔 양은 장부에 기록).
//   5. 지급은 됐는데 소비 처리(consume)가 실패한 경우, 같은 토큰을 다시 보내면 소비만 다시 한다(중복 지급 없음).
//
// 켜기 전에 필요한 것 (형균님 콘솔 작업):
//   1. Play Console > 설정 > API 액세스 — 이 서비스 계정(FIREBASE_SA_B64 의 client_email)을 초대하고
//      '재무 데이터 보기', '주문 및 구독 관리' 권한을 준다.
//   2. Play Console > 수익 창출 > 인앱 상품: coins_100 / coins_550 / coins_1200 (소비형), 구독: premium_monthly
//   3. Google Cloud Pub/Sub 주제 하나 → 구독(푸시) 주소: https://lunique.nayuen.com/api/play?rtdn=1
//      푸시 구독에서 「인증 사용」을 켜고 서비스 계정은 이 서버가 쓰는 계정(FIREBASE_SA_B64 의 client_email), 대상(audience)은 위 주소 그대로.
//      12/27: 주소에 비밀 열쇠를 적지 않는다. 구글이 서명한 증표(OIDC)를 확인한다.
//      Play Console > 수익 창출 설정 > 실시간 개발자 알림에 그 주제를 넣는다.
//   4. Netlify 환경변수: PLAY_PACKAGE(기본 com.lunique.app). 알림 주소를 바꾸면 PLAY_RTDN_AUD
// 이미 있는 환경변수: FIREBASE_WEB_API_KEY, FIREBASE_SA_B64

const crypto = require('crypto');

const PACKAGE = process.env.PLAY_PACKAGE || 'com.lunique.app';
// 상품 ID → 코인 수. index.html 의 PLAY_PRODUCTS 와 반드시 일치해야 한다.
const COIN_PRODUCTS = { coins_100: 100, coins_550: 550, coins_1200: 1200, coins_first_200: 200 };
// 12/2: 첫 결제 꾸러미 — 소비 처리하지 않는다(구글이 계정당 한 번만 사게 막아 준다). 대신 구매 확정(acknowledge)을 한다.
const FIRST_PRODUCT = 'coins_first_200';
// 12/2: 구독은 무제한이 아니라 낸 기간마다 코인을 받는다. /api/pay(paypal.js)·index.html 의 값과 같아야 한다.
const SUB_MONTHLY_COINS = 3000;   // 12/24 형균님: 매달 3,000, 남은 것은 넘기지 않음(새 기간에 새로 채운다)
const SUB_PRODUCT = 'premium_monthly';
const AP = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' + PACKAGE;

// ---------- Firebase: 로그인 토큰 → uid ----------
async function verifyUser(idToken) {
  if (!idToken) return null;
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + process.env.FIREBASE_WEB_API_KEY, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
  });
  const j = await r.json();
  const u = j.users && j.users[0];
  return u ? u.localId : null;
}

// ---------- 실시간 알림을 보낸 것이 정말 우리 Pub/Sub 인지 (구글이 서명한 증표 확인, 12/27) ----------
const RTDN_AUD = process.env.PLAY_RTDN_AUD || 'https://lunique.nayuen.com/api/play?rtdn=1';
let certs = null, certsExp = 0, certsTry = 0;
async function googleCert(kid) {
  const now = Date.now();
  // 모르는 번호가 오면 새로 받되, 가짜 증표로 계속 받게 만들지 못하게 1분에 한 번만
  if (!certs || now > certsExp || (!certs[kid] && now - certsTry > 60000)) {
    certsTry = now;
    const r = await fetch('https://www.googleapis.com/oauth2/v1/certs');
    if (r.status !== 200) throw new Error('google-certs ' + r.status);
    certs = await r.json(); certsExp = now + 3600000;
  }
  return Object.prototype.hasOwnProperty.call(certs, kid) ? certs[kid] : null;
}
async function verifyPush(jwt) {
  const p = String(jwt || '').split('.');
  if (p.length !== 3) return false;
  let h, c;
  try { h = JSON.parse(Buffer.from(p[0], 'base64url').toString('utf8')); c = JSON.parse(Buffer.from(p[1], 'base64url').toString('utf8')); } catch (e) { return false; }
  if (!h || !c || h.alg !== 'RS256' || typeof h.kid !== 'string') return false;
  const now = Math.floor(Date.now() / 1000);
  if (c.iss !== 'https://accounts.google.com' && c.iss !== 'accounts.google.com') return false;
  if (c.aud !== RTDN_AUD || c.email_verified !== true || c.email !== sa().client_email) return false;
  if (!(c.exp > now - 60) || !(c.iat < now + 300)) return false;
  const pem = await googleCert(h.kid);
  if (!pem) return false;
  return crypto.createVerify('RSA-SHA256').update(p[0] + '.' + p[1]).verify(pem, Buffer.from(p[2], 'base64url'));
}

// ---------- 서비스 계정 토큰 (범위별로 따로 보관) ----------
function sa() { return JSON.parse(Buffer.from(process.env.FIREBASE_SA_B64, 'base64').toString('utf8')); }
// 12/15: 구글 결제 API 용 계정(따로 만들었으면 PLAY_SA_B64, 아니면 Firebase 계정)
function playSa() { return process.env.PLAY_SA_B64 ? JSON.parse(Buffer.from(process.env.PLAY_SA_B64, 'base64').toString('utf8')) : sa(); }
const toks = {};
async function googleToken(scope) {
  const c = toks[scope];
  if (c && Date.now() < c.exp - 60000) return c.tok;
  const acct = scope === AP_SCOPE ? playSa() : sa();
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({ iss: acct.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(acct.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + unsigned + '.' + sig
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('google-auth: ' + JSON.stringify(j).slice(0, 200));
  toks[scope] = { tok: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}
const FS_SCOPE = 'https://www.googleapis.com/auth/datastore';
const AP_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

async function ap(method, path) {
  const tok = await googleToken(AP_SCOPE);
  const r = await fetch(AP + path, { method, headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
  const text = await r.text();
  let j = {};
  try { j = text ? JSON.parse(text) : {}; } catch (e) {}
  return { status: r.status, body: j };
}

// ---------- Firestore ----------
function fsBase() { return 'https://firestore.googleapis.com/v1/projects/' + sa().project_id + '/databases/(default)'; }
function fsDoc(path) { return 'projects/' + sa().project_id + '/databases/(default)/documents/' + path; }
async function fsCommit(writes) {
  const tok = await googleToken(FS_SCOPE);
  const r = await fetch(fsBase() + '/documents:commit', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ writes }) });
  return { status: r.status, body: await r.json() };
}
async function fsGet(path) {
  const tok = await googleToken(FS_SCOPE);
  const r = await fetch(fsBase() + '/documents/' + path, { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status === 404) return null;
  return await r.json();
}
const fInt = (n) => ({ integerValue: String(n) });
const fStr = (s) => ({ stringValue: String(s) });
const fBool = (b) => ({ booleanValue: !!b });
const sv = (doc, k) => doc && doc.fields && doc.fields[k] && (doc.fields[k].stringValue !== undefined ? doc.fields[k].stringValue : doc.fields[k].integerValue);
const tokKey = (t) => crypto.createHash('sha256').update(String(t)).digest('hex').slice(0, 40);   // 문서 ID 로 쓸 수 있게 줄인 토큰
const isDup = (res) => { const m = JSON.stringify(res.body); return m.indexOf('ALREADY_EXISTS') !== -1 || m.indexOf('already exists') !== -1; };

// ---------- 코인 지급: 토큰 하나 = 계정 하나 = 지급 한 번 ----------
// 전역 장부 playPurchases/{토큰} 과 계정별 기록을 '없을 때만 생성'으로 같은 커밋에 묶는다.
// 이미 장부가 있으면: 같은 계정이면 'duplicate'(이미 지급), 다른 계정이면 'other-account'(거절).
async function creditCoins(uid, token, coins, productId, orderId) {
  const key = tokKey(token);
  const now = new Date().toISOString();
  const res = await fsCommit([
    { update: { name: fsDoc('playPurchases/' + key), fields: { uid: fStr(uid), type: fStr('coins'), product: fStr(productId), coins: fInt(coins), orderId: fStr(orderId || ''), state: fStr('credited'), at: fStr(now) } }, currentDocument: { exists: false } },
    { update: { name: fsDoc('players/' + uid + '/purchases/gp_' + key), fields: { type: fStr('coins'), via: fStr('play'), product: fStr(productId), coins: fInt(coins), orderId: fStr(orderId || ''), at: fStr(now) } } },
    { transform: { document: fsDoc('players/' + uid), fieldTransforms: [{ fieldPath: 'coins', increment: fInt(coins) }] } }
  ]);
  if (res.status === 200) return 'credited';
  if (isDup(res)) {
    const led = await fsGet('playPurchases/' + key);
    return sv(led, 'uid') === uid ? 'duplicate' : 'other-account';
  }
  throw new Error('firestore-commit: ' + JSON.stringify(res.body).slice(0, 300));
}

// 결제 대기 — 누구의 결제인지 적어 두었다가, 완료 알림이 오면 그 계정에 지급한다.
async function markPending(uid, token, productId) {
  await fsCommit([{ update: { name: fsDoc('playPending/' + tokKey(token)), fields: { uid: fStr(uid), product: fStr(productId), token: fStr(token), at: fStr(new Date().toISOString()) } } }]);
}

// 코인 결제 확인 → 지급(한 번만) → 소비 처리(다시 살 수 있게)
async function verifyCoins(uid, productId, token) {
  const coins = COIN_PRODUCTS[productId];
  if (!coins || !token) return { code: 400, error: 'bad product' };
  const r = await ap('GET', '/purchases/products/' + productId + '/tokens/' + encodeURIComponent(token));
  if (r.status !== 200) return { code: 502, error: 'play-verify ' + r.status };
  const st = r.body.purchaseState;   // 0=구매 완료, 1=취소, 2=대기
  if (st === 2) { await markPending(uid, token, productId); return { code: 202, ok: true, pending: true }; }
  if (st !== 0) return { code: 402, error: 'not purchased' };
  const result = await creditCoins(uid, token, coins, productId, r.body.orderId);
  if (result === 'other-account') return { code: 403, error: 'purchase belongs to another account' };
  // 소비 처리 — 지급(또는 이미 지급) 뒤에만. 실패하면 다음에 같은 토큰이 오면 다시 시도된다.
  if (productId === FIRST_PRODUCT) {
    if (r.body.acknowledgementState === 0) {
      const a = await ap('POST', '/purchases/products/' + productId + '/tokens/' + encodeURIComponent(token) + ':acknowledge');
      if (a.status !== 200 && a.status !== 204) console.error('play-ack', a.status, JSON.stringify(a.body).slice(0, 200));
    }
  } else if (r.body.consumptionState === 0) {
    const c = await ap('POST', '/purchases/products/' + productId + '/tokens/' + encodeURIComponent(token) + ':consume');
    if (c.status !== 200 && c.status !== 204) console.error('play-consume', c.status, JSON.stringify(c.body).slice(0, 200));
  }
  return { code: 200, ok: true, result, coins };
}

// 환불·취소된 코인 회수 — 남은 코인까지만 빼고(0 아래로 안 내림), 못 거둔 양은 기록.
async function revokeCoins(token) {
  const key = tokKey(token);
  const led = await fsGet('playPurchases/' + key);
  if (!led || sv(led, 'state') !== 'credited') return 'no-credit';
  const uid = sv(led, 'uid');
  const coins = parseInt(sv(led, 'coins') || '0', 10);
  const pl = await fsGet('players/' + uid);
  const have = parseInt(sv(pl, 'coins') || '0', 10);
  const take = Math.max(0, Math.min(have, coins));
  const now = new Date().toISOString();
  const writes = [
    { update: { name: fsDoc('playPurchases/' + key), fields: { state: fStr('voided'), voidedAt: fStr(now), revoked: fInt(take), unrecovered: fInt(coins - take) } }, updateMask: { fieldPaths: ['state', 'voidedAt', 'revoked', 'unrecovered'] } }
  ];
  if (take > 0) writes.push({ transform: { document: fsDoc('players/' + uid), fieldTransforms: [{ fieldPath: 'coins', increment: fInt(-take) }] } });
  const res = await fsCommit(writes);
  if (res.status !== 200) throw new Error('firestore-revoke: ' + JSON.stringify(res.body).slice(0, 300));
  return 'revoked ' + take + '/' + coins;
}

// ---------- 구독 ----------
// 지금 켜져 있는 구독이 다른 토큰의 것인가
async function otherSubLive(uid, token) {
  const d = await fsGet('players/' + uid);
  const s = (d && d.fields && d.fields.subscription && d.fields.subscription.mapValue && d.fields.subscription.mapValue.fields) || {};
  const cur = (s.playToken && s.playToken.stringValue) || '';
  return !!(s.active && s.active.booleanValue === true && cur && cur !== token && Date.parse((s.expiresAt && s.expiresAt.stringValue) || '') > Date.now());
}
async function setSubscription(uid, active, token, expiry, state) {
  const fields = { subscription: { mapValue: { fields: {
    active: fBool(active), plan: fStr('premium'), via: fStr('play'), playToken: fStr(token || ''),
    state: fStr(state || ''), expiresAt: fStr(expiry || ''), updatedAt: fStr(new Date().toISOString())
  } } } };
  // 12/2: subscription 통째로 덮으면 구독 코인(coins)·지급 기록(paidUntil)이 지워진다 — 칸별로만 쓴다.
  const writes = [{ update: { name: fsDoc('players/' + uid), fields }, updateMask: { fieldPaths: ['subscription.active', 'subscription.plan', 'subscription.via', 'subscription.playToken', 'subscription.state', 'subscription.expiresAt', 'subscription.updatedAt'] } }];
  // 12/24: 기간이 끝났거나 환불되면 남은 구독 코인은 사라진다(보류·일시정지는 그대로 둔다)
  if (!active && (state === 'SUBSCRIPTION_STATE_EXPIRED' || state === 'VOIDED')) writes.push({ update: { name: fsDoc('players/' + uid), fields: { subscription: { mapValue: { fields: { coins: fInt(0) } } } } }, updateMask: { fieldPaths: ['subscription.coins'] } });
  if (token) writes.push({ update: { name: fsDoc('playSubs/' + tokKey(token)), fields: { uid: fStr(uid) } } });
  const res = await fsCommit(writes);
  if (res.status !== 200) throw new Error('firestore-sub: ' + JSON.stringify(res.body).slice(0, 300));
}

// 12/2: 낸 기간 하나에 한 번만 구독 코인을 준다. '어느 기간까지 줬는지'(paidUntil)를 같이 적고,
// 읽은 뒤 문서가 바뀌지 않았을 때만 쓴다 — 앱 확인과 구글 알림이 겹쳐도 두 번 주지 않는다.
// 운영실(config/coins)에서 바꾼 한 달 치 — 화면 문구와 실제 지급이 어긋나지 않게 paypal.js 와 같은 값을 읽는다. 12/24 이전 저장분은 옛 정책이라 무시.
async function subMonthlyCoins() {
  try {
    const f = ((await fsGet('config/coins')) || {}).fields || {};
    const n = parseInt((f.subMonthly && f.subMonthly.integerValue) || '', 10);
    if ((Date.parse((f.updatedAt && f.updatedAt.stringValue) || '') || 0) >= Date.UTC(2026, 11, 24) && n >= 0 && n <= 10000) return n;
  } catch (e) { }
  return SUB_MONTHLY_COINS;
}
async function grantPeriodCoins(uid, expiry) {
  const doc = await fsGet('players/' + uid);
  if (!doc || !doc.updateTime) return 0;
  const sub = (doc.fields && doc.fields.subscription && doc.fields.subscription.mapValue && doc.fields.subscription.mapValue.fields) || {};
  const paid = (sub.paidUntil && sub.paidUntil.stringValue) || '';
  if (paid && Date.parse(expiry) <= Date.parse(paid)) return 0;
  const after = await subMonthlyCoins();   // 12/24: 더하지 않고 새로 채운다. 따로 산 코인(players.coins)은 건드리지 않는다
  const res = await fsCommit([{
    update: { name: fsDoc('players/' + uid), fields: { subscription: { mapValue: { fields: { coins: fInt(after), paidUntil: fStr(expiry), periods: fInt((parseInt((sub.periods && sub.periods.integerValue) || '0', 10) || 0) + 1) } } } } },
    updateMask: { fieldPaths: ['subscription.coins', 'subscription.paidUntil', 'subscription.periods'] },
    currentDocument: { updateTime: doc.updateTime }
  }]);
  return res.status === 200 ? after : 0;
}

// 구독 상태를 구글에 물어 반영한다. 같은 토큰이 다른 계정에 묶여 있으면 거절한다.
// 혜택 유지: 활성·유예기간·해지 예약(기간 끝까지)만. 보류(계정 보류)·일시정지·만료는 끈다.
async function checkSub(uid, token) {
  const owner = await fsGet('playSubs/' + tokKey(token));
  const ownerUid = sv(owner, 'uid');
  if (ownerUid && ownerUid !== uid) return { error: 'subscription belongs to another account', code: 403 };
  const r = await ap('GET', '/purchases/subscriptionsv2/tokens/' + encodeURIComponent(token));
  if (r.status !== 200) return { error: 'play-verify ' + r.status, code: 502 };
  const s = r.body;
  const item = (s.lineItems || []).find(li => li.productId === SUB_PRODUCT);
  if (!item) return { error: 'unknown subscription product', code: 400 };
  const st = s.subscriptionState || '';
  const notExpired = item.expiryTime ? Date.parse(item.expiryTime) > Date.now() : false;
  const active = st === 'SUBSCRIPTION_STATE_ACTIVE' || st === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD'
    || (st === 'SUBSCRIPTION_STATE_CANCELED' && notExpired);   // 해지했어도 낸 기간까지는 쓴다
  // 12/24: 다시 구독하면 토큰이 새로 생긴다 — 옛 토큰의 만료 알림이 새 구독과 새 코인을 끄지 못하게 한다.
  if (!active && await otherSubLive(uid, token)) return { ok: true, active: true, state: 'OLD_TOKEN', expiresAt: '', subCoins: 0 };
  await setSubscription(uid, active, token, item.expiryTime || '', st);
  // 3일 안에 확인(acknowledge)하지 않으면 구글이 자동 환불한다.
  if (active && s.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING') {
    await ap('POST', '/purchases/subscriptions/' + SUB_PRODUCT + '/tokens/' + encodeURIComponent(token) + ':acknowledge');
  }
  // 새로 낸 기간일 때만(해지 예약·유예 중에는 새 기간이 아니다)
  const subCoins = (st === 'SUBSCRIPTION_STATE_ACTIVE' && item.expiryTime) ? await grantPeriodCoins(uid, item.expiryTime) : 0;
  return { ok: true, active, state: st, expiresAt: item.expiryTime || '', subCoins };
}

// ---------- 실시간 개발자 알림(RTDN) ----------
// Pub/Sub 푸시 본문: { message: { data: base64(JSON) }, subscription }
async function handleRtdn(body) {
  const data = JSON.parse(Buffer.from((body.message && body.message.data) || '', 'base64').toString('utf8') || '{}');
  if (data.packageName && data.packageName !== PACKAGE) return 'other-package';
  if (data.testNotification) return 'test';
  // 구독 변동(갱신·해지·보류·만료·환불 등) → 그 토큰의 계정을 찾아 구글 기준으로 다시 맞춘다
  if (data.subscriptionNotification) {
    const token = data.subscriptionNotification.purchaseToken;
    const owner = await fsGet('playSubs/' + tokKey(token));
    const uid = sv(owner, 'uid');
    if (!uid) return 'sub-unknown-owner';   // 앱에서 처음 확인(verify-sub)하기 전에 온 알림 — 앱이 확인할 때 맞춰진다
    const r = await checkSub(uid, token);
    return r.error ? 'sub-error ' + r.error : 'sub ' + (r.active ? 'on' : 'off');
  }
  // 1회성 상품 — 대기하던 결제가 완료되면 지급
  if (data.oneTimeProductNotification) {
    const n = data.oneTimeProductNotification;
    if (n.notificationType !== 1) return 'otp-ignored ' + n.notificationType;   // 1=구매 완료, 2=취소
    const pend = await fsGet('playPending/' + tokKey(n.purchaseToken));
    const uid = sv(pend, 'uid');
    if (!uid) return 'otp-no-pending';   // 바로 완료된 결제는 앱이 이미 verify-coins 로 처리했다
    const r = await verifyCoins(uid, n.sku, n.purchaseToken);
    return 'otp ' + (r.result || r.error || (r.pending ? 'still-pending' : ''));
  }
  // 환불·취소(voided) — productType 1=구독, 2=1회성
  if (data.voidedPurchaseNotification) {
    const v = data.voidedPurchaseNotification;
    if (v.productType === 2) return 'voided ' + await revokeCoins(v.purchaseToken);
    const owner = await fsGet('playSubs/' + tokKey(v.purchaseToken));
    const uid = sv(owner, 'uid');
    if (uid && await otherSubLive(uid, v.purchaseToken)) return 'voided old-token';
    if (uid) { await setSubscription(uid, false, v.purchaseToken, '', 'VOIDED'); return 'voided sub off'; }
    return 'voided sub-unknown';
  }
  return 'ignored';
}

const ok = (obj, code) => ({ statusCode: code || 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
const bad = (code, msg) => ({ statusCode: code, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: msg }) });

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return bad(405, 'POST only');
  // 실시간 알림 — 구글이 서명한 증표가 맞을 때만 받는다(이용자 로그인과는 다른 길)
  const q = event.queryStringParameters || {};
  if (q.rtdn !== undefined) {
    let good = false;
    try { good = await verifyPush(((event.headers || {}).authorization || '').replace(/^Bearer /i, '')); }
    catch (e) { console.error('rtdn-verify', e && e.message); return bad(500, 'verify error'); }   // 구글 확인용 글을 못 받은 것 — 나중에 다시 온다
    if (!good) return bad(403, 'not from google');
    try {
      const out = await handleRtdn(JSON.parse(event.body || '{}'));
      console.log('rtdn', out);
      return ok({ ok: true });
    } catch (e) {
      console.error('rtdn', e && e.message);
      return bad(500, 'rtdn error');   // 실패하면 Pub/Sub 가 나중에 다시 보낸다
    }
  }
  try {
    const uid = await verifyUser((event.headers.authorization || '').replace(/^Bearer /, ''));
    if (!uid) return bad(401, 'login required');
    let req = {};
    try { req = JSON.parse(event.body || '{}'); } catch (e) {}
    const token = String(req.purchaseToken || '');

    if (req.action === 'verify-coins') {
      const r = await verifyCoins(uid, req.productId, token);
      return r.error ? bad(r.code, r.error) : ok(r, r.code);
    }
    // 구독: 처음 살 때와, 앱을 열 때마다(갱신·해지·만료 반영)
    if (req.action === 'verify-sub') {
      if (!token) return bad(400, 'no token');
      const r = await checkSub(uid, token);
      return r.error ? bad(r.code, r.error) : ok(r);
    }
    if (req.action === 'refresh-sub') {
      const doc = await fsGet('players/' + uid);
      const f = doc && doc.fields && doc.fields.subscription && doc.fields.subscription.mapValue && doc.fields.subscription.mapValue.fields;
      const t = f && f.playToken && f.playToken.stringValue;
      if (!t) return ok({ ok: true, active: false, none: true });
      const r = await checkSub(uid, t);
      return r.error ? bad(r.code, r.error) : ok(r);
    }
    // 탈퇴할 때 — 구글 구독의 자동 갱신을 끈다(10/14 결정: 탈퇴하면 구독도 자동 해지). 낸 기간은 구글 정책대로 남는다.
    if (req.action === 'cancel-sub') {
      const doc = await fsGet('players/' + uid);
      const f = doc && doc.fields && doc.fields.subscription && doc.fields.subscription.mapValue && doc.fields.subscription.mapValue.fields;
      const t = f && f.playToken && f.playToken.stringValue;
      if (!t) return ok({ ok: true, none: true });
      const c = await ap('POST', '/purchases/subscriptions/' + SUB_PRODUCT + '/tokens/' + encodeURIComponent(t) + ':cancel');
      if (c.status !== 200 && c.status !== 204) return bad(502, 'play-cancel ' + c.status);
      return ok({ ok: true, canceled: true });
    }
    return bad(400, 'unknown action');
  } catch (e) {
    console.error('play', e && e.message);
    return bad(500, 'server error');
  }
};

// 시험용(로컬 node 에서만 쓴다)
exports._test = { tokKey, handleRtdn, COIN_PRODUCTS, playSa, verifyPush, RTDN_AUD };
