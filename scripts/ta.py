#!/usr/bin/env python3
"""每日重寫 data/ta.json：大盤技術分析分頁的文字與型態畫線。

由 Claude 依日 K、成交值、均線與籌碼資料判讀型態，輸出結構化 JSON；這裡負責準備數據、
驗證輸出（日期必須是實際交易日、價位必須在合理範圍）並寫檔。沒有金鑰、呼叫失敗或
輸出不合格時保留原檔不動。

同一組資料只寫一次：以「最新 K 棒日期｜三大法人日期｜盤前或盤後」為鍵，鍵沒變就跳過，
所以一天最多重寫兩三次。--force 可強制重寫。
"""
import datetime as dt
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fetch import TW, load, save, log  # noqa: E402

MODEL = os.environ.get("COMMENTARY_MODEL", "claude-opus-5-5")
BARS = 130          # 給模型看的日 K 根數（約半年）
COLORS = ["bear", "bull", "sup", "res", "fib", "neutral"]
HEADS = ["型態學", "K 線型態", "均線與通道", "價量分析", "籌碼與情緒佐證"]

SYSTEM = """你是台股技術分析師，為一位每天開盤前與收盤後查看儀表板的投資人，撰寫加權指數的質化技術分析，並指定要畫在 K 線圖上的型態線。

你會收到 JSON：近半年日 K（d 日期、o h l c、amt 成交值億元，最後一根可能是盤中）、均線與布林通道現值、程式找出的波段轉折點（pivots）、籌碼與情緒摘要（summary），以及上一版的結論（prev，供延續或修正判斷用）。

請依資料獨立判讀，不要照抄上一版；型態已改變就明確改口。只根據提供的數字，不要引用資料中沒有的新聞或數據。

輸出欄位：
- headline：一句話結論（中期架構＋短線位置＋關鍵價位），60 字內。
- basis：一句話說明資料基準，例如「日線到 12/1 收盤，12/2 為盤中價 41,900」。
- groups：圖上畫線的分組，2 到 5 組，每組有 k（英文小寫代號）、name（2 到 5 個中文字的按鈕名稱）、on（預設是否顯示；輔助性的如黃金分割設 false）。請固定包含 k="sr"、name="支撐壓力" 這一組。
- segs：折線或線段。pts 是 2 到 6 個點，每點 d 必須是 bars 裡存在的日期、p 是價位，依日期由早到晚。用來畫頸線、趨勢線、高低點連線、波段結構（如 A-B-C）、雙底或頭肩的輪廓。水平線段（如頸線）dash 設 true。
- marks：K 棒上的文字標記，最多 10 個，text 8 個字以內（如「頭 49,969」「爆量長黑」「跳空突破」）。pos 為 above 或 below。
- lines：橫跨全圖的水平價位線（支撐、壓力、目標價、回檔位），title 6 個字以內。
- zones：價格區間帶（缺口、壓力帶、支撐帶），title 簡短說明並含價位。
- 以上每個圖形都要有 g（所屬 groups 的 k）與 color：bear 空方型態、bull 多方型態、sup 支撐、res 壓力、fib 回檔或反彈幅度、neutral 中性的波段結構。
- support、resistance：各 2 到 4 個關鍵價位，由近到遠，格式如「40,180–40,600（頸線與月線）」。
- scenarios：固定三則，k 依序為「偏多」「偏空」「反轉條件」，color 依序為 bull、bear、neutral，t 寫具體價位與觸發條件。
- sections：固定五段，h 依序為「型態學」「K 線型態」「均線與通道」「價量分析」「籌碼與情緒佐證」。每段 3 到 6 則 items，每則以 **粗體小標**：開頭，後面一到三句，寫出具體日期、價位、成交值。

寫作規範：繁體中文；數字加千分位；成交值單位是億元；台股慣例紅漲綠跌，但你只需要用 bull／bear 等語意色。圖上的線要和文字互相對應：文字提到的型態、頸線、缺口、目標價，圖上就要畫出來。語氣冷靜客觀，講清楚不確定性，不給買賣指令。\n\n圖面要好讀：只畫目前仍有意義的東西，已回補的缺口不要畫成區間帶（文字提到即可）；zones 最多 3 個，segs 最多 5 條，價位相近的線合併成一條或一個區間帶。"""


def _str(desc=None):
    return {"type": "string", **({"description": desc} if desc else {})}


def _obj(props):
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


def _arr(items):
    return {"type": "array", "items": items}


_G, _C = _str("groups 裡的 k"), {"type": "string", "enum": COLORS}
SCHEMA = _obj({
    "headline": _str(), "basis": _str(),
    "groups": _arr(_obj({"k": _str(), "name": _str(), "on": {"type": "boolean"}})),
    "segs": _arr(_obj({"g": _G, "color": _C, "dash": {"type": "boolean"}, "name": _str(),
                       "pts": _arr(_obj({"d": _str("YYYY-MM-DD"), "p": {"type": "number"}}))})),
    "marks": _arr(_obj({"g": _G, "color": _C, "d": _str("YYYY-MM-DD"),
                        "pos": {"type": "string", "enum": ["above", "below"]}, "text": _str()})),
    "lines": _arr(_obj({"g": _G, "color": _C, "price": {"type": "number"}, "title": _str()})),
    "zones": _arr(_obj({"g": _G, "color": _C, "lo": {"type": "number"}, "hi": {"type": "number"}, "title": _str()})),
    "support": _arr(_str()), "resistance": _arr(_str()),
    "scenarios": _arr(_obj({"k": _str(), "color": _C, "t": _str()})),
    "sections": _arr(_obj({"h": _str(), "items": _arr(_str())})),
})


# ---------- 數據準備 ----------
def sma(c, n, i=None):
    i = len(c) - 1 if i is None else i
    return sum(c[i - n + 1:i + 1]) / n if i >= n - 1 else None


def pivots(rows, pct=6.0):
    """zigzag：自極值反向超過 pct% 才確認一個轉折；最後一筆是尚未確認的進行中極值。回傳 [{d, p, type}]。"""
    out, trend, hi, lo = [], 0, rows[0], rows[0]
    for r in rows[1:]:
        if trend >= 0:
            if r["h"] >= hi["h"]:
                hi = r
            elif r["l"] <= hi["h"] * (1 - pct / 100):
                out.append({"d": hi["d"], "p": round(hi["h"]), "type": "high"})
                trend, lo = -1, r
                continue
        if trend <= 0:
            if r["l"] <= lo["l"]:
                lo = r
            elif r["h"] >= lo["l"] * (1 + pct / 100):
                out.append({"d": lo["d"], "p": round(lo["l"]), "type": "low"})
                trend, hi = 1, r
    if trend > 0:
        out.append({"d": hi["d"], "p": round(hi["h"]), "type": "high", "provisional": True})
    elif trend < 0:
        out.append({"d": lo["d"], "p": round(lo["l"]), "type": "low", "provisional": True})
    return out[-12:]


def build_input(idx, to, summary, prev):
    amt = {r["d"]: r.get("amt") for r in to}
    rows = idx[-BARS:]
    c = [r["c"] for r in idx]
    n = len(c) - 1
    ma = {}
    for k in (5, 10, 20, 60, 120, 240):
        now, was = sma(c, k), sma(c, k, n - 5)
        if now:
            ma[f"ma{k}"] = {"value": round(now), "chg5d": round(now - was) if was else None}
    w = c[-20:]
    m20 = sum(w) / 20
    sd = (sum((x - m20) ** 2 for x in w) / 20) ** 0.5
    year = idx[-250:]
    s = summary or {}
    return {
        "now": dt.datetime.now(TW).strftime("%Y-%m-%d %H:%M"),
        "bars": [{"d": r["d"], "o": round(r["o"]), "h": round(r["h"]), "l": round(r["l"]), "c": round(r["c"]),
                  "amt": amt.get(r["d"])} for r in rows],
        "ma": ma,
        "bollinger": {"upper": round(m20 + 2 * sd), "mid": round(m20), "lower": round(m20 - 2 * sd)},
        "range_250d": {"high": round(max(r["h"] for r in year)), "low": round(min(r["l"] for r in year))},
        "pivots": pivots(rows),
        "summary": {k: s.get(k) for k in ("turnover", "institutional", "futures", "margin", "twn_fear", "cnn",
                                           "vixtwn", "vix_us", "pcr") if s.get(k)},
        "overseas": {k: v for k, v in (s.get("indices") or {}).items() if k != "TWII"},
        "us": {k: (s.get("us") or {}).get(k) for k in ("fx", "fedwatch") if (s.get("us") or {}).get(k)},
        "prev": {"asof": prev.get("asof"), "headline": prev.get("headline")} if prev else None,
    }


# ---------- 輸出驗證 ----------
def clean(out, idx):
    """把模型輸出轉成前台用的 ta.json 結構；不合格的圖形丟掉，核心文字缺漏則回傳 None。"""
    dates = {r["d"] for r in idx}
    recent = idx[-250:]
    lo, hi = min(r["l"] for r in recent) * 0.6, max(r["h"] for r in recent) * 1.4
    ok_p = lambda p: isinstance(p, (int, float)) and lo <= p <= hi  # noqa: E731
    groups, seen = [], set()
    for g in out.get("groups", [])[:6]:
        k = str(g.get("k", "")).strip()
        if k and k not in seen and g.get("name"):
            seen.add(k)
            groups.append({"k": k, "name": str(g["name"])[:8], **({} if g.get("on", True) else {"on": False})})
    if not groups:
        return None
    draw, dropped = [], 0

    def base(x):
        return {"g": x.get("g"), "color": x.get("color") if x.get("color") in COLORS else "neutral"}

    for x in out.get("segs", []):
        pts = sorted({p["d"]: p["p"] for p in x.get("pts", []) if p.get("d") in dates and ok_p(p.get("p"))}.items())
        if x.get("g") in seen and len(pts) >= 2:
            draw.append({**base(x), "type": "seg", **({"dash": True} if x.get("dash") else {}),
                         "pts": [[d, round(p)] for d, p in pts], "name": str(x.get("name", ""))[:20]})
        else:
            dropped += 1
    for x in out.get("marks", [])[:12]:
        if x.get("g") in seen and x.get("d") in dates and x.get("text"):
            draw.append({**base(x), "type": "mark", "d": x["d"], "pos": "below" if x.get("pos") == "below" else "above",
                         "text": str(x["text"])[:14]})
        else:
            dropped += 1
    for x in out.get("lines", [])[:14]:
        if x.get("g") in seen and ok_p(x.get("price")):
            draw.append({**base(x), "type": "level", "price": round(x["price"]), "title": str(x.get("title", ""))[:12]})
        else:
            dropped += 1
    for x in out.get("zones", [])[:6]:
        a, b = x.get("lo"), x.get("hi")
        if x.get("g") in seen and ok_p(a) and ok_p(b) and a != b:
            draw.append({**base(x), "type": "zone", "lo": round(min(a, b)), "hi": round(max(a, b)),
                         "title": str(x.get("title", ""))[:40]})
        else:
            dropped += 1
    if dropped:
        log(f"  [ta] 丟棄 {dropped} 個不合格的圖形（日期非交易日或價位超出範圍）")
    sections = [{"h": str(s["h"]), "items": [str(i) for i in s.get("items", []) if i]}
                for s in out.get("sections", []) if s.get("h") and s.get("items")]
    if not out.get("headline") or len(sections) < 3 or not draw:
        return None
    return {
        "headline": str(out["headline"]), "basis": str(out.get("basis", "")), "groups": groups, "draw": draw,
        "levels": {"support": [str(x) for x in out.get("support", [])][:5],
                   "resistance": [str(x) for x in out.get("resistance", [])][:5]},
        "scenarios": [{"k": str(x.get("k", "")), "color": x.get("color") if x.get("color") in COLORS else "neutral",
                       "t": str(x.get("t", ""))} for x in out.get("scenarios", [])[:4] if x.get("t")],
        "sections": sections,
    }


# ---------- Claude ----------
def ask(data):
    """回傳 (解析後的 dict, 實際回應的模型)；沒有金鑰或失敗時回傳 None。"""
    if not os.environ.get("ANTHROPIC_API_KEY"):
        log("  [ta] 未設定 ANTHROPIC_API_KEY，保留原有技術分析")
        return None
    try:
        import anthropic
    except ImportError:
        log("  [ta] anthropic SDK 未安裝，保留原有技術分析")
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
            messages=[{"role": "user", "content": "今日數據如下：\n" + json.dumps(data, ensure_ascii=False)}],
        )
    except anthropic.AuthenticationError as e:
        log(f"  [ta] Claude API 金鑰無效: {e}")
        return None
    except anthropic.RateLimitError as e:
        log(f"  [ta] Claude API 流量限制: {e}")
        return None
    except anthropic.APIStatusError as e:
        log(f"  [ta] Claude API 錯誤 {e.status_code}: {e}")
        return None
    except anthropic.APIConnectionError as e:
        log(f"  [ta] Claude API 連線失敗: {e}")
        return None
    if resp.stop_reason in ("refusal", "max_tokens"):
        log(f"  [ta] Claude 未完成回應（{resp.stop_reason}），保留原有技術分析")
        return None
    text = next((b.text for b in resp.content if b.type == "text"), "")
    try:
        return json.loads(text), resp.model
    except json.JSONDecodeError as e:
        log(f"  [ta] 回應不是合法 JSON: {e}")
        return None


def main():
    idx, to = load("index_TWII.json") or [], load("turnover.json") or []
    summary, prev = load("summary.json") or {}, load("ta.json") or {}
    if len(idx) < 60:
        log("[ta] 指數資料不足，略過")
        return
    now = dt.datetime.now(TW)
    key = "|".join([idx[-1]["d"], (summary.get("institutional") or {}).get("date") or "-",
                    "pre" if now.hour < 9 else "post"])
    if prev.get("key") == key and "--force" not in sys.argv:
        log(f"[ta] 資料沒有變動（{key}），略過")
        return
    data = build_input(idx, to, summary, prev)
    if "--dry-run" in sys.argv:
        print(json.dumps(data, ensure_ascii=False)[:3000])
        return
    got = ask(data)
    ta = clean(got[0], idx) if got else None
    if not ta:
        if got:
            log("[ta] 輸出未通過驗證，保留原有技術分析")
        return
    # 均線表由程式填，數字一定和資料一致
    ma, c = data["ma"], idx[-1]["c"]
    names = [("ma5", "5 日"), ("ma10", "10 日"), ("ma20", "月線（20 日）"), ("ma60", "季線（60 日）"),
             ("ma120", "半年線（120 日）"), ("ma240", "年線（240 日）")]
    rows = [[n, f"{ma[k]['value']:,}", ("指數在其上" if c >= ma[k]["value"] else "指數在其下") + "，" +
             ("上揚" if (ma[k]["chg5d"] or 0) > 0 else "下彎" if (ma[k]["chg5d"] or 0) < 0 else "走平")]
            for k, n in names if k in ma]
    for s in ta["sections"]:
        if "均線" in s["h"]:
            s["cols"], s["rows"] = ["均線", "位置", "狀態"], rows
    out = {"asof": now.strftime("%Y-%m-%d %H:%M"), "key": key, "source": f"Claude ({got[1]})", **ta}
    save("ta.json", out)
    log(f"[ta] 已更新（{key}）：{len(ta['draw'])} 個圖形，{len(ta['sections'])} 段文字")
    print(ta["headline"])


if __name__ == "__main__":
    main()
