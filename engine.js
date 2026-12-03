/* Auction-Market-Engine nach "Trading Without Crutches" (Tom Alexander / Don Jones AMVT).
   Reine Rechenlogik, ohne DOM. Wird als window.AMT bereitgestellt.
   WICHTIG: Diese Datei ist eine 1:1-Kopie von engine.js aus dem Auction-Market-Check-Dashboard.
   Änderungen immer an beiden Stellen gleich machen, sonst widersprechen sich Screener und Einzelcheck. */
(function (root) {
  'use strict';

  var DAY = 86400000;

  function num(x) { var n = +x; return isFinite(n) ? n : NaN; }

  function toBars(rows) {
    return (rows || []).map(function (r) {
      return { t: +new Date(r.zeit != null ? r.zeit : r.t), o: num(r.o), h: num(r.h), l: num(r.l), c: num(r.c), v: num(r.v) || 0 };
    }).filter(function (b) { return isFinite(b.t) && isFinite(b.h) && isFinite(b.l) && isFinite(b.c); })
      .sort(function (a, b) { return a.t - b.t; });
  }

  function dayKey(t) { return new Date(t).toISOString().slice(0, 10); }
  function monthKey(t) { return new Date(t).toISOString().slice(0, 7); }
  function quarterKey(t) { var d = new Date(t); return d.getUTCFullYear() + '-Q' + (Math.floor(d.getUTCMonth() / 3) + 1); }
  function weekKey(t) { // Montag der Woche (UTC)
    var d = new Date(t); var wd = (d.getUTCDay() + 6) % 7;
    return dayKey(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - wd * DAY);
  }
  var KEYS = { day: dayKey, week: weekKey, month: monthKey, quarter: quarterKey };

  // Feine Bars zu groesseren Einheiten zusammenfassen; jede Einheit behaelt ihre feinen Bars
  function aggregate(bars, unit) {
    var key = KEYS[unit], out = [], cur = null;
    bars.forEach(function (b) {
      var k = key(b.t);
      if (!cur || cur.key !== k) { cur = { key: k, t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: 0, fine: [] }; out.push(cur); }
      cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.v += b.v; cur.fine.push(b);
    });
    return out;
  }

  function atr(bars, n) {
    n = n || 14; if (bars.length < 2) return bars.length ? bars[0].h - bars[0].l : 0;
    var trs = [];
    for (var i = 1; i < bars.length; i++) {
      var p = bars[i - 1].c, b = bars[i];
      trs.push(Math.max(b.h - b.l, Math.abs(b.h - p), Math.abs(b.l - p)));
    }
    var s = trs.slice(-n); return s.reduce(function (a, x) { return a + x; }, 0) / s.length;
  }

  // Volumenprofil: Volumen jedes Bars gleichmaessig ueber seine Hoch-Tief-Spanne verteilt
  function profile(bars, lo, hi, nBins) {
    nBins = nBins || 48;
    if (!(hi > lo)) { hi = lo + Math.max(Math.abs(lo) * 0.001, 0.01); }
    var step = (hi - lo) / nBins, vol = new Array(nBins).fill(0);
    bars.forEach(function (b) {
      var bl = Math.max(b.l, lo), bh = Math.min(b.h, hi);
      if (bh < bl) return;
      var i0 = Math.min(nBins - 1, Math.max(0, Math.floor((bl - lo) / step)));
      var i1 = Math.min(nBins - 1, Math.max(0, Math.floor((bh - lo) / step)));
      var share = b.v / (i1 - i0 + 1);
      for (var i = i0; i <= i1; i++) vol[i] += share;
    });
    return { lo: lo, hi: hi, step: step, vol: vol, total: vol.reduce(function (a, x) { return a + x; }, 0) };
  }

  // High Volume Node: engste zusammenhaengende Zone um den POC mit 30 % des Volumens
  function hvn(pr, pct) {
    pct = pct || 0.30;
    var v = pr.vol, n = v.length, poc = 0;
    for (var i = 1; i < n; i++) if (v[i] > v[poc]) poc = i;
    var a = poc, b = poc, sum = v[poc], need = pr.total * pct;
    while (sum < need && (a > 0 || b < n - 1)) {
      var up = b < n - 1 ? v[b + 1] : -1, dn = a > 0 ? v[a - 1] : -1;
      if (up >= dn) { b++; sum += v[b]; } else { a--; sum += v[a]; }
    }
    return { lo: pr.lo + a * pr.step, hi: pr.lo + (b + 1) * pr.step, poc: pr.lo + (poc + 0.5) * pr.step, i0: a, i1: b };
  }

  // Range-Extreme: Rand der Range, an dem kaum Volumen gehandelt wurde
  function extremes(pr, h) {
    var v = pr.vol, n = v.length, mean = pr.total / n, cap = Math.max(1, Math.round(n * 0.2));
    var top = n - 1, k = 0;
    while (k < cap && top - 1 > h.i1 && v[top - 1] < 0.5 * mean && v[top] < 0.5 * mean) { top--; k++; }
    var bot = 0; k = 0;
    while (k < cap && bot + 1 < h.i0 && v[bot + 1] < 0.5 * mean && v[bot] < 0.5 * mean) { bot++; k++; }
    return { top: pr.lo + top * pr.step, bot: pr.lo + (bot + 1) * pr.step };
  }

  // Balance-Suche: laengstes Fenster (>= 4 Bars), das rotiert statt trendet
  function findBalance(sb, end, a) {
    var best = null, maxK = Math.min(60, end + 1);
    for (var k = 4; k <= maxK; k++) {
      var w = sb.slice(end - k + 1, end + 1), hi = -Infinity, lo = Infinity;
      w.forEach(function (b) { if (b.h > hi) hi = b.h; if (b.l < lo) lo = b.l; });
      var R = hi - lo, limit = a * Math.max(3, 1.2 * Math.sqrt(k));
      if (R > limit) continue;
      var q = Math.max(1, Math.floor(k / 4)), m1 = 0, m2 = 0;
      for (var z = 0; z < q; z++) { m1 += w[z].c; m2 += w[k - 1 - z].c; }
      if (Math.abs(m2 - m1) / q > 0.6 * R) continue;
      var mid = (hi + lo) / 2, cross = 0, side = w[0].c >= mid;
      for (var i = 1; i < w.length; i++) { var s = w[i].c >= mid; if (s !== side) { cross++; side = s; } }
      if (cross >= (k < 8 ? 1 : 2)) best = { k: k, start: end - k + 1, end: end, hi: hi, lo: lo };
    }
    return best;
  }

  function fmtLabel(unit, key) {
    if (unit === 'week') return 'KW ab ' + key.slice(8, 10) + '.' + key.slice(5, 7) + '.';
    if (unit === 'month') { var m = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez']; return m[+key.slice(5, 7) - 1] + ' ' + key.slice(2, 4); }
    if (unit === 'quarter') return key.slice(5) + ' ' + key.slice(2, 4);
    return key;
  }

  function unitProfile(u) {
    var pr = profile(u.fine, u.l, u.h, 40), h = hvn(pr);
    return { hvnLo: h.lo, hvnHi: h.hi, poc: h.poc };
  }

  var HORIZONS = {
    swing: { struct: 'day', unit: 'week', larger: 'month' },
    invest: { struct: 'week', unit: 'month', larger: 'quarter' }
  };

  var cache = { rows: null, h: null, res: null };

  function analyze(rows, horizon) {
    horizon = HORIZONS[horizon] ? horizon : 'swing';
    if (cache.rows === rows && cache.h === horizon) return cache.res;
    var res = analyzeFresh(rows, horizon);
    cache = { rows: rows, h: horizon, res: res };
    return res;
  }

  function analyzeFresh(rows, horizon) {
    var H = HORIZONS[horizon], fine = toBars(rows);
    if (fine.length < 30) return null;
    var sb = aggregate(fine, H.struct);
    if (sb.length < 12) return null;
    var n = sb.length, last = sb[n - 1], close = last.c, a = atr(sb, 14);

    // Auktionseinheiten und Value-Migration
    var units = aggregate(fine, H.unit).slice(-13).map(function (u) {
      var p = unitProfile(u);
      return { key: u.key, label: fmtLabel(H.unit, u.key), hoch: u.h, tief: u.l, schluss: u.c, hvn_tief: p.hvnLo, hvn_hoch: p.hvnHi, poc: p.poc };
    });
    units.forEach(function (u, i) {
      if (i === 0) { u.migration = '–'; return; }
      var p = units[i - 1];
      u.migration = u.hvn_tief > p.hvn_hoch ? 'höher' : u.hvn_hoch < p.hvn_tief ? 'tiefer' : 'überlappend';
    });
    units = units.slice(-12);
    var tr = units.slice(-4), score = 0;
    tr.forEach(function (u) { if (u.migration === 'höher') score++; else if (u.migration === 'tiefer') score--; });
    var valueTrend = score >= 2 ? 'aufwärts' : score <= -2 ? 'abwärts' : 'seitwärts';

    // Uebergeordnete Auktion: letzte abgeschlossene groessere Einheit
    var L = aggregate(fine, H.larger), Lref = L.length >= 2 ? L[L.length - 2] : L[L.length - 1], Lp = unitProfile(Lref);
    var largerSide = close > Lp.hvnHi ? 'über' : close < Lp.hvnLo ? 'unter' : 'im';

    // Marktzustand
    var state, bal = null, breakAgo = 0;
    var b1 = findBalance(sb, n - 2, a);
    if (b1 && close > b1.hi) { state = 'Ausbruch aufwärts'; bal = b1; breakAgo = 1; }
    else if (b1 && close < b1.lo) { state = 'Ausbruch abwärts'; bal = b1; breakAgo = 1; }
    else {
      var b0 = findBalance(sb, n - 1, a);
      if (b0) { state = 'Balance'; bal = b0; }
      else {
        for (var j = 2; j <= 4 && !bal; j++) {
          var bj = findBalance(sb, n - 1 - j, a);
          if (bj && (close > bj.hi || close < bj.lo)) { bal = bj; breakAgo = j; state = close > bj.hi ? 'Ausbruch aufwärts' : 'Ausbruch abwärts'; }
        }
        if (!bal) state = valueTrend === 'abwärts' ? 'Imbalance abwärts' : valueTrend === 'aufwärts' ? 'Imbalance aufwärts' : 'Imbalance';
      }
    }

    // Profil der aktuellen Balance (oder der letzten 20 Struktur-Bars, wenn keine Balance)
    var win = bal ? sb.slice(bal.start, bal.end + 1) : sb.slice(-20);
    var wHi = -Infinity, wLo = Infinity, wFine = [];
    win.forEach(function (b) { if (b.h > wHi) wHi = b.h; if (b.l < wLo) wLo = b.l; wFine = wFine.concat(b.fine); });
    var pr = profile(wFine, wLo, wHi, 48), h = hvn(pr), ex = extremes(pr, h);
    var buf = 0.25 * a, hvnMid = (h.lo + h.hi) / 2;

    var lage;
    if (close > wHi) lage = 'über der Range';
    else if (close < wLo) lage = 'unter der Range';
    else if (close >= ex.top) lage = 'am oberen Extrem';
    else if (close <= ex.bot) lage = 'am unteren Extrem';
    else if (close >= h.lo && close <= h.hi) lage = 'im HVN';
    else lage = close > h.hi ? 'zwischen HVN und Hoch' : 'zwischen Tief und HVN';

    // Ziele aus groesserer Struktur (Key Reference Areas)
    var kras = [];
    units.forEach(function (u) { kras.push(u.hoch, u.tief, u.hvn_tief, u.hvn_hoch); });
    L.slice(-5).forEach(function (u) { var p = unitProfile(u); kras.push(u.h, u.l, p.hvnLo, p.hvnHi); });
    function nextAbove(x) { var c = kras.filter(function (k) { return k > x + a; }).sort(function (p, q) { return p - q; }); return c.length ? c[0] : null; }
    function nextBelow(x) { var c = kras.filter(function (k) { return k < x - a; }).sort(function (p, q) { return q - p; }); return c.length ? c[0] : null; }

    var mature = bal && bal.k >= 10, inBal = state === 'Balance';
    function mk(name, dir, status, entry, stop, target, why) {
      // Stop ausserhalb des Rauschens: mindestens eine halbe ATR Abstand zum Einstieg
      if (dir === 'long' && entry - stop < 0.5 * a) stop = entry - 0.5 * a;
      if (dir === 'short' && stop - entry < 0.5 * a) stop = entry + 0.5 * a;
      var risk = dir === 'long' ? entry - stop : stop - entry, reward = dir === 'long' ? target - entry : entry - target;
      var crv = risk > 0 && reward > 0 ? reward / risk : null;
      var withTrend = dir === 'long' ? (valueTrend !== 'abwärts' && largerSide !== 'unter') : (valueTrend !== 'aufwärts' && largerSide !== 'über');
      return { setup: name, richtung: dir === 'long' ? 'Long' : 'Short', status: status, einstieg: entry, stop: stop, ziel: target, crv: crv, mit_trend: withTrend ? 'ja' : 'nein', begruendung: why };
    }
    var R = wHi - wLo, setups = [];
    setups.push(mk('Responsive Buy', 'long',
      inBal && close <= ex.bot ? 'aktiv' : inBal && close <= ex.bot + 0.5 * a ? 'in Reichweite' : '–',
      inBal && close <= ex.bot ? close : ex.bot, wLo - buf, ex.top,
      'Kauf am unteren Extrem der Balance, Stop unter dem Range-Tief, Ziel oberes Extrem.'));
    setups.push(mk('Responsive Sell', 'short',
      inBal && close >= ex.top ? 'aktiv' : inBal && close >= ex.top - 0.5 * a ? 'in Reichweite' : '–',
      inBal && close >= ex.top ? close : ex.top, wHi + buf, ex.bot,
      'Verkauf am oberen Extrem der Balance, Stop über dem Range-Hoch, Ziel unteres Extrem.'));
    var upT = nextAbove(Math.max(close, wHi)) || (wHi + R), dnT = nextBelow(Math.min(close, wLo)) || (wLo - R);
    setups.push(mk('Initiative Buy', 'long',
      state === 'Ausbruch aufwärts' ? 'aktiv' : inBal && close >= wHi - 0.5 * a ? 'in Reichweite' : '–',
      Math.max(close, wHi), h.hi - buf, upT,
      'Ausbruch über die Balance. Idee ungültig, sobald der Kurs zurück in den HVN läuft. Ziel nächste größere Referenzzone.'));
    setups.push(mk('Initiative Sell', 'short',
      state === 'Ausbruch abwärts' ? 'aktiv' : inBal && close <= wLo + 0.5 * a ? 'in Reichweite' : '–',
      Math.min(close, wLo), h.lo + buf, dnT,
      'Ausbruch unter die Balance. Idee ungültig, sobald der Kurs zurück in den HVN läuft. Ziel nächste größere Referenzzone.'));
    setups.push(mk('HVN Buy', 'long',
      inBal && mature && close > h.hi && close <= h.hi + 0.75 * a ? 'aktiv' : inBal && close >= h.lo && close <= h.hi ? 'in Reichweite' : '–',
      Math.max(close, h.hi), h.lo - buf, wHi,
      'Kurs auf der Oberseite des HVN einer reifen Balance. Stop unter dem HVN, Ziel Range-Hoch.'));
    setups.push(mk('HVN Sell', 'short',
      inBal && mature && close < h.lo && close >= h.lo - 0.75 * a ? 'aktiv' : inBal && close >= h.lo && close <= h.hi ? 'in Reichweite' : '–',
      Math.min(close, h.lo), h.hi + buf, wLo,
      'Kurs auf der Unterseite des HVN einer reifen Balance. Stop über dem HVN, Ziel Range-Tief.'));

    function q(s) { // Qualitaetspunkte 0..5
      if (s.status === '–') return 0;
      var p = s.status === 'aktiv' ? 2 : 1;
      if (s.mit_trend === 'ja') p++;
      if (s.crv != null && s.crv >= 3) p += 2; else if (s.crv != null && s.crv >= 2) p++; else if (s.crv == null || s.crv < 1) p--;
      return p;
    }
    setups.forEach(function (s) { s.qualitaet = q(s); });
    var ranked = setups.filter(function (s) { return s.status !== '–'; }).sort(function (x, y) { return y.qualitaet - x.qualitaet || (y.crv || 0) - (x.crv || 0); });
    var prim = ranked[0] || null;

    var reife = !bal ? '–' : bal.k >= 10 ? 'reif' : 'jung';
    return {
      stand: dayKey(last.t), kurs: close, atr: a,
      zustand: state, ausbruch_vor: breakAgo,
      balance_bars: bal ? bal.k : 0, balance_reife: reife,
      balance_start: bal ? dayKey(sb[bal.start].t) : null,
      range_tief: wLo, range_hoch: wHi, hvn_tief: h.lo, hvn_hoch: h.hi, poc: h.poc, hvn_mitte: hvnMid,
      extrem_oben: ex.top, extrem_unten: ex.bot, lage: lage,
      value_trend: valueTrend, uebergeordnet: fmtLabel(H.larger, Lref.key), ueber_hvn_tief: Lp.hvnLo, ueber_hvn_hoch: Lp.hvnHi, ueber_seite: largerSide,
      setups: setups, primaer: prim,
      units: units,
      profil: pr.vol.map(function (v, i) {
        var p0 = pr.lo + i * pr.step, p1 = p0 + pr.step;
        return { preis_von: p0, preis_bis: p1, volumen: v, zone: i >= h.i0 && i <= h.i1 ? 'HVN' : (p0 >= ex.top || p1 <= ex.bot) ? 'Extrem' : 'Range' };
      }),
      kerzen: sb.slice(-Math.min(n, horizon === 'swing' ? 90 : 60)).map(function (b) { return { datum: dayKey(b.t), o: b.o, h: b.h, l: b.l, c: b.c }; })
    };
  }

  function summaryRow(r) {
    if (!r) return [];
    var p = r.primaer || {};
    return [{
      stand: r.stand, kurs: r.kurs, atr: r.atr, zustand: r.zustand, balance_bars: r.balance_bars, balance_reife: r.balance_reife,
      range_tief: r.range_tief, range_hoch: r.range_hoch, hvn_tief: r.hvn_tief, hvn_hoch: r.hvn_hoch, poc: r.poc,
      extrem_oben: r.extrem_oben, extrem_unten: r.extrem_unten, lage: r.lage, value_trend: r.value_trend,
      uebergeordnet: r.uebergeordnet, ueber_hvn_tief: r.ueber_hvn_tief, ueber_hvn_hoch: r.ueber_hvn_hoch, ueber_seite: r.ueber_seite,
      setup: p.setup || 'kein Setup', richtung: p.richtung || '–', status: p.status || '–', einstieg: p.einstieg != null ? p.einstieg : null,
      stop: p.stop != null ? p.stop : null, ziel: p.ziel != null ? p.ziel : null, crv: p.crv != null ? p.crv : null, mit_trend: p.mit_trend || '–',
      qualitaet: p.qualitaet || 0
    }];
  }

  root.AMT = { toBars: toBars, aggregate: aggregate, atr: atr, profile: profile, hvn: hvn, extremes: extremes, findBalance: findBalance, analyze: analyze, summaryRow: summaryRow, HORIZONS: HORIZONS };
})(typeof window !== 'undefined' ? window : globalThis);
