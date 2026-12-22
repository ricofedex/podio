// Podio. Server del gioco. Nessuna libreria da installare: basta "node server.js".
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

// ---- Regole che puoi cambiare ----
const PUNTI = [3, 2, 1];        // punti per primo, secondo e terzo posto
const MIN_GIOCATORI = 4;        // con meno di 4 non ci sono tre nomi da scegliere
const MAX_GIOCATORI = 20;
const MAX_NOME = 16;
const MAX_DOMANDA = 140;
const VOTO_A_SE_STESSI = false; // true = ci si può votare da soli
// ----------------------------------

const PORT = process.env.PORT || 3000;
const MAX_STANZE = 500;
const MAX_STORICO = 50;                   // turni tenuti nello storico
const SCADENZA = 3 * 60 * 60 * 1000;      // stanza vuota da 3 ore: si cancella
const ATTESA = 25 * 1000;                 // durata massima di una richiesta in attesa
const ASSENTE_DOPO = 10 * 1000;           // telefono che non si fa sentire: assente
const CAMBIO_HOST_DOPO = 45 * 1000;       // host assente: il comando passa a un altro
const LETTERE = 'BCDFGHLMNPRSTVZ';

const html = fs.readFileSync(path.join(__dirname, 'index.html'));
const htmlGz = zlib.gzipSync(html);
const stanze = new Map();

class Errore extends Error {
  constructor(status, msg, tipo) { super(msg); this.status = status; this.tipo = tipo; }
}

const id = () => crypto.randomBytes(6).toString('hex');
const pulisci = (s, max) =>
  [...String(s ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => (c === '\u200d' ? c : ' ')).replace(/\s+/g, ' ').trim()]
    .slice(0, max).join('').trim();

function mescola(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function nuovoGiocatore(nome) {
  return { id: id(), token: crypto.randomBytes(16).toString('hex'), nome, visto: Date.now(), attese: 0, online: true };
}

function nomeValido(s) {
  const nome = pulisci(s, MAX_NOME);
  if (!nome) throw new Errore(400, 'Scrivi il tuo nome.');
  return nome;
}

function creaStanza(nome) {
  if (stanze.size >= MAX_STANZE) throw new Errore(503, 'Ci sono troppe partite aperte. Riprova tra poco.');
  let codice;
  do { codice = Array.from({ length: 4 }, () => LETTERE[crypto.randomInt(LETTERE.length)]).join(''); } while (stanze.has(codice));
  const g = nuovoGiocatore(nome);
  const st = {
    codice, v: 1, fase: 'attesa', turno: 0, host: g.id, giocatori: [g],
    scritte: new Map(), domande: [], nomi: [], voti: new Map(), consegnate: new Set(), risultati: [], mostrata: 0, storico: [],
    attese: new Set(), usata: Date.now(),
  };
  stanze.set(codice, st);
  return { codice, token: g.token };
}

function entra(st, nome) {
  if (st.giocatori.length >= MAX_GIOCATORI) throw new Errore(409, `La partita è piena: massimo ${MAX_GIOCATORI} giocatori.`);
  if (st.giocatori.some((g) => g.nome.toLocaleLowerCase('it') === nome.toLocaleLowerCase('it')))
    throw new Errore(409, `C'è già un giocatore che si chiama ${nome}. Scegli un altro nome.`);
  const g = nuovoGiocatore(nome);
  st.giocatori.push(g);
  aggiorna(st);
  return { codice: st.codice, token: g.token };
}

const inGioco = (st, g) => st.nomi.some((n) => n.id === g.id);

// Quello che vede un giocatore. I voti degli altri non escono mai dal server.
function vista(st, g) {
  const pronto = (x) => (st.fase === 'scrivi' ? st.scritte.has(x.id) : st.fase === 'vota' ? st.consegnate.has(x.id) : false);
  const o = {
    v: st.v, codice: st.codice, fase: st.fase, turno: st.turno, io: g.id, host: st.host,
    min: MIN_GIOCATORI, maxNome: MAX_NOME, maxDomanda: MAX_DOMANDA, punti: PUNTI,
    giocatori: st.giocatori.map((x) => ({
      id: x.id, nome: x.nome, online: x.online, pronto: pronto(x), gioca: st.fase !== 'vota' || inGioco(st, x),
    })),
  };
  if (st.fase === 'scrivi') o.miaDomanda = st.scritte.get(g.id) || '';
  if (st.fase === 'vota') {
    o.gioco = inGioco(st, g);
    if (o.gioco) {
      o.domande = st.domande.map((d) => ({ id: d.id, testo: d.testo }));
      o.nomi = st.nomi.filter((n) => VOTO_A_SE_STESSI || n.id !== g.id);
      o.mieiVoti = Object.fromEntries(st.voti.get(g.id) || []);
      o.consegnato = st.consegnate.has(g.id);
    }
  }
  // Esce solo la domanda che l'admin sta mostrando: le prossime restano sul server.
  if (st.fase === 'risultati') { o.risultato = st.risultati[st.mostrata]; o.mostrata = st.mostrata; o.totale = st.risultati.length; }
  o.storico = st.storico.length > 0;
  return o;
}

function aggiorna(st) {
  st.v++;
  const attese = [...st.attese];
  st.attese.clear();
  for (const a of attese) a.fine();
}

function apriScrittura(st) {
  st.fase = 'scrivi'; st.turno++;
  st.scritte.clear(); st.domande = []; st.nomi = []; st.voti.clear(); st.consegnate.clear(); st.risultati = []; st.mostrata = 0;
}

function apriVoto(st) {
  st.fase = 'vota';
  st.domande = mescola([...st.scritte.values()].map((testo) => ({ id: id(), testo })));
  st.nomi = st.giocatori.map((g) => ({ id: g.id, nome: g.nome }));
}

function chiudiVoto(st) {
  st.risultati = st.domande.map((d) => {
    const conti = new Map(st.nomi.map((n) => [n.id, { nome: n.nome, punti: 0, posti: [0, 0, 0] }]));
    for (const voti of st.voti.values()) (voti.get(d.id) || []).forEach((nid, k) => { const c = conti.get(nid); c.punti += PUNTI[k]; c.posti[k]++; });
    return { testo: d.testo, conteggio: [...conti.values()].sort((a, b) => b.punti - a.punti || a.nome.localeCompare(b.nome, 'it')) };
  });
  st.fase = 'risultati';
  st.voti.clear(); st.scritte.clear(); // da qui in poi restano solo i totali
  st.mostrata = 0;
  st.storico.unshift({ turno: st.turno, domande: [st.risultati[0]] });
  st.storico.length = Math.min(st.storico.length, MAX_STORICO);
}

// Fa avanzare il turno quando tutti hanno finito.
function controlla(st) {
  if (st.fase === 'scrivi') {
    if (st.giocatori.length < MIN_GIOCATORI) st.fase = 'attesa';
    else if (st.giocatori.every((g) => st.scritte.has(g.id))) apriVoto(st);
  } else if (st.fase === 'vota') {
    const attivi = st.giocatori.filter((g) => inGioco(st, g));
    if (attivi.every((g) => st.consegnate.has(g.id))) chiudiVoto(st);
  }
}

function togli(st, gid) {
  const g = st.giocatori.find((x) => x.id === gid);
  if (!g) return;
  st.giocatori = st.giocatori.filter((x) => x !== g);
  st.scritte.delete(gid);
  if (!st.giocatori.length) { stanze.delete(st.codice); aggiorna(st); return; }
  if (st.host === gid) st.host = (st.giocatori.find((x) => x.online) || st.giocatori[0]).id;
  controlla(st);
  aggiorna(st);
}

// Una risposta è un podio completo: tre nomi diversi, dal primo al terzo.
function registraVoto(st, g, domanda, podio) {
  const valido = Array.isArray(podio) && podio.length === 3 && new Set(podio).size === 3
    && podio.every((nid) => st.nomi.some((n) => n.id === nid) && (VOTO_A_SE_STESSI || nid !== g.id));
  if (!valido || !st.domande.some((d) => d.id === domanda)) throw new Errore(400, 'Questa risposta non è valida.');
  if (!st.voti.has(g.id)) st.voti.set(g.id, new Map());
  st.voti.get(g.id).set(domanda, [...podio]);
}

function azione(st, g, b) {
  const soloHost = () => { if (st.host !== g.id) throw new Errore(403, 'Può farlo solo l\'admin.'); };
  // Un tocco arrivato in ritardo, a turno già cambiato, non deve fare nulla.
  const fuoriTempo = b.turno !== undefined && b.turno !== st.turno;
  switch (b.tipo) {
    case 'inizia':
      soloHost();
      if (fuoriTempo || (st.fase !== 'attesa' && st.fase !== 'risultati')) return;
      if (st.fase === 'risultati' && st.mostrata < st.risultati.length - 1) throw new Errore(409, 'Ci sono ancora risultati da mostrare.');
      if (st.giocatori.length < MIN_GIOCATORI) throw new Errore(409, `Servono almeno ${MIN_GIOCATORI} giocatori.`);
      apriScrittura(st); aggiorna(st); return;
    case 'domanda': {
      if (fuoriTempo || st.fase !== 'scrivi') return;
      const testo = pulisci(b.testo, MAX_DOMANDA);
      if (!testo) throw new Errore(400, 'Scrivi una domanda.');
      st.scritte.set(g.id, testo); controlla(st); aggiorna(st); return;
    }
    case 'modifica':
      if (fuoriTempo || st.fase !== 'scrivi') return;
      st.scritte.delete(g.id); aggiorna(st); return;
    case 'voto':
      if (fuoriTempo || st.fase !== 'vota' || !inGioco(st, g) || st.consegnate.has(g.id)) return;
      registraVoto(st, g, b.domanda, b.podio); return;
    case 'consegna': {
      if (fuoriTempo || st.fase !== 'vota' || !inGioco(st, g) || st.consegnate.has(g.id)) return;
      for (const [d, n] of Object.entries(b.voti || {})) registraVoto(st, g, d, n);
      if ((st.voti.get(g.id)?.size || 0) < st.domande.length) throw new Errore(409, 'Manca qualche risposta.');
      st.consegnate.add(g.id); controlla(st); aggiorna(st); return;
    }
    case 'avanti': // l'host non aspetta chi manca
      soloHost();
      if (fuoriTempo || b.fase !== st.fase) return;
      if (st.fase === 'scrivi') {
        if (!st.scritte.size) throw new Errore(409, 'Serve almeno una domanda.');
        apriVoto(st);
      } else if (st.fase === 'vota') chiudiVoto(st);
      aggiorna(st); return;
    case 'prossima': // l'admin mostra il risultato successivo
      soloHost();
      if (fuoriTempo || st.fase !== 'risultati' || b.da !== st.mostrata || st.mostrata >= st.risultati.length - 1) return;
      st.mostrata++;
      st.storico[0].domande.push(st.risultati[st.mostrata]);
      aggiorna(st); return;
    case 'togli':
      soloHost();
      if (b.id !== g.id) togli(st, b.id);
      return;
    case 'esci': togli(st, g.id); return;
    default: throw new Errore(400, 'Richiesta non valida.');
  }
}

function trovaStanza(codice) {
  const st = stanze.get(String(codice || '').toUpperCase());
  if (!st) throw new Errore(404, 'Questa partita non esiste o è finita. Controlla il codice.', 'finita');
  st.usata = Date.now();
  return st;
}

function chi(st, req) {
  const g = st.giocatori.find((x) => x.token === req.headers['x-token']);
  if (!g) throw new Errore(403, 'Non sei più in questa partita.', 'fuori');
  g.visto = Date.now();
  if (!g.online) { g.online = true; aggiorna(st); }
  return g;
}

function leggi(req) {
  return new Promise((ok, no) => {
    let s = '', n = 0;
    req.setEncoding('utf8');
    req.on('data', (c) => { n += c.length; if (n > 8192) { no(new Errore(413, 'Testo troppo lungo.')); req.destroy(); } else s += c; });
    req.on('end', () => {
      try { const b = JSON.parse(s || '{}'); if (!b || typeof b !== 'object') throw 0; ok(b); } catch { no(new Errore(400, 'Richiesta non valida.')); }
    });
    req.on('error', no);
  });
}

function manda(res, status, o) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(o));
}

function stato(req, res, url) {
  const st = trovaStanza(url.searchParams.get('codice'));
  const g = chi(st, req);
  if (Number(url.searchParams.get('v')) !== st.v) return manda(res, 200, vista(st, g));
  g.attese++;
  let chiusa = false;
  const a = {
    fine() {
      if (chiusa) return;
      chiusa = true; clearTimeout(timer); st.attese.delete(a); g.attese--; g.visto = Date.now();
      if (!stanze.has(st.codice)) return manda(res, 404, { errore: 'La partita è finita.', tipo: 'finita' });
      if (!st.giocatori.includes(g)) return manda(res, 403, { errore: 'Non sei più in questa partita.', tipo: 'fuori' });
      manda(res, 200, vista(st, g));
    },
  };
  const timer = setTimeout(a.fine, ATTESA);
  st.attese.add(a);
  res.on('close', a.fine);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/api/stato') return stato(req, res, url);
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const b = await leggi(req);
      if (url.pathname === '/api/crea') return manda(res, 200, creaStanza(nomeValido(b.nome)));
      if (url.pathname === '/api/entra') { const n = nomeValido(b.nome); return manda(res, 200, entra(trovaStanza(b.codice), n)); }
      if (url.pathname === '/api/storico') {
        const st = trovaStanza(b.codice); chi(st, req);
        return manda(res, 200, { turni: st.storico });
      }
      if (url.pathname === '/api/azione') {
        const st = trovaStanza(b.codice), g = chi(st, req);
        azione(st, g, b);
        return manda(res, 200, st.giocatori.includes(g) ? vista(st, g) : { uscito: true });
      }
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/') {
      const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', vary: 'accept-encoding',
        'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        ...(gz ? { 'content-encoding': 'gzip' } : {}),
      });
      return res.end(req.method === 'HEAD' ? undefined : gz ? htmlGz : html);
    }
    if (url.pathname.startsWith('/api/')) return manda(res, 404, { errore: 'Richiesta non valida.' });
    res.writeHead(302, { location: '/' }); res.end();
  } catch (e) {
    if (!(e instanceof Errore)) console.error(e);
    manda(res, e.status || 500, { errore: e instanceof Errore ? e.message : 'Il server ha avuto un problema. Riprova.', tipo: e.tipo });
  }
});

setInterval(() => {
  const ora = Date.now();
  for (const st of stanze.values()) {
    if (ora - st.usata > SCADENZA) { stanze.delete(st.codice); aggiorna(st); continue; }
    let cambiato = false;
    for (const g of st.giocatori) {
      const online = g.attese > 0 || ora - g.visto < ASSENTE_DOPO;
      if (online !== g.online) { g.online = online; cambiato = true; }
    }
    const host = st.giocatori.find((g) => g.id === st.host);
    if (!host.online && ora - host.visto > CAMBIO_HOST_DOPO) {
      const altro = st.giocatori.find((g) => g.online);
      if (altro) { st.host = altro.id; cambiato = true; }
    }
    if (cambiato) aggiorna(st);
  }
}, 3000).unref();

server.listen(PORT, () => console.log(`Gioco pronto su http://localhost:${PORT}`));
