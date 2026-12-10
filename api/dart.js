// L.POINT 제안서 스튜디오 · DART 전용 중계 (Vercel 함수, 서울 icn1)
// - opendart.fss.or.kr 의 company.json / list.json / fnlttSinglAcnt.json 세 가지만 허용
// - 인증키는 서버에 저장하지 않음. 요청 본문(key)으로 받아 그대로 전달
// - 인증키는 로그·오류 문구 어디에도 남기지 않음(마스킹)
const BASE = "https://opendart.fss.or.kr/api/";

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
    q.set("bgn_de", bgn); q.set("end_de", end); q.set("page_no", "1"); q.set("page_count", "20"); q.set("sort", "date"); q.set("sort_mth", "desc");
    return BASE + "list.json?" + q;
  }
  if (b.op === "fin") {
    const year = String(b.bsns_year || "");
    if (!/^\d{4}$/.test(year)) throw new Error("사업연도(YYYY)를 확인해 주세요.");
    q.set("bsns_year", year); q.set("reprt_code", "11011");
    return BASE + "fnlttSinglAcnt.json?" + q;
  }
  throw new Error("허용되지 않은 DART 요청 유형입니다(company·list·fin만 가능).");
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") { cors(res); res.statusCode = 204; return res.end(); }
  if (req.method === "GET") return send(res, 200, { ok: true, service: "lpoint-dart-relay", region: process.env.VERCEL_REGION || "unknown" });
  if (req.method !== "POST") return send(res, 405, { ok: false, error: "POST만 허용됩니다." });
  let url;
  try { url = buildUrl(await readBody(req)); }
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
