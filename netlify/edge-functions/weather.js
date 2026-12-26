// 12/13 날씨 2단계 — 이야기 도시의 실제 날씨(MET Norway 공개 예보, CC BY 4.0).
// 이용자 위치는 받지 않는다. 앱이 보내는 것은 이야기 도시 키(c=seoul)뿐이고, 이 함수가 MET 에 묻는다(이용자 IP 는 MET 에 가지 않는다).
// 도시마다 한 시간 동안 CDN 에 묶어 둔다 → MET 호출 수는 이용자 수가 아니라 도시 수(129곳)에 묶인다.
const CITY = {"seoul":[37.566,126.978],"busan":[35.18,129.076],"incheon":[37.456,126.705],"daegu":[35.871,128.602],"daejeon":[36.351,127.385],"gwangju":[35.16,126.852],"ulsan":[35.539,129.311],"suwon":[37.264,127.029],"yongin":[37.241,127.178],"goyang":[37.658,126.832],"seongnam":[37.42,127.127],"sejong":[36.48,127.289],"cheongju":[36.642,127.489],"chungju":[36.991,127.926],"cheonan":[36.815,127.114],"jeonju":[35.824,127.148],"gunsan":[35.968,126.737],"namwon":[35.416,127.39],"mokpo":[34.812,126.392],"yeosu":[34.76,127.662],"suncheon":[34.951,127.487],"pohang":[36.019,129.343],"gyeongju":[35.856,129.225],"andong":[36.568,128.73],"changwon":[35.228,128.681],"gimhae":[35.229,128.889],"tongyeong":[34.854,128.433],"geoje":[34.881,128.621],"namhae":[34.837,127.892],"jeju":[33.499,126.531],"seogwipo":[33.254,126.56],"gangneung":[37.752,128.876],"sokcho":[38.207,128.592],"chuncheon":[37.881,127.73],"wonju":[37.342,127.92],"pyeongchang":[37.37,128.39],"inje":[38.07,128.17],"danyang":[36.985,128.366],"yangpyeong":[37.492,127.488],"paju":[37.76,126.78],"pyeongtaek":[36.992,127.113],"tokyo":[35.69,139.692],"osaka":[34.694,135.502],"kyoto":[35.012,135.768],"yokohama":[35.444,139.638],"nagoya":[35.181,136.906],"sapporo":[43.062,141.354],"hakodate":[41.769,140.729],"fukuoka":[33.59,130.402],"kobe":[34.69,135.196],"naha":[26.212,127.679],"sendai":[38.268,140.87],"hiroshima":[34.385,132.455],"taipei":[25.033,121.565],"taichung":[24.148,120.674],"tainan":[22.999,120.227],"kaohsiung":[22.627,120.301],"hualien":[23.977,121.604],"hsinchu":[24.804,120.965],"hongkong":[22.319,114.169],"macau":[22.199,113.544],"beijing":[39.904,116.407],"shanghai":[31.23,121.474],"xian":[34.341,108.94],"guangzhou":[23.129,113.264],"shenzhen":[22.543,114.058],"chengdu":[30.573,104.066],"singapore":[1.352,103.82],"manila":[14.6,120.984],"cebu":[10.316,123.886],"bangkok":[13.756,100.502],"hanoi":[21.028,105.834],"hochiminh":[10.823,106.63],"danang":[16.054,108.202],"hoian":[15.88,108.338],"vladivostok":[43.115,131.886],"porto":[41.15,-8.611],"taebaek":[37.164,128.986],"penang":[5.414,100.329],"bali":[-8.65,115.217],"kualalumpur":[3.139,101.687],"newyork":[40.713,-74.006],"losangeles":[34.052,-118.244],"sanfrancisco":[37.775,-122.419],"seattle":[47.606,-122.332],"chicago":[41.878,-87.63],"boston":[42.36,-71.059],"washington":[38.907,-77.037],"miami":[25.762,-80.192],"lasvegas":[36.17,-115.14],"sandiego":[32.716,-117.161],"austin":[30.267,-97.743],"honolulu":[21.307,-157.858],"maui":[20.79,-156.33],"vancouver":[49.283,-123.121],"toronto":[43.653,-79.383],"montreal":[45.502,-73.567],"halifax":[44.649,-63.575],"london":[51.507,-0.128],"liverpool":[53.408,-2.991],"manchester":[53.481,-2.243],"edinburgh":[55.953,-3.188],"leeds":[53.801,-1.549],"paris":[48.857,2.352],"lyon":[45.764,4.836],"marseille":[43.296,5.37],"nice":[43.71,7.262],"bordeaux":[44.838,-0.579],"berlin":[52.52,13.405],"munich":[48.135,11.582],"hamburg":[53.551,9.994],"frankfurt":[50.111,8.682],"cologne":[50.938,6.96],"kaiserslautern":[49.444,7.769],"vienna":[48.208,16.374],"prague":[50.076,14.438],"amsterdam":[52.368,4.904],"zurich":[47.377,8.542],"brussels":[50.85,4.352],"lisbon":[38.722,-9.139],"madrid":[40.417,-3.704],"barcelona":[41.385,2.173],"seville":[37.389,-5.984],"rome":[41.903,12.496],"milan":[45.464,9.19],"palermo":[38.116,13.361],"venice":[45.441,12.316],"florence":[43.77,11.256],"naples":[40.852,14.268],"moscow":[55.756,37.617],"sydney":[-33.869,151.209],"melbourne":[-37.814,144.963],"brisbane":[-27.47,153.026],"auckland":[-36.848,174.763]};
const UA = 'LUNIQUE/1.0 https://stately-pegasus-2b6e10.netlify.app';
function cat(code) {
  const c = String(code || '').replace(/_(day|night|polartwilight)$/, '');
  if (!c) return '';
  if (c.indexOf('thunder') >= 0) return 'thunder';
  if (c.indexOf('sleet') >= 0) return 'sleet';
  if (c.indexOf('snow') >= 0) return 'snow';
  if (c.indexOf('heavyrain') === 0) return 'heavyrain';
  if (c.indexOf('lightrain') === 0) return 'drizzle';
  if (c.indexOf('rain') >= 0) return 'rain';
  if (c === 'fog') return 'fog';
  if (c === 'cloudy') return 'cloudy';
  if (c === 'partlycloudy') return 'partly';
  if (c === 'fair' || c === 'clearsky') return 'clear';
  return '';
}
function sym(e) { const d = e && e.data; return (d && ((d.next_1_hours && d.next_1_hours.summary.symbol_code) || (d.next_6_hours && d.next_6_hours.summary.symbol_code))) || ''; }
function json(o, status, cache) {
  const h = { 'content-type': 'application/json; charset=utf-8' };
  if (cache) { h['cache-control'] = 'public, max-age=1800'; h['netlify-cdn-cache-control'] = 'public, s-maxage=3600, stale-while-revalidate=900'; }
  else h['cache-control'] = 'no-store';
  return new Response(JSON.stringify(o), { status: status || 200, headers: h });
}
export default async (req) => {
  const k = new URL(req.url).searchParams.get('c') || '';
  const p = Object.prototype.hasOwnProperty.call(CITY, k) ? CITY[k] : null;
  if (!p) return json({ error: 'city' }, 404, false);
  try {
    const r = await fetch('https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=' + p[0] + '&lon=' + p[1], { headers: { 'User-Agent': UA } });
    if (!r.ok) return json({ error: 'upstream', status: r.status }, 502, false);
    const j = await r.json(), ts = (j && j.properties && j.properties.timeseries) || [], now = Date.now();
    const fut = ts.filter(function (e) { return Date.parse(e.time) >= now - 3600000; });
    if (!fut.length) return json({ error: 'empty' }, 502, false);
    const t0 = fut[0].data.instant.details.air_temperature;
    const day = fut.filter(function (e) { return Date.parse(e.time) <= now + 18 * 3600000; }).map(function (e) { return e.data.instant.details.air_temperature; }).filter(function (v) { return typeof v === 'number'; });
    const at6 = fut.find(function (e) { return Date.parse(e.time) >= now + 6 * 3600000; });
    return json({ c: k, now: cat(sym(fut[0])), t: t0, tmin: Math.min.apply(null, day), tmax: Math.max.apply(null, day), later: cat(sym(at6)), at: fut[0].time, src: 'MET Norway' }, 200, true);
  } catch (e) { return json({ error: 'fail' }, 502, false); }
};
export const config = { path: '/api/weather', cache: 'manual' };
