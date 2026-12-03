"""
Auktionsmarkt-Screener v3 – neue Logik aus dem Auction-Market-Check-Dashboard

Rechnet mit derselben Engine wie der Einzelwert-Check (engine.js, per Node.js):
echtes Volumenprofil, 30-%-HVN, Value-Migration, sechs Setups, Stop >= 0,5 ATR.

Zweistufig:
  1. Vorfilter: Tageskerzen (1 Jahr) für das ganze Universum plus ETFs.
  2. Tiefenprüfung: Für alle Kandidaten mit Setup und alle ETFs
     - Swing:      30-Minuten-Kerzen (yfinance liefert max. ~60 Tage)
     - Investieren: 60-Minuten-Kerzen (max. ~2 Jahre)

Ausgabe:
  screener.json – komplette Ergebnisse für das Dashboard
  screener.csv  – flache Tabelle (eine Zeile je Wert und Zeitebene), z. B. für Google Sheets
"""

import csv
import json
import os
import subprocess
import tempfile
from datetime import datetime, timezone

import pandas as pd
import yfinance as yf

ETFS = [
    ("SPY", "ETF", "S&P 500"), ("QQQ", "ETF", "Nasdaq 100"), ("IWM", "ETF", "Russell 2000"),
    ("XLB", "Sektor-ETF", "Materials"), ("XLC", "Sektor-ETF", "Communication Services"),
    ("XLE", "Sektor-ETF", "Energy"), ("XLF", "Sektor-ETF", "Financials"),
    ("XLI", "Sektor-ETF", "Industrials"), ("XLK", "Sektor-ETF", "Information Technology"),
    ("XLP", "Sektor-ETF", "Consumer Staples"), ("XLRE", "Sektor-ETF", "Real Estate"),
    ("XLU", "Sektor-ETF", "Utilities"), ("XLV", "Sektor-ETF", "Health Care"),
    ("XLY", "Sektor-ETF", "Consumer Discretionary"),
    ("GLD", "ETF", "Gold"), ("TLT", "ETF", "US-Staatsanleihen 20+ J."),
]
MAX_KANDIDATEN = 150          # Obergrenze für die Tiefenprüfung (ETFs kommen immer dazu)
VERLAUF_TAGE = 60             # Schlusskurse für die Mini-Charts
JSON_FILE = "screener.json"
CSV_FILE = "screener.csv"
HERE = os.path.dirname(os.path.abspath(__file__))

CSV_FELDER = [
    "ticker", "name", "sektor", "horizont", "basis", "stand", "kurs", "atr", "zustand",
    "balance_bars", "balance_reife", "range_tief", "range_hoch", "hvn_tief", "hvn_hoch", "poc",
    "lage", "value_trend", "ueber_seite", "ueber_hvn_tief", "ueber_hvn_hoch",
    "setup", "richtung", "status", "einstieg", "stop", "ziel", "crv", "mit_trend", "qualitaet", "verlauf",
]


def _rows(df):
    """DataFrame (Open/High/Low/Close/Volume) -> Liste von Kerzen für die Engine."""
    if df is None or df.empty:
        return []
    df = df.dropna(subset=["High", "Low", "Close"])
    out = []
    for ts, r in df.iterrows():
        ts = pd.Timestamp(ts)
        if ts.tzinfo is None:
            ts = ts.tz_localize("UTC")
        out.append({
            "t": int(ts.timestamp() * 1000),
            "o": float(r["Open"]), "h": float(r["High"]), "l": float(r["Low"]),
            "c": float(r["Close"]), "v": float(r["Volume"] or 0),
        })
    return out


def _download(tickers, **kw):
    """Batch-Download; gibt {ticker: DataFrame} zurück."""
    if not tickers:
        return {}
    raw = yf.download(tickers, auto_adjust=True, progress=False, group_by="ticker", threads=True, **kw)
    res = {}
    if raw is None or raw.empty:
        return res
    for t in tickers:
        try:
            df = raw[t] if len(tickers) > 1 else raw
            df = df.dropna(how="all")
            if not df.empty:
                res[t] = df
        except Exception:
            pass
    return res


def _engine(payload):
    """Ruft engine.js über Node auf. payload: {ticker: {swing: rows, invest: rows}}."""
    with tempfile.TemporaryDirectory() as d:
        fin, fout = os.path.join(d, "in.json"), os.path.join(d, "out.json")
        with open(fin, "w") as f:
            json.dump(payload, f)
        subprocess.run(["node", os.path.join(HERE, "amt_run.js"), fin, fout], check=True)
        with open(fout) as f:
            return json.load(f)


def _hat_setup(r):
    return bool(r) and r.get("setup") not in (None, "kein Setup")


def _best_q(res):
    return max((res.get(h) or {}).get("qualitaet", 0) for h in ("swing", "invest"))


def run(tickers, sectors, names):
    print("\n═══ Neue Logik (Auction-Market-Engine) ═══")
    etf_syms = [e[0] for e in ETFS]
    for s, sek, nm in ETFS:
        sectors.setdefault(s, sek)
        names.setdefault(s, nm)
    alle = list(dict.fromkeys(list(tickers) + etf_syms))

    print(f"  ① Vorfilter: Tageskerzen für {len(alle)} Werte ...")
    daily = _download(alle, period="1y", interval="1d")
    pass1 = _engine({t: {"swing": _rows(df), "invest": _rows(df)} for t, df in daily.items()})

    kand = [t for t, r in pass1.items() if t not in etf_syms and (_hat_setup(r.get("swing")) or _hat_setup(r.get("invest")))]
    kand.sort(key=lambda t: _best_q(pass1[t]), reverse=True)
    kand = kand[:MAX_KANDIDATEN]
    tief = list(dict.fromkeys(etf_syms + kand))
    print(f"     {len(kand)} Kandidaten mit Setup, plus {len(etf_syms)} ETFs")

    print(f"  ② Tiefenprüfung Swing: 30-Minuten-Kerzen für {len(tief)} Werte ...")
    m30 = _download(tief, period="60d", interval="30m")
    print(f"  ③ Tiefenprüfung Investieren: 60-Minuten-Kerzen für {len(tief)} Werte ...")
    h1 = _download(tief, period="730d", interval="60m")
    payload = {}
    for t in tief:
        payload[t] = {}
        if t in m30:
            payload[t]["swing"] = _rows(m30[t])
        if t in h1:
            payload[t]["invest"] = _rows(h1[t])
    pass2 = _engine(payload)

    werte = []
    for t in tief:
        eintrag = {
            "ticker": t, "name": names.get(t, t), "sektor": sectors.get(t, "—"), "etf": t in etf_syms,
            "verlauf": [], "basis": {}, "swing": None, "invest": None,
        }
        for h, basis_tief in (("swing", "30-Minuten"), ("invest", "60-Minuten")):
            r2 = (pass2.get(t) or {}).get(h)
            r1 = (pass1.get(t) or {}).get(h)
            if r2:
                eintrag[h], eintrag["basis"][h] = r2, basis_tief
            elif r1:
                eintrag[h], eintrag["basis"][h] = r1, "Tageskerzen"
        if t in daily:
            eintrag["verlauf"] = [round(float(x), 2) for x in daily[t]["Close"].dropna().tail(VERLAUF_TAGE)]
        if eintrag["swing"] or eintrag["invest"]:
            werte.append(eintrag)
    werte.sort(key=lambda w: (-_best_q(w), w["ticker"]))

    stand = max((w[h]["stand"] for w in werte for h in ("swing", "invest") if w[h]), default=None)
    ergebnis = {
        "erzeugt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "stand": stand,
        "gescannt": len(daily),
        "tiefenpruefung": len(tief),
        "quelle": "Yahoo Finance (yfinance), reguläre Handelszeit",
        "werte": werte,
    }
    with open(os.path.join(HERE, JSON_FILE), "w", encoding="utf-8") as f:
        json.dump(ergebnis, f, ensure_ascii=False, separators=(",", ":"))

    with open(os.path.join(HERE, CSV_FILE), "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=CSV_FELDER, extrasaction="ignore")
        w.writeheader()
        for e in werte:
            for h in ("swing", "invest"):
                r = e[h]
                if not r:
                    continue
                zeile = {k: (round(v, 4) if isinstance(v, float) else v) for k, v in r.items()}
                zeile.update({
                    "ticker": e["ticker"], "name": e["name"], "sektor": e["sektor"], "horizont": h,
                    "basis": e["basis"][h], "verlauf": ";".join(str(x) for x in e["verlauf"]),
                })
                w.writerow(zeile)

    n_setup = sum(1 for e in werte if _hat_setup(e["swing"]) or _hat_setup(e["invest"]))
    print(f"  ✓ {JSON_FILE} und {CSV_FILE} geschrieben: {len(werte)} Werte, davon {n_setup} mit Setup")
    return ergebnis
