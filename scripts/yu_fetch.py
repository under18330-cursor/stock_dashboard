#!/usr/bin/env python3
"""每週登入 jackalopelin.com，讀「會員專屬 – 總經資產配置看法」週誌的新條目，整理成重點後寫入 data/yu/。

  - data/yu/weekly.json      每週一筆：重點摘要、本週動作、股／債／現金比例
  - data/yu/events.json      每週追加一筆（買、賣、債券、質押、暫停；沒有新動作記為續抱觀望）
  - data/yu/allocation.json  有寫出資產比例時追加一筆

週誌是付費內容，而這個儲存庫是公開的，所以只存 Claude 改寫的重點摘要，不存原文，
執行紀錄也不印出內文。帳號密碼由環境變數 YU_USER／YU_PASS 提供（GitHub Secrets）。
沒有帳密、登入失敗、沒有新條目或 AI 整理失敗時，都不會動到既有檔案。
"""
import datetime as dt
import html
import http.cookiejar
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fetch import load, save, log  # noqa: E402

BASE = "https://jackalopelin.com"
ACCOUNT = BASE + "/my-account/"
CATEGORY = BASE + "/category/%E7%B8%BD%E7%B6%93%E8%B3%87%E7%94%A2%E9%85%8D%E7%BD%AE%E7%9C%8B%E6%B3%95/"
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
MODEL = os.environ.get("COMMENTARY_MODEL", "claude-opus-5-5")
MAX_NEW = 4          # 一次最多補幾週
STANCES = ["buy", "sell", "bond", "pledge", "pause", "hold"]
# 條目開頭：獨佔一行的日期（前面是段落、換行或粗體標籤，後面緊接另一個標籤）
DATE_P = re.compile(r"(?:<p[^>]*>|<br\s*/?>|<strong[^>]*>|<span[^>]*>)\s*(20\d\d)/(\d{1,2})/(\d{1,2})\s*(?=<)")

SYSTEM = """你會收到游庭澔（財經皓角）會員週誌「總經資產配置看法」中某一週的條目文字，以及頁首他自述的目前資產比例。請整理成結構化的重點摘要，供一位訂閱會員放在自己的儀表板上回顧。

規範：
- 用你自己的話改寫成重點，不要整段照抄原文；保留關鍵數字（漲跌幅、指標數值、價位、比例）。
- 只根據提供的文字，不要補充文字裡沒有的資訊或自己的看法。
- 繁體中文。

欄位：
- headline：一句話總結他這週的看法與動作，40 字內。
- view：3 到 6 則重點（總經判斷、市場位階、他觀察的指標與結論）。
- stance：這週的實際動作。buy 買進或加碼股票；sell 調節或減碼；bond 債券部位調整；pledge 動用質押或槓桿；pause 明確表示暫停建倉或停止買進；hold 沒有動作、續抱觀望。你會看到上一筆已記錄的動作：如果這週只是延續同一個立場（例如上週已暫停、這週仍暫停）而沒有新的買賣，就填 hold，不要重複記成新的動作。
- action：動作的簡短描述，12 字內（例如「中期回調佈建」「暫停建倉、重新累積現金」）；hold 時寫「續抱觀望」。
- targets：涉及的標的（例如「QQQ、SOXX」「006208」「短債 → 股票」）；沒有就寫「—」。
- tw：這週的動作是否涉及台股部位。
- reason：他這樣做的理由，一到三句。
- stock、bond、cash：他這週自述的股票、債券、現金百分比（數字）。條目沒寫就用頁首的比例；都沒有就填 -1。"""

SCHEMA = {
    "type": "object", "additionalProperties": False,
    "properties": {
        "headline": {"type": "string"},
        "view": {"type": "array", "items": {"type": "string"}},
        "stance": {"type": "string", "enum": STANCES},
        "action": {"type": "string"}, "targets": {"type": "string"},
        "tw": {"type": "boolean"}, "reason": {"type": "string"},
        "stock": {"type": "number"}, "bond": {"type": "number"}, "cash": {"type": "number"},
    },
    "required": ["headline", "view", "stance", "action", "targets", "tw", "reason", "stock", "bond", "cash"],
}


# ---------- 網站 ----------
class LoginError(Exception):
    pass


def opener():
    jar = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    op.addheaders = [("User-Agent", UA), ("Accept-Language", "zh-TW,zh;q=0.9,en;q=0.8"),
                     ("Accept", "text/html,application/xhtml+xml,*/*;q=0.8")]
    return op, jar


def get(op, url, data=None, referer=None):
    req = urllib.request.Request(url, data=urllib.parse.urlencode(data).encode() if data else None)
    if referer:
        req.add_header("Referer", referer)
    try:
        with op.open(req, timeout=40) as r:
            return r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        hint = "（可能被 Cloudflare 擋下）" if e.code in (403, 429, 503) else ""
        raise LoginError(f"{url.split('?')[0][:60]} 回應 HTTP {e.code}{hint}") from None
    except urllib.error.URLError as e:
        raise LoginError(f"連線失敗: {e.reason}") from None


def login(user, password):
    op, jar = opener()
    page = get(op, ACCOUNT)
    m = re.search(r'name="woocommerce-login-nonce"\s+value="([^"]+)"', page)
    if not m:
        raise LoginError("找不到登入表單（網站改版，或被防機器人頁面擋下）")
    get(op, ACCOUNT, {"username": user, "password": password, "rememberme": "forever",
                      "woocommerce-login-nonce": m.group(1), "_wp_http_referer": "/my-account/", "login": "登入"},
        referer=ACCOUNT)
    if not any(c.name.startswith("wordpress_logged_in") for c in jar):
        raise LoginError("登入沒有成功（帳號或密碼不對，或網站要求額外驗證）")
    return op


def find_post(op):
    """分類頁裡標題含「會員專屬」的那篇就是週誌。"""
    page = get(op, CATEGORY)
    for url, title in re.findall(r'<a href="(https://jackalopelin\.com/[^"]+)"[^>]*>(.*?)</a>', page, flags=re.S):
        if "會員專屬" in title and "總經資產配置看法" in title:
            return url
    raise LoginError("分類頁找不到會員專屬週誌的連結")


def to_text(fragment):
    t = re.sub(r"<(script|style)[^>]*>.*?</\1>", "", fragment, flags=re.S)
    t = re.sub(r"<br\s*/?>|</p>|</h\d>|</li>", "\n", t)
    t = html.unescape(re.sub(r"<[^>]+>", "", t))
    return re.sub(r"\n\s*\n+", "\n", re.sub(r"[ \t\xa0]+", " ", t)).strip()


def split_entries(page):
    """回傳 (頁首文字, [(日期, 條目文字)])，條目由新到舊。"""
    marks = list(DATE_P.finditer(page))
    if not marks:
        return "", []
    kept = []  # 週誌由新到舊排列；日期比上一筆還新的是內文裡碰巧出現的日期，不是條目開頭
    for m in marks:
        try:
            d = dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3))).isoformat()
        except ValueError:
            continue
        if not kept or d < kept[-1][0]:
            kept.append((d, m))
    out = []
    for i, (d, m) in enumerate(kept):
        end = kept[i + 1][1].start() if i + 1 < len(kept) else min(len(page), m.end() + 20000)
        out.append((d, to_text(page[m.end():end])))
    first = kept[0][1].start()
    return to_text(page[max(0, first - 3000):first])[-800:], out


# ---------- Claude ----------
def summarize(d, text, head, prev=""):
    """回傳整理後的 dict；沒有金鑰或失敗時回傳 None。"""
    if not os.environ.get("ANTHROPIC_API_KEY"):
        log("  [yu] 未設定 ANTHROPIC_API_KEY，無法整理週誌")
        return None
    try:
        import anthropic
    except ImportError:
        log("  [yu] anthropic SDK 未安裝")
        return None
    client = anthropic.Anthropic()
    try:
        resp = client.beta.messages.create(
            model=MODEL,
            max_tokens=16000,
            thinking={"type": "adaptive"},
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",  # 主模型拒答時由伺服器自動改用備援模型
            system=SYSTEM,
            output_config={"format": {"type": "json_schema", "schema": SCHEMA}},
            messages=[{"role": "user", "content": f"條目日期：{d}\n\n上一筆已記錄的動作：{prev or '無'}\n\n"
                                                    f"頁首自述的目前資產比例：\n{head}\n\n本週條目：\n{text}"}],
        )
    except anthropic.AuthenticationError as e:
        log(f"  [yu] Claude API 金鑰無效: {e}")
        return None
    except anthropic.RateLimitError as e:
        log(f"  [yu] Claude API 流量限制: {e}")
        return None
    except anthropic.APIStatusError as e:
        log(f"  [yu] Claude API 錯誤 {e.status_code}: {e}")
        return None
    except anthropic.APIConnectionError as e:
        log(f"  [yu] Claude API 連線失敗: {e}")
        return None
    if resp.stop_reason in ("refusal", "max_tokens"):
        log(f"  [yu] Claude 未完成回應（{resp.stop_reason}）")
        return None
    try:
        out = json.loads(next((b.text for b in resp.content if b.type == "text"), ""))
    except json.JSONDecodeError as e:
        log(f"  [yu] 回應不是合法 JSON: {e}")
        return None
    if not out.get("headline") or out.get("stance") not in STANCES or not out.get("view"):
        return None
    return out


# ---------- 寫檔 ----------
def twii_week(d, idx):
    """條目日期所屬那一週（週一到週日）的第一個交易日與最後收盤。"""
    day = dt.date.fromisoformat(d)
    mon = day - dt.timedelta(days=day.weekday())
    rows = [r for r in idx if mon.isoformat() <= r["d"] <= (mon + dt.timedelta(days=6)).isoformat()]
    return (rows[0]["d"], round(rows[-1]["c"])) if rows else (None, None)


def pct(x):
    return round(x, 1) if isinstance(x, (int, float)) and 0 <= x <= 100 else None


def main():
    user, password = os.environ.get("YU_USER"), os.environ.get("YU_PASS")
    if not user or not password:
        log("[yu] 未設定 YU_USER／YU_PASS，略過")
        return 0
    weekly, events = load("yu/weekly.json") or [], load("yu/events.json") or []
    alloc, idx = load("yu/allocation.json") or [], load("index_TWII.json") or []
    last = max([r["d"] for r in weekly] + [e["d"] for e in events] + ["2000-01-01"])
    try:
        op = login(user, password)
        page = get(op, find_post(op))
    except LoginError as e:
        log(f"[yu] 失敗：{e}")
        return 1
    head, entries = split_entries(page)
    if not entries:
        log("[yu] 失敗：登入後的頁面找不到任何日期條目（可能會員已到期，或版面改了）")
        return 1
    new = sorted((e for e in entries if e[0] > last and len(e[1]) > 80), key=lambda e: e[0])[-MAX_NEW:]
    log(f"[yu] 登入成功，頁面共 {len(entries)} 筆條目，最新 {entries[0][0]}，新條目 {len(new)} 筆")
    done = 0
    for d, text in new:
        prev = f"{events[-1]['d']} {events[-1]['type']}：{events[-1]['action']}" if events else ""
        s = summarize(d, text[:30000], head, prev)
        if not s:
            log(f"  [yu] {d} 整理失敗，下次再試")
            break
        stock, bond, cash = pct(s["stock"]), pct(s["bond"]), pct(s["cash"])
        weekly.append({"d": d, "headline": s["headline"][:80], "view": [str(v) for v in s["view"]][:6],
                       "stance": s["stance"], "action": s["action"][:24], "targets": s["targets"][:40],
                       "reason": s["reason"], "stock": stock, "bond": bond, "cash": cash})
        if stock is not None or bond is not None or cash is not None:
            alloc.append({"d": d, "stock": stock, "bond": bond, "cash": cash, "est": False})
        if True:  # 每週都記一筆，續抱觀望也記，表格才看得到每一週
            wk, close = twii_week(d, idx)
            note = "／".join("?" if v is None else f"{v:g}" for v in (stock, bond, cash)) if stock is not None else None
            events.append({"n": max([e.get("n", 0) for e in events] + [0]) + 1, "d": d, "type": s["stance"],
                           "action": s["action"][:24], "targets": s["targets"][:40], "tw": bool(s["tw"]),
                           "twii_week": wk, "twii_close": close, "reason": s["reason"], "alloc_note": note,
                           **({"stock": stock, "bond": bond, "cash": cash} if stock is not None else {})})
        done += 1
        log(f"  [yu] {d} 已整理：{s['stance']}")
    if done:
        save("yu/weekly.json", weekly)
        save("yu/events.json", events)
        save("yu/allocation.json", alloc)
    return 0


if __name__ == "__main__":
    sys.exit(main())
