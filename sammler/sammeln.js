// Läuft stündlich als GitHub-Aufgabe und schreibt alle Sperrungen in eine Datei: node sammler/sammeln.js <ziel.json>
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { QUELLEN, sieben } from './quellen.js';

const ALT = 'https://raw.githubusercontent.com/pikopanda/schlepperroute/daten/sperrungen.json';
const ziel = process.argv[2] || 'aus/sperrungen.json';

async function hole(url, zip) {
  const lade = () => fetch(url, { signal: AbortSignal.timeout(60000) });
  const res = await lade().catch(() => new Promise((r) => setTimeout(r, 5000)).then(lade)); // einmal wiederholen
  if (!res.ok) throw new Error('HTTP ' + res.status);
  if (!zip) return res.json();
  const datei = join(mkdtempSync(join(tmpdir(), 'sperr-')), 'daten.zip');
  writeFileSync(datei, Buffer.from(await res.arrayBuffer()));
  return JSON.parse(execFileSync('unzip', ['-p', datei, zip], { maxBuffer: 64e6 }).toString('utf8'));
}

const alt = await hole(ALT).catch(() => null);
const jetzt = new Date().toISOString(), quellen = [], sperrungen = [];
let frisch = 0;
await Promise.all(QUELLEN.filter((q) => !q.direkt).map(async (q) => {
  let stand = jetzt, liste;
  try {
    const roh = (await Promise.all(q.urls.map((u) => hole(u, q.zip)))).flatMap(q.lies);
    if (!roh.length) throw new Error('leer');
    liste = sieben(roh); frisch++;
  } catch (e) {
    // Quelle gerade nicht erreichbar: den letzten Stand behalten, höchstens zwei Tage lang.
    console.error(q.id, e.message, e.cause?.code || e.cause?.message || '');
    stand = alt?.quellen?.find((x) => x.id === q.id)?.stand;
    if (!stand || Date.now() - Date.parse(stand) > 2 * 864e5) return;
    liste = sieben(alt.sperrungen.filter((s) => s.q === q.id));
  }
  quellen.push({ id: q.id, name: q.name, lizenz: q.lizenz, link: q.link, box: q.box, stand, anzahl: liste.length });
  sperrungen.push(...liste.map((s) => ({ ...s, q: q.id })));
}));
if (!frisch) { console.error('Keine Quelle erreichbar, alte Datei bleibt stehen.'); process.exit(1); }
mkdirSync(dirname(ziel), { recursive: true });
writeFileSync(ziel, JSON.stringify({ v: 1, stand: jetzt, quellen, sperrungen }));
console.log(quellen.map((q) => `${q.name}: ${q.anzahl}`).join('\n'));
