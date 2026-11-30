#!/usr/bin/env python3
"""美國資金水池（FRED）與利率預期（Fed funds 期貨，FedWatch 算法）。

輸出:
  data/us_liquidity.json  每日一列：TGA、ON RRP、準備金、Fed 總資產、淨流動性、貨幣基金、
                          SOFR / IORB / SOFR 第 99 百分位、高收益債 OAS、常備回購用量
  data/fedwatch.json      各次 FOMC 會議後的利率區間機率（由 30 天期聯邦資金利率期貨推算）
  data/fedwatch_log.json  每日紀錄：下次會議升/持平/降機率與年底隱含利率
  data/us_summary.json    前台與短評用的重點數字

用法: python scripts/us_macro.py [--backfill] [--only fred,fedwatch]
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

# ---------- FRED ----------
# key: (FRED 代號, 是否把百萬美元換成十億美元)
FRED = {
    "tga": ("WTREGEN", True),        # 財政部一般帳戶（週三值）
    "rrp": ("RRPONTSYD", False),     # 隔夜逆回購餘額（日）
    "res": ("WRESBAL", True),        # 銀行準備金（週均）
    "walcl": ("WALCL", True),        # Fed 總資產（週三值）
    "mmf": ("MMMFFAQ027S", True),    # 貨幣市場基金總資產（季，Fed 資金流量表）
    "mmf_retail": ("RMFSL", False),  # 零售型貨幣基金（月）
    "sofr": ("SOFR", False),
    "sofr99": ("SOFR99", False),
    "iorb": ("IORB", False),
    "effr": ("EFFR", False),
    "tgt_lo": ("DFEDTARL", False),
    "tgt_hi": ("DFEDTARU", False),
    "oas": ("BAMLH0A0HYM2", False),  # ICE BofA 高收益債 OAS（%）
    "srp": ("RPONTSYD", False),      # Fed 隔夜回購操作（常備回購）用量
}


def fred_series(sid, start):
    raw = http(f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={sid}&cosd={start}",
               headers={"Accept": "text/csv,*/*"}, retries=2, timeout=40).decode("utf-8", "ignore")
    out = {}
    for r in csv.reader(io.StringIO(raw)):
        if len(r) >= 2 and r[0][:2] == "20":
            try:
                out[r[0]] = float(r[1])
            except ValueError:
                pass
    return out


def fetch_fred(backfill):
    today = dt.datetime.now(TW).date()
    start = (today - dt.timedelta(days=800 if backfill else 120)).isoformat()
    by, failed = {}, []
    for key, (sid, to_bn) in FRED.items():
        try:
            ser = fred_series(sid, start)
        except Exception as e:
            failed.append(f"{sid}: {e}")
            continue
        for d, v in ser.items():
            if to_bn and abs(v) > 50000:   # 百萬美元 -> 十億美元
                v = v / 1000
            by.setdefault(d, {"d": d})[key] = round(v, 3)
        log(f"  {sid}: {len(ser)} rows")
        time.sleep(0.6)
    if not by:
        raise RuntimeError("FRED 全部失敗: " + "; ".join(failed)[:300])
    rows = merge_rows("us_liquidity.json", list(by.values()))

    # 衍生欄位：淨流動性 = Fed 總資產 − TGA − ON RRP；SOFR−IORB 利差（bp）
    last = {}
    derived = []
    for r in rows:
        for k in ("rrp", "tga", "walcl"):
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


# ---------- 摘要 ----------
def build_summary():
    liq = load("us_liquidity.json")
    s = {}

    def latest(k, back_days=(7, 28)):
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
    for k in ("net", "tga", "rrp", "res", "walcl", "mmf", "mmf_retail", "sofr", "iorb", "sofr99",
              "spread", "oas", "srp", "effr"):
        v = latest(k)
        if v:
            s[k] = v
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
