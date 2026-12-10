// L.POINT 제안서 스튜디오 · DART 전용 중계 (Vercel 함수, 서울 icn1)
// - opendart.fss.or.kr 의 company.json / list.json / fnlttSinglAcnt.json / corpCode.xml(기업명→고유번호 검색·자동완성) 만 허용
// - 인증키는 서버에 저장하지 않음. 요청 본문(key)으로 받아 그대로 전달
// - 인증키는 로그·오류 문구 어디에도 남기지 않음(마스킹)
const BASE = "https://opendart.fss.or.kr/api/";
const zlib = require("zlib");
const RELAY_VERSION = "2026-12-10-shared";
// 팀 공용 키(선택): Vercel Environment Variables에 DART_KEY·TEAM_PASS. 요청에 40자리 개인 키가 없고 teamPass가 맞을 때만 사용(개인 키 우선).
function safeEqual(a, b) { a = String(a || ""); b = String(b || ""); if (!a || !b || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
function applySharedKey(body) {
  if (!body || /^[0-9A-Za-z]{40}$/.test(String(body.key || "").trim())) return;
  if (!body.teamPass) return;
  if (!process.env.TEAM_PASS) throw new Error("이 중계에는 팀 공용 키가 설정되어 있지 않습니다(TEAM_PASS 없음). 개인 DART 인증키를 입력해 주세요.");
  if (!safeEqual(body.teamPass, process.env.TEAM_PASS)) throw new Error("팀 비밀번호가 맞지 않습니다.");
  if (!/^[0-9A-Za-z]{40}$/.test(String(process.env.DART_KEY || "").trim())) throw new Error("중계에 공용 DART 키(DART_KEY)가 없거나 40자리가 아닙니다.");
  body.key = String(process.env.DART_KEY).trim();
}
let CORP_CACHE = null; // { at, list: [[code,name,stock,norm]] } 서버 메모리 캐시(12시간)

function normName(v) {
  return String(v || "").replace(/주식회사|㈜|\(주\)|유한회사/g, "").replace(/[\s·ㆍ.,()（）\[\]_-]/g, "").toLowerCase();
}
function unzipFirst(buf) {
  // ZIP 중앙 디렉터리에서 첫 파일을 찾아 압축 해제(외부 패키지 없이)
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("고유번호 ZIP 형식이 아닙니다.");
  const cd = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error("고유번호 ZIP 목록을 읽지 못했습니다.");
  const method = buf.readUInt16LE(cd + 10), csize = buf.readUInt32LE(cd + 20), loc = buf.readUInt32LE(cd + 42);
  const start = loc + 30 + buf.readUInt16LE(loc + 26) + buf.readUInt16LE(loc + 28);
  const data = buf.subarray(start, start + csize);
  return method === 8 ? zlib.inflateRawSync(data) : data;
}
async function loadCorpList(key) {
  if (CORP_CACHE && Date.now() - CORP_CACHE.at < 12 * 3600 * 1000) return CORP_CACHE.list;
  const r = await fetch(BASE + "corpCode.xml?crtfc_key=" + encodeURIComponent(key), { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0" } });
  if (r.status >= 300 && r.status < 400) { const e = new Error("OpenDART가 이 서버 주소를 차단했습니다."); e.code = "DART_BLOCKED"; throw e; }
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.readUInt32LE(0) !== 0x04034b50) {
    const t = buf.toString("utf8", 0, 400);
    const m = t.match(/<message>([^<]*)<\/message>/) || t.match(/"message"\s*:\s*"([^"]*)"/);
    throw new Error("고유번호 목록을 받지 못했습니다" + (m ? ": " + m[1] : "."));
  }
  const xml = unzipFirst(buf).toString("utf8");
  const list = [];
  const re = /<list>([\s\S]*?)<\/list>/g; let m;
  const pick = (b, tag) => { const x = b.match(new RegExp("<" + tag + ">([^<]*)</" + tag + ">")); return x ? x[1].trim() : ""; };
  while ((m = re.exec(xml))) { const b = m[1]; const name = pick(b, "corp_name"); list.push([pick(b, "corp_code"), name, pick(b, "stock_code"), normName(name)]); }
  if (!list.length) throw new Error("고유번호 목록이 비어 있습니다.");
  CORP_CACHE = { at: Date.now(), list };
  return list;
}
async function corpSearch(b) {
  const key = String(b.key || "").trim();
  if (!/^[0-9A-Za-z]{40}$/.test(key)) throw new Error("Open DART 인증키 40자리를 확인해 주세요.");
  const names = (Array.isArray(b.names) ? b.names : [b.name]).map(normName).filter(Boolean).slice(0, 10);
  if (!names.length) throw new Error("찾을 기업명을 넣어 주세요.");
  const all = await loadCorpList(key);
  const hits = all.filter(x => names.includes(x[3])).slice(0, 20).map(x => ({ corp_code: x[0], corp_name: x[1], stock_code: x[2] }));
  return { list: hits, total: all.length };
}

// 자동완성·비슷한 이름: 부분 일치(정확 > 앞부분 > 포함) 우선, 없으면 글자쌍 유사도. 상장사(종목코드) 우선
function bigrams(t) { const o = []; for (let i = 0; i < t.length - 1; i++) o.push(t.slice(i, i + 2)); return o.length ? o : [t]; }
function similarity(a, b) { const A = bigrams(a), B = bigrams(b); let m = 0; const used = B.slice(); A.forEach(x => { const i = used.indexOf(x); if (i >= 0) { m++; used.splice(i, 1); } }); return 2 * m / (A.length + B.length); }
function rankCorp(all, q, limit) {
  const n = normName(q); if (!n) return { list: [], similar: false };
  const scored = [];
  for (const x of all) {
    const k = x[3]; let s = 0;
    if (k === n) s = 100; else if (k.startsWith(n)) s = 80 - Math.min(20, k.length - n.length); else if (n.length >= 2 && k.includes(n)) s = 55 - Math.min(20, k.length - n.length);
    if (s) scored.push([s + (x[2] ? 15 : 0), x]);
  }
  let similar = false;
  // 브랜드명(예: 매일우유)처럼 정확히 없으면 앞글자를 줄여 가며 찾기(매일우 → 매일 → 매일유업·매일홀딩스)
  for (let L = n.length - 1; !scored.length && L >= 2; L--) {
    const pre = n.slice(0, L);
    for (const x of all) if (x[3].startsWith(pre)) scored.push([60 + L - Math.min(20, x[3].length - L) + (x[2] ? 15 : 0), x]);
    if (scored.length) similar = true;
  }
  if (!scored.length && n.length >= 2) {
    similar = true;
    for (const x of all) { if (Math.abs(x[3].length - n.length) > 4) continue; const v = similarity(n, x[3]); if (v >= 0.5) scored.push([v * 100 + (x[2] ? 15 : 0), x]); }
  }
  scored.sort((a, b) => b[0] - a[0] || a[1][1].length - b[1][1].length);
  return { similar, list: scored.slice(0, limit || 10).map(([, x]) => ({ corp_code: x[0], corp_name: x[1], stock_code: x[2] })) };
}
async function corpSuggest(b) {
  const key = String(b.key || "").trim();
  if (!/^[0-9A-Za-z]{40}$/.test(key)) throw new Error("Open DART 인증키 40자리를 확인해 주세요.");
  const all = await loadCorpList(key);
  return rankCorp(all, String(b.q || "").slice(0, 40), 10);
}

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
}
function mask(s) {
  return String(s || "").replace(/crtfc_key=[^&\s"]+/gi, "crtfc_key=****").replace(/\b[0-9A-Za-z]{40}\b/g, "****");
}
function send(res, status, obj) {
  cors(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}
async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}
function buildUrl(b) {
  const key = String(b.key || "").trim();
  if (!/^[0-9A-Za-z]{40}$/.test(key)) throw new Error("Open DART 인증키 40자리를 확인해 주세요.");
  const corp = String(b.corp_code || "").trim();
  if (!/^\d{8}$/.test(corp)) throw new Error("DART 기업 고유번호(8자리)를 확인해 주세요.");
  const q = new URLSearchParams({ crtfc_key: key, corp_code: corp });
  if (b.op === "company") return BASE + "company.json?" + q;
  if (b.op === "list") {
    const bgn = String(b.bgn_de || ""), end = String(b.end_de || "");
    if (!/^\d{8}$/.test(bgn) || !/^\d{8}$/.test(end)) throw new Error("공시 조회 기간(YYYYMMDD)을 확인해 주세요.");
    q.set("bgn_de", bgn); q.set("end_de", end); q.set("page_no", "1"); q.set("page_count", String(Math.min(Math.max(Number(b.page_count) || 20, 1), 100))); q.set("sort", "date"); q.set("sort_mth", "desc");
    if (/^[A-J]$/.test(String(b.pblntf_ty || ""))) q.set("pblntf_ty", String(b.pblntf_ty));
    return BASE + "list.json?" + q;
  }
  if (b.op === "fin") {
    const year = String(b.bsns_year || "");
    if (!/^\d{4}$/.test(year)) throw new Error("사업연도(YYYY)를 확인해 주세요.");
    q.set("bsns_year", year); q.set("reprt_code", "11011");
    return BASE + "fnlttSinglAcnt.json?" + q;
  }
  throw new Error("허용되지 않은 DART 요청 유형입니다(company·list·fin·corp만 가능).");
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") { cors(res); res.statusCode = 204; return res.end(); }
  if (req.method === "GET") return send(res, 200, { ok: true, service: "lpoint-dart-relay", v: RELAY_VERSION, region: process.env.VERCEL_REGION || "unknown", shared: !!(process.env.DART_KEY && process.env.TEAM_PASS) });
  if (req.method !== "POST") return send(res, 405, { ok: false, error: "POST만 허용됩니다." });
  let url, body;
  try { body = await readBody(req); }
  catch (e) { return send(res, 400, { ok: false, error: "요청 본문이 올바른 JSON이 아닙니다." }); }
  try { applySharedKey(body); }
  catch (e) { return send(res, 400, { ok: false, error: mask(e.message) }); }
  if (body && body.op === "suggest") {
    try { return send(res, 200, { ok: true, region: process.env.VERCEL_REGION || "unknown", data: await corpSuggest(body) }); }
    catch (e) { return send(res, e.code === "DART_BLOCKED" ? 502 : 400, { ok: false, code: e.code, error: mask(e.message) }); }
  }
  if (body && body.op === "corp") {
    try { return send(res, 200, { ok: true, region: process.env.VERCEL_REGION || "unknown", data: await corpSearch(body) }); }
    catch (e) { return send(res, e.code === "DART_BLOCKED" ? 502 : 400, { ok: false, code: e.code, error: mask(e.message) }); }
  }
  try { url = buildUrl(body); }
  catch (e) { return send(res, 400, { ok: false, error: mask(e.message) }); }
  try {
    const r = await fetch(url, {
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36", "Accept": "application/json,*/*" }
    });
    const region = process.env.VERCEL_REGION || "unknown";
    if (r.status >= 300 && r.status < 400) {
      return send(res, 502, { ok: false, code: "DART_BLOCKED", region, error: "OpenDART가 이 서버 주소를 차단했습니다(오류 페이지로 이동). 「DART JSON 3개 열기」 방식으로 가져와 주세요." });
    }
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); }
    catch { return send(res, 502, { ok: false, code: /<html/i.test(text) ? "DART_BLOCKED" : "DART_NOT_JSON", region, error: "OpenDART 응답이 JSON이 아닙니다(HTTP " + r.status + "). 차단됐을 수 있습니다." }); }
    return send(res, 200, { ok: true, region, data });
  } catch (e) {
    return send(res, 502, { ok: false, error: "OpenDART 연결 실패: " + mask(e && e.message) });
  }
};
