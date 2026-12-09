'use strict';

// Test del motore del piano: regole che toccano la salute di chi corre.
// Soglie e motivi: .claude/docs/motore-coach.md. Si lanciano con `npm test`.
// Le date sono fisse e nel passato: la FC a riposo "di oggi" non entra nei calcoli.

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aac-test-'));
process.env.DB_PATH = path.join(dir, 'corse.db');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const m = require('../server');

const LUN = '2026-03-02'; // lunedì, inizio del piano
const g = (n) => m.addDays(LUN, n);

// Un atleta di prova con il suo database in memoria
function atleta(cfg = {}) {
  const db = m.apriDbUtente(':memory:');
  const ctx = {
    utente: { id: 'test', ruolo: 'utente' }, db,
    cfg: { eta: 33, programmaInizio: LUN, programmaOra: '07:00', obiettivo: 'mezza', intensita: 'equilibrata', giorniSedute: null, giorniModo: 'preferiti', ...cfg },
  };
  const insC = db.prepare("INSERT INTO attivita (id, data, distanza, tempo, fc_media, origine) VALUES (?, ?, ?, ?, ?, 'intervals')");
  const insB = db.prepare('INSERT INTO benessere (data, fc_riposo, hrv, sonno_sec) VALUES (?, ?, ?, ?) ON CONFLICT(data) DO UPDATE SET fc_riposo = excluded.fc_riposo, hrv = excluded.hrv, sonno_sec = excluded.sonno_sec');
  let n = 0;
  return {
    db,
    esegui: (fn) => m.contesto.run(ctx, fn),
    corsa: (data, { km = 4, min = 30, fc = 125 } = {}) => insC.run(`c${n++}`, data, km, min * 60, fc),
    salute: (data, { fc = 55, hrv = 50, ore = 7 } = {}) => insB.run(data, fc, hrv, ore == null ? null : Math.round(ore * 3600)),
    programma(oggi) { return this.esegui(() => m.costruisciProgramma(oggi)); },
  };
}

// ---- Zone cardiache ----------------------------------------------------------

test('zone: percentuali della FC max senza FC a riposo', () => {
  atleta().esegui(() => {
    assert.equal(m.fcMaxTanaka(33), 185);
    assert.deepEqual(m.soglieZone(185, null), [92, 111, 129, 148, 166]);
  });
});

test('zone: Karvonen con la corsa facile mai oltre l’80% della FC max', () => {
  atleta().esegui(() => {
    assert.deepEqual(m.soglieZone(185, 70), [127, 139, 148, 162, 173]);
    for (let rip = 40; rip <= 90; rip++) {
      const s = m.soglieZone(185, rip);
      assert.ok(s[2] <= 148, `riposo ${rip}: Z3 parte da ${s[2]}`);
      assert.ok(s.every((v, i) => !i || v > s[i - 1]), `riposo ${rip}: soglie non crescenti ${s}`);
    }
  });
});

test('zone: indice della zona ai limiti', () => {
  const s = [92, 111, 129, 148, 166];
  assert.deepEqual([92, 93, 111, 112, 148, 149, 167, 200].map((b) => m.indiceZona(b, s)), [-1, 0, 0, 1, 2, 3, 4, 4]);
});

// ---- Segnali di recupero -----------------------------------------------------

function conBase(oggi, giorni = 10) {
  const a = atleta();
  for (let i = 1; i <= giorni; i++) a.salute(m.addDays(oggi, -i));
  return a;
}
const segnali = (a, data) => a.esegui(() => {
  const mappa = new Map(a.db.prepare('SELECT * FROM benessere').all().map((r) => [r.data, r]));
  return m.segnaliRecupero(mappa, data);
});

for (const [nome, valori, attesi] of [
  ['valori nella norma', {}, 0],
  ['FC a riposo +4', { fc: 59 }, 0],
  ['FC a riposo +5', { fc: 60 }, 1],
  ['HRV −14%', { hrv: 43 }, 0],
  ['HRV −16%', { hrv: 42 }, 1],
  ['notte di 5 ore', { ore: 5 }, 1],
  ['notte di 6 ore', { ore: 6 }, 0],
  ['registrazione sotto le 3 ore', { ore: 2 }, 0],
  ['tutto insieme', { fc: 63, hrv: 35, ore: 4.5 }, 3],
]) {
  test(`recupero: ${nome}`, () => {
    const a = conBase(g(20));
    a.salute(g(20), valori);
    assert.equal(segnali(a, g(20)).length, attesi);
  });
}

test('recupero: con meno di 5 giorni di storia FC e HRV non danno segnali', () => {
  const a = conBase(g(20), 4);
  a.salute(g(20), { fc: 75, hrv: 20 });
  assert.deepEqual(segnali(a, g(20)), []);
});

// ---- Alleggerimento della sessione -------------------------------------------

function giornoDiSessione() {
  const prima = atleta().programma(g(0)).calendario.find((s) => s.data >= g(0));
  const a = atleta();
  for (let i = 1; i <= 10; i++) a.salute(m.addDays(prima.data, -i));
  return { a, data: prima.data, durata: prima.durata_min };
}

test('alleggerimento: recupero nella norma, sessione piena', () => {
  const { a, data, durata } = giornoDiSessione();
  a.salute(data);
  const s = a.programma(data).calendario.find((x) => x.data === data);
  assert.equal(s.adattata, undefined);
  assert.equal(s.durata_min, durata);
});

test('alleggerimento: un segnale accorcia la sessione e scrive il motivo', () => {
  const { a, data, durata } = giornoDiSessione();
  a.salute(data, { fc: 63 });
  const s = a.programma(data).calendario.find((x) => x.data === data);
  assert.ok(s.durata_min < durata, `${s.durata_min} non è sotto ${durata}`);
  assert.equal(s.adattata.originale_min, durata);
  assert.match(s.adattata.motivi_it[0], /FC a riposo 63/);
  assert.match(s.adattata.motivi_en[0], /resting HR 63/);
});

test('alleggerimento: facili al 60%, qualità in 25′ facili, gara invariata', () => {
  assert.deepEqual(m.riduci(['facile', 40, true]).slice(0, 2), ['facile', 25]);
  assert.deepEqual(m.riduci(['lungo', 90]).slice(0, 2), ['facile', 55]);
  assert.deepEqual(m.riduci(['4x4', 4, 4, 3]).slice(0, 2), ['facile', 25]);
  assert.deepEqual(m.riduci(['cc', 8, 2, 2]), ['cc', 5, 2, 2]);
  assert.deepEqual(m.riduci(['gara']), ['gara']);
});

// ---- Decisione di fine settimana ---------------------------------------------

// settimane: per ognuna, le corse fatte (giorni 1, 3, 5); restituisce la storia (la settimana più recente è la prima)
function esiti(settimane, prepara) {
  const a = atleta({ settimanaIniziale: 3 });
  settimane.forEach(({ corse, fc }, w) => [1, 3, 5].slice(0, corse).forEach((d) => a.corsa(g(w * 7 + d), { fc })));
  if (prepara) prepara(a);
  return a.programma(g(settimane.length * 7)).storia;
}

for (const [nome, corse, atteso, passo] of [
  ['3 corse su 3', 3, 'avanti', 4],
  ['2 corse su 3', 2, 'avanti', 4],
  ['1 corsa su 3', 1, 'ripeti', 3],
  ['nessuna corsa', 0, 'ripeti', 3],
]) {
  test(`settimana: ${nome} → ${atteso}`, () => {
    const a = atleta({ settimanaIniziale: 3 });
    [1, 3, 5].slice(0, corse).forEach((d) => a.corsa(g(d)));
    const p = a.programma(g(7));
    assert.equal(p.storia[0].esito, atteso);
    assert.equal(p.settimana.settimana_piano, passo);
  });
}

test('settimana: due settimane vuote → si torna indietro', () => {
  assert.deepEqual(esiti([{ corse: 0 }, { corse: 0 }]).map((s) => s.esito), ['indietro', 'ripeti']);
});

test('settimana: FC media troppo alta → si ripete', () => {
  assert.equal(esiti([{ corse: 3, fc: 160 }])[0].esito, 'ripeti');
});

test('settimana: 3 giorni di recupero incompleto → si ripete', () => {
  const storia = esiti([{ corse: 3 }], (a) => {
    for (let i = -10; i < 0; i++) a.salute(g(i));
    for (let i = 0; i < 3; i++) a.salute(g(i), { fc: 66 });
  });
  assert.equal(storia[0].esito, 'ripeti');
});

// ---- Data della gara stimata ---------------------------------------------------

function quattroSettimane(ultimaFc) {
  const a = atleta({ settimanaIniziale: 3 });
  for (let w = 0; w < 4; w++) [1, 3, 5].forEach((d) => a.corsa(g(w * 7 + d), { fc: w === 3 ? ultimaFc : 125 }));
  return { a, p: a.programma(g(28)) };
}

test('data stimata: una sola settimana ripetuta sposta la gara di poche settimane, non di mesi', () => {
  const { p } = quattroSettimane(160);
  assert.equal(p.storia[0].esito, 'ripeti');
  const sett = m.diffDays(p.obiettivo.data_stimata, p.obiettivo.data_gara) / 7;
  assert.ok(sett >= 0 && sett <= 3, `slitta di ${sett} settimane`);
});

test('data stimata: se cambia di una settimana il diario scrive vecchia data, nuova e motivo', () => {
  const { a, p } = quattroSettimane(160);
  const voci = a.esegui(() => m.vociDiario({ programma: p, oggi: g(28) }));
  const v = voci.find((x) => x.tipo === 'obiettivo');
  if (m.diffDays(p.obiettivo.data_stimata, p.obiettivo.data_gara) >= 7) {
    assert.ok(v, 'manca la voce del diario');
    assert.match(v.testo, /Motivo: settimana 4 ripetuta/);
    assert.equal(v.stima, p.obiettivo.data_stimata);
  } else assert.equal(v, undefined);
});

test('data stimata: tre settimane buone e nessuna voce', () => {
  const a = atleta({ settimanaIniziale: 3 });
  for (let w = 0; w < 3; w++) [1, 3, 5].forEach((d) => a.corsa(g(w * 7 + d)));
  const p = a.programma(g(21));
  assert.equal(a.esegui(() => m.vociDiario({ programma: p, oggi: g(21) })).filter((x) => x.tipo === 'obiettivo').length, 0);
});

// ---- Giorni delle sessioni ---------------------------------------------------

const dura = (s) => ['lungo', 'qualita', 'gara'].includes(s.tipo);
const dow = (data) => new Date(data + 'T12:00:00Z').getUTCDay();

for (const obiettivo of ['5k', '10k', 'mezza', 'maratona']) {
  for (const intensita of ['tranquilla', 'equilibrata', 'ambiziosa']) {
    test(`giorni: ${obiettivo} ${intensita}, mai due sessioni dure di fila`, () => {
      const cal = atleta({ obiettivo, intensita }).programma(g(0)).calendario;
      assert.ok(cal.some((s) => s.tipo === 'gara'));
      const dure = new Set(cal.filter(dura).map((s) => s.data));
      for (const d of dure) assert.ok(!dure.has(m.addDays(d, 1)), `due sessioni dure: ${d} e il giorno dopo`);
      assert.equal(new Set(cal.map((s) => s.data)).size, cal.length, 'due sessioni nello stesso giorno');
    });
  }
}

test('giorni: nemmeno con giorni preferiti attaccati si fanno due sessioni dure di fila', () => {
  const cal = atleta({ obiettivo: 'maratona', intensita: 'ambiziosa', giorniSedute: [1, 2, 3] }).programma(g(0)).calendario;
  const dure = new Set(cal.filter(dura).map((s) => s.data));
  for (const d of dure) assert.ok(!dure.has(m.addDays(d, 1)), `due sessioni dure: ${d} e il giorno dopo`);
});

test('giorni: con i giorni obbligatori il coach usa solo quelli', () => {
  const cal = atleta({ giorniModo: 'fissi', giorniSedute: [2, 4, 0] }).programma(g(0)).calendario;
  assert.deepEqual([...new Set(cal.map((s) => dow(s.data)))].sort(), [0, 2, 4]);
});

test('giorni: «Non posso» libera quel giorno', () => {
  const data = atleta().programma(g(0)).calendario[0].data;
  const a = atleta();
  a.db.prepare('INSERT INTO giorni_non_posso (data, creato) VALUES (?, ?)').run(data, LUN);
  assert.ok(!a.programma(g(0)).calendario.some((s) => s.data === data));
});

test('giorni: con poche uscite restano gara, lungo e qualità', () => {
  const settimana = [['facile', 30], ['fartlek', 6, 1, 2], ['lungo', 60]];
  assert.deepEqual(m.sceltaSedute(settimana, 2, 0), [1, 2]);
  assert.deepEqual(m.sceltaSedute(settimana, 1, 0), [2]);
});

// ---- Carico e infortuni ------------------------------------------------------

test('carico: soglie ACWR', () => {
  const a = atleta();
  const livello = (v) => a.esegui(() => m.valutaCarico(g(40), new Map([[g(40), v]])).livello);
  assert.deepEqual([1.2, 1.4, 1.6].map(livello), ['ok', 'attenzione', 'alto']);
});

test('carico: corsa molto più lunga del mese prima e limite per il prossimo lungo', () => {
  const a = atleta();
  [20, 25, 30].forEach((d) => a.corsa(g(d), { km: 5 }));
  a.corsa(g(39), { km: 8 });
  const c = a.esegui(() => m.valutaCarico(g(40), new Map()));
  assert.equal(c.livello, 'alto');
  assert.equal(c.salto.km, 8);
  assert.equal(c.limite_lungo_km, 8.8);
});

// ---- Copia per AI ------------------------------------------------------------

test('copia per AI: dichiara quanti allenamenti contiene e l’obiettivo', () => {
  const a = atleta({ obiettivo: '10k' });
  [-40, 1, 3].forEach((d) => a.corsa(g(d)));
  a.esegui(() => {
    const mese = m.markdownRiepilogo('2026-03');
    assert.match(mese, /riguarda 2 allenamenti di corsa/);
    assert.match(mese, /Obiettivo impostato: \*\*10 km/);
    assert.match(m.markdownRiepilogo(), /riguarda 3 allenamenti di corsa/);
    assert.match(m.markdownRiepilogo('2026-01'), /riguarda 1 solo allenamento di corsa/);
    assert.equal(m.markdownRiepilogo('2025-01'), null);
    assert.match(m.markdownSessione(g(1)), /riguarda 1 singolo allenamento/);
  });
});

test('copia per AI: di due corse nello stesso giorno si può copiare anche una sola', () => {
  const a = atleta();
  a.corsa(g(1));
  a.corsa(g(1));
  a.esegui(() => {
    assert.match(m.markdownSessione(g(1)), /riguarda 2 allenamenti dello stesso giorno/);
    assert.match(m.markdownSessione(g(1), false, 'c0'), /1 singolo allenamento.*Quel giorno c’è un’altra corsa, non inclusa/);
    assert.equal(m.markdownSessione(g(1), false, 'altro'), null);
  });
});
