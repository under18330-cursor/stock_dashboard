/* 台股盤勢儀表板 — 前台 */
const LC = window.LightweightCharts;
const $ = (s, el = document) => el.querySelector(s);
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const charts = [];

const fmt = (x, d = 0) => x == null ? '—' : Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const sgn = (x, d = 0) => x == null ? '—' : (x > 0 ? '+' : '') + fmt(x, d);
const cls = (x) => x > 0 ? 'up' : x < 0 ? 'down' : 'flat';
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function load(name) {
  try {
    const r = await fetch(`data/${name}?t=${Math.floor(Date.now() / 60000)}`);
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

/* ---------- chart helpers ---------- */
function theme() {
  return {
    layout: { background: { color: 'transparent' }, textColor: css('--muted'), fontSize: 11,
      fontFamily: getComputedStyle(document.body).fontFamily },
    grid: { vertLines: { color: 'transparent' }, horzLines: { color: css('--grid') } },
    rightPriceScale: { borderColor: css('--axis') },
    timeScale: { borderColor: css('--axis') },
    crosshair: { mode: LC.CrosshairMode.Magnet },
  };
}
function makeChart(el, intraday = false) {
  const chart = LC.createChart(el, {
    ...theme(), autoSize: true,
    localization: { locale: 'zh-TW', dateFormat: 'yyyy/MM/dd' },
    timeScale: { borderColor: css('--axis'), timeVisible: intraday, secondsVisible: false, rightOffset: 2 },
    handleScroll: true, handleScale: true,
  });
  charts.push(chart);
  return chart;
}
const candleOpts = () => ({
  upColor: css('--up'), downColor: css('--down'), borderUpColor: css('--up'), borderDownColor: css('--down'),
  wickUpColor: css('--up'), wickDownColor: css('--down'), priceLineVisible: false,
});
function dateOf(t) {
  if (typeof t === 'string') return t.replaceAll('-', '/');
  if (typeof t === 'object') return `${t.year}/${String(t.month).padStart(2, '0')}/${String(t.day).padStart(2, '0')}`;
  const d = new Date(t * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
function tabs(el, items, onPick, active = 0) {
  el.innerHTML = items.map((t, i) => `<button type="button" aria-pressed="${i === active}">${esc(t)}</button>`).join('');
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    [...el.children].forEach((c) => c.setAttribute('aria-pressed', c === b));
    onPick([...el.children].indexOf(b));
  });
}
const showLast = (chart, n, total) => chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, total - n) - 0.5, to: total + 1.5 });

/* ---------- 1. 指數 K 線 + 均線 / 布林通道 / BIAS ---------- */
// 回傳每根 K 的 MA5/10/20、布林上下軌(20, 2σ)、BIAS20(%)
function indicators(data) {
  const c = data.map((b) => b.close);
  const out = { ma5: [], ma10: [], ma20: [], up: [], lo: [], bias: [] };
  const sma = (i, n) => { let t = 0; for (let k = i - n + 1; k <= i; k++) t += c[k]; return t / n; };
  data.forEach((b, i) => {
    if (i >= 4) out.ma5.push({ time: b.time, value: sma(i, 5) });
    if (i >= 9) out.ma10.push({ time: b.time, value: sma(i, 10) });
    if (i >= 19) {
      const m = sma(i, 20);
      let v = 0;
      for (let k = i - 19; k <= i; k++) v += (c[k] - m) ** 2;
      const sd = Math.sqrt(v / 20);
      out.ma20.push({ time: b.time, value: m });
      out.up.push({ time: b.time, value: m + 2 * sd });
      out.lo.push({ time: b.time, value: m - 2 * sd });
      out.bias.push({ time: b.time, value: (c[i] - m) / m * 100 });
    }
  });
  return out;
}
// 週 KD(9,3,3) 的 J 值：日 K 併成週 K，每個交易日給「當週截至該日」的值（週末值＝正式週 J）
const mondayOf = (d) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() - (t.getUTCDay() + 6) % 7); return t.toISOString().slice(0, 10); };
function weeklyJ(daily) {
  const out = [], weeks = [];
  let k0 = 50, d0 = 50, k1 = 50, d1 = 50;
  daily.forEach((b) => {
    const key = mondayOf(b.time);
    const w = weeks[weeks.length - 1];
    if (!w || w.k !== key) { k0 = k1; d0 = d1; weeks.push({ k: key, h: b.high, l: b.low }); }
    else { w.h = Math.max(w.h, b.high); w.l = Math.min(w.l, b.low); }
    const win = weeks.slice(-9);
    const hh = Math.max(...win.map((x) => x.h)), ll = Math.min(...win.map((x) => x.l));
    const rsv = hh > ll ? (b.close - ll) / (hh - ll) * 100 : 50;
    k1 = k0 * 2 / 3 + rsv / 3; d1 = d0 * 2 / 3 + k1 / 3;
    out.push({ time: b.time, value: +(3 * k1 - 2 * d1).toFixed(1) });
  });
  return out;
}
const J_KEYS = ['TWII', 'SOX'];  // 顯示週 J 值的指數
function indexCard(root, key, daily, intra) {
  const last = daily[daily.length - 1], prev = daily[daily.length - 2];
  const diff = last.c - prev.c, pct = diff / prev.c * 100;
  const card = document.createElement('div');
  card.className = 'card';
  card.innerHTML = `
    <div class="card-head">
      <div><h2>${esc(intra?.name || key)}</h2>
        <div class="price"><span class="v">${fmt(last.c, 2)}</span>
          <span class="${cls(diff)}">${diff > 0 ? '▲' : diff < 0 ? '▼' : ''} ${fmt(Math.abs(diff), 2)}（${sgn(pct, 2)}%）</span>
          <span class="tag">${last.d.replaceAll('-', '/')}</span></div></div>
      <div class="tabs range"></div>
    </div>
    <div class="tabs toggles">
      <button type="button" data-k="ma" aria-pressed="true">均線</button>
      <button type="button" data-k="bb" aria-pressed="true">布林通道</button>
      <button type="button" data-k="bias" aria-pressed="true">BIAS 20</button>
      ${J_KEYS.includes(key) ? '<button type="button" data-k="wj" aria-pressed="true">週 J 值</button>' : ''}
    </div>
    <div class="legend"></div>
    <div class="legend ind"></div>
    <div class="chart tall"></div>`;
  root.appendChild(card);
  const legend = $('.legend', card), legend2 = $('.legend.ind', card);
  const on = { ma: true, bb: true, bias: true, wj: J_KEYS.includes(key) };
  const wjAll = on.wj ? weeklyJ(daily.map((r) => ({ time: r.d, high: r.h, low: r.l, close: r.c }))) : [];
  let chart, cur = 3;
  const off = intra?.gmtoffset || 0;
  const bars = (arr) => arr.map(([t, o, h, l, c]) => ({ time: t + off, open: o, high: h, low: l, close: c }));
  const dailyBars = daily.map((r) => ({ time: r.d, open: r.o, high: r.h, low: r.l, close: r.c }));
  const sw = (v) => `<i class="sw" style="background:var(${v})"></i>`;

  function draw(i) {
    cur = i;
    if (chart) { charts.splice(charts.indexOf(chart), 1); chart.remove(); }
    const isIntra = i < 3 && !!intra;
    chart = makeChart($('.chart', card), isIntra);
    // 指標用完整序列計算（均線需要前 20 根暖身），再裁成要顯示的區間
    let full = dailyBars, from = null, show = 250;
    if (isIntra) {
      full = bars(i === 2 ? intra.h1 : intra.m5);
      if (i === 0) {  // 1D：最近一個交易日
        const day = (b) => Math.floor(b.time / 86400);
        from = full.find((b) => day(b) === day(full[full.length - 1])).time;
      }
    }
    const ind = indicators(full);
    const cut = (arr) => from == null ? arr : arr.filter((r) => r.time >= from);
    const data = cut(full);
    const showJ = on.wj && !isIntra;  // 週 J 只在日線圖顯示
    const low = on.bias && showJ ? 0.44 : on.bias || showJ ? 0.26 : 0.06;
    $('.chart', card).style.height = showJ ? '440px' : '';
    const series = chart.addCandlestickSeries(candleOpts());
    series.priceScale().applyOptions({ scaleMargins: { top: 0.06, bottom: low } });
    series.setData(data);
    const line = (rows, color, opt = {}) => {
      const s = chart.addLineSeries({ color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false,
        crosshairMarkerVisible: false, ...opt });
      s.setData(cut(rows));
      return s;
    };
    const S = {};
    if (on.bb) {
      S.up = line(ind.up, css('--bb'), { lineStyle: 2 });
      S.lo = line(ind.lo, css('--bb'), { lineStyle: 2 });
    }
    if (on.ma) {
      S.ma5 = line(ind.ma5, css('--ma5'));
      S.ma10 = line(ind.ma10, css('--ma10'));
      S.ma20 = line(ind.ma20, css('--ma20'), { lineWidth: 2 });
    }
    if (on.bias) {  // 獨立刻度，畫在下方 20% 的副圖
      S.bias = chart.addHistogramSeries({ priceScaleId: 'bias', priceLineVisible: false, lastValueVisible: false,
        priceFormat: { type: 'custom', minMove: 0.01, formatter: (x) => x.toFixed(1) + '%' } });
      chart.priceScale('bias').applyOptions({ scaleMargins: showJ ? { top: 0.6, bottom: 0.22 } : { top: 0.8, bottom: 0 } });
      S.bias.setData(cut(ind.bias).map((r) => ({ ...r, color: r.value >= 0 ? css('--up') : css('--down') })));
    }
    if (showJ) {  // 最下方副圖；25 以下為買點、100 以上停買
      S.wj = chart.addLineSeries({ priceScaleId: 'wj', color: css('--yu-j'), lineWidth: 2, priceLineVisible: false, lastValueVisible: false,
        crosshairMarkerVisible: false, priceFormat: { type: 'custom', minMove: 0.1, formatter: (x) => 'J ' + x.toFixed(0) },
        autoscaleInfoProvider: () => ({ priceRange: { minValue: -15, maxValue: 115 } }) });
      chart.priceScale('wj').applyOptions({ scaleMargins: { top: 0.82, bottom: 0.01 } });
      S.wj.setData(wjAll);
      S.wj.createPriceLine({ price: 25, color: css('--yu-buy'), lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
      S.wj.createPriceLine({ price: 100, color: css('--yu-sell'), lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
    }
    if (isIntra) chart.timeScale().fitContent(); else showLast(chart, show, data.length);

    const lastOf = (rows) => { const r = cut(rows); return r.length ? r[r.length - 1].value : null; };
    const paint = (t, b, v) => {
      const c = cls(b.close - b.open);
      legend.innerHTML = `<b>${dateOf(t)}</b>　開 ${fmt(b.open, 2)}　高 ${fmt(b.high, 2)}　低 ${fmt(b.low, 2)}　收 <b class="${c}">${fmt(b.close, 2)}</b>`;
      const parts = [];
      if (on.ma) parts.push(`${sw('--ma5')}MA5 <b>${fmt(v.ma5, 0)}</b>`, `${sw('--ma10')}MA10 <b>${fmt(v.ma10, 0)}</b>`, `${sw('--ma20')}MA20 <b>${fmt(v.ma20, 0)}</b>`);
      if (on.bb) parts.push(`${sw('--bb')}布林 <b>${fmt(v.lo, 0)} ~ ${fmt(v.up, 0)}</b>`);
      if (on.bias) parts.push(`BIAS20 <b class="${cls(v.bias)}">${v.bias == null ? '—' : sgn(v.bias, 2) + '%'}</b>`);
      if (showJ) parts.push(`${sw('--yu-j')}週J <b style="color:var(${v.wj < 25 ? '--yu-buy' : v.wj > 100 ? '--yu-sell' : '--ink'})">${v.wj == null ? '—' : fmt(v.wj, 1)}</b>${v.wj < 25 ? '（<25 買點）' : v.wj > 100 ? '（>100 停買）' : ''}`);
      legend2.innerHTML = parts.join('　');
    };
    const def = () => paint(data[data.length - 1].time, data[data.length - 1],
      { ma5: lastOf(ind.ma5), ma10: lastOf(ind.ma10), ma20: lastOf(ind.ma20), up: lastOf(ind.up), lo: lastOf(ind.lo), bias: lastOf(ind.bias), wj: wjAll.length ? wjAll[wjAll.length - 1].value : null });
    def();
    chart.subscribeCrosshairMove((p) => {
      const b = p.time && p.seriesData.get(series);
      if (!b) return def();
      const g = (k) => (S[k] && p.seriesData.get(S[k]) ? p.seriesData.get(S[k]).value : null);
      paint(p.time, b, { ma5: g('ma5'), ma10: g('ma10'), ma20: g('ma20'), up: g('up'), lo: g('lo'), bias: g('bias'), wj: g('wj') });
    });
  }
  tabs($('.tabs.range', card), ['1D', '5D', '1M', '1Y'], draw, 3);
  $('.toggles', card).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    on[b.dataset.k] = !on[b.dataset.k];
    b.setAttribute('aria-pressed', on[b.dataset.k]);
    draw(cur);
  });
  draw(3);
}

/* ---------- 通用：tab 切換的日資料圖 ---------- */
// views: [{label, rows:[{time,value}], type:'hist'|'line', unit, digits, signed}]
function seriesCard(el, { title, date, top = '', views, note = '', show = 120 }) {
  el.innerHTML = `
    <div class="card-head"><h2>${esc(title)}</h2><span class="tag">${date ? '資料日 ' + date.replaceAll('-', '/') : ''}</span></div>
    ${top}
    <div class="tabs"></div>
    <div class="legend"></div>
    <div class="chart"></div>
    ${note ? `<p class="note">${note}</p>` : ''}`;
  const legend = $('.legend', el);
  let chart;
  function draw(i) {
    const v = views[i];
    if (chart) { charts.splice(charts.indexOf(chart), 1); chart.remove(); }
    chart = makeChart($('.chart', el));
    const up = css('--up'), down = css('--down');
    let s;
    const pf = { type: 'custom', minMove: 1 / 10 ** (v.digits || 0), formatter: (x) => fmt(x, v.digits || 0) };
    if (v.type === 'line') {
      s = chart.addLineSeries({ color: css('--accent'), lineWidth: 2, priceLineVisible: false, priceFormat: pf });
      s.setData(v.rows);
      (v.lines || []).forEach((y) => s.createPriceLine({ price: y, color: css('--axis'), lineWidth: 1, lineStyle: 2, axisLabelVisible: false }));
    } else {
      s = chart.addHistogramSeries({ priceLineVisible: false, priceFormat: pf, color: css('--accent') });
      s.setData(v.signed === false ? v.rows : v.rows.map((r) => ({ ...r, color: r.value >= 0 ? up : down })));
    }
    showLast(chart, show, v.rows.length);
    const def = () => {
      const r = v.rows[v.rows.length - 1];
      legend.innerHTML = r ? `<b>${dateOf(r.time)}</b>　${esc(v.label)} <b>${v.signed === false || v.type === 'line' ? fmt(r.value, v.digits) : sgn(r.value, v.digits)}</b> ${v.unit || ''}` : '';
    };
    def();
    chart.subscribeCrosshairMove((p) => {
      const b = p.time && p.seriesData.get(s);
      if (!b) return def();
      const val = v.signed === false || v.type === 'line' ? fmt(b.value, v.digits) : sgn(b.value, v.digits);
      const c = v.signed === false || v.type === 'line' ? '' : cls(b.value);
      legend.innerHTML = `<b>${dateOf(p.time)}</b>　${esc(v.label)} <b class="${c}">${val}</b> ${v.unit || ''}`;
    });
  }
  if (views.length > 1) tabs($('.tabs', el), views.map((v) => v.label), draw); else $('.tabs', el).remove();
  draw(0);
}
const pick = (rows, f) => rows.map((r) => ({ time: r.d, value: f(r) })).filter((r) => r.value != null && !Number.isNaN(r.value));
const tile = (k, n, u = '', s = '', c = '') => `<div class="tile"><div class="k">${k}</div><div class="n ${c}">${n}<span class="u">${u}</span></div>${s ? `<div class="s">${s}</div>` : ''}</div>`;
function rolling(rows, f, n) {
  const out = [];
  let sum = 0;
  const vals = rows.map((r) => f(r) || 0);
  vals.forEach((v, i) => { sum += v; if (i >= n) sum -= vals[i - n]; if (i >= n - 1) out.push({ time: rows[i].d, value: +sum.toFixed(2) }); });
  return out;
}

/* ---------- 2. 恐懼貪婪 ---------- */
function gauge(score, rating) {
  const c = score < 45 ? 'style="color:var(--fear2)"' : score > 55 ? 'style="color:var(--greed2)"' : '';
  return `<div class="gauge-row"><span class="score">${fmt(score, 0)}</span><span class="rating" ${c}>${esc(rating || '')}</span></div>
    <div class="meter"><div class="track"><i></i><i></i><i></i><i></i><i></i></div>
      <div class="pin" style="left:${Math.max(0, Math.min(100, score))}%"></div>
      <div class="labels"><span>0 極度恐懼</span><span>50 中性</span><span>極度貪婪 100</span></div></div>`;
}
function fearCards(sum, twn, cnn, cnnNow, vix, vixUs) {
  const zh = { 'extreme fear': '極度恐懼', fear: '恐懼', neutral: '中性', greed: '貪婪', 'extreme greed': '極度貪婪' };
  const t = sum?.twn_fear, v = sum?.vixtwn;
  if (t && twn) {
    const comps = Object.entries(t.components || {}).map(([k, x]) =>
      `<div class="row"><span>${esc(k)}</span><div class="bar"><i style="width:${x}%"></i></div><span>${fmt(x, 0)}</span></div>`).join('');
    seriesCard($('#fear-twn'), {
      title: '台股恐懼貪婪指數（自編）', date: t.date,
      top: gauge(t.score, t.rating) + `<div class="tiles">
        ${tile('前一日', fmt(t.prev, 0))}${tile('一週前', fmt(t.week_ago, 0))}
        ${v ? tile('VIXTWN 波動率', fmt(v.value, 2), '', `日 ${sgn(v.chg1d, 2)}／5日 ${sgn(v.chg5d, 2)}`) : ''}
        ${sum.pcr ? tile('P/C 未平倉比', fmt(sum.pcr.pc_oi, 1), '%') : ''}</div>
        <div class="comps">${comps}</div>`,
      views: [
        { label: '恐懼貪婪指數', type: 'line', rows: pick(twn, (r) => r.score), digits: 1, lines: [25, 75] },
        { label: 'VIXTWN', type: 'line', rows: pick(vix || [], (r) => r.vix), digits: 2 },
      ],
      note: '台灣沒有官方恐懼貪婪指數；此為自編：各因子取近一年百分位後平均（條狀越長越偏貪婪）。VIXTWN 為期交所臺指選擇權波動率指數，越高越恐慌。',
    });
  }
  if (cnnNow && cnn) {
    const names = { market_momentum_sp500: '股價動能 (S&P500)', stock_price_strength: '股價強度', stock_price_breadth: '市場廣度',
      put_call_options: 'Put/Call 選擇權', market_volatility_vix: '波動率 VIX', junk_bond_demand: '垃圾債需求', safe_haven_demand: '避險需求' };
    const comps = Object.entries(names).filter(([k]) => cnnNow.components?.[k]).map(([k, n]) =>
      `<div class="row"><span>${n}</span><div class="bar"><i style="width:${cnnNow.components[k].score}%"></i></div><span>${fmt(cnnNow.components[k].score, 0)}</span></div>`).join('');
    seriesCard($('#fear-cnn'), {
      title: 'CNN 恐懼與貪婪指數（美股）', date: (cnnNow.timestamp || '').slice(0, 10),
      top: gauge(cnnNow.score, zh[cnnNow.rating] || cnnNow.rating) + `<div class="tiles">
        ${tile('前一日', fmt(cnnNow.previous_close, 0))}${tile('一週前', fmt(cnnNow.previous_1_week, 0))}
        ${tile('一個月前', fmt(cnnNow.previous_1_month, 0))}${tile('一年前', fmt(cnnNow.previous_1_year, 0))}
        ${sum?.vix_us ? tile('VIX 指數 (CBOE)', fmt(sum.vix_us.value, 2), '', `日 ${sgn(sum.vix_us.chg1d, 2)}／5日 ${sgn(sum.vix_us.chg5d, 2)}・近一年第 ${fmt(sum.vix_us.pct_rank_1y)} 百分位`) : ''}</div>
        <div class="comps">${comps}</div>`,
      views: [
        { label: 'CNN Fear & Greed', type: 'line', rows: pick(cnn, (r) => r.score), digits: 1, lines: [25, 75] },
        ...(vixUs?.length ? [{ label: 'VIX 指數', type: 'line', rows: pick(vixUs, (r) => r.vix), digits: 2, lines: [20, 30] }] : []),
      ],
      note: 'VIX 為 CBOE 波動率指數（INDEXCBOE: VIX），由 S&P 500 選擇權推算未來 30 天預期波動；一般 20 以上偏緊張、30 以上屬恐慌。',
    });
  }
}

/* ---------- 3. 法人 / 期貨 ---------- */
function instCard(sum, inst) {
  const s = sum?.institutional;
  if (!s || !inst?.length) return;
  const st = s.foreign_streak;
  seriesCard($('#inst'), {
    title: '三大法人買賣超（上市）', date: s.date,
    top: `<div class="tiles">
      ${tile('外資', sgn(s.foreign, 1), '億', Math.abs(st) >= 2 ? `連 ${Math.abs(st)} 日${st > 0 ? '買超' : '賣超'}` : '', cls(s.foreign))}
      ${tile('投信', sgn(s.trust, 1), '億', '', cls(s.trust))}
      ${tile('自營商', sgn(s.dealer, 1), '億', '', cls(s.dealer))}
      ${tile('合計', sgn(s.total, 1), '億', '', cls(s.total))}
      ${tile('外資近10日合計', sgn(s.foreign_10d, 1), '億', `5日 ${sgn(s.foreign_5d, 0)}／20日 ${sgn(s.foreign_20d, 0)}`, cls(s.foreign_10d))}</div>`,
    views: [
      { label: '外資', rows: pick(inst, (r) => r.foreign), unit: '億', digits: 1 },
      { label: '外資10日累計', rows: rolling(inst, (r) => r.foreign, 10), unit: '億', digits: 1 },
      { label: '投信', rows: pick(inst, (r) => r.trust), unit: '億', digits: 1 },
      { label: '自營商', rows: pick(inst, (r) => r.dealer), unit: '億', digits: 1 },
      { label: '合計', rows: pick(inst, (r) => r.total), unit: '億', digits: 1 },
    ],
  });
}
function futCard(sum, fut) {
  const s = sum?.futures;
  if (!s || !fut?.length) return;
  seriesCard($('#fut'), {
    title: '外資台指期貨未平倉', date: s.date,
    top: `<div class="tiles">
      ${tile('外資淨未平倉', sgn(s.foreign_net), '口', `近一年第 ${fmt(s.pct_rank_1y)} 百分位`, cls(s.foreign_net))}
      ${tile('日變動', sgn(s.chg1d), '口', '', cls(s.chg1d))}
      ${tile('5日變動', sgn(s.chg5d), '口', '', cls(s.chg5d))}
      ${tile('多單／空單', `${fmt(s.foreign_long)}`, '口', `空單 ${fmt(s.foreign_short)} 口`)}
      ${tile('投信淨額', sgn(s.trust_net), '口', `自營 ${sgn(s.dealer_net)} 口`)}</div>`,
    views: [
      { label: '外資淨未平倉', rows: pick(fut, (r) => r.f_net), unit: '口' },
      { label: '投信', rows: pick(fut, (r) => r.t_net), unit: '口' },
      { label: '自營商', rows: pick(fut, (r) => r.d_net), unit: '口' },
    ],
    note: '臺股期貨（大台 TXF）多空未平倉口數淨額；正值＝淨多單，負值＝淨空單。',
  });
}

/* ---------- 4. 融資 / 量能 ---------- */
function marginCard(sum, mar) {
  const s = sum?.margin;
  if (!s || !mar?.length) return;
  const row = (n, x) => x ? `<tr><td>${n}</td><td>${fmt(x.buy)}</td><td>${fmt(x.sell)}</td><td>${fmt(x.redeem)}</td>
    <td class="${cls(x.chg)}"><b>${sgn(x.chg)}</b></td><td>${fmt(x.bal)}</td><td>${fmt(x.amt, 1)}</td><td class="${cls(x.amt_chg)}">${sgn(x.amt_chg, 1)}</td>
    <td><b>${x.mr == null ? '—' : fmt(x.mr, 1) + '%'}</b>${x.mr != null && x.mr_prev != null ? ` <span class="tag">${sgn(x.mr - x.mr_prev, 1)}</span>` : ''}</td></tr>` : '';
  const d = (p) => (r) => r[p + '_bal'] != null && r[p + '_prev'] != null ? r[p + '_bal'] - r[p + '_prev'] : null;
  seriesCard($('#margin'), {
    title: '上市櫃融資', date: s.date,
    top: `<div class="xscroll"><table class="mini"><thead><tr><th>單位：張</th><th>買進</th><th>賣出</th><th>現償</th><th>增減</th><th>餘額</th><th>金額(億)</th><th>金額增減</th><th>維持率</th></tr></thead>
      <tbody>${row('上市', s.tse)}${row('上櫃', s.otc)}</tbody></table></div>`,
    views: [
      { label: '上市融資餘額', type: 'line', rows: pick(mar, (r) => r.tse_amt), unit: '億', digits: 1 },
      { label: '上市增減', rows: pick(mar, d('tse')), unit: '張' },
      { label: '上櫃融資餘額', type: 'line', rows: pick(mar, (r) => r.otc_amt), unit: '億', digits: 1 },
      { label: '上櫃增減', rows: pick(mar, d('otc')), unit: '張' },
      { label: '上市維持率', type: 'line', rows: pick(mar, (r) => r.tse_mr), unit: '%', digits: 1, lines: [130] },
      { label: '上櫃維持率', type: 'line', rows: pick(mar, (r) => r.otc_mr), unit: '%', digits: 1, lines: [130] },
    ],
    note: '融資維持率來源：凱基證券大盤動態（MoneyDJ）。個股維持率低於 130% 會被追繳，大盤值越接近 130% 代表斷頭賣壓風險越高。',
  });
}
function turnoverCard(sum, to) {
  const s = sum?.turnover;
  if (!s || !to?.length) return;
  seriesCard($('#turnover'), {
    title: '上市成交金額（量能）', date: s.date,
    top: `<div class="tiles">
      ${tile('成交金額', fmt(s.amt), '億', `前一日 ${fmt(s.prev)} 億`)}
      ${tile('對20日均量', sgn(s.vs_avg20, 1), '%', s.vs_avg20 > 10 ? '放量' : s.vs_avg20 < -10 ? '量縮' : '持平')}
      ${tile('5日均量', fmt(s.avg5), '億')}${tile('20日均量', fmt(s.avg20), '億')}</div>`,
    views: [{ label: '成交金額', rows: pick(to, (r) => r.amt), unit: '億', signed: false }],
  });
}

/* ---------- 5. 美國資金水池 / 利率預期 ---------- */
function usLiqCard(us, liq) {
  const el = $('#usliq');
  if (!liq?.length || !us || !us.tga) {
    el.innerHTML = '<div class="card-head"><h2>美國資金水池</h2></div><p class="note">尚無資料。</p>';
    return;
  }
  const t = (k, name, d = 0, unit = '十億') => {
    const x = us[k];
    if (!x) return '';
    return tile(name, fmt(x.value, d), unit, `1週 ${sgn(x.chg7d, d)}／4週 ${sgn(x.chg28d, d)}・${x.date.slice(5).replace('-', '/')}`);
  };
  const v = (k, label, unit, digits = 0, extra = {}) => ({ label, type: 'line', rows: pick(liq, (r) => r[k]), unit, digits, ...extra });
  const views = [
    v('net', '淨流動性', '十億美元'), v('tga', 'TGA', '十億美元'), v('rrp', 'ON RRP', '十億美元', 1),
    v('res', '準備金', '十億美元'), v('mmf', '貨幣基金', '十億美元'),
    v('spread', 'SOFR−IORB', 'bp', 1, { lines: [0] }), v('srp', '常備回購', '十億美元', 2),
  ].filter((x) => x.rows.length > 1);
  seriesCard(el, {
    title: '美國資金水池', date: us.rrp?.date || us.tga.date,
    top: `<div class="tiles">
      ${t('net', '淨流動性')}${t('tga', 'TGA 財政部帳戶')}${t('rrp', 'ON RRP 逆回購', 1)}${t('res', '銀行準備金')}
      ${t('mmf', '貨幣基金(月)')}${t('spread', 'SOFR−IORB', 1, 'bp')}${t('srp', '常備回購用量', 2)}</div>`,
    views, show: 260,
    note: '單位：十億美元。淨流動性＝Fed 總資產 − TGA − ON RRP。TGA 上升會抽走銀行體系資金，ON RRP 下降代表資金釋出；SOFR 高於 IORB 且持續擴大代表隔夜融資趨緊。準備金與 Fed 總資產為週資料（週三），貨幣基金為月資料。來源：美國財政部、紐約聯儲、聯準會 H.4.1、財政部金融研究辦公室。',
  });
}
function fedwatchCard(fw) {
  const el = $('#fedwatch');
  if (!fw?.meetings?.length) {
    el.innerHTML = '<div class="card-head"><h2>FedWatch 利率預期</h2></div><p class="note">尚無資料。</p>';
    return;
  }
  const [lo, hi] = fw.target;
  const n = fw.meetings[0], l = fw.meetings[fw.meetings.length - 1];
  const pc = (x) => (x * 100).toFixed(x > 0.995 || x < 0.005 ? 1 : 0) + '%';
  const bounds = [...new Set(fw.meetings.flatMap((m) => m.dist.filter((d) => d.p >= 0.01).map((d) => d.lo)))].sort((a, b) => a - b);
  const head = bounds.map((b) => `<th class="${b === lo ? 'cur' : ''}">${b.toFixed(2)}–${(b + 0.25).toFixed(2)}</th>`).join('');
  const body = fw.meetings.map((m) => {
    const cells = bounds.map((b) => {
      const d = m.dist.find((x) => x.lo === b);
      const p = d ? d.p : 0;
      return `<td style="background:color-mix(in srgb, var(--accent) ${Math.round(p * 85)}%, transparent)">${p >= 0.005 ? Math.round(p * 100) + '%' : ''}</td>`;
    }).join('');
    return `<tr><td>${m.date.replaceAll('-', '/')}</td>${cells}<td><b>${m.implied.toFixed(2)}%</b></td></tr>`;
  }).join('');
  const moves = (l.implied - fw.start_rate) * 100;
  const lead = n.cum.hike >= n.cum.hold && n.cum.hike >= n.cum.cut ? ['升息', n.cum.hike, 'up']
    : n.cum.cut >= n.cum.hold ? ['降息', n.cum.cut, 'down'] : ['維持不變', n.cum.hold, 'flat'];
  seriesCard(el, {
    title: 'FedWatch 利率預期', date: fw.generated.slice(0, 10),
    top: `<div class="tiles">
      ${tile('目前目標區間', `${lo.toFixed(2)}–${hi.toFixed(2)}`, '%', fw.effr ? `EFFR ${fw.effr.toFixed(2)}%` : '')}
      ${tile(`下次會議 ${n.date.slice(5).replace('-', '/')}`, pc(lead[1]), '', `最可能：${lead[0]}`, lead[2])}
      ${tile('升／持平／降', `${pc(n.cum.hike)}／${pc(n.cum.hold)}／${pc(n.cum.cut)}`, '', '下次會議')}
      ${tile(`至 ${l.date.slice(0, 7).replace('-', '/')} 累計`, sgn(moves, 0), 'bp', `約 ${sgn(moves / 25, 1)} 碼・隱含 ${l.implied.toFixed(2)}%`, cls(moves))}</div>
      <div class="xscroll"><table class="mini fw"><thead><tr><th>會議日</th>${head}<th>隱含利率</th></tr></thead><tbody>${body}</tbody></table></div>`,
    views: [{ label: '會後隱含利率路徑', type: 'line', rows: fw.meetings.map((m) => ({ time: m.date, value: m.implied })), unit: '%', digits: 2 }],
    show: 20,
    note: '表格為各次 FOMC 會後目標利率落在各區間的機率（粗框為目前區間）。由 CBOT 30 天期聯邦資金利率期貨價格，依 CME FedWatch 的算法自行推算；CME 網站無法直接抓取，數字可能與官方 FedWatch 略有出入。2027 年會議日為 Fed 暫定時程。',
  });
}

function fxCard(us, fx) {
  const el = $('#fx');
  const f = us?.fx;
  if (!fx?.length || !f) { el.innerHTML = '<div class="card-head"><h2>匯率</h2></div><p class="note">尚無資料。</p>'; return; }
  const t = (k, name, d) => {
    const x = f[k];
    if (!x) return '';
    return tile(name, fmt(x.value, d), '', `<span class="${cls(x.chg1d)}">日 ${sgn(x.chg1d, 2)}%</span>／5日 ${sgn(x.chg5d, 2)}%／20日 ${sgn(x.chg20d, 2)}%<br>近一年 ${fmt(x.low_1y, d)} ~ ${fmt(x.high_1y, d)}`);
  };
  const v = (k, label, digits) => ({ label, type: 'line', rows: pick(fx, (r) => r[k]), digits });
  seriesCard(el, {
    title: '美元指數與匯率', date: f.usdtwd?.date || f.dxy?.date,
    top: `<div class="tiles">${t('dxy', '美元指數 DXY', 2)}${t('usdtwd', '美元兌台幣 USD/TWD', 3)}${t('usdjpy', '美元兌日圓 USD/JPY', 2)}</div>`,
    views: [v('dxy', '美元指數', 2), v('usdtwd', 'USD/TWD', 3), v('usdjpy', 'USD/JPY', 2)].filter((x) => x.rows.length > 1),
    show: 250,
    note: '數值上升＝美元升值（台幣、日圓貶值）。台幣貶值常伴隨外資匯出。來源：Yahoo Finance，日收盤。',
  });
}

/* ---------- 市場廣度：騰落線 ---------- */
const BREADTH_RULES = [
  '指數與騰落線同步上揚並同創新高：續漲的可能性大。',
  '指數與騰落線同步下挫並同創新低：後市仍偏弱。',
  '指數尚未越過前波高點，騰落線已先創新高：上漲動能充沛，指數有機會跟進創高。',
  '指數尚未跌破前波低點，騰落線已先創新低：下跌力道強，指數有機會跟著破底。',
  '負背離：指數仍在上揚，騰落線卻由高檔下滑。個股跌多漲少，是回檔前的徵兆。',
  '正背離：指數仍在下挫，騰落線卻由低檔翻升。多數個股已回穩，是回升前的徵兆。',
  '指數反彈越過前波高點，騰落線卻未過前高：反彈力道不足，有作頭的可能。',
  '指數回跌破前波低點，騰落線卻未破前低：抗跌力道轉強，有打底的可能。',
];
// 騰落指標短評的標題列與內文（AI 短評卡片與騰落線卡片共用）
function breadthHead(b, note, mid = '') {
  return `<div class="yu-head"><i class="lamp big ${lampOf(b?.light)}" title="${LAMP_ZH[lampOf(b?.light)]}"></i><b>騰落指標短評</b>
      <span class="verdict">${esc(b?.verdict || '尚無判讀')}</span>${b?.light === 'green' ? ' 🟢' : ''}${b?.partial ? '<span class="tag">歷史累積中，僅供參考</span>' : ''}
      ${note ? `<span class="tag">${note.source === 'rule-based' ? '規則式摘要' : esc(note.source)}・資料日 ${esc(note.date || '').replaceAll('-', '/')}</span>` : ''}</div>${mid}
    ${note?.text ? `<p>${esc(note.text).replace(/^【(.+?)】/, '<b>【$1】</b>')}</p>` : ''}`;
}
function vixAiCard(sum) {
  const v = sum?.vix_lamp, el = $('#vix-ai');
  if (!v || !el) return;
  el.hidden = false;
  el.innerHTML = `<div class="yu-head"><i class="lamp big ${lampOf(v.light)}" title="${LAMP_ZH[lampOf(v.light)]}"></i><b>美股 VIX 燈號</b>
      <span class="verdict">${esc(v.verdict)}</span>${v.light === 'green' ? ' 🟢' : ''}
      <span class="tag">收盤高於 ${v.threshold} 亮綠燈，其餘橙燈・資料日 ${esc(v.date).replaceAll('-', '/')}・近一年亮綠燈 ${v.days_green_1y} 日${v.last_green ? '（最近一次 ' + v.last_green.replaceAll('-', '/') + '）' : ''}</span></div>`;
}
function breadthAiCard(sum, com) {
  const b = sum?.breadth, el = $('#breadth-ai');
  if (!b || !el) return;
  el.hidden = false;
  el.innerHTML = breadthHead(b, com?.breadth, `<div class="chips">
    <span class="chip">上漲比例 <b>${fmt(b.ratio, 1)}%</b></span>
    <span class="chip">5 日平均 <b>${b.ratio_avg5 == null ? '—' : fmt(b.ratio_avg5, 1) + '%'}</b></span>
    <span class="chip">上漲／下跌 <b>${fmt(b.up)}／${fmt(b.down)}</b> 家</span>
    <span class="chip">漲停／跌停 <b>${fmt(b.up_limit)}／${fmt(b.down_limit)}</b> 家</span>
    <a class="chip" href="#adl" style="text-decoration:none">看騰落線圖表 ↓</a></div>`);
}
function adlCard(adl, twDaily, sum, com) {
  const el = $('#adl');
  if (!el) return;
  if (!adl?.length) { el.previousElementSibling?.remove(); el.remove(); return; }
  adl.forEach((r) => { const t = r.up + r.down + (r.flat || 0); r.ratio = t ? r.up / t * 100 : null; });
  const last = adl[adl.length - 1], prev = adl[adl.length - 2], n = adl.length;
  const avg = (k) => n >= k ? adl.slice(-k).reduce((a, r) => a + r.ratio, 0) / k : null;
  const pc = (x) => x == null ? '—' : `<span class="${x >= 50 ? 'up' : 'down'}">${fmt(x, 2)}</span>`;
  const b = sum?.breadth, note = com?.breadth;
  const ohlc = new Map((twDaily || []).map((r) => [r.d, r]));
  const days = adl.filter((r) => ohlc.has(r.d));
  const by = new Map(days.map((r) => [r.d, r]));
  el.innerHTML = `
    <div class="card-head"><h2>騰落線 Advance-Decline Line（上市股票）</h2><span class="tag">資料日 ${last.d.replaceAll('-', '/')}</span></div>
    <div class="adl-ai">
      ${breadthHead(b, note)}
      <details><summary>怎麼看這個指標</summary>
        <p><b>算法</b>：今日騰落線＝昨日騰落線＋上漲家數−下跌家數，平盤不計。每檔股票不論股本大小都算一票，只看漲或跌、不看漲跌幅。起算日不同數值就不同，所以看的是走勢方向，不是數值大小。</p>
        <p><b>與加權指數對照的八條研判要點</b>${b?.rule ? `（目前符合第 ${b.rule} 條，已標示）` : ''}：</p>
        <ol>${BREADTH_RULES.map((t, k) => `<li${b?.rule === k + 1 ? ' class="on"' : ''}>${t}</li>`).join('')}</ol>
        <p><b>簡易看法（初階）</b>：加權指數和騰落線最好同時走強，或由騰落線領先。指數創高但騰落線沒跟上，通常是只拉特定權值股造成的假突破，多數股票其實沒走強，上漲空間有限，之後容易修正。</p>
        <p><b>簡易看法（進階）</b>：把騰落線本身當成走勢圖來看。突破前波高點是攻擊，跌破前波低點是走弱；回檔到前波高點附近有支撐，反彈到前波低點附近有壓力。整理突破、頭肩底、M 頭等型態同樣適用。圖上的虛線就是前波高點與低點。</p>
        <p><b>用途</b>：判斷市場氣氛，避免被加權指數誤導，也能知道此時選股是否容易選到強勢股。</p>
        <p><b>燈號</b>：綠＝低檔背離（第 6、8 條），可進場訊號；紅＝高檔背離（第 5、7 條），賣出訊號；橙＝其餘情況，多空不明或只是順勢，不建議據此進場或賣出。</p>
        <p><b>表格欄位</b>：上漲比例＝上漲家數／全部家數，高於 50% 代表當天多數個股上漲，3 日、5 日平均用來看廣度在擴散還是收斂；紅 K／黑 K 是收盤高於／低於開盤的家數，可分辨開低走高還是開高走低。</p>
        <p><b>限制</b>：加權指數由大型權值股主導，騰落線則每檔等權，兩者可能長時間不同步。它是輔助指標，宜搭配量能、籌碼等數據一起看。「前波高低點」以近 60 個交易日（不含最近 5 日）的極值認定。</p>
        <p class="tag">八條研判要點整理自 MoneyDJ 理財網財經百科「ADL騰落指標」；簡易看法整理自玩股網的騰落線教學文；背離的概念另參考 TradingView 說明文件。</p>
      </details>
    </div>
    <div class="xscroll"><table class="mini adl-t"><thead>
      <tr><th colspan="4">上漲比例（%）</th><th colspan="6">家數</th></tr>
      <tr><th>今日</th><th>昨日</th><th>3日平均</th><th>5日平均</th><th>上漲</th><th>漲停</th><th>紅K</th><th>下跌</th><th>跌停</th><th>黑K</th></tr></thead>
      <tbody><tr><td>${pc(last.ratio)}</td><td>${pc(prev?.ratio)}</td><td>${pc(avg(3))}</td><td>${pc(avg(5))}</td>
        <td class="up">${fmt(last.up)}</td><td class="up">${fmt(last.up_limit)}</td><td class="up">${fmt(last.red)}</td>
        <td class="down">${fmt(last.down)}</td><td class="down">${fmt(last.down_limit)}</td><td class="down">${fmt(last.black)}</td></tr></tbody></table></div>
    <div class="card-head" style="margin:6px 0 0"><div class="legend"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><div class="tabs mode"></div><div class="tabs range"></div></div></div>
    <div class="pane-t">騰落線</div><div class="chart adl-a"></div>
    <div class="pane-t adl-rel-t">近 20 日方向：<i class="sw" style="background:var(--grid)"></i>同向　<i class="sw" style="background:var(--yu-sell)"></i>負背離（指數漲、騰落線跌）　<i class="sw" style="background:var(--yu-buy)"></i>正背離（指數跌、騰落線漲）</div><div class="chart adl-d"></div>
    <div class="pane-t">淨上漲家數（上漲 − 下跌）</div><div class="chart adl-b"></div>
    <div class="adl-c-wrap"><div class="pane-t">加權指數</div><div class="chart adl-c"></div></div>
    <p class="note">上漲比例＝上漲家數／全部家數，比例愈高代表當天上漲的個股愈多。範圍為上市股票（不含 ETF、權證），漲跌與漲跌停家數取自臺灣證券交易所每日收盤行情，紅 K／黑 K 由個股開收盤價計算。騰落線自 ${adl[0].d.replaceAll('-', '/')} 起累計，歷史仍在回補時數值基準會變動。疊圖時兩條線各用自己的刻度（騰落線右軸、加權指數左軸），會依畫面範圍自動縮放，所以線與線的交叉位置沒有意義；要看的是兩條線的走向是否一致，下方色帶以近 20 個交易日的漲跌方向標出同向或背離。</p>`;
  const legend = $('.legend', el);
  const pf = { type: 'custom', minMove: 1, formatter: (x) => fmt(x, 0) };
  const mk = (sel, time) => {
    const c = makeChart($(sel, el));
    c.applyOptions({ timeScale: { visible: time, borderColor: css('--axis') }, rightPriceScale: { minimumWidth: 72, borderColor: css('--axis') } });
    return c;
  };
  const blank = { type: 'custom', minMove: 1, formatter: () => '' };
  // 疊圖時騰落線圖多一條左軸；其他圖也各放一條看不見的線佔住同樣寬度，時間軸才對得齊
  const pad = (c) => c.addLineSeries({ priceScaleId: 'left', color: 'transparent', priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, priceFormat: blank })
    .setData(days.map((r) => ({ time: r.d, value: 0 })));
  const cA = mk('.adl-a', false), cD = mk('.adl-d', false), cB = mk('.adl-b', false), cC = mk('.adl-c', true);
  [cD, cB, cC].forEach(pad);
  // 加權指數收盤線（左軸），疊在騰落線（右軸）上；兩條線各用自己的刻度
  const sIdx = cA.addLineSeries({ priceScaleId: 'left', color: css('--ink2'), lineWidth: 1, priceLineVisible: false, lastValueVisible: true, priceFormat: { type: 'custom', minMove: 1, formatter: (x) => fmt(x, 0) } });
  sIdx.setData(days.map((r) => ({ time: r.d, value: ohlc.get(r.d).c })));
  // 近 20 日方向關係色帶
  const REL = { same_up: ['同向走高', css('--grid')], same_dn: ['同向走低', css('--grid')], neg: ['負背離', css('--yu-sell')], pos: ['正背離', css('--yu-buy')] };
  const relOf = new Map();
  days.forEach((r, i) => {
    if (i < 20) return;
    const di = ohlc.get(r.d).c - ohlc.get(days[i - 20].d).c, da = r.adl - days[i - 20].adl;
    relOf.set(r.d, di > 0 && da < 0 ? 'neg' : di < 0 && da > 0 ? 'pos' : di > 0 ? 'same_up' : 'same_dn');
  });
  cD.applyOptions({ grid: { horzLines: { visible: false } }, crosshair: { horzLine: { visible: false } } });
  const sD = cD.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false, base: 0, priceFormat: blank });
  sD.priceScale().applyOptions({ scaleMargins: { top: 0.1, bottom: 0 } });
  sD.setData(days.map((r) => relOf.has(r.d) ? { time: r.d, value: 1, color: REL[relOf.get(r.d)][1] } : { time: r.d, value: 1, color: 'transparent' }));
  const sA = cA.addLineSeries({ color: css('--up'), lineWidth: 2, priceLineVisible: false, priceFormat: pf });
  sA.setData(days.map((r) => ({ time: r.d, value: r.adl })));
  // 前波高低點：近 60 個交易日（不含最近 5 日）的騰落線極值，與 analyze.py 的認定一致
  const prior = days.slice(-60, -5).map((r) => r.adl);
  let posTxt = '';
  if (days.length >= 20 && prior.length >= 10) {
    const hi = Math.max(...prior), lo = Math.min(...prior);
    sA.createPriceLine({ price: hi, color: css('--muted'), lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '前波高' });
    sA.createPriceLine({ price: lo, color: css('--muted'), lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '前波低' });
    posTxt = last.adl > hi ? '已突破前波高點（攻擊）' : last.adl < lo ? '已跌破前波低點（走弱）' : `在前波高低點之間（高 ${fmt(hi)}／低 ${fmt(lo)}）`;
  }
  $('.pane-t', el).textContent = '騰落線' + (posTxt ? '：' + posTxt : '');
  const sB = cB.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false, priceFormat: pf });
  sB.setData(days.map((r) => ({ time: r.d, value: r.net, color: r.net >= 0 ? css('--up') : css('--down') })));
  const sC = cC.addCandlestickSeries({ ...candleOpts(), priceFormat: pf });
  sC.setData(days.map((r) => { const k = ohlc.get(r.d); return { time: r.d, open: k.o, high: k.h, low: k.l, close: k.c }; }));
  const all = [cA, cD, cB, cC];
  let lock = false;
  all.forEach((c) => c.timeScale().subscribeVisibleLogicalRangeChange((r) => {
    if (lock || !r) return;
    lock = true; all.forEach((o) => { if (o !== c) o.timeScale().setVisibleLogicalRange(r); }); lock = false;
  }));
  const tkey = (t) => typeof t === 'string' ? t : `${t.year}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}`;
  const show = (d) => {
    const r = by.get(d) || last, k = ohlc.get(r.d);
    legend.innerHTML = `<b>${r.d.replaceAll('-', '/')}</b>　騰落線 <b>${fmt(r.adl)}</b>　淨上漲 <b class="${cls(r.net)}">${sgn(r.net)}</b> 家　上漲比例 <b>${fmt(r.ratio, 1)}%</b>　加權 <b>${fmt(k?.c, 0)}</b>${relOf.has(r.d) ? `　近20日 <b style="color:${relOf.get(r.d) === 'neg' ? 'var(--yu-sell)' : relOf.get(r.d) === 'pos' ? 'var(--yu-buy)' : 'inherit'}">${REL[relOf.get(r.d)][0]}</b>` : ''}`;
  };
  all.forEach((c) => c.subscribeCrosshairMove((p) => show(p.time ? tkey(p.time) : last.d)));
  const range = (i) => all.forEach((c) => showLast(c, i === 0 ? 125 : 250, days.length));
  tabs($('.tabs.range', el), ['6個月', '1年'], range);
  const paneA = $('.pane-t', el), baseTitle = paneA.textContent;
  const sw = (v) => `<i class="sw" style="background:var(${v})"></i>`;
  function mode(i) {  // 0＝疊圖（騰落線＋加權指數同一張），1＝分開
    const over = i === 0;
    all.forEach((c) => c.applyOptions({ leftPriceScale: { visible: over, minimumWidth: 64, borderColor: css('--axis') } }));
    sIdx.applyOptions({ visible: over });
    $('.adl-c-wrap', el).style.display = over ? 'none' : '';
    cB.applyOptions({ timeScale: { visible: over } });
    paneA.innerHTML = over ? `${sw('--up')}${esc(baseTitle)}（右軸）　${sw('--ink2')}加權指數（左軸）` : esc(baseTitle);
  }
  tabs($('.tabs.mode', el), ['疊圖', '分開'], (i) => { const r = cA.timeScale().getVisibleLogicalRange(); mode(i); if (r) all.forEach((c) => c.timeScale().setVisibleLogicalRange(r)); });
  mode(0); range(0); show(last.d);
}

/* ---------- 每日燈號紀錄 ---------- */
function lampLogCard(rows) {
  const el = $('#lamps');
  if (!el) return;
  if (!rows?.length) { el.previousElementSibling?.remove(); el.remove(); return; }
  const STAGE = { green: '可進場', wait: '買進區等確認', watch: '觀望', red: '停止買入' };
  const TRACKS = [['tw', '游庭澔・台股'], ['sox', '游庭澔・費半'], ['vix', '美股 VIX'], ['adl', '騰落指標']];
  const N = TRACKS.length;
  const col = { green: css('--yu-buy'), orange: css('--yu-wait'), red: css('--yu-sell') };
  const last = rows[rows.length - 1];
  const count = (k, v) => rows.filter((r) => r[k] === v).length;
  el.innerHTML = `
    <div class="card-head"><h2>每日燈號紀錄</h2><span class="tag">${rows[0].d.replaceAll('-', '/')} – ${last.d.replaceAll('-', '/')}・${rows.length} 個交易日</span></div>
    <div class="tiles">${TRACKS.map(([k, n]) => tile(n, `<i class="lamp ${lampOf(last[k])}" style="margin-right:6px"></i>${last[k] ? LAMP_ZH[lampOf(last[k])].slice(0, 2) : '—'}`, '',
      `綠 ${count(k, 'green')} 日／紅 ${count(k, 'red')} 日`)).join('')}</div>
    <div class="card-head" style="margin:6px 0 0"><div class="legend"></div><div class="tabs range"></div></div>
    <div class="pane-t">加權指數</div><div class="chart lamp-a"></div>
    <div class="lamp-strip"><div class="names">${TRACKS.map(([, n]) => `<span>${n}</span>`).join('')}</div><div class="chart lamp-b"></div></div>
    <div class="yu-filters" style="margin-top:10px"><label><input type="radio" name="lampf" value="" checked>全部</label>
      <label><input type="radio" name="lampf" value="green"><i class="lamp green"></i>只看有綠燈的日子</label>
      <label><input type="radio" name="lampf" value="red"><i class="lamp red"></i>只看有紅燈的日子</label></div>
    <div class="yu-scroll" style="max-height:420px"><table class="yu lamps"><thead><tr><th>日期</th><th>加權收盤</th><th>游庭澔・台股（週J／自高點）</th><th>游庭澔・費半（週J／自高點）</th><th>CNN</th><th>美股 VIX</th><th>騰落指標</th><th>來源</th></tr></thead><tbody></tbody></table></div>
    <p class="note">燈號：綠＝可進場訊號、橙＝注意（多空不明）、紅＝賣出訊號；灰色空白＝當時沒有資料。「當日」是每次更新當下寫入、之後不再更動的紀錄；「回推」是用現有歷史資料套用目前規則重算的結果，規則調整或歷史資料補齊後會跟著變，不代表當時實際看到的燈號。騰落指標的回推要等漲跌家數歷史補齊。非投資建議。</p>`;
  const legend = $('.legend', el), tb = $('tbody', el);
  const mk = (sel, time) => {
    const c = makeChart($(sel, el));
    c.applyOptions({ timeScale: { visible: time, borderColor: css('--axis') }, rightPriceScale: { minimumWidth: 72, borderColor: css('--axis') } });
    return c;
  };
  const cA = mk('.lamp-a', false), cB = mk('.lamp-b', true);
  const sA = cA.addAreaSeries({ lineColor: css('--ink2'), topColor: css('--wash'), bottomColor: 'transparent', lineWidth: 2, priceLineVisible: false,
    priceFormat: { type: 'custom', minMove: 1, formatter: (x) => fmt(x, 0) } });
  sA.setData(rows.map((r) => ({ time: r.d, value: r.twii })));
  cB.applyOptions({ rightPriceScale: { visible: true, minimumWidth: 72, borderColor: css('--axis'), ticksVisible: false }, grid: { horzLines: { visible: false } }, crosshair: { horzLine: { visible: false } } });
  cB.addLineSeries({ color: 'transparent', priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
    priceFormat: { type: 'custom', minMove: 1, formatter: () => '' } }).setData(rows.map((r) => ({ time: r.d, value: 0 })));  // 佔住右側座標寬度，讓兩張圖對齊
  TRACKS.forEach(([k], i) => {
    const h = cB.addHistogramSeries({ priceScaleId: 'row' + i, priceLineVisible: false, lastValueVisible: false, base: 0 });
    cB.priceScale('row' + i).applyOptions({ scaleMargins: { top: i / N + 0.04, bottom: (N - 1 - i) / N + 0.04 } });
    h.setData(rows.map((r) => ({ time: r.d, value: 1, color: col[r[k]] || css('--wash') })));
  });
  let lock = false;
  [cA, cB].forEach((c) => c.timeScale().subscribeVisibleLogicalRangeChange((r) => {
    if (lock || !r) return;
    lock = true; (c === cA ? cB : cA).timeScale().setVisibleLogicalRange(r); lock = false;
  }));
  const by = new Map(rows.map((r) => [r.d, r]));
  const tkey = (t) => typeof t === 'string' ? t : `${t.year}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}`;
  const dot = (v) => `<i class="lamp ${v ? lampOf(v) : ''}" style="width:9px;height:9px;box-shadow:none;margin:0 3px 0 8px"></i>`;
  const show = (d) => {
    const r = by.get(d) || last;
    legend.innerHTML = `<b>${r.d.replaceAll('-', '/')}</b>　加權 <b>${fmt(r.twii)}</b>` + TRACKS.map(([k, n]) => `${dot(r[k])}${n.replace('游庭澔・', '')}`).join('');
  };
  [cA, cB].forEach((c) => c.subscribeCrosshairMove((p) => show(p.time ? tkey(p.time) : last.d)));
  const range = (i) => [cA, cB].forEach((c) => showLast(c, [60, 125, 250][i], rows.length));
  tabs($('.tabs.range', el), ['3個月', '6個月', '1年'], range, 1);
  const cell = (v, t) => v ? `<i class="lamp ${lampOf(v)}" style="width:10px;height:10px;box-shadow:none;margin-right:6px"></i>${t}` : '—';
  const mkt = (r, p) => cell(r[p], `${STAGE[r[p + '_stage']] || ''}<span class="tag">　${fmt(r[p + '_j'], 1)}／${fmt(r[p + '_dd'], 1)}%</span>`);
  function paint(f) {
    const list = [...rows].reverse().filter((r) => !f || TRACKS.some(([k]) => r[k] === f));
    tb.innerHTML = list.map((r) => `<tr><td class="n">${r.d.replaceAll('-', '/')}</td><td class="n">${fmt(r.twii)}</td>
      <td>${mkt(r, 'tw')}</td><td>${mkt(r, 'sox')}</td><td class="n">${fmt(r.cnn, 0)}</td><td class="n">${cell(r.vix, fmt(r.vix_v, 1))}</td>
      <td>${cell(r.adl, (r.adl_rule ? `第 ${r.adl_rule} 條・` : '') + esc(r.adl_note || ''))}</td><td><span class="tag">${r.src === 'live' ? '當日' : '回推'}</span></td></tr>`).join('') ||
      '<tr><td colspan="8" class="tag">沒有符合的日子</td></tr>';
  }
  $('.yu-filters', el).addEventListener('change', (e) => paint(e.target.value));
  range(1); show(last.d); paint('');
}

/* ---------- AI 短評 ---------- */
function aiCard(c) {
  if (!c) return;
  $('#ai-headline').textContent = c.headline || '';
  $('#ai-body').innerHTML = (c.body || '').split('\n').filter(Boolean)
    .map((l) => `<p>${esc(l).replace(/^【(.+?)】/, '<b>【$1】</b>')}</p>`).join('');
  $('#ai-meta').textContent = `${c.generated}・${c.source === 'rule-based' ? '規則式摘要（未設定 AI 金鑰）' : c.source}`;
}

/* ---------- 游庭澔邏輯模擬：AI 短評內的一列 ---------- */
// 燈號全站統一：綠＝可進場訊號、橙＝注意（多空不明）、紅＝賣出訊號。舊資料的 yellow／gray 一律視為橙
const lampOf = (x) => x === 'green' || x === 'red' ? x : 'orange';
const LAMP_ZH = { green: '綠燈：可進場訊號', orange: '橙燈：注意，多空不明', red: '紅燈：賣出訊號' };
const LAMP_KEY = '<span class="tag">燈號：綠＝可進場訊號・橙＝注意（多空不明）・紅＝賣出訊號</span>';
function yuAiCard(sum, com) {
  const y = sum?.yu, el = $('#yu-ai');
  if (!y || !el) return;
  const mk = Object.values(y.markets).map((m) => `<div class="m ${lampOf(m.light)}">
    <div class="t"><i class="lamp ${lampOf(m.light)}" title="${LAMP_ZH[lampOf(m.light)]}"></i>${esc(m.name)}：${m.light === 'green' ? '🟢 ' : ''}${esc(m.verdict)}</div>
    <div class="d">週 J 值 ${fmt(m.j, 1)}（上週 ${fmt(m.j_prev, 1)}）｜自高點 ${fmt(m.dd, 1)}%，第 ${m.step} 個 5% 級距｜目標跌幅 ${m.target}% 已走 ${m.progress}%</div></div>`).join('');
  const chips = y.signals.map((x) => `<span class="chip ${x.state}" title="${esc(x.rule)}"><i class="lamp ${x.state === 'hit' ? 'green' : x.state === 'stop' ? 'red' : ''}"></i>${esc(x.label)} <b>${esc(x.value)}</b></span>`).join('');
  el.hidden = false;
  el.innerHTML = `<div class="yu-head"><i class="lamp big ${lampOf(y.light)}" title="${LAMP_ZH[lampOf(y.light)]}"></i><b>游庭澔邏輯模擬</b>
      <span class="verdict">${y.light === 'green' ? '🟢 ' : ''}${esc(y.verdict)}</span>
      <span class="tag">買進訊號 ${y.hits}／${y.signals.length} 項亮綠燈・依其週誌規則推算，非本人觀點</span>${LAMP_KEY}</div>
    <div class="yu-mk">${mk}</div><div class="chips">${chips}</div>
    ${com?.yu ? `<p>${esc(com.yu).replace(/^【(.+?)】/, '<b>【$1】</b>')}</p>` : ''}`;
}

/* ---------- 游庭澔近 3 年進出圖 ---------- */
function yuCard(ev, alloc, wk, twDaily) {
  const el = $('#yu');
  if (!el) return;
  if (!ev?.length || !wk?.length) { el.innerHTML = '<p class="note">尚無資料</p>'; return; }
  const TYPES = { buy: ['買股', '--yu-buy', 'arrowUp', 'belowBar'], sell: ['賣出／調節', '--yu-sell', 'arrowDown', 'aboveBar'],
    bond: ['債券進出', '--yu-bond', 'circle', 'aboveBar'], pledge: ['質押', '--yu-pledge', 'square', 'belowBar'], pause: ['停止買入', '--yu-pause', 'square', 'aboveBar'] };
  // 週線：整理檔為底，本站日 K 有的週以日 K 為準並往後延伸
  const weeks = new Map(wk.map((w) => [mondayOf(w.d), { time: w.d, value: w.c }]));
  (twDaily || []).forEach((r) => { const k = mondayOf(r.d); const w = weeks.get(k); if (w) w.value = Math.round(r.c); else weeks.set(k, { time: r.d, value: Math.round(r.c) }); });
  const line = [...weeks.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([, v]) => v);
  const timeOf = (d) => (weeks.get(mondayOf(d)) || line.filter((w) => w.time <= d).pop() || line[0]).time;
  const evs = ev.map((e) => ({ ...e, time: timeOf(e.d) }));
  const stock = [];
  (alloc || []).filter((a) => a.stock != null).forEach((a) => { const t = timeOf(a.d); if (!stock.length || stock[stock.length - 1].time !== t) stock.push({ time: t, value: a.stock, est: a.est, cash: a.cash }); });
  const shown = new Set(Object.keys(TYPES));
  let twOnly = false;
  el.innerHTML = `
    <div class="card-head"><h2>游庭澔 資產配置週誌：進出點 × 加權指數（週線）</h2><span class="tag">${evs[0].d.slice(0, 7).replace('-', '/')} – ${evs[evs.length - 1].d.replaceAll('-', '/')}・${evs.length} 筆</span></div>
    <div class="yu-filters">${Object.entries(TYPES).map(([k, t]) => `<label><input type="checkbox" checked data-k="${k}"><i class="lamp" style="background:var(${t[1]})"></i>${t[0]}</label>`).join('')}
      <label><input type="checkbox" id="yu-tw">只看台股相關（006208）</label></div>
    <div class="legend"></div>
    <div class="chart yu"></div>
    <div class="legend">股市部位 %（他自述）</div>
    <div class="chart yu-al"></div>
    <div class="yu-key"><span>▲ 買股（線下）</span><span>▼ 賣出／調節</span><span>● 債券進出</span><span>■ 質押（線下）／停止買入（線上）</span><span>編號後有「台」＝該次動到台股</span></div>
    <div class="yu-scroll"><table class="yu"><thead><tr><th>#</th><th>日期</th><th>動作</th><th>標的</th><th>當週加權</th><th>理由／觸發指標</th><th>股／債／現</th></tr></thead><tbody></tbody></table></div>
    <p class="note">資料為其會員週誌的重點整理（非原文），標記位置是該週加權指數收盤；他的主力是美股 QQQ／SOXX，台股 006208 為輔。點標記或表格列可互相對照。股市部位為他自述，2025/9 後多為文字推估。非投資建議。</p>`;
  const legend = $('.legend', el), tb = $('tbody', el);
  const chart = makeChart($('.chart', el));
  const idx = chart.addAreaSeries({ lineColor: css('--ink2'), topColor: css('--wash'), bottomColor: 'transparent', lineWidth: 2, priceLineVisible: false,
    priceFormat: { type: 'custom', minMove: 1, formatter: (x) => fmt(x, 0) } });
  idx.priceScale().applyOptions({ scaleMargins: { top: 0.1, bottom: 0.14 }, minimumWidth: 64 });
  idx.setData(line);
  // 股市部位另開一張小圖，時間軸與主圖同步
  const chart2 = makeChart($('.chart.yu-al', el));
  chart2.applyOptions({ timeScale: { visible: false } });
  chart2.addLineSeries({ visible: false, priceScaleId: 'pad' }).setData(line.map((w) => ({ time: w.time })));  // 對齊主圖的時間格
  const al = chart2.addLineSeries({ color: css('--accent'), lineWidth: 2, priceLineVisible: false, lastValueVisible: false,
    pointMarkersVisible: true, priceFormat: { type: 'custom', minMove: 1, formatter: (x) => x.toFixed(0) + '%' } });
  al.priceScale().applyOptions({ scaleMargins: { top: 0.12, bottom: 0.12 }, minimumWidth: 64 });
  al.setData(stock.map(({ time, value }) => ({ time, value })));
  chart.timeScale().fitContent();
  let lock = false;
  const sync = (a, b) => a.timeScale().subscribeVisibleLogicalRangeChange((r) => { if (lock || !r) return; lock = true; b.timeScale().setVisibleLogicalRange(r); lock = false; });
  sync(chart, chart2); sync(chart2, chart);
  chart2.timeScale().setVisibleLogicalRange(chart.timeScale().getVisibleLogicalRange());
  const vis = (e) => shown.has(e.type) && (!twOnly || e.tw);
  const tkey = (t) => typeof t === 'string' ? t : `${t.year}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}`;
  function paint() {
    idx.setMarkers(evs.filter(vis).sort((a, b) => a.time < b.time ? -1 : a.time > b.time ? 1 : 0).map((e) => ({ time: e.time, position: TYPES[e.type][3], shape: TYPES[e.type][2], color: css(TYPES[e.type][1]),
      text: e.n + (e.tw ? '台' : ''), size: e.tw ? 1.4 : 1 })));
    tb.innerHTML = evs.filter(vis).map((e) => `<tr data-n="${e.n}"><td><span class="yu-no" style="background:var(${TYPES[e.type][1]})">${e.n}</span></td>
      <td class="n">${e.d.replaceAll('-', '/')}</td><td><span class="tag">${TYPES[e.type][0]}</span><br>${esc(e.action)}</td>
      <td>${e.tw ? '<b>' + esc(e.targets) + '</b>' : esc(e.targets)}</td><td class="n">${fmt(e.twii_close)}</td><td>${esc(e.reason)}</td><td class="n">${esc(e.alloc_note || '—')}</td></tr>`).join('');
  }
  const def = () => { const w = line[line.length - 1]; legend.innerHTML = `<b>${dateOf(w.time)} 當週</b>　加權指數 <b>${fmt(w.value)}</b>　｜　滑到標記可看該次進出`; };
  const hl = (n, scroll) => {
    tb.querySelectorAll('tr.hl').forEach((r) => r.classList.remove('hl'));
    const r = tb.querySelector(`tr[data-n="${n}"]`);
    if (!r) return;
    r.classList.add('hl');
    if (scroll) { const box = $('.yu-scroll', el); box.scrollTo({ top: r.offsetTop - box.clientHeight / 2 + r.clientHeight / 2, behavior: 'smooth' }); }
  };
  chart.subscribeCrosshairMove((p) => {
    const b = p.time && p.seriesData.get(idx);
    if (!b) return def();
    const t = tkey(p.time), hits = evs.filter((e) => e.time === t && vis(e)), s = stock.find((x) => x.time === t);
    legend.innerHTML = `<b>${dateOf(p.time)} 當週</b>　加權指數 <b>${fmt(b.value)}</b>` + (s ? `　股市部位 <b>${s.est ? '≈' : ''}${s.value}%</b>${s.cash != null ? `／現金 ${s.cash}%` : ''}` : '') +
      hits.map((e) => `　<b style="color:var(${TYPES[e.type][1]})">#${e.n} ${esc(e.action)}</b>（${esc(e.targets)}）`).join('');
  });
  chart.subscribeClick((p) => { if (!p.time) return; const t = tkey(p.time); const e = evs.find((x) => x.time === t && vis(x)); if (e) hl(e.n, true); });
  tb.addEventListener('click', (ev2) => {
    const r = ev2.target.closest('tr'); if (!r) return;
    const e = evs.find((x) => x.n === +r.dataset.n); hl(e.n, false);
    const i = line.findIndex((w) => w.time === e.time);
    chart.timeScale().setVisibleLogicalRange({ from: i - 26, to: i + 26 });
  });
  $('.yu-filters', el).addEventListener('change', (e2) => {
    const c = e2.target;
    if (c.id === 'yu-tw') twOnly = c.checked; else if (c.checked) shown.add(c.dataset.k); else shown.delete(c.dataset.k);
    paint();
  });
  paint(); def();
}

/* ---------- 技術分析分頁：K 線 + 型態畫線 + 文字 ---------- */
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
function taCard(ta, daily, to) {
  const el = $('#ta'), txt = $('#ta-text');
  if (!ta || !daily?.length) { el.innerHTML = '<p class="note">尚無技術分析資料</p>'; return; }
  const COL = { bear: '--down', bull: '--up', sup: '--accent', res: '--ma10', fib: '--ma20', neutral: '--ink2' };
  const MAS = [[20, '月線', '--ma20'], [60, '季線', '--ma60'], [240, '年線', '--ma240']];
  const on = Object.fromEntries(ta.groups.map((g) => [g.k, g.on !== false]));
  on.ma = true; on.vol = true;
  const last = daily[daily.length - 1], prev = daily[daily.length - 2];
  const diff = last.c - prev.c, pct = diff / prev.c * 100;
  const bars = daily.map((r) => ({ time: r.d, open: r.o, high: r.h, low: r.l, close: r.c }));
  const amt = Object.fromEntries((to || []).map((r) => [r.d, r.amt]));
  const sma = (n) => { const out = []; let t = 0;
    bars.forEach((b, i) => { t += b.close; if (i >= n) t -= bars[i - n].close; if (i >= n - 1) out.push({ time: b.time, value: t / n }); });
    return out; };
  const ma = MAS.map(([n]) => sma(n));
  const sw = (v) => `<i class="sw" style="background:var(${v})"></i>`;
  el.innerHTML = `
    <div class="card-head">
      <div><h2>台股加權指數</h2>
        <div class="price"><span class="v">${fmt(last.c, 2)}</span>
          <span class="${cls(diff)}">${diff > 0 ? '▲' : diff < 0 ? '▼' : ''} ${fmt(Math.abs(diff), 2)}（${sgn(pct, 2)}%）</span>
          <span class="tag">${last.d.replaceAll('-', '/')}</span></div></div>
      <div class="tabs range"></div>
    </div>
    <p class="headline ta-head">${md(ta.headline)}</p>
    <div class="tabs toggles">
      ${ta.groups.map((g) => `<button type="button" data-k="${esc(g.k)}" aria-pressed="${on[g.k]}">${esc(g.name)}</button>`).join('')}
      <button type="button" data-k="ma" aria-pressed="true">均線</button>
      <button type="button" data-k="vol" aria-pressed="true">成交值</button>
    </div>
    <div class="legend"></div>
    <div class="chart ta"><div class="ta-zones"></div></div>
    <div class="yu-key">
      <span>${sw('--down')}空方型態</span><span>${sw('--up')}多方型態</span><span>${sw('--ink2')}波段結構</span>
      <span>${sw('--ma10')}壓力</span><span>${sw('--accent')}支撐</span><span>${sw('--ma20')}回檔／反彈幅度</span>
      ${MAS.map(([, name, v]) => `<span>${sw(v)}${name}</span>`).join('')}
    </div>
    <p class="note">分析基準：${esc(ta.asof)}（${esc(ta.basis)}）${ta.source ? '　撰寫：' + esc(ta.source) : ''}。圖可拖曳縮放；上方按鈕可開關各組畫線。</p>`;
  const host = $('.chart', el), zbox = $('.ta-zones', el), legend = $('.legend', el);
  const SPAN = [70, 130, 250];
  let chart, raf, span = 0;

  function draw(keep) {
    const range = keep && chart ? chart.timeScale().getVisibleLogicalRange() : null;
    cancelAnimationFrame(raf);
    if (chart) { charts.splice(charts.indexOf(chart), 1); chart.remove(); }
    chart = makeChart(host);
    chart.timeScale().applyOptions({ rightOffset: 6 });
    const series = chart.addCandlestickSeries(candleOpts());
    series.priceScale().applyOptions({ scaleMargins: { top: 0.07, bottom: on.vol ? 0.24 : 0.05 } });
    series.setData(bars);
    const shown = ta.draw.filter((d) => on[d.g]);
    const color = (d) => css(COL[d.color] || '--ink2');
    if (on.vol) {
      const v = chart.addHistogramSeries({ priceScaleId: 'vol', priceLineVisible: false, lastValueVisible: false, priceFormat: { type: 'volume' } });
      v.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
      v.setData(bars.filter((b) => amt[b.time] != null).map((b) => ({ time: b.time, value: amt[b.time],
        color: (b.close >= b.open ? css('--up') : css('--down')) + '88' })));
    }
    if (on.ma) MAS.forEach(([, , v], i) => chart.addLineSeries({ color: css(v), lineWidth: 1, priceLineVisible: false,
      lastValueVisible: false, crosshairMarkerVisible: false }).setData(ma[i]));
    shown.filter((d) => d.type === 'seg').forEach((d) => chart.addLineSeries({ color: color(d), lineWidth: d.w || 2,
      lineStyle: d.dash ? 2 : 0, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false })
      .setData(d.pts.map(([time, value]) => ({ time, value }))));
    shown.filter((d) => d.type === 'level').forEach((d) => series.createPriceLine({ price: d.price, color: color(d),
      lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: host.clientWidth < 600 ? '' : d.title || '' }));  // 窄螢幕不放文字標籤，避免蓋住 K 線
    series.setMarkers(shown.filter((d) => d.type === 'mark').sort((a, b) => a.d < b.d ? -1 : 1).map((d) => ({ time: d.d,
      position: d.pos === 'below' ? 'belowBar' : 'aboveBar', shape: d.pos === 'below' ? 'arrowUp' : 'arrowDown',
      color: color(d), text: d.text })));
    // 區間帶（壓力帶、缺口）：疊一層 DOM，跟著價格座標走
    const zones = shown.filter((d) => d.type === 'zone');
    zbox.innerHTML = zones.map((z) => `<div style="--c:${color(z)}"><span>${esc(z.title)}</span></div>`).join('');
    const place = () => {
      const w = chart.priceScale('right').width();
      zones.forEach((z, i) => {
        const a = series.priceToCoordinate(z.hi), b = series.priceToCoordinate(z.lo), n = zbox.children[i];
        if (a == null || b == null) { n.style.display = 'none'; return; }
        n.style.display = ''; n.style.top = a + 'px'; n.style.height = Math.max(3, b - a) + 'px'; n.style.right = w + 'px';
      });
      raf = requestAnimationFrame(place);
    };
    if (zones.length) place();
    const idx = Object.fromEntries(bars.map((b, i) => [b.time, i]));
    const show = (t) => {
      const i = idx[t] ?? bars.length - 1, b = bars[i], p = bars[i - 1];
      const ch = p ? (b.close / p.close - 1) * 100 : 0;
      const m = MAS.map(([n, name, v], k) => { const r = ma[k][i - n + 1]; return r ? `${sw(v)}${name} <b>${fmt(r.value)}</b>` : ''; }).join('　');
      legend.innerHTML = `${dateOf(b.time)}　開 <b>${fmt(b.open)}</b>　高 <b>${fmt(b.high)}</b>　低 <b>${fmt(b.low)}</b>　收 <b>${fmt(b.close)}</b>` +
        `　<span class="${cls(ch)}">${sgn(ch, 2)}%</span>　成交值 <b>${amt[b.time] != null ? fmt(amt[b.time]) + ' 億' : '—'}</b>　${m}`;
    };
    chart.subscribeCrosshairMove((p) => show(p.time));
    show();
    if (range) chart.timeScale().setVisibleLogicalRange(range); else showLast(chart, SPAN[span], bars.length + 4);
  }
  tabs($('.range', el), ['3 個月', '6 個月', '1 年'], (i) => { span = i; draw(false); });
  $('.toggles', el).addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    on[b.dataset.k] = !on[b.dataset.k]; b.setAttribute('aria-pressed', on[b.dataset.k]); draw(true);
  });
  draw(false);

  const lv = ta.levels || {};
  const list = (arr) => `<ul class="ta-list">${(arr || []).map((s) => `<li>${md(s)}</li>`).join('')}</ul>`;
  txt.innerHTML = `
    <div class="card ta-wide"><div class="card-head"><h2>關鍵價位與劇本</h2></div>
      <div class="ta-lv">
        <div><div class="k"><i class="sw" style="background:var(--ma10)"></i>壓力（由近到遠）</div>${list(lv.resistance)}</div>
        <div><div class="k"><i class="sw" style="background:var(--accent)"></i>支撐（由近到遠）</div>${list(lv.support)}</div>
      </div>
      <div class="ta-sc">${(ta.scenarios || []).map((s) => `<div style="--c:var(${COL[s.color] || '--ink2'})"><b>${esc(s.k)}</b><p>${md(s.t)}</p></div>`).join('')}</div>
    </div>` +
    ta.sections.map((s) => `<div class="card"><div class="card-head"><h2>${esc(s.h)}</h2></div>` +
      (s.rows ? `<div class="xscroll"><table class="mini ta-t"><thead><tr>${s.cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>` +
        s.rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('') + '</tbody></table></div>' : '') +
      list(s.items) + '</div>').join('');
}

/* ---------- main ---------- */
(async function main() {
  if (document.body.dataset.page === 'ta') {  // 分頁：大盤技術分析
    const [meta, ta, tw, to] = await Promise.all(['meta.json', 'ta.json', 'index_TWII.json', 'turnover.json'].map(load));
    $('#updated').textContent = (ta ? `分析基準：${ta.asof}` : '') + (meta ? `　指數更新：${meta.updated}（台北時間）` : '');
    taCard(ta, tw, to);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => location.reload());
    return;
  }
  if (document.body.dataset.page === 'yu') {  // 分頁：游庭澔近 3 年進出圖
    const [meta, ev, al, wk, tw] = await Promise.all(['meta.json', 'yu/events.json', 'yu/allocation.json', 'yu/twii_weekly.json', 'index_TWII.json'].map(load));
    $('#updated').textContent = meta ? `指數更新：${meta.updated}（台北時間）` : '';
    yuCard(ev, al, wk, tw);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => location.reload());
    return;
  }
  const keys = ['TWII', 'KS11', 'DJI', 'SOX'];
  const [meta, sum, com, intra, twn, cnn, cnnNow, vix, vixUs, inst, fut, mar, to, ...idx] = await Promise.all([
    'meta.json', 'summary.json', 'commentary.json', 'intraday.json', 'twn_fear.json', 'cnn_fear_greed.json', 'cnn_now.json',
    'vixtwn.json', 'vix_us.json', 'institutional.json', 'futures_oi.json', 'margin.json', 'turnover.json',
    ...keys.map((k) => `index_${k}.json`)].map(load));
  $('#updated').innerHTML = meta ? `資料更新：${esc(meta.updated)}（台北時間）` +
    (meta.errors?.length ? `　<span class="err">${meta.errors.length} 個來源更新失敗，詳見後台</span>` : '') : '尚無資料，請先執行後台抓取';
  aiCard(com);
  yuAiCard(sum, com);
  vixAiCard(sum);
  breadthAiCard(sum, com);
  keys.forEach((k, i) => { if (idx[i]?.length > 2) indexCard($('#indices'), k, idx[i], intra?.[k]); });
  fearCards(sum, twn, cnn, cnnNow, vix, vixUs);
  instCard(sum, inst);
  futCard(sum, fut);
  marginCard(sum, mar);
  turnoverCard(sum, to);
  load('adl.json').then((adl) => adlCard(adl, idx[0], sum, com));
  load('lamp_log.json').then(lampLogCard);
  Promise.all(['us_liquidity.json', 'fedwatch.json', 'us_summary.json', 'fx.json'].map(load)).then(([liq, fw, us, fx]) => { usLiqCard(us, liq); fedwatchCard(fw); fxCard(us, fx); });
  // 深淺色切換時重新整理（顏色取自 CSS 變數）
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => location.reload());
})();
