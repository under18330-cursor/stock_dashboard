#!/usr/bin/env python3
"""美國資金水池（財政部／紐約聯儲／聯準會／OFR）與利率預期（Fed funds 期貨，FedWatch 算法）。

輸出:
  data/us_liquidity.json  每日一列：TGA、ON RRP、準備金、Fed 總資產、淨流動性、貨幣基金、
                          SOFR / IORB / SOFR 第 99 百分位、高收益債 OAS、常備回購用量
  data/fedwatch.json      各次 FOMC 會議後的利率區間機率（由 30 天期聯邦資金利率期貨推算）
  data/fedwatch_log.json  每日紀錄：下次會議升/持平/降機率與年底隱含利率
  data/us_summary.json    前台與短評用的重點數字

用法: python scripts/us_macro.py [--backfill] [--only fred,fx,fedwatch]
"""
import argparse
import calendar
import csv
import datetime as dt
import io
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fetch import TW, http, http_json, load, log, merge_rows, save, yahoo  # noqa: E402

# ---------- 資金水池：直接抓原始發布單位（FRED 會擋雲端主機） ----------
NYFED = "https://markets.newyorkfed.org/api"
IORB_BELOW_TOP = 0.10   # 2021 年以來 IORB = 目標區間上限 − 10bp


def src_tga(start):
    """財政部每日報表（DTS）：TGA 收盤餘額，百萬美元 -> 十億美元。"""
    url = ("https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/dts/"
           "operating_cash_balance?fields=record_date,account_type,open_today_bal"
           f"&filter=record_date:gte:{start}&sort=record_date&page%5Bsize%5D=5000")
    out = {}
    for r in http_json(url)["data"]:
        if "Closing Balance" in r["account_type"] and r["open_today_bal"] not in (None, "null"):
            out[r["record_date"]] = {"tga": round(float(r["open_today_bal"]) / 1000, 1)}
    return out


def src_rates(start, end):
    """紐約聯儲：SOFR（含第 99 百分位）、EFFR 與目標區間。"""
    out = {}
    j = http_json(f"{NYFED}/rates/secured/sofr/search.json?startDate={start}&endDate={end}")
    for r in j.get("refRates", []):
        out.setdefault(r["effectiveDate"], {}).update(sofr=r.get("percentRate"), sofr99=r.get("percentPercentile99"))
    time.sleep(0.5)
    j = http_json(f"{NYFED}/rates/unsecured/effr/search.json?startDate={start}&endDate={end}")
    for r in j.get("refRates", []):
        row = out.setdefault(r["effectiveDate"], {})
        row.update(effr=r.get("percentRate"), tgt_lo=r.get("targetRateFrom"), tgt_hi=r.get("targetRateTo"))
        if r.get("targetRateTo") is not None:
            row["iorb"] = round(r["targetRateTo"] - IORB_BELOW_TOP, 2)
    return out


def src_rrp(start, end):
    """紐約聯儲：隔夜逆回購（ON RRP）每日承作金額，十億美元。"""
    j = http_json(f"{NYFED}/rp/reverserepo/propositions/search.json?startDate={start}&endDate={end}")
    out = {}
    for o in (j.get("repo") or {}).get("operations", []):
        d = o["operationDate"]
        out.setdefault(d, {"rrp": 0.0})
        out[d]["rrp"] = round(out[d]["rrp"] + (o.get("totalAmtAccepted") or 0) / 1e9, 3)
    return out


def src_repo(n):
    """紐約聯儲：常備回購（隔夜回購操作）每日承作金額，十億美元。"""
    j = http_json(f"{NYFED}/rp/repo/all/results/last/{n}.json")
    out = {}
    for o in (j.get("repo") or {}).get("operations", []):
        if o.get("operationType") != "Repo":
            continue
        d = o["operationDate"]
        out.setdefault(d, {"srp": 0.0})
        out[d]["srp"] = round(out[d]["srp"] + (o.get("totalAmtAccepted") or 0) / 1e9, 3)
    return out


def src_mmf(start):
    """財政部金融研究辦公室（OFR）：貨幣市場基金總資產，月資料，十億美元。"""
    j = http_json("https://data.financialresearch.gov/v1/series/timeseries"
                  f"?mnemonic=MMF-MMF_TOT-M&start_date={start}")
    return {d: {"mmf": round(v / 1e9, 1)} for d, v in j if v is not None}


def h41_page(url):
    """解析 Fed H.4.1：回傳 (週三日期, 準備金, 總資產)，十億美元。"""
    import html as _html
    import re
    t = http(url, retries=1, timeout=30).decode("utf-8", "ignore")
    m = re.search(r"Release Date:\s*([A-Za-z]+ \d{1,2}, \d{4})", t)
    if not m:
        return None
    rel = dt.datetime.strptime(m.group(1).strip(), "%B %d, %Y").date()
    wed = rel - dt.timedelta(days=(rel.weekday() - 2) % 7 or 7)   # 發布日前最近的週三
    res = assets = None
    for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", t, flags=re.S):
        c = [re.sub(r"\s+", " ", _html.unescape(re.sub(r"<[^>]+>", "", x))).strip()
             for x in re.findall(r"<t[hd][^>]*>(.*?)</t[hd]>", tr, flags=re.S)]
        if not c:
            continue
        nums = [x for x in c[1:] if re.fullmatch(r"[\d,]+", x)]
        if c[0].startswith("Reserve balances with Federal Reserve Banks") and nums and res is None:
            res = float(nums[-1].replace(",", "")) / 1000          # 最後一欄＝週三水準
        elif c[0] == "Total assets" and nums and assets is None:
            assets = float(nums[0].replace(",", "")) / 1000
    if res is None and assets is None:
        return None
    return wed.isoformat(), res, assets


def src_h41(weeks):
    out = {}
    base = "https://www.federalreserve.gov/releases/h41"
    urls = [f"{base}/current/h41.htm"]
    thu = dt.datetime.now(TW).date()
    thu -= dt.timedelta(days=(thu.weekday() - 3) % 7)
    for i in range(1, weeks):
        urls.append((thu - dt.timedelta(days=7 * i)).strftime(f"{base}/%Y%m%d/h41.htm"))
    for u in urls:
        r = None
        try:
            r = h41_page(u)
        except Exception:
            # 遇假日延後一天發布
            if "current" not in u:
                d = dt.datetime.strptime(u.split("/")[-2], "%Y%m%d").date() + dt.timedelta(days=1)
                try:
                    r = h41_page(d.strftime(f"{base}/%Y%m%d/h41.htm"))
                except Exception:
                    r = None
        if r:
            row = out.setdefault(r[0], {})
            if r[1] is not None:
                row["res"] = round(r[1], 1)
            if r[2] is not None:
                row["walcl"] = round(r[2], 1)
        time.sleep(0.4)
    return out


def fetch_fred(backfill):
    """名稱沿用舊版；實際來源為財政部、紐約聯儲、聯準會與 OFR。"""
    today = dt.datetime.now(TW).date()
    start = (today - dt.timedelta(days=400 if backfill else 45)).isoformat()
    end = today.isoformat()
    by, failed = {}, []
    jobs = [("TGA", lambda: src_tga(start)), ("SOFR/EFFR", lambda: src_rates(start, end)),
            ("ON RRP", lambda: src_rrp(start, end)), ("常備回購", lambda: src_repo(600 if backfill else 60)),
            ("貨幣基金", lambda: src_mmf((today - dt.timedelta(days=800)).isoformat())),
            ("H.4.1", lambda: src_h41(58 if backfill else 3))]
    for name, fn in jobs:
        try:
            part = fn()
            for d, vals in part.items():
                if d >= start or name == "貨幣基金":
                    by.setdefault(d, {"d": d}).update({k: v for k, v in vals.items() if v is not None})
            log(f"  {name}: {len(part)} rows")
        except Exception as e:
            failed.append(f"{name}: {e}")
            log(f"  !! {name} failed: {e}")
        time.sleep(0.5)
    if not by:
        raise RuntimeError("資金水池來源全部失敗: " + "; ".join(failed)[:300])
    rows = merge_rows("us_liquidity.json", list(by.values()))

    # 衍生欄位：淨流動性 = Fed 總資產 − TGA − ON RRP；SOFR−IORB 利差（bp）
    last = {}
    derived = []
    for r in rows:
        for k in ("rrp", "tga"):
            if r.get(k) is not None:
                last[k] = r[k]
        row = {"d": r["d"]}
        if r.get("walcl") is not None and "tga" in last and "rrp" in last:
            row["net"] = round(r["walcl"] - last["tga"] - last["rrp"], 1)
        if r.get("sofr") is not None and r.get("iorb") is not None:
            row["spread"] = round((r["sofr"] - r["iorb"]) * 100, 1)
        if len(row) > 1:
            derived.append(row)
    merge_rows("us_liquidity.json", derived)
    log(f"  us_liquidity: {len(rows)} rows" + (f"; failed: {failed}" if failed else ""))
    return failed


# ---------- FedWatch（由 Fed funds 期貨推算） ----------
# FOMC 利率決議日（會議第二天）。2027 年為 Fed 於 2026-11-12 公布的暫定時程；
# 2027-10-26/27 僅討論策略、不做利率決議，故不列入。
FOMC = ["2026-12-09", "2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09",
        "2027-07-28", "2027-09-15", "2027-11-17", "2028-01-26"]
MONTH_CODE = "FGHJKMNQUVXZ"
FALLBACK_TARGET = (3.75, 4.00)   # FRED 抓不到時使用（2026-10-28 FOMC 決議）


def contract(y, m):
    return f"ZQ{MONTH_CODE[m - 1]}{y % 100:02d}.CBT"


def implied_rates(months):
    out = {}
    for y, m in months:
        try:
            meta, bars = yahoo(contract(y, m), "5d", "1d")
            px = meta.get("regularMarketPrice") or (bars[-1][4] if bars else None)
            if px:
                out[(y, m)] = round(100 - px, 4)
        except Exception as e:
            log(f"  {contract(y, m)} failed: {e}")
        time.sleep(0.5)
    return out


def convolve(dist, step):
    out = {}
    for k1, p1 in dist.items():
        for k2, p2 in step.items():
            out[k1 + k2] = out.get(k1 + k2, 0) + p1 * p2
    return out


def fetch_fedwatch():
    today = dt.datetime.now(TW).date()
    meets = [dt.date.fromisoformat(d) for d in FOMC if dt.date.fromisoformat(d) >= today][:8]
    if not meets:
        raise RuntimeError("FOMC 會議時程已過期，請更新 scripts/us_macro.py 的 FOMC 清單")
    # 需要的月份：本月 ~ 最後一次會議的次月
    months, y, m = [], today.year, today.month
    end = (meets[-1].year, meets[-1].month)
    while (y, m) <= end:
        months.append((y, m))
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    months.append((y, m))
    avg = implied_rates(months)
    if len(avg) < 3:
        raise RuntimeError("Fed funds 期貨報價不足")
    meet_by_month = {(d.year, d.month): d for d in meets}

    # 目前目標區間
    liq = load("us_liquidity.json")
    lo = next((r["tgt_lo"] for r in reversed(liq) if r.get("tgt_lo") is not None), None)
    hi = next((r["tgt_hi"] for r in reversed(liq) if r.get("tgt_hi") is not None), None)
    if lo is None or hi is None:
        lo, hi = FALLBACK_TARGET
    effr = next((r["effr"] for r in reversed(liq) if r.get("effr") is not None), None)

    # 起始利率：本月若無會議（或會議已過），用本月合約隱含均值；否則用 EFFR
    first = months[0]
    cur_meet = meet_by_month.get(first)
    rate = avg.get(first) if not cur_meet else (effr or lo + 0.08)
    if rate is None:
        rate = effr or lo + 0.08
    start_rate = rate

    dist = {0: 1.0}          # 相對目前區間的 25bp 步數 -> 機率
    out = []
    for i, ym in enumerate(months[:-1]):
        d = meet_by_month.get(ym)
        if not d:
            if ym in avg and ym != first:
                rate = avg[ym]          # 無會議月份：直接以合約均值定錨
            continue
        if ym not in avg:
            break
        n = calendar.monthrange(*ym)[1]
        nxt = months[i + 1]
        if nxt not in meet_by_month and nxt in avg:
            after = avg[nxt]            # 次月無會議：以次月均值作為會後利率（CME 的做法）
        else:
            post = n - d.day
            after = (n * avg[ym] - d.day * rate) / post if post > 0 else avg[ym]
        change = after - rate
        units = change / 0.25
        k = math.floor(units)
        frac = units - k
        dist = convolve(dist, {k: 1 - frac, k + 1: frac})
        dist = {a: b for a, b in dist.items() if b > 1e-6}
        tot = sum(dist.values())
        probs = {a: b / tot for a, b in dist.items()}
        out.append({
            "date": d.isoformat(),
            "implied": round(after, 3),
            "change_bp": round(change * 100, 1),
            "step": {"hike": round(max(0.0, min(1.0, units)) if units > 0 else 0.0, 4),
                     "cut": round(max(0.0, min(1.0, -units)) if units < 0 else 0.0, 4)},
            "cum": {"cut": round(sum(p for a, p in probs.items() if a < 0), 4),
                    "hold": round(probs.get(0, 0.0), 4),
                    "hike": round(sum(p for a, p in probs.items() if a > 0), 4)},
            "dist": [{"lo": round(lo + 0.25 * a, 2), "hi": round(hi + 0.25 * a, 2), "p": round(p, 4)}
                     for a, p in sorted(probs.items()) if p >= 0.001],
            "expected_mid": round(sum((lo + hi) / 2 + 0.25 * a * 1.0 for a in [0]) +
                                  sum(0.25 * a * p for a, p in probs.items()), 3),
        })
        rate = after
    if not out:
        raise RuntimeError("無法推算任何一次會議的機率")
    for o in out:
        o["step"]["hold"] = round(1 - o["step"]["hike"] - o["step"]["cut"], 4)
    fw = {"generated": dt.datetime.now(TW).strftime("%Y-%m-%d %H:%M"),
          "target": [lo, hi], "effr": effr, "start_rate": round(start_rate, 3),
          "contracts": {f"{y}-{m:02d}": v for (y, m), v in avg.items()},
          "meetings": out,
          "method": "30 天期聯邦資金利率期貨（CBOT ZQ）隱含利率，依 CME FedWatch 的算法推算；非 CME 官方數字"}
    save("fedwatch.json", fw)
    nxt, lastm = out[0], out[-1]
    merge_rows("fedwatch_log.json", [{
        "d": dt.datetime.now(TW).strftime("%Y-%m-%d"), "next": nxt["date"],
        "hike": nxt["cum"]["hike"], "hold": nxt["cum"]["hold"], "cut": nxt["cum"]["cut"],
        "last": lastm["date"], "last_implied": lastm["implied"],
        "moves_bp": round((lastm["implied"] - start_rate) * 100, 1)}])
    log(f"  FedWatch: target {lo}-{hi}, next {nxt['date']} hike={nxt['cum']['hike']:.0%} "
        f"hold={nxt['cum']['hold']:.0%} cut={nxt['cum']['cut']:.0%}; {lastm['date']} implied {lastm['implied']}")
    return fw


# ---------- 匯率 ----------
FX = {"dxy": "DX-Y.NYB", "usdtwd": "TWD=X", "usdjpy": "JPY=X"}   # 美元指數、美元兌台幣、美元兌日圓


def fetch_fx(backfill):
    by = {}
    for key, sym in FX.items():
        meta, bars = yahoo(sym, "2y" if backfill else "1mo", "1d")
        off = meta.get("gmtoffset") or 0
        for t, _o, _h, _l, c, _v in bars:
            d = dt.datetime.fromtimestamp(t + off, dt.timezone.utc).strftime("%Y-%m-%d")
            by.setdefault(d, {"d": d})[key] = round(c, 4 if key != "dxy" else 3)
        time.sleep(1)
    out = merge_rows("fx.json", list(by.values()))
    log(f"  FX: {len(out)} rows, last {out[-1] if out else None}")


# ---------- 摘要 ----------
def build_summary():
    liq = load("us_liquidity.json")
    s = {}

    def latest(k, back_days=(7, 28, 56)):
        ser = [(r["d"], r[k]) for r in liq if r.get(k) is not None]
        if not ser:
            return None
        d, v = ser[-1]
        o = {"date": d, "value": v}
        for n in back_days:
            cut = (dt.date.fromisoformat(d) - dt.timedelta(days=n)).isoformat()
            prev = [x for x in ser if x[0] <= cut]
            o[f"chg{n}d"] = round(v - prev[-1][1], 2) if prev else None
        return o
    for k in ("net", "tga", "rrp", "res", "walcl", "mmf", "sofr", "iorb", "sofr99",
              "spread", "srp", "effr"):
        v = latest(k)
        if v:
            s[k] = v
    fx = load("fx.json")
    fxs = {}
    for k in FX:
        ser = [(r["d"], r[k]) for r in fx if r.get(k) is not None]
        if len(ser) > 22:
            v = ser[-1][1]
            pct = lambda n: round((v / ser[-1 - n][1] - 1) * 100, 2)
            fxs[k] = {"date": ser[-1][0], "value": v, "chg1d": pct(1), "chg5d": pct(5), "chg20d": pct(20),
                      "high_1y": max(x[1] for x in ser[-250:]), "low_1y": min(x[1] for x in ser[-250:])}
    if fxs:
        s["fx"] = fxs
    fw = load("fedwatch.json", {})
    if fw.get("meetings"):
        n, l = fw["meetings"][0], fw["meetings"][-1]
        s["fedwatch"] = {"target": fw["target"], "next_meeting": n["date"], "next": n["cum"],
                         "next_change_bp": n["change_bp"], "last_meeting": l["date"],
                         "last_implied": l["implied"],
                         "total_moves_bp": round((l["implied"] - fw["start_rate"]) * 100, 1)}
    save("us_summary.json", s)
    return s


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--backfill", action="store_true")
    ap.add_argument("--only", default="")
    a = ap.parse_args()
    only = set(filter(None, a.only.split(",")))
    errors = []
    if not only or "fred" in only:
        log("[fred]")
        try:
            errors += fetch_fred(a.backfill or not load("us_liquidity.json"))
        except Exception as e:
            errors.append(f"fred: {e}")
            log(f"  !! fred failed: {e}")
    if not only or "fx" in only:
        log("[fx]")
        try:
            fetch_fx(a.backfill or not load("fx.json"))
        except Exception as e:
            errors.append(f"fx: {e}")
            log(f"  !! fx failed: {e}")
    if not only or "fedwatch" in only:
        log("[fedwatch]")
        try:
            fetch_fedwatch()
        except Exception as e:
            errors.append(f"fedwatch: {e}")
            log(f"  !! fedwatch failed: {e}")
    build_summary()
    meta = load("meta.json", {})
    meta["us_errors"] = [str(e)[:200] for e in errors]
    save("meta.json", meta)


if __name__ == "__main__":
    main()
