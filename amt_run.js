// Führt die Dashboard-Engine (engine.js) über viele Werte aus.
// Aufruf: node amt_run.js eingabe.json ausgabe.json
// Eingabe:  { "AAPL": { "swing": [ {t,o,h,l,c,v}, ... ], "invest": [ ... ] }, ... }
// Ausgabe:  { "AAPL": { "swing": {…Zusammenfassung…} | null, "invest": … }, ... }
'use strict';
const fs = require('fs');
require('./engine.js');
const AMT = globalThis.AMT;

const [, , inFile, outFile] = process.argv;
const input = JSON.parse(fs.readFileSync(inFile, 'utf8'));
const out = {};
for (const [ticker, sets] of Object.entries(input)) {
  out[ticker] = {};
  for (const horizon of ['swing', 'invest']) {
    const rows = sets[horizon];
    if (!rows) continue;
    try {
      const row = AMT.summaryRow(AMT.analyze(rows, horizon))[0];
      out[ticker][horizon] = row || null;
    } catch (e) {
      out[ticker][horizon] = null;
    }
  }
}
fs.writeFileSync(outFile, JSON.stringify(out));
