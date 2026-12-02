// Kokpit'in BASSIZ sunucusu (F3b): cekirdegi Electron olmadan, duz Node altinda
// HTTP + WebSocket uzerinden sunar. Tarayicidaki arayuz bu sunucuya baglanir.
//
// Ayri surec olarak kosar (systemd: kokpit-sunucu.service). PTY sunucusuna DOKUNMAZ:
// bu surec yeniden baslasa da PTY'ler ve iclerindeki claude oturumlari yasar.
//
// Kimlik: onunde ayni makinede olmayan bir vekil (Tailscale serve) vardir; vekil
// `Tailscale-User-Login` basligini ekler ve sunucuya tek bir IP'den baglanir. Porta
// dogrudan ulasan biri basligi uydurabilecegi icin once uzak adres, sonra baslik denetlenir.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const { WebSocketServer } = WebSocket;
const { KOKPIT_DIZIN } = require('../electron/config.cjs');
const { log, logHata } = require('../electron/log.cjs');
const cekirdekMod = require('../electron/cekirdek.cjs');
const sicilMod = require('../electron/oturum-sicili.cjs');
const SURUM = require('../package.json').version;

// --- Ortam -------------------------------------------------------------------
const KIMLIK_KAPALI = process.env.KOKPIT_KIMLIK_KAPALI === '1';
const KULLANICI = String(process.env.KOKPIT_KULLANICI || '').trim();
const KULLANICI_KUCUK = KULLANICI.toLowerCase();

if (!KIMLIK_KAPALI && !KULLANICI) {
  console.error('KOKPIT_KULLANICI tanimli degil: sunucu kimliksiz acilmaz (test icin KOKPIT_KIMLIK_KAPALI=1).');
  process.exit(2);
}

function dinleCoz(ham) {
  const s = String(ham || '127.0.0.1:7420');
  const i = s.lastIndexOf(':');
  if (i < 0) return { host: s, port: 7420 };
  let host = s.slice(0, i) || '127.0.0.1';
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const port = Number(s.slice(i + 1));
  return { host, port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 7420 };
}

const DINLE = dinleCoz(process.env.KOKPIT_DINLE);
const STATIK_KOK = path.resolve(process.env.KOKPIT_STATIK || path.join(__dirname, '..', 'dist'));
const IZINLI_IP = new Set(
  String(process.env.KOKPIT_VEKIL_IP || '127.0.0.1,::1')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);
const PTY_PORT = Number(process.env.KOKPIT_PTY_PORT) || 0;
const PTY_TOKEN = String(process.env.KOKPIT_PTY_TOKEN || '');

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; manifest-src 'self'";
const GOVDE_SINIRI = 50 * 1024 * 1024;
const SORU_ZAMAN_ASIMI_MS = 5 * 60 * 1000;

// --- Kimlik denetimi ---------------------------------------------------------
function uzakAdres(req) {
  const a = String((req.socket && req.socket.remoteAddress) || '');
  return a.startsWith('::ffff:') ? a.slice(7) : a;
}

/** Sabit zamanli karsilastirma: baslik icerigi zamanlamadan sizmasin. */
function sabitEsit(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function kimlikDenetle(req) {
  const ip = uzakAdres(req);
  if (!IZINLI_IP.has(ip)) {
    log('reddedildi: uzak adres izinli degil ip=' + ip);
    return false;
  }
  if (KIMLIK_KAPALI) return true;
  const gelen = String(req.headers['tailscale-user-login'] || '').toLowerCase();
  if (!sabitEsit(gelen, KULLANICI_KUCUK)) {
    // Baslik degeri log'a yazilabilir; baska sir yazilmaz.
    log('reddedildi: kullanici uyusmadi kullanici=' + JSON.stringify(gelen) + ' ip=' + ip);
    return false;
  }
  return true;
}

/** Vekil ayni makinede olmadigi icin Origin (varsa) Host ile ayni olmali: CSRF siniri. */
function originGecerli(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// --- HTTP yardimcilari -------------------------------------------------------
function basliklar(tur, ek = {}) {
  return {
    'content-type': tur,
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    ...ek,
  };
}

function yanit(res, kod, govde, tur = 'application/json; charset=utf-8', ek = {}) {
  const veri = Buffer.isBuffer(govde) ? govde : Buffer.from(String(govde));
  res.writeHead(kod, basliklar(tur, ek));
  if (res.req && res.req.method === 'HEAD') res.end();
  else res.end(veri);
}

function govdeOkuSinirli(req) {
  return new Promise((coz, red) => {
    const parcalar = [];
    let boy = 0;
    let asildi = false;
    req.on('data', (p) => {
      if (asildi) return;
      boy += p.length;
      if (boy > GOVDE_SINIRI) {
        asildi = true;
        red(Object.assign(new Error('govde cok buyuk'), { kod: 413 }));
        return;
      }
      parcalar.push(p);
    });
    req.on('end', () => {
      if (!asildi) coz(Buffer.concat(parcalar));
    });
    req.on('error', (e) => {
      if (!asildi) red(e);
    });
  });
}

const TURLER = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

function statikSun(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    yanit(res, 405, JSON.stringify({ hata: 'yontem desteklenmiyor' }));
    return;
  }
  let goreli;
  try {
    goreli = decodeURIComponent(pathname);
  } catch {
    yanit(res, 400, JSON.stringify({ hata: 'gecersiz yol' }));
    return;
  }
  if (goreli.includes('\0')) {
    yanit(res, 400, JSON.stringify({ hata: 'gecersiz yol' }));
    return;
  }
  let hedef;
  try {
    hedef = path.resolve(STATIK_KOK, '.' + (goreli.startsWith('/') ? goreli : '/' + goreli));
  } catch {
    yanit(res, 400, JSON.stringify({ hata: 'gecersiz yol' }));
    return;
  }
  // Dizin disina cikis (..) reddedilir.
  if (hedef !== STATIK_KOK && !hedef.startsWith(STATIK_KOK + path.sep)) {
    log('reddedildi: dizin disi yol ' + goreli.slice(0, 120));
    yanit(res, 403, JSON.stringify({ hata: 'yasak' }));
    return;
  }

  let dizinMi = false;
  try {
    dizinMi = fs.statSync(hedef).isDirectory();
  } catch {
    dizinMi = false;
  }
  // Uzantisiz ve bulunamayan yollar SPA girisini alir.
  const dosya = path.extname(goreli) === '' || dizinMi || !fs.existsSync(hedef)
    ? path.join(STATIK_KOK, 'index.html')
    : hedef;

  let icerik;
  try {
    icerik = fs.readFileSync(dosya);
  } catch {
    yanit(res, 404, JSON.stringify({ hata: 'bulunamadi' }));
    return;
  }
  const tur = TURLER[path.extname(dosya).toLowerCase()] || 'application/octet-stream';
  const ek = path.basename(dosya) === 'index.html' ? { 'cache-control': 'no-cache' } : {};
  yanit(res, 200, icerik, tur, ek);
}

function yukleSun(req, res, url) {
  if (req.method !== 'POST') {
    yanit(res, 405, JSON.stringify({ hata: 'yontem desteklenmiyor' }));
    return;
  }
  const bildirilen = Number(req.headers['content-length']);
  if (Number.isFinite(bildirilen) && bildirilen > GOVDE_SINIRI) {
    yanit(res, 413, JSON.stringify({ hata: 'dosya 50 MB sinirini asiyor' }), undefined, {
      connection: 'close',
    });
    req.resume();
    return;
  }
  const ad = url.searchParams.get('ad') || '';
  const temiz = ad.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 200) || 'dosya';
  govdeOkuSinirli(req)
    .then((govde) => {
      const dizin = path.join(KOKPIT_DIZIN, 'yuklenen');
      fs.mkdirSync(dizin, { recursive: true });
      const dosya = path.join(dizin, Date.now() + '-' + temiz);
      fs.writeFileSync(dosya, govde);
      yanit(res, 200, JSON.stringify({ yol: dosya }));
    })
    .catch((e) => {
      if (e && e.kod === 413) {
        yanit(res, 413, JSON.stringify({ hata: 'dosya 50 MB sinirini asiyor' }), undefined, {
          connection: 'close',
        });
        req.resume();
      } else {
        yanit(res, 400, JSON.stringify({ hata: 'govde okunamadi' }));
      }
    });
}

// --- WebSocket istemcileri ---------------------------------------------------
const rpcIstemciler = new Set();
const ptyIstemciler = new Set();

function yayin(kanal, ...veri) {
  const mesaj = JSON.stringify({ kanal, veri });
  for (const ws of rpcIstemciler) {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(mesaj); } catch { /* kapaniyor */ }
    }
  }
}

// --- Sunucu kanallari --------------------------------------------------------
const bekleyenSorular = new Map();
let soruSayac = 0;

function sorVarsayilani(tur, dugmeler) {
  if (tur === 'onay') return false;
  return Array.isArray(dugmeler) && dugmeler.length > 0 ? dugmeler.length - 1 : -1;
}

function sorYayinla(tur, secenek, dugmeler) {
  // Pencere yoksa sorusuz karar: onay false, secim "iptal" dugmesi.
  if (rpcIstemciler.size === 0) return Promise.resolve(sorVarsayilani(tur, dugmeler));
  const n = ++soruSayac;
  return new Promise((coz) => {
    const zaman = setTimeout(() => {
      bekleyenSorular.delete(n);
      coz(sorVarsayilani(tur, dugmeler));
    }, SORU_ZAMAN_ASIMI_MS);
    bekleyenSorular.set(n, { coz, tur, dugmeler: Array.isArray(dugmeler) ? dugmeler : [], zaman });
    yayin('kabuk:sor', { n, tur, secenek, dugmeler });
  });
}

function kabukYanitla(gonderen, arg) {
  const n = Array.isArray(arg) ? arg[0] : undefined;
  const deger = Array.isArray(arg) ? arg[1] : undefined;
  const bekleyen = bekleyenSorular.get(n);
  if (!bekleyen) return;
  bekleyenSorular.delete(n);
  clearTimeout(bekleyen.zaman);

  let sonuc;
  if (bekleyen.tur === 'onay') {
    sonuc = deger === true || deger === 1 || deger === 'true';
  } else {
    const i = Number(deger);
    sonuc = Number.isInteger(i) && i >= 0 && i < bekleyen.dugmeler.length
      ? i
      : sorVarsayilani('secim', bekleyen.dugmeler);
  }

  const kapanis = JSON.stringify({ kanal: 'kabuk:kapandi', veri: [n] });
  for (const ws of rpcIstemciler) {
    if (ws !== gonderen && ws.readyState === WebSocket.OPEN) {
      try { ws.send(kapanis); } catch { /* kapaniyor */ }
    }
  }
  bekleyen.coz(sonuc);
}

const kabuk = {
  pencereVar: () => rpcIstemciler.size > 0,
  pencereOdakla: () => yayin('kabuk:odak'),
  onaySor: (secenek) => sorYayinla('onay', secenek, null),
  secimSor: (secenek, dugmeler) => sorYayinla('secim', secenek, dugmeler),
  disLinkAc: async (url) => { yayin('kabuk:link', url); },
  // Electron'daki basari degeri: shell.openPath bos metin doner, kabuk `|| null` yapar.
  klasorAc: async (yol) => { yayin('kabuk:yol', yol); return null; },
  dosyaAc: async (yol) => { yayin('kabuk:yol', yol); return null; },
};

// Gece gorevi sunucu modunda yok: arayuzun zararsiz bos karsiligi.
const gece = {
  resumeIds: () => new Set(),
  closed: () => {},
  identity: () => {},
  hook: () => {},
};

let kapaniyor = false;

const sicil = sicilMod.olustur({ degisti: (liste) => yayin('sicil:degisti', liste) });

/** PTY sunucusunun `liste` yaniti; kisa omurlu ic baglanti, 2 sn zaman asimi. */
function ptyListeAl() {
  if (!PTY_PORT || !PTY_TOKEN) return Promise.resolve(null);
  return new Promise((coz) => {
    let bitti = false;
    let ws;
    const bitir = (deger) => {
      if (bitti) return;
      bitti = true;
      clearTimeout(zaman);
      try { ws && ws.close(); } catch { /* zaten kapali */ }
      coz(deger);
    };
    const zaman = setTimeout(() => bitir(null), 2000);
    try {
      ws = new WebSocket('ws://127.0.0.1:' + PTY_PORT + '/?token=' + encodeURIComponent(PTY_TOKEN));
    } catch {
      bitir(null);
      return;
    }
    ws.on('open', () => {
      try { ws.send(JSON.stringify({ t: 'liste' })); } catch { bitir(null); }
    });
    ws.on('message', (ham) => {
      try {
        const m = JSON.parse(ham.toString());
        if (m && m.t === 'liste') bitir(Array.isArray(m.oturumlar) ? m.oturumlar : []);
      } catch {
        /* yoksay */
      }
    });
    ws.on('error', () => bitir(null));
    ws.on('close', () => bitir(null));
  });
}

const sunucuKanallari = {
  'pty:bilgi': () => ({ yol: '/pty' }),
  'night:toggle': () => ({ desteklenmiyor: true }),
  'night:cancel': () => ({ desteklenmiyor: true }),
  'night:resume': () => ({ desteklenmiyor: true }),
  // Kapanis akisi sunucuda yok: kapanis istegi tarayicidan gelmez, yok sayilir.
  'kapanis:alindi': () => undefined,
  'kapanis:iptal': () => undefined,
  'kapanis:onay': () => undefined,
  'sicil:liste': async () => {
    const ptyListe = await ptyListeAl();
    // Ulasilamazsa eslemeyi atla: canli alanlari oldugu gibi kalsin.
    if (ptyListe) sicil.esle(ptyListe);
    return sicil.liste();
  },
  'sicil:ekle': (kayit) => sicil.ekle(kayit),
  'sicil:guncelle': (oturum, alanlar) => sicil.guncelle(oturum, alanlar),
  'sicil:sil': (oturum) => sicil.sil(oturum),
  'kabuk:yanit': () => undefined, // gonderen ws'siyle birlikte ozel islenir
};

const cekirdek = cekirdekMod.olustur({
  yayin,
  kabuk,
  gece,
  log,
  kapaniyorMu: () => kapaniyor,
});

const CekirdekAdlari = new Set(cekirdek.adlar);

function kanalVarMi(ad) {
  return CekirdekAdlari.has(ad) || Object.prototype.hasOwnProperty.call(sunucuKanallari, ad);
}

function cagir(ad, arg) {
  if (Object.prototype.hasOwnProperty.call(sunucuKanallari, ad)) {
    return Promise.resolve().then(() => sunucuKanallari[ad](...(Array.isArray(arg) ? arg : [])));
  }
  return cekirdek.cagir(ad, ...(Array.isArray(arg) ? arg : []));
}

// --- /rpc --------------------------------------------------------------------
// Mesaj boyu siniri: ws varsayilani 100 MiB; RPC cagri ve yanitlari kucuk.
const rpcWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

rpcWss.on('connection', (ws) => {
  rpcIstemciler.add(ws);

  ws.on('message', (ham) => {
    let m;
    try {
      m = JSON.parse(ham.toString());
    } catch {
      return; // JSON satiri degil: yoksay
    }
    if (!m || typeof m !== 'object' || typeof m.ad !== 'string') return;
    const arg = Array.isArray(m.arg) ? m.arg : [];
    const yanitVar = Object.prototype.hasOwnProperty.call(m, 'n');

    if (m.ad === 'kabuk:yanit') {
      kabukYanitla(ws, arg);
      if (yanitVar) gonderRpc(ws, { n: m.n, sonuc: null });
      return;
    }

    if (!kanalVarMi(m.ad)) {
      if (yanitVar) gonderRpc(ws, { n: m.n, hata: 'bilinmeyen kanal: ' + m.ad });
      return;
    }

    const is = cagir(m.ad, arg);
    if (!yanitVar) {
      // Tek yonlu cagri: yanit yok, hata log'a.
      is.catch((e) => log('rpc tek yonlu hata (' + m.ad + '): ' + (e && e.message ? e.message : e)));
      return;
    }
    is.then(
      (sonuc) => gonderRpc(ws, { n: m.n, sonuc }),
      (e) => gonderRpc(ws, { n: m.n, hata: e && e.message ? e.message : String(e) })
    );
  });

  ws.on('close', () => rpcIstemciler.delete(ws));
  ws.on('error', () => rpcIstemciler.delete(ws));
});

function gonderRpc(ws, nesne) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(nesne));
  } catch {
    /* kapaniyor */
  }
}

// --- /pty: PTY sunucusuna seffaf vekil ---------------------------------------
// Token YALNIZ sunucu ile PTY arasinda kalir; tarayiciya asla gitmez.
const ptyWss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

ptyWss.on('connection', (istemci) => {
  ptyIstemciler.add(istemci);
  const kuyruk = [];
  // Arka uc acilana kadar biriken mesajlar sinirli: asilirsa baglanti kapanir.
  let kuyrukBoy = 0;
  const KUYRUK_SINIR = 1024 * 1024;
  let arka = null;
  let kapandi = false;

  const kapat = () => {
    if (kapandi) return;
    kapandi = true;
    ptyIstemciler.delete(istemci);
    try { istemci.close(); } catch { /* zaten kapali */ }
    try { arka && arka.close(); } catch { /* zaten kapali */ }
  };

  if (!PTY_PORT || !PTY_TOKEN) {
    log('FAIL pty vekili: KOKPIT_PTY_PORT/TOKEN yok');
    try { istemci.close(1011, 'pty yapilandirilmamis'); } catch { /* */ }
    return;
  }

  try {
    arka = new WebSocket('ws://127.0.0.1:' + PTY_PORT + '/?token=' + encodeURIComponent(PTY_TOKEN));
  } catch (e) {
    log('FAIL pty vekili baglanamadi: ' + e.message);
    kapat();
    return;
  }

  // Arka uc 5 sn'de acilmazsa istemci asili kalmasin.
  const acilisSayaci = setTimeout(() => { if (arka && arka.readyState !== WebSocket.OPEN) kapat(); }, 5000);
  arka.on('open', () => {
    clearTimeout(acilisSayaci);
    for (const [parca, ikili] of kuyruk) {
      try { arka.send(parca, { binary: ikili }); } catch { /* kapaniyor */ }
    }
    kuyruk.length = 0;
  });
  // ws v8 metni de Buffer verir; `binary` bayragi aktarilmazsa tarayici Blob alir ve JSON cozemez.
  arka.on('message', (veri, ikili) => {
    if (istemci.readyState === WebSocket.OPEN) {
      try { istemci.send(veri, { binary: ikili }); } catch { kapat(); }
    }
  });
  arka.on('close', kapat);
  arka.on('error', kapat);

  istemci.on('message', (veri, ikili) => {
    if (arka && arka.readyState === WebSocket.OPEN) {
      try { arka.send(veri, { binary: ikili }); } catch { kapat(); }
    } else {
      // Arka uc baglantisi acilmadan gelen mesajlar kuyruga alinir.
      kuyrukBoy += veri.length || 0;
      if (kuyrukBoy > KUYRUK_SINIR) { kapat(); return; }
      kuyruk.push([veri, ikili]);
    }
  });
  istemci.on('close', kapat);
  istemci.on('error', kapat);
});

// --- HTTP --------------------------------------------------------------------
const sunucu = http.createServer((req, res) => {
  try {
    if (!kimlikDenetle(req)) {
      yanit(res, 403, JSON.stringify({ hata: 'yasak' }));
      return;
    }
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      yanit(res, 400, JSON.stringify({ hata: 'gecersiz istek' }));
      return;
    }
    if (url.pathname === '/saglik') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        yanit(res, 405, JSON.stringify({ hata: 'yontem desteklenmiyor' }));
        return;
      }
      yanit(res, 200, JSON.stringify({ tamam: true, surum: SURUM }));
      return;
    }
    if (url.pathname === '/yukle') {
      // CSRF siniri: yabanci bir sayfa `no-cors` POST atarsa vekil kimlik basligini yine ekler.
      // Bu yuzden Origin burada ZORUNLU ve Host ile ayni olmali (kendi sayfamiz POST'ta hep yollar).
      if (!req.headers.origin || !originGecerli(req)) {
        yanit(res, 403, JSON.stringify({ hata: 'yasak' }));
        return;
      }
      yukleSun(req, res, url);
      return;
    }
    statikSun(req, res, url.pathname);
  } catch (e) {
    logHata('istek', e);
    if (!res.headersSent) yanit(res, 500, JSON.stringify({ hata: 'sunucu hatasi' }));
  }
});

sunucu.on('upgrade', (req, socket, head) => {
  if (!kimlikDenetle(req)) {
    reddet(socket, 403);
    return;
  }
  if (!originGecerli(req)) {
    log('reddedildi: yabanci Origin ' + String(req.headers.origin).slice(0, 120));
    reddet(socket, 403);
    return;
  }
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    reddet(socket, 400);
    return;
  }
  if (pathname === '/rpc') {
    rpcWss.handleUpgrade(req, socket, head, (ws) => rpcWss.emit('connection', ws, req));
  } else if (pathname === '/pty') {
    ptyWss.handleUpgrade(req, socket, head, (ws) => ptyWss.emit('connection', ws, req));
  } else {
    reddet(socket, 404);
  }
});

/** Yükseltmeyi HTTP hatasiyla reddet (ws el sikismasi baslamadan). */
function reddet(socket, kod) {
  const metin = kod === 403 ? 'Forbidden' : kod === 404 ? 'Not Found' : 'Bad Request';
  try {
    socket.write(
      'HTTP/1.1 ' + kod + ' ' + metin + '\r\n' +
      'Connection: close\r\nContent-Length: 0\r\n\r\n'
    );
  } catch {
    /* soket zaten kapanmis */
  }
  try { socket.destroy(); } catch { /* */ }
}

sunucu.on('error', (e) => {
  log('FAIL sunucu hatasi: ' + e.message);
  process.exit(1);
});

sunucu.listen(DINLE.port, DINLE.host, () => {
  const port = sunucu.address().port;
  log('kokpit sunucu dinliyor ' + DINLE.host + ':' + port + ' statik=' + STATIK_KOK);
  // Test kosucusu bu satiri bekliyor.
  process.stdout.write(JSON.stringify({ hazir: true, port }) + '\n');
  // Cekirdek kurulumu: kanca koprusunu baslat (sabit kipte port/token kalici).
  cekirdek.baslat();
});

// --- Kapanis -----------------------------------------------------------------
// Yalniz bu surec kapanir: PTY sunucusuna ve icindeki oturumlara DOKUNULMAZ.
function kapat(sinyal) {
  if (kapaniyor) return;
  kapaniyor = true;
  log(sinyal + ' -> kokpit sunucu kapaniyor');
  try { cekirdek.kapat(); } catch (e) { log('cekirdek kapatma hatasi: ' + e.message); }
  for (const ws of [...rpcIstemciler]) { try { ws.close(1001, 'kapaniyor'); } catch { /* */ } }
  for (const ws of [...ptyIstemciler]) { try { ws.close(1001, 'kapaniyor'); } catch { /* */ } }
  for (const b of bekleyenSorular.values()) clearTimeout(b.zaman);
  bekleyenSorular.clear();
  sunucu.close(() => process.exit(0));
  // Baglantilar asili kalirsa cikisi zorla.
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGTERM', () => kapat('SIGTERM'));
process.on('SIGINT', () => kapat('SIGINT'));
process.on('uncaughtException', (e) => logHata('uncaughtException', e));
process.on('unhandledRejection', (e) => logHata('unhandledRejection', e));
