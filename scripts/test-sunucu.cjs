/**
 * Bassiz Kokpit sunucusu (F3b) testi — Electron olmadan, duz node.
 * Calistir: npm run test:sunucu
 *
 * Duzen scripts/test-pty-kalici.cjs ile aynidir: gercek pty-server.cjs ve
 * kokpit-sunucu.cjs AYRI surecler olarak baslar, sonuclar PASS/FAIL satirlariyla basilir.
 *
 * Kapsam: kimlik kapisi (baslik, uzak adres), statik sunum ve CSP, /rpc (bilinmeyen kanal,
 * itme, soru gidis-donusu), /pty vekili (token sizmaz), sicil kaliciligi, /yukle,
 * kanca sabit kip ve kapanista PTY'nin yasamasi.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const KOK = path.join(__dirname, '..');
const WebSocket = require(path.join(KOK, 'node_modules', 'ws'));

const GECICI = fs.mkdtempSync(path.join(os.tmpdir(), 'kokpit-sunucu-'));
const DIZIN = path.join(GECICI, '.kokpit');
const VAULT = path.join(GECICI, 'vault');
const STATIK = path.join(GECICI, 'dist');
const EV = path.join(GECICI, 'home');
const KULLANICI = 'kaan@example.com';
const PTY_TOKEN = crypto.randomBytes(32).toString('hex');

for (const d of [DIZIN, VAULT, STATIK, path.join(EV, '.claude')]) {
  fs.mkdirSync(d, { recursive: true });
}
fs.writeFileSync(
  path.join(STATIK, 'index.html'),
  '<!doctype html><html><head><title>KOKPIT-TEST-INDEX</title></head><body>INDEX-MARKER</body></html>'
);
fs.writeFileSync(path.join(STATIK, 'uygulama.js'), 'console.log("statik-js");');

const sonuclar = [];
const kontrol = (ad, gecti) => { sonuclar.push([ad, Boolean(gecti)]); };
const bekle = (ms) => new Promise((r) => setTimeout(r, ms));
const AUTH = { 'tailscale-user-login': KULLANICI };

function temelEnv() {
  const e = { ...process.env };
  for (const ad of Object.keys(e)) {
    if (/^KOKPIT_/.test(ad)) delete e[ad];
  }
  e.HOME = EV;
  e.USERPROFILE = EV;
  e.KOKPIT_DIZIN = DIZIN;
  e.KOKPIT_VAULT = VAULT;
  return e;
}

function bosPort() {
  return new Promise((coz, red) => {
    const s = net.createServer();
    s.on('error', red);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => coz(p));
    });
  });
}

function iste(port, yol, { yontem = 'GET', basliklar, govde, auth = true } = {}) {
  return new Promise((coz, red) => {
    const h = { ...(auth ? AUTH : {}), ...(basliklar || {}) };
    const req = http.request({ host: '127.0.0.1', port, path: yol, method: yontem, headers: h }, (res) => {
      const parcalar = [];
      res.on('data', (p) => parcalar.push(p));
      res.on('end', () => coz({
        kod: res.statusCode,
        basliklar: res.headers,
        govde: Buffer.concat(parcalar).toString('utf8'),
      }));
    });
    req.on('error', red);
    if (govde !== undefined && govde !== null) req.write(govde);
    req.end();
  });
}

const cocuklar = [];
function bekleCikis(cocuk, ms = 8000) {
  return new Promise((coz) => {
    if (cocuk.exitCode !== null || cocuk.signalCode !== null) return coz(true);
    const z = setTimeout(() => coz(false), ms);
    cocuk.once('exit', () => { clearTimeout(z); coz(true); });
  });
}

async function ptySunucuBaslat() {
  const port = await bosPort();
  const cocuk = spawn('node', [path.join(KOK, 'electron', 'pty-server.cjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...temelEnv(),
      KOKPIT_PTY_TOKEN: PTY_TOKEN,
      KOKPIT_PTY_KALICI: '1',
      KOKPIT_PTY_BAGIMSIZ: '1',
      KOKPIT_PTY_PORT: String(port),
      KOKPIT_TEST_KABUK: '1',
    },
  });
  cocuklar.push(cocuk);
  cocuk.stderr.setEncoding('utf8');
  cocuk.stderr.on('data', (d) => console.log('[pty stderr]', d.trim()));
  return new Promise((coz, red) => {
    let t = '';
    const zaman = setTimeout(() => red(new Error('pty sunucu hazir olmadi')), 15000);
    cocuk.stdout.setEncoding('utf8');
    cocuk.stdout.on('data', (d) => {
      t += d;
      const satir = t.split('\n').find((s) => s.includes('"hazir"'));
      if (!satir) return;
      clearTimeout(zaman);
      try { coz({ cocuk, port: JSON.parse(satir).port }); } catch (e) { red(e); }
    });
  });
}

// Sunucu surecleri: her biri ayri KOKPIT_DIZIN paylasir (kalicilik testi icin).
const sunucular = [];
async function sunucuBaslat(ekEnv = {}) {
  const port = await bosPort();
  const cocuk = spawn('node', [path.join(KOK, 'sunucu', 'kokpit-sunucu.cjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...temelEnv(),
      KOKPIT_KULLANICI: KULLANICI,
      KOKPIT_STATIK: STATIK,
      KOKPIT_DINLE: '127.0.0.1:' + port,
      ...ekEnv,
    },
  });
  sunucular.push(cocuk);
  cocuk.stderr.setEncoding('utf8');
  cocuk.stderr.on('data', (d) => console.log('[sunucu stderr]', d.trim()));
  const gercek = await new Promise((coz, red) => {
    let t = '';
    const zaman = setTimeout(() => red(new Error('kokpit sunucu hazir olmadi')), 15000);
    cocuk.stdout.setEncoding('utf8');
    cocuk.stdout.on('data', (d) => {
      t += d;
      const satir = t.split('\n').find((s) => s.includes('"hazir"'));
      if (!satir) return;
      clearTimeout(zaman);
      try { coz(JSON.parse(satir).port); } catch (e) { red(e); }
    });
  });
  return { cocuk, port: gercek };
}

/** /rpc istemcisi: cagir() ve itme bekle(). */
function rpcIstemci(port, ekBasliklar = {}) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/rpc', {
    headers: { ...AUTH, ...ekBasliklar },
  });
  const mesajlar = [];
  const dinleyiciler = new Set();
  let sayac = 0;

  ws.on('message', (ham) => {
    let m;
    try { m = JSON.parse(ham.toString()); } catch { return; }
    mesajlar.push(m);
    for (const d of [...dinleyiciler]) d();
  });

  const acik = new Promise((coz, red) => {
    ws.once('open', () => coz());
    ws.once('error', red);
  });

  const bekleKosul = (kosul, ad, sure = 8000) =>
    new Promise((coz) => {
      let bitti = false;
      const dene = () => {
        if (bitti) return;
        let s = null;
        try { s = kosul(); } catch { s = null; }
        if (!s) return;
        bitti = true;
        clearTimeout(zaman);
        dinleyiciler.delete(dene);
        coz(s);
      };
      const zaman = setTimeout(() => {
        if (bitti) return;
        bitti = true;
        dinleyiciler.delete(dene);
        console.log('[zaman asimi]', ad);
        coz(null);
      }, sure);
      dinleyiciler.add(dene);
      dene();
    });

  return {
    ws,
    mesajlar,
    acik,
    cagir(ad, arg = [], sure = 10000) {
      const n = ++sayac;
      try { ws.send(JSON.stringify({ n, ad, arg })); } catch (e) { return Promise.reject(e); }
      return bekleKosul(
        () => mesajlar.find((m) => m.n === n && ('sonuc' in m || 'hata' in m)),
        'rpc ' + ad,
        sure
      ).then((m) => {
        if (!m) throw new Error('rpc zaman asimi: ' + ad);
        if ('hata' in m) throw new Error(m.hata);
        return m.sonuc;
      });
    },
    gonder(ad, arg = []) {
      try { ws.send(JSON.stringify({ ad, arg })); } catch { /* kapali */ }
    },
    bekle(kanal, kosul = () => true, sure = 8000) {
      return bekleKosul(() => mesajlar.find((m) => m.kanal === kanal && kosul(m)), 'itme ' + kanal, sure);
    },
    kapat() { try { ws.close(); } catch { /* */ } },
  };
}

/** /pty istemcisi: PTY sunucusunun mesajlarini aynen tasir. */
function ptyIstemci(port) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/pty', { headers: AUTH });
  const mesajlar = [];
  const dinleyiciler = new Set();
  let ekran = '';

  ws.on('message', (ham) => {
    let m;
    try { m = JSON.parse(ham.toString()); } catch { return; }
    mesajlar.push(m);
    if (m.t === 'veri') ekran += m.d;
    for (const d of [...dinleyiciler]) d();
  });

  const acik = new Promise((coz, red) => {
    ws.once('open', () => coz());
    ws.once('error', red);
  });

  const bekleKosul = (kosul, ad, sure = 15000) =>
    new Promise((coz) => {
      let bitti = false;
      const dene = () => {
        if (bitti) return;
        let s = null;
        try { s = kosul(); } catch { s = null; }
        if (!s) return;
        bitti = true;
        clearTimeout(zaman);
        dinleyiciler.delete(dene);
        coz(s);
      };
      const zaman = setTimeout(() => {
        if (bitti) return;
        bitti = true;
        dinleyiciler.delete(dene);
        console.log('[zaman asimi]', ad);
        coz(null);
      }, sure);
      dinleyiciler.add(dene);
      dene();
    });

  return {
    ws,
    mesajlar,
    acik,
    gonder(nesne) { try { ws.send(JSON.stringify(nesne)); } catch { /* */ } },
    bekleTip(tip, kosul = () => true, sure = 15000) {
      return bekleKosul(() => mesajlar.find((m) => m.t === tip && kosul(m)), 'pty ' + tip, sure);
    },
    bekleEkran(metin, sure = 15000) {
      return bekleKosul(() => (ekran.includes(metin) ? metin : null), 'ekran ' + metin, sure);
    },
    kapat() { try { ws.close(); } catch { /* */ } },
  };
}

const istemciler = [];

(async () => {
  // --- 1: KOKPIT_KULLANICI yoksa sunucu acilmaz ------------------------------
  {
    const port = await bosPort();
    const cocuk = spawn('node', [path.join(KOK, 'sunucu', 'kokpit-sunucu.cjs')], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...temelEnv(),
        KOKPIT_KULLANICI: '',
        KOKPIT_STATIK: STATIK,
        KOKPIT_DINLE: '127.0.0.1:' + port,
      },
    });
    cocuklar.push(cocuk);
    const cikti = await bekleCikis(cocuk, 8000);
    kontrol('1. KOKPIT_KULLANICI yokken sunucu sifir olmayan kodla cikti', cikti && cocuk.exitCode !== 0);
  }

  // --- PTY sunucusu (test boyunca yasar) -------------------------------------
  const pty = await ptySunucuBaslat();
  const PTY_PORT = pty.port;
  kontrol('pty sunucusu ayaga kalkti', Number.isInteger(PTY_PORT) && PTY_PORT > 0);

  const kanalPortu = await bosPort();
  const sunucuEnv = {
    KOKPIT_PTY_PORT: String(PTY_PORT),
    KOKPIT_PTY_TOKEN: PTY_TOKEN,
    KOKPIT_KANCA_SABIT: '1',
    KOKPIT_KANCA_PORT: String(kanalPortu),
    KOKPIT_KANCA_AYAR: path.join(DIZIN, 'kanca', 'ayar-sunucu.json'),
  };

  const B = await sunucuBaslat(sunucuEnv);

  // --- 2: kimlik kapisi ------------------------------------------------------
  {
    const yok = await iste(B.port, '/saglik', { auth: false });
    kontrol('2. basliksiz istek 403', yok.kod === 403);
    const yanlis = await iste(B.port, '/saglik', { basliklar: { 'tailscale-user-login': 'baska@example.com' }, auth: false });
    kontrol('2. yanlis kullanici 403', yanlis.kod === 403);
    const dogru = await iste(B.port, '/saglik');
    kontrol('2. dogru kullanici 200', dogru.kod === 200);
    let j = null;
    try { j = JSON.parse(dogru.govde); } catch { /* */ }
    kontrol('2. /saglik {tamam:true, surum}', !!j && j.tamam === true && typeof j.surum === 'string');
  }

  // --- 3: vekil IP kisiti ----------------------------------------------------
  {
    const C = await sunucuBaslat({ ...sunucuEnv, KOKPIT_VEKIL_IP: '10.255.255.1', KOKPIT_KANCA_PORT: String(await bosPort()) });
    const r = await iste(C.port, '/saglik');
    kontrol('3. KOKPIT_VEKIL_IP disindaki adresten istek 403', r.kod === 403);
    C.cocuk.kill();
    await bekleCikis(C.cocuk);
  }

  // --- 4: statik sunum -------------------------------------------------------
  {
    const kok = await iste(B.port, '/');
    kontrol('4. / index.html doner', kok.kod === 200 && kok.govde.includes('INDEX-MARKER'));
    kontrol('4. index.html cache-control no-cache', /no-cache/.test(String(kok.basliklar['cache-control'] || '')));
    kontrol('4. CSP basligi var', /default-src 'self'/.test(String(kok.basliklar['content-security-policy'] || '')));
    const yok = await iste(B.port, '/olmayan/yol');
    kontrol('4. uzantisiz/bulunamayan yol index.html doner', yok.kod === 200 && yok.govde.includes('INDEX-MARKER'));
    const js = await iste(B.port, '/uygulama.js');
    kontrol('4. js dogru content-type ile sunulur', js.kod === 200 && /javascript/.test(String(js.basliklar['content-type'] || '')));
    let kacti = false;
    for (const yol of ['/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/..%5c..%5cetc%5cpasswd']) {
      try {
        const r = await iste(B.port, yol);
        if (r.govde.includes('root:') || r.govde.includes('/bin/bash')) kacti = true;
      } catch { /* baglanti reddedildi: guvenli */ }
    }
    kontrol('4. dizin disina cikan yol dosya sizdirmiyor', !kacti);
  }

  // --- 5: /rpc ---------------------------------------------------------------
  {
    const basliksizHata = await new Promise((coz) => {
      const ws = new WebSocket('ws://127.0.0.1:' + B.port + '/rpc');
      ws.once('open', () => { ws.close(); coz(null); });
      ws.once('error', (e) => coz(e));
    });
    kontrol('5. basliksiz /rpc yukseltmesi reddedildi', !!basliksizHata);

    const yabanciHata = await new Promise((coz) => {
      const ws = new WebSocket('ws://127.0.0.1:' + B.port + '/rpc', {
        headers: { ...AUTH, origin: 'http://kotu.example' },
      });
      ws.once('open', () => { ws.close(); coz(null); });
      ws.once('error', (e) => coz(e));
    });
    kontrol('5. yabanci Origin reddedildi', !!yabanciHata);

    const A = rpcIstemci(B.port);
    istemciler.push(A);
    await A.acik;

    const yaz = await A.cagir('ayar:kaydet', [{ yaziBoyutu: 17 }]);
    const oku = await A.cagir('ayar:getir', []);
    kontrol('5. ayar yazilip okunuyor', !!yaz && yaz.yaziBoyutu === 17 && !!oku && oku.yaziBoyutu === 17);

    let hata = null;
    try { await A.cagir('boyle:kanal-yok', []); } catch (e) { hata = e; }
    kontrol('5. bilinmeyen kanal hata donuyor', !!hata && /bilinmeyen kanal/.test(hata.message));

    const bilgi = await A.cagir('pty:bilgi', []);
    kontrol('5. pty:bilgi {yol:/pty}', !!bilgi && bilgi.yol === '/pty');
    const gece = await A.cagir('night:toggle', [{ id: 'x', on: true }]);
    kontrol('5. night:toggle desteklenmiyor', !!gece && gece.desteklenmiyor === true);

    // --- 6: itme iki istemciye --------------------------------------------
    const D = rpcIstemci(B.port);
    istemciler.push(D);
    await D.acik;
    const bekleA = A.bekle('sicil:degisti');
    const bekleD = D.bekle('sicil:degisti');
    const kayit = await A.cagir('sicil:ekle', [{ baslik: 'itme-testi', komut: 'kabuk', cwd: KOK }]);
    const a6 = await bekleA;
    const d6 = await bekleD;
    kontrol('6. sicil:ekle itmesi iki istemciye de geldi', !!kayit && !!a6 && !!d6);

    // --- 7: kabuk:sor gidis donusu -----------------------------------------
    const soruA = A.bekle('kabuk:sor', (m) => m.veri && m.veri[0] && m.veri[0].tur === 'onay');
    const soruD = D.bekle('kabuk:sor', (m) => m.veri && m.veri[0] && m.veri[0].tur === 'onay');
    const cevap = A.cagir('onay:sor', [{ baslik: 'Test', mesaj: 'Devam?', onayla: 'Devam' }], 15000);
    const sa = await soruA;
    const sd = await soruD;
    kontrol('7. kabuk:sor iki istemciye geldi', !!sa && !!sd);
    const soruN = sa && sa.veri && sa.veri[0] ? sa.veri[0].n : null;
    const kapandi = A.bekle('kabuk:kapandi');
    D.gonder('kabuk:yanit', [soruN, true]);
    const sonuc = await cevap.catch(() => null);
    const kap = await kapandi;
    kontrol('7. onay:sor true dondu', sonuc === true);
    kontrol('7. diger istemci kabuk:kapandi aldi', !!kap && !!kap.veri && kap.veri[0] === soruN);

    // --- 8: /pty vekili ----------------------------------------------------
    const P = ptyIstemci(B.port);
    istemciler.push(P);
    await P.acik;
    P.gonder({ t: 'ac', oturum: 'sunucu-test', cwd: KOK, cols: 100, rows: 30 });
    const hazir = await P.bekleTip('hazir');
    const ptyPid = hazir ? hazir.pid : null;
    kontrol('8. vekil uzerinden oturum acildi', Number.isInteger(ptyPid));
    await bekle(800);
    P.gonder({ t: 'veri', d: 'node -e "console.log(\'SUN\'+\'UCU-8\')"\r' });
    kontrol('8. vekil ciktisi goruldu', !!(await P.bekleEkran('SUNUCU-8')));
    P.kapat();
    await bekle(800);

    const P2 = ptyIstemci(B.port);
    istemciler.push(P2);
    await P2.acik;
    P2.gonder({ t: 'baglan', oturum: 'sunucu-test', cols: 100, rows: 30 });
    const hazir2 = await P2.bekleTip('hazir');
    kontrol('8. yeniden baglanildi, pid ayni', !!hazir2 && hazir2.baglandi === true && hazir2.pid === ptyPid);
    const tekrar = await P2.bekleTip('veri', (m) => m.tekrar === true, 6000);
    kontrol('8. tekrar verisinde isaret var', !!tekrar && tekrar.d.includes('SUNUCU-8'));
    const sizan = [P, P2].some((c) =>
      c.mesajlar.some((m) => JSON.stringify(m).includes(PTY_TOKEN))
    );
    kontrol('8. istemciye giden mesajlarda PTY token yok', !sizan);
    P2.kapat();

    // --- 9a: sicil kaliciligi (yaz) ---------------------------------------
    const claudeKayit = await A.cagir('sicil:ekle', [{ baslik: 'kalici', komut: 'claude', cwd: KOK }]);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    kontrol('9. claude komutlu kayitta iki UUID uretildi', !!claudeKayit && uuid.test(claudeKayit.oturum) && uuid.test(String(claudeKayit.claude)));
    kontrol('9. sicil.json yazildi', fs.existsSync(path.join(DIZIN, 'sicil.json')));

    A.kapat();
    D.kapat();
    await bekle(300);
  }

  // --- 9b: sunucu yeniden basladi, sicil duruyor -----------------------------
  B.cocuk.kill();
  await bekleCikis(B.cocuk);
  await bekle(300);

  const S = await sunucuBaslat(sunucuEnv);
  const R = rpcIstemci(S.port);
  istemciler.push(R);
  await R.acik;
  const sicilListe = await R.cagir('sicil:liste', []);
  const kalici = Array.isArray(sicilListe) ? sicilListe.find((k) => k.baslik === 'kalici') : null;
  kontrol('9. yeniden baslayinca sicil:liste kaydi dondurdu', !!kalici);
  kontrol('9. PTY de olmayan kayit canli:false', !!kalici && kalici.canli === false);

  // --- 10: /yukle ------------------------------------------------------------
  {
    // Origin zorunlu ve Host ile ayni olmali (CSRF siniri).
    const KOKEN = 'http://127.0.0.1:' + S.port;
    const originsiz = await iste(S.port, '/yukle?ad=a.txt', { yontem: 'POST', govde: Buffer.from('x') });
    kontrol('10. Origin yokken yukleme 403', originsiz.kod === 403);
    const yabanci = await iste(S.port, '/yukle?ad=a.txt', { yontem: 'POST', basliklar: { origin: 'https://kotu.example' }, govde: Buffer.from('x') });
    kontrol('10. yabanci Origin ile yukleme 403', yabanci.kod === 403);
    const r = await iste(S.port, '/yukle?ad=' + encodeURIComponent('kirli ad!.txt'), {
      yontem: 'POST',
      basliklar: { 'content-type': 'application/octet-stream', origin: KOKEN },
      govde: Buffer.from('MERHABA'),
    });
    let j = null;
    try { j = JSON.parse(r.govde); } catch { /* */ }
    const ad = j && j.yol ? path.basename(j.yol) : '';
    kontrol('10. dosya yazildi ve ad temizlendi', r.kod === 200 && /^\d+-kirli_ad_\.txt$/.test(ad));
    kontrol('10. dosya icerigi dogru', !!j && fs.existsSync(j.yol) && fs.readFileSync(j.yol, 'utf8') === 'MERHABA');

    const buyuk = await iste(S.port, '/yukle?ad=buyuk.bin', {
      yontem: 'POST',
      basliklar: { 'content-length': String(50 * 1024 * 1024 + 1), 'content-type': 'application/octet-stream', origin: KOKEN },
      govde: Buffer.from('x'),
    });
    kontrol('10. 50 MB ustu content-length 413 aliyor', buyuk.kod === 413);
  }

  // --- 11: kanca sabit kip ---------------------------------------------------
  {
    const ayarDosya = path.join(DIZIN, 'kanca', 'ayar-sunucu.json');
    const tokenDosya = path.join(DIZIN, 'kanca', 'sunucu.json');
    kontrol('11. ayar-sunucu.json olustu', fs.existsSync(ayarDosya));
    kontrol('11. sunucu.json olustu', fs.existsSync(tokenDosya));
    let token1 = null;
    let kancaPortu = null;
    try {
      token1 = JSON.parse(fs.readFileSync(tokenDosya, 'utf8')).token;
      const ayar = JSON.parse(fs.readFileSync(ayarDosya, 'utf8'));
      const kanca = ayar.hooks && ayar.hooks.SessionStart && ayar.hooks.SessionStart[0].hooks[0];
      kancaPortu = kanca ? Number(new URL(kanca.url).port) : null;
    } catch { /* asagida FAIL */ }
    kontrol('11. token ve port sabit degerlerde', typeof token1 === 'string' && token1.length === 64 && kancaPortu === kanalPortu);

    S.cocuk.kill();
    await bekleCikis(S.cocuk);
    await bekle(300);
    kontrol('11. kapanista ayar-sunucu.json SILINMEDI', fs.existsSync(ayarDosya));

    const T = await sunucuBaslat(sunucuEnv);
    let token2 = null;
    let kancaPortu2 = null;
    try {
      token2 = JSON.parse(fs.readFileSync(tokenDosya, 'utf8')).token;
      const ayar = JSON.parse(fs.readFileSync(ayarDosya, 'utf8'));
      const kanca = ayar.hooks && ayar.hooks.SessionStart && ayar.hooks.SessionStart[0].hooks[0];
      kancaPortu2 = kanca ? Number(new URL(kanca.url).port) : null;
    } catch { /* asagida FAIL */ }
    kontrol('11. yeniden baslayinca token ayni', !!token1 && token1 === token2);
    kontrol('11. yeniden baslayinca port ayni', kancaPortu2 === kanalPortu);

    // --- 12: kapanis PTY'yi oldurmez --------------------------------------
    T.cocuk.kill();
    await bekleCikis(T.cocuk);
    await bekle(500);
    kontrol('12. kokpit sunucu kapandi', T.cocuk.exitCode !== null || T.cocuk.signalCode !== null);
    kontrol('12. PTY sunucusu yasiyor', pty.cocuk.exitCode === null && pty.cocuk.signalCode === null);

    // Dogrudan PTY'ye sor: oturum hala listede mi?
    const dogrudan = new WebSocket('ws://127.0.0.1:' + PTY_PORT + '/?token=' + PTY_TOKEN);
    const liste = await new Promise((coz) => {
      const zaman = setTimeout(() => coz(null), 8000);
      dogrudan.once('open', () => dogrudan.send(JSON.stringify({ t: 'liste' })));
      dogrudan.once('error', () => { clearTimeout(zaman); coz(null); });
      dogrudan.on('message', (ham) => {
        try {
          const m = JSON.parse(ham.toString());
          if (m.t === 'liste') { clearTimeout(zaman); coz(m.oturumlar); }
        } catch { /* */ }
      });
    });
    try { dogrudan.close(); } catch { /* */ }
    kontrol('12. PTY icindeki oturum yasiyor', Array.isArray(liste) && liste.some((o) => o.oturum === 'sunucu-test'));
  }

  // --- temizlik ve ozet ------------------------------------------------------
  for (const c of istemciler) c.kapat();
  await bekle(300);
  for (const c of cocuklar) { try { c.kill(); } catch { /* */ } }
  await bekle(500);

  console.log('\n=== SONUC ===');
  for (const [ad, gecti] of sonuclar) console.log((gecti ? 'PASS ' : 'FAIL ') + ad);
  const kalan = sonuclar.filter(([, g]) => !g).length;
  console.log(kalan === 0 ? '\nTUMU GECTI' : `\n${kalan} KONTROL BASARISIZ`);
  process.exit(kalan === 0 ? 0 : 1);
})().catch((e) => {
  console.log('TEST HATASI:', e && e.stack);
  for (const c of cocuklar) { try { c.kill(); } catch { /* */ } }
  process.exit(1);
});

setTimeout(() => {
  console.log('ZAMAN ASIMI');
  for (const c of cocuklar) { try { c.kill(); } catch { /* */ } }
  process.exit(1);
}, 240000);
