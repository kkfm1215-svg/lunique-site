// LUNIQUE 푸시 알림 발송기 — 71일차
// 하루 한 번 각 유저의 저녁 시간에, 오래 대화가 끊긴 인연이 있으면 알림을 보낸다.
// npm 의존성 0 — GitHub 웹 업로드만으로 배포된다. (웹푸시 암호화를 직접 구현했다)
//
// 필요한 Netlify 환경변수:
//   VAPID_PUBLIC    공개 열쇠 (index.html의 VAPID_PUBLIC_KEY와 같은 값)
//   VAPID_PRIVATE   비밀 열쇠 (PEM을 base64로 감싼 값) — 절대 공개 금지
//   VAPID_SUBJECT   mailto:주소
//   FIREBASE_SA_B64 Firebase 서비스 계정 JSON을 base64로 인코딩한 값 (결제 서버와 같은 값)
//
// 실행 주기는 netlify.toml에 적혀 있다(매시 정각). 매시 돌면서, 유저의 현지 시각이
// 저녁 8시인 사람에게만 보낸다 — 나라가 달라도 각자 저녁에 받게 된다.

const crypto = require('crypto');

const IDLE_MS = 72 * 60 * 60 * 1000;      // (12/21) 쓰지 않음 — 멈춘 시간은 ABS_START_DAYS(사흘)로 통일
const COOLDOWN_MS = 72 * 60 * 60 * 1000;  // 한 번 보내면 사흘은 다시 안 보낸다
const SEND_HOUR = 20;                     // 유저 현지 시각 저녁 8시
const MAX_PER_RUN = 400;                  // 한 번에 보낼 최대 인원 (안전장치)

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s), 'base64url');

// ───────── Firebase (서비스 계정으로 Firestore REST 호출) ─────────
function sa() {
  return JSON.parse(Buffer.from(process.env.FIREBASE_SA_B64 || '', 'base64').toString('utf8'));
}

async function googleToken(scope) {
  const key = sa();
  const now = Math.floor(Date.now() / 1000);
  const claim = { iss: key.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 };
  const unsigned = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64u(JSON.stringify(claim));
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(key.private_key, 'base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') +
          '&assertion=' + unsigned + '.' + sig
  });
  const j = await res.json();
  return j.access_token;
}

const DOCS = () => 'https://firestore.googleapis.com/v1/projects/' + sa().project_id + '/databases/(default)/documents';

async function fsGet(path, tok) {
  const r = await fetch(DOCS() + path, { headers: { Authorization: 'Bearer ' + tok } });
  return r.ok ? r.json() : null;
}

// 알림을 켠 사람만 골라온다 (pushOn == true)
async function pushUsers(tok) {
  const r = await fetch(DOCS() + ':runQuery', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'players' }],
      where: { fieldFilter: { field: { fieldPath: 'pushOn' }, op: 'EQUAL', value: { booleanValue: true } } },
      limit: MAX_PER_RUN
    } })
  });
  if (!r.ok) return [];
  const rows = await r.json();
  return (rows || []).filter(x => x.document).map(x => x.document);
}

const str = (f, k) => (f && f[k] && f[k].stringValue) || '';
const int = (f, k) => { const v = f && f[k]; return v ? Number(v.integerValue || v.doubleValue || 0) : 0; };

// ───────── VAPID 서명 ─────────
function vapidHeader(endpoint) {
  const aud = new URL(endpoint).origin;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' +
                   b64u(JSON.stringify({ aud, exp: now + 12 * 3600, sub: process.env.VAPID_SUBJECT || 'mailto:noreply@lunique' }));
  const pem = Buffer.from(process.env.VAPID_PRIVATE || '', 'base64').toString('utf8');
  // 웹푸시는 DER이 아니라 r‖s 형태(64바이트)의 서명을 요구한다
  const sig = crypto.createSign('SHA256').update(unsigned).sign({ key: pem, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + unsigned + '.' + b64u(sig) + ', k=' + process.env.VAPID_PUBLIC;
}

// ───────── 본문 암호화 (RFC 8291, aes128gcm) ─────────
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

function encryptPayload(text, p256dhB64, authB64) {
  const uaPub = fromB64u(p256dhB64);            // 브라우저의 공개 열쇠 (65바이트)
  const authSecret = fromB64u(authB64);          // 브라우저가 준 비밀값 (16바이트)

  // 이번 발송에만 쓰는 일회용 열쇠 한 쌍
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPub = ecdh.getPublicKey();             // 65바이트
  const shared = ecdh.computeSecret(uaPub);

  const salt = crypto.randomBytes(16);

  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));

  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).subarray(0, 12);

  // 마지막 조각임을 뜻하는 0x02를 본문 끝에 붙인다
  const padded = Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([2])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);   // 조각 크기
  header.writeUInt8(65, 20);        // 뒤따르는 공개 열쇠의 길이
  return Buffer.concat([header, asPub, body]);
}

async function sendPush(sub, payload) {
  const body = encryptPayload(payload, sub.p256dh, sub.auth);
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: vapidHeader(sub.endpoint),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400'
    },
    body
  });
  return r.status;
}

// ───────── 알림 문구 ─────────
const MSG = {
  ko: { title: (n) => n + '님에게서 연락이 와 있어요', body: '읽지 않은 이야기가 기다리고 있어요.' },
  en: { title: (n) => n + ' reached out to you', body: 'An unread moment is waiting.' },
  ja: { title: (n) => n + 'さんから連絡が来ています', body: '読んでいない物語が待っています。' },
  zh: { title: (n) => n + ' 傳了訊息給你', body: '有一段未讀的故事在等你。' },
  de: { title: (n) => n + ' hat dir geschrieben', body: 'Ein ungelesener Moment wartet auf dich.' },
  fr: { title: (n) => n + ' t’a écrit', body: 'Un moment non lu t’attend.' },
  es: { title: (n) => n + ' te ha escrito', body: 'Te espera un momento sin leer.' },
  // 119일차: 기본은 잠금화면에 인물 이름·내용을 보이지 않는다(연애 앱 알림이 남에게 보이는 문제)
  hidden: { ko: '새 이야기가 도착했습니다.', en: 'A new story has arrived.', ja: '新しい物語が届きました。', zh: '新的故事已送達。', de: 'Eine neue Geschichte ist da.', fr: 'Une nouvelle histoire est arrivée.', es: 'Ha llegado una nueva historia.' }
};

// ───────── 12/3: 비운 사이 일곱 단계(이해→서운함→불안→화→체념→빈자리→정리) ─────────
// index.html 의 ABSENCE_LADDER 와 **같은 표**다 — 고치면 둘 다 고친다. 편마다 인물·대사는 data/absence.json.
const DAY_MS = 24 * 60 * 60 * 1000;
const ABS_START_DAYS = 3;       // 사흘째부터 알림
const ABS_QUIET_MAX = 3;        // 연달아 3번 반응이 없으면 멈춘다
const ABS_LADDER = {
  1: [[1, 1], [2, 2], [5, 3], [6, 5], [7, 7]],
  2: [[1, 1], [2, 3], [5, 6], [6, 10], [7, 14]],
  3: [[1, 2], [2, 4], [5, 9], [6, 15], [7, 21]],
  4: [[1, 1], [2, 3], [3, 6], [4, 10], [5, 15], [6, 21], [7, 28]],
  5: [[1, 1], [2, 2], [3, 4], [4, 6], [5, 8], [6, 11], [7, 14]],
  6: [[1, 1], [2, 3], [3, 6], [4, 10], [5, 15], [6, 21], [7, 28]],
  7: [[1, 1], [2, 3], [3, 7], [4, 12], [5, 19], [6, 27], [7, 35]],
  8: [[1, 1], [2, 4], [3, 8], [4, 14], [5, 22], [6, 31], [7, 42]]
};   // 12/30: 앱은 12/21 에 관계 8단계 표로 바뀌었는데 여기만 옛 5단계 표였다
let __abs = null, __absAt = 0;
async function absData() {
  if (__abs && Date.now() - __absAt < 60 * 60 * 1000) return __abs;
  try {
    const base = process.env.URL || 'https://stately-pegasus-2b6e10.netlify.app';
    const r = await fetch(base + '/data/absence.json?v=' + Math.floor(Date.now() / 3600000));
    if (r.ok) { __abs = await r.json(); __absAt = Date.now(); }
  } catch (e) { }
  return __abs || {};
}
// 12/30 D-76: 앱이 잘못 멈춘 날(players/{uid}.excused)은 비운 날에서 뺀다 — index.html 의 lqGapMs 와 같다
function excOf(f) { return ((f && f.excused && f.excused.arrayValue && f.excused.arrayValue.values) || []).map(v => { const m = (v.mapValue && v.mapValue.fields) || {}; return { from: int(m, 'from'), to: int(m, 'to') }; }); }
function gapMs(from, to, exc) { return Math.max(0, to - from - (exc || []).reduce((n, x) => n + Math.max(0, Math.min(to, x.to) - Math.max(from, x.from)), 0)); }
// 이 이야기가 비운 사이의 어디쯤인지(대상이 아니면 null). df: 이야기 문서의 fields
function absNow(id, df, now, A, exc) {
  const a = A[id];
  if (!a || !a.who) return null;
  const last = int(df, 'lastTurnAt');
  if (!last) return null;
  const cs = df.chars && df.chars.mapValue && df.chars.mapValue.fields && df.chars.mapValue.fields[a.who];
  const cf = cs && cs.mapValue && cs.mapValue.fields;
  if (!cf || (cf.ended && cf.ended.booleanValue)) return null;
  const q5 = (cf.q5 && cf.q5.mapValue && cf.q5.mapValue.fields) || {};
  let rel = int(q5, 'rel') || { 1: 1, 2: 2, 3: 5, 4: 6, 5: 8 }[int(cf, 'stage') || 1] || 1;   // 앱과 같은 8단계
  if (!(df.history && df.history.arrayValue && df.history.arrayValue.values || []).some(h => str((h.mapValue || {}).fields, 'role') === 'user')) return null;   // 한마디도 안 한 편은 대상이 아니다(앱과 같다)
  if (int(df, 'absFor') === last && int(df, 'absRel')) rel = int(df, 'absRel');   // 부재가 시작될 때의 사이로 잰다
  const from = (int(df, 'awayFor') === last && int(df, 'awayUntil') > last) ? int(df, 'awayUntil') : last;   // 미리 말하고 비우면 돌아오기로 한 날부터 센다(12/30 D-75, 앱과 같다)
  const days = now < from ? 0 : Math.floor(gapMs(from, now, exc) / DAY_MS);
  const steps = (ABS_LADDER[Math.max(1, Math.min(8, rel))] || []).filter(x => x[1] <= days);
  const step = steps.length ? steps[steps.length - 1][0] : 0;
  const sent = int(df, 'absPushFor') === last ? int(df, 'absPushStep') : 0;
  return { id, rel, days, last, step, sent, a };
}

// ───────── 본체 ─────────
// 71일차: 확인 전용 창구(push-run.js)에서도 쓸 수 있게 본체를 함수로 뺀다.
//   opts.dryRun 이 true면 **실제로 보내지 않고** 대상만 세어서 돌려준다.
async function run(opts) {
  const 미리보기 = !!(opts && opts.dryRun);
  const 결과 = { 대상: 0, 보냄: 0, 건너뜀: 0, 정리: 0, 실패: 0 };
  if (미리보기) { 결과.모드 = '미리보기(실제로 보내지 않음)'; 결과.보낼사람 = 0; }
  try {
    const 없는것 = ['VAPID_PUBLIC', 'VAPID_PRIVATE', 'VAPID_SUBJECT', 'FIREBASE_SA_B64']
      .filter(k => !process.env[k]);
    if (없는것.length) {
      return { statusCode: 200, body: JSON.stringify({ 설정안됨: 없는것 }) };
    }
    const tok = await googleToken('https://www.googleapis.com/auth/datastore');
    const users = await pushUsers(tok);
    결과.대상 = users.length;
    const now = Date.now();

    for (const doc of users) {
      try {
        const f = doc.fields || {};
        const uid = doc.name.split('/').pop();

        // 이 유저의 현지 시각이 저녁 8시인가 (tzOffset은 분 단위, 브라우저가 준 값)
        const off = int(f, 'pushTz');            // 예: 한국이면 -540
        const localHour = new Date(now - off * 60000).getUTCHours();
        // 미리보기는 "지금이 저녁 8시인가"를 따지지 않는다 — 아니면 늘 0명으로만 나와 확인이 안 된다
        // 119일차: 이용자가 고른 시각(없으면 저녁 8시)
        const 고른시각 = (f.pushHour !== undefined) ? int(f, 'pushHour') : SEND_HOUR;
        if (!미리보기 && localHour !== 고른시각) { 결과.건너뜀++; continue; }

        // 119일차: 이용자가 고른 횟수 — 자주(하루 한 번까지)·보통(사흘에 한 번까지, 기본)·가끔(일주일에 한 번까지)
        const 횟수 = str(f, 'pushFreq') || 'normal';
        const 쉬는시간 = 횟수 === 'daily' ? 22 * 60 * 60 * 1000 : 횟수 === 'weekly' ? 7 * 24 * 60 * 60 * 1000 : COOLDOWN_MS;
        // 12/21 검수 11번: 비운 사이 대상이 아닌 편도 같은 규칙 — 사흘째부터(RL-048). 옛 48시간·자주 24시간 기준은 뺌
        const 멈춘시간 = ABS_START_DAYS * 24 * 60 * 60 * 1000;
        if (now - int(f, 'pushLastAt') < 쉬는시간) { 결과.건너뜀++; continue; }

        const endpoint = str(f, 'pushEndpoint');
        const p256dh = str(f, 'pushKey');
        const auth = str(f, 'pushAuth');
        if (!endpoint || !p256dh || !auth) { 결과.건너뜀++; continue; }

        // 가장 오래 멈춰 있는 진행 중 인연을 찾는다
        const list = await fsGet('/players/' + uid + '/storyStates', tok);
        const A = await absData(), exc = excOf(f);
        let 후보 = null, 비운 = null, 비운편있음 = false, 최근 = 0;
        (list && list.documents || []).forEach(d => {
          const df = d.fields || {};
          if (df.archived && df.archived.booleanValue) return;
          if (str(df, 'collectionStatus') && str(df, 'collectionStatus') !== 'active') return;
          const last = int(df, 'lastTurnAt');
          if (last > 최근) 최근 = last;
          const sid = d.name.split('/').pop();
          const ab = absNow(sid, df, now, A, exc);
          if (ab) {   // 12/3: 비운 사이 편 — 사흘째부터, 새로 넘어간 단계만, '정리'는 안 보냄. 가장 깊은 사이(같으면 최근 대화) 한 편
            비운편있음 = true;
            if (ab.days >= ABS_START_DAYS && ab.step >= 1 && ab.step <= 6 && ab.step > ab.sent
                && (!비운 || ab.rel > 비운.rel || (ab.rel === 비운.rel && ab.last > 비운.last))) 비운 = ab;
            return;
          }
          if (!last || gapMs(last, now, exc) < 멈춘시간) return;
          if (!후보 || last < 후보.last) 후보 = { last, id: d.name.split('/').pop() };
        });
        // 12/3: 비운 사이 편이 하나라도 있으면 48시간 안내는 보내지 않는다(새로 온 이용자에게만 남김)
        if (비운편있음) 후보 = null;
        if (!비운 && !후보) { 결과.건너뜀++; continue; }
        // 12/3: 마지막 대화 뒤로 연달아 3번 보냈는데 반응이 없으면 멈춘다
        const 조용 = int(f, 'pushQuietFrom') === 최근 ? int(f, 'pushQuiet') : 0;
        if (조용 >= ABS_QUIET_MAX) { 결과.건너뜀++; continue; }

        const lang = str(f, 'pushLang') || 'ko';
        const m = MSG[lang] || MSG.en;   // 12/30: 문구가 없는 언어에 한국어가 가지 않게 영어로
        const 이름 = str(f, 'pushName') || '';   // 브라우저가 저장해 둔 "가장 최근 인물 이름"
        const 보임 = str(f, 'pushPreview') === 'name';
        const 숨김 = MSG.hidden[lang] || MSG.hidden.en;
        let payload;
        if (비운) {   // 12/3: 비운 사이 — 지금 단계 한 줄만(지난 단계는 앱에 들어오면 한꺼번에)
          const L = (비운.a.lines && 비운.a.lines[lang]) || [];   // 12/30: 이 언어의 말이 없으면 기본 문구(m.body)
          const 말 = (비운.step <= 2 && L[비운.step]) || m.body;   // D-80(12/30): 폰에는 이해와 서운함까지만. 그 뒤의 마음은 이야기를 열었을 때 보인다
          const 누구 = (비운.a.name && (비운.a.name[lang] || 비운.a.name.en)) || 'LUNIQUE';
          payload = JSON.stringify({ title: 보임 ? 누구 : 'LUNIQUE', body: 보임 ? 말 : 숨김, storyId: 비운.id });
        } else {
          payload = JSON.stringify({
            // 119일차: 이름 보이기를 고른 사람만 인물 이름을 띄운다
            title: (보임 && 이름) ? m.title(이름) : 'LUNIQUE',
            body: 보임 ? m.body : 숨김,
            storyId: 후보.id
          });
        }

        if (미리보기) {
          // 실제 발송·기록 없이, 지금 조건이면 이 사람에게 갔을 것이라는 사실만 센다
          결과.보낼사람++;
          if (비운) 결과.비운사이 = (결과.비운사이 || 0) + 1;
          if (!결과.예시) 결과.예시 = JSON.parse(payload).title;
          continue;
        }
        const status = await sendPush({ endpoint, p256dh, auth }, payload);
        if (status === 404 || status === 410) {
          // 브라우저가 구독을 버린 경우 — 우리 쪽 기록도 정리한다
          await fetch(DOCS() + '/players/' + uid + '?updateMask.fieldPaths=pushOn',
            { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
              body: JSON.stringify({ fields: { pushOn: { booleanValue: false } } }) });
          결과.정리++;
        } else if (status >= 200 && status < 300) {
          await fetch(DOCS() + '/players/' + uid + '?updateMask.fieldPaths=pushLastAt&updateMask.fieldPaths=pushQuiet&updateMask.fieldPaths=pushQuietFrom',
            { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
              body: JSON.stringify({ fields: { pushLastAt: { integerValue: String(now) },
                pushQuiet: { integerValue: String(조용 + 1) }, pushQuietFrom: { integerValue: String(최근) } } }) });
          if (비운) {   // 12/3: 이 편은 이 단계까지 보냈다
            await fetch(DOCS() + '/players/' + uid + '/storyStates/' + 비운.id + '?updateMask.fieldPaths=absPushStep&updateMask.fieldPaths=absPushFor',
              { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
                body: JSON.stringify({ fields: { absPushStep: { integerValue: String(비운.step) }, absPushFor: { integerValue: String(비운.last) } } }) });
            결과.비운사이 = (결과.비운사이 || 0) + 1;
          }
          결과.보냄++;
        } else {
          결과.실패++;
        }
      } catch (e) { 결과.실패++; }
    }
  } catch (e) {
    return { statusCode: 200, body: JSON.stringify({ error: String(e && e.message || e).slice(0, 200) }) };
  }
  return { statusCode: 200, body: JSON.stringify(결과) };
}

// ===== 110일차: 탈퇴 기록 1년 보관 후 파기 (처리방침 4항, 형균님 결정 10/14) =====
// 탈퇴할 때 남기는 deletedPlayers/{uid} = { at: 탈퇴 시각(ms) } 는 가입 보너스 중복 방지용이다.
// 하루 한 번(UTC 18시 = 한국 새벽 3시) 1년이 지난 것을 지운다. 한 번에 최대 300건.
async function purgeDeleted() {
  const tok = await googleToken('https://www.googleapis.com/auth/datastore');
  const cutoff = Date.now() - 365 * 86400000;
  const r = await fetch(DOCS() + ':runQuery', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'deletedPlayers' }],
      where: { fieldFilter: { field: { fieldPath: 'at' }, op: 'LESS_THAN', value: { integerValue: String(cutoff) } } }, limit: 300 } })
  });
  const rows = await r.json();
  let n = 0;
  for (const row of (Array.isArray(rows) ? rows : [])) {
    if (!row.document) continue;
    const d = await fetch('https://firestore.googleapis.com/v1/' + row.document.name, { method: 'DELETE', headers: { Authorization: 'Bearer ' + tok } });
    if (d.ok) n++;
  }
  return n;
}

// 정해진 시각에 도는 입구 (netlify.toml에 매시 정각으로 적혀 있다)
exports.handler = async () => {
  const r = await run({});
  if (new Date().getUTCHours() === 18) {
    try { console.log('purge-deleted', await purgeDeleted()); } catch (e) { console.error('purge-error', e && e.message); }
  }
  return r;
};
// 확인 전용 창구(push-run.js)가 가져다 쓰는 입구
exports.run = run;
