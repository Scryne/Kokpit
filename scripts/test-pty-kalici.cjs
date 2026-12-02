/**
 * Kalici PTY (F2a) testi — sunucu tarafi, Electron olmadan.
 * Calistir: npm run test:pty-kalici
 *
 * Kapsam: baglanti kopsa da surec yasar; ayni ya da baska bir istemci kimlikle yeniden
 * baglanip tampondaki gecmisi gorur; coklu istemci, boyut yayini, liste, bitir, tampon
 * siniri, bagimsiz (systemd) kip ve bayrak kapali eski davranis.
 *
 * Duzeni scripts/test-pty.cjs ile aynidir: sunucu alt surec olarak baslar, portu stdout'tan
 * okur, sonuclar PASS/FAIL satirlariyla basilir.
 */
const { spawn } = require('child_process');
const path = require('path');
const crypto = require('crypto');

const KOK = path.join(__dirname, '..');
const WINDOWS = process.platform === 'win32';
const WebSocket = require(path.join(KOK, 'node_modules', 'ws'));
const SUNUCU = path.join(KOK, 'electron', 'pty-server.cjs');
const TOKEN = crypto.randomBytes(32).toString('hex');

const sonuclar = [];
const kontrol = (ad, gecti) => { sonuclar.push([ad, Boolean(gecti)]); };
const bekle = (ms) => new Promise((r) => setTimeout(r, ms));
const yasiyor = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * Isaret komutu: isaret parcali yazilir ki kabugun EKO satiri gercek cikti sanilmasin.
 * Duz kabuk Windows'ta cmd.exe, POSIX'te bash; `node -e` ikisinde de ayni calisir.
 */
const isaretKomutu = (a, b) => `node -e "console.log('${a}' + '${b}')"`;
const BUYUK_KOMUT = `node -e "console.log('x'.repeat(6000) + ' ' + 'SON' + '-9')"`;

function temelEnv() {
  const e = { ...process.env, KOKPIT_PTY_TOKEN: TOKEN };
  // Test kendi bayraklarini koyar; ebeveyn ortamindan sizmasin.
  for (const ad of ['KOKPIT_PTY_KALICI', 'KOKPIT_PTY_BAGIMSIZ', 'KOKPIT_PTY_TAMPON', 'KOKPIT_PTY_PORT']) {
    delete e[ad];
  }
  return e;
}

const sunucular = [];
function sunucuBaslat(ekEnv = {}) {
  const cocuk = spawn('node', [SUNUCU], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...temelEnv(), ...ekEnv } });
  sunucular.push(cocuk);
  cocuk.stderr.setEncoding('utf8');
  cocuk.stderr.on('data', (d) => console.log('[sunucu stderr]', d.trim()));
  const port = new Promise((coz, red) => {
    let t = '';
    const zaman = setTimeout(() => red(new Error('sunucu hazir olmadi')), 15000);
    cocuk.stdout.setEncoding('utf8');
    cocuk.stdout.on('data', (d) => {
      t += d;
      const satir = t.split('\n').find((s) => s.includes('"hazir"'));
      if (!satir) return;
      clearTimeout(zaman);
      coz(JSON.parse(satir).port);
    });
  });
  return { cocuk, port };
}

const istemciListesi = [];
function istemci(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${TOKEN}`);
  const mesajlar = [];
  let ekran = '';
  const dinleyiciler = new Set();

  ws.on('message', (ham) => {
    let m;
    try { m = JSON.parse(ham.toString()); } catch { return; }
    mesajlar.push(m);
    if (m.t === 'veri') ekran += m.d;
    for (const d of [...dinleyiciler]) d();
  });

  const acik = new Promise((coz, red) => {
    ws.once('open', () => coz());
    ws.once('error', (e) => red(e));
  });

  // Zaman asiminda null doner: tek bir bekleme patlayinca butun test durmasin.
  const bekleKosul = (kosul, ad, sure = 10000) =>
    new Promise((coz) => {
      let bitti = false;
      const dene = () => {
        if (bitti) return;
        let sonuc = null;
        try { sonuc = kosul(); } catch { sonuc = null; }
        if (!sonuc) return;
        bitti = true;
        clearTimeout(zaman);
        dinleyiciler.delete(dene);
        coz(sonuc);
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

  const c = {
    ws,
    mesajlar,
    acik,
    gonder(nesne) { try { ws.send(JSON.stringify(nesne)); } catch { /* kapali */ } },
    bekleTip(tip, kosul = () => true, sure = 10000) {
      return bekleKosul(() => mesajlar.find((m) => m.t === tip && kosul(m)), 'mesaj ' + tip, sure);
    },
    bekleEkran(metin, sure = 15000) {
      return bekleKosul(() => (ekran.includes(metin) ? metin : null), 'ekran ' + metin, sure);
    },
    kapat() { try { ws.close(); } catch { /* */ } },
  };
  istemciListesi.push(c);
  return c;
}

(async () => {
  // --- 1-8: kalici kip, tek sunucu ------------------------------------------
  const s1 = sunucuBaslat({ KOKPIT_PTY_KALICI: '1' });
  const port = await s1.port;
  kontrol('kalici sunucu ayaga kalkti ve portu bildirdi', Number.isInteger(port) && port > 0);

  // 1) Ac, isaret yazdir, baglantiyi kapat, yeniden baglan.
  const A = istemci(port);
  await A.acik;
  A.gonder({ t: 'ac', oturum: 'kalici-test', cwd: KOK, cols: 100, rows: 30 });
  const hazirA = await A.bekleTip('hazir');
  const pid = hazirA ? hazirA.pid : null;
  kontrol('1. oturum acildi (pid geldi)', Number.isInteger(pid));
  await bekle(800);
  A.gonder({ t: 'veri', d: isaretKomutu('KAL', 'ICI-1') + '\r' });
  kontrol('1. isaret ciktisi goruldu', !!(await A.bekleEkran('KALICI-1')));

  A.kapat();
  await bekle(1000);

  const B = istemci(port);
  await B.acik;
  B.gonder({ t: 'baglan', oturum: 'kalici-test', cols: 100, rows: 30 });
  const hazirB = await B.bekleTip('hazir');
  kontrol('1. yeniden baglandi (baglandi=true)', !!hazirB && hazirB.baglandi === true);
  kontrol('1. pid ayni kaldi', !!hazirB && hazirB.pid === pid);
  const tekrar = await B.bekleTip('veri', (m) => m.tekrar === true, 5000);
  kontrol('1. tekrar verisi onceki isareti iceriyor', !!tekrar && tekrar.d.includes('KALICI-1'));

  // 2) Yeniden baglandiktan sonra oturum canli mi?
  B.gonder({ t: 'veri', d: isaretKomutu('CAN', 'LI-2') + '\r' });
  kontrol('2. yeniden baglandiktan sonra yeni komut calisti', !!(await B.bekleEkran('CANLI-2')));

  // 3) Iki istemci ayni oturumda: biri yaziyor, cikti ikisine de gidiyor.
  const C = istemci(port);
  await C.acik;
  C.gonder({ t: 'baglan', oturum: 'kalici-test', cols: 100, rows: 30 });
  const hazirC = await C.bekleTip('hazir');
  kontrol('3. ikinci istemci ayni oturuma baglandi', !!hazirC && hazirC.baglandi === true);
  B.gonder({ t: 'veri', d: isaretKomutu('IK', 'I-3') + '\r' });
  const b3 = await B.bekleEkran('IKI-3');
  const c3 = await C.bekleEkran('IKI-3');
  kontrol('3. bir istemcinin yazdigi ciktiyi ikisi de aliyor', !!b3 && !!c3);

  // 4) Bir istemcinin boyut mesaji digerine yayilir.
  C.gonder({ t: 'boyut', cols: 123, rows: 33 });
  const boyutHaber = await B.bekleTip('boyut', (m) => m.cols === 123 && m.rows === 33, 5000);
  kontrol('4. boyut diger istemciye yayildi', !!boyutHaber);

  // 5) Liste: oturum ve istemci sayisi; ws kapaninca sayi duser, oturum kalir.
  const D = istemci(port);
  await D.acik;
  D.gonder({ t: 'liste' });
  const liste1 = await D.bekleTip('liste');
  const kayit1 = liste1 && liste1.oturumlar.find((o) => o.oturum === 'kalici-test');
  kontrol('5. liste oturumu gosteriyor', !!kayit1);
  kontrol('5. liste istemci sayisi 2', !!kayit1 && kayit1.istemci === 2);
  kontrol('5. liste komut turu kabuk', !!kayit1 && kayit1.komut === 'kabuk');

  B.kapat();
  await bekle(600);

  const E = istemci(port);
  await E.acik;
  E.gonder({ t: 'liste' });
  const liste2 = await E.bekleTip('liste');
  const kayit2 = liste2 && liste2.oturumlar.find((o) => o.oturum === 'kalici-test');
  kontrol('5. ws kapaninca istemci sayisi dustu, oturum listede kaldi', !!kayit2 && kayit2.istemci === 1);

  // 6) Olmayan kimlige baglanma -> yok, baglanti acik kalir.
  const F = istemci(port);
  await F.acik;
  F.gonder({ t: 'baglan', oturum: 'olmayan-oturum' });
  const yok = await F.bekleTip('yok');
  kontrol('6. olmayan kimlige baglan -> yok', !!yok && yok.oturum === 'olmayan-oturum');
  kontrol('6. baglanti acik birakildi', F.ws.readyState === F.ws.OPEN);

  // 7) Var olan kimlige ikinci ac: yeni surec acilmaz, baglanilir.
  const G = istemci(port);
  await G.acik;
  G.gonder({ t: 'ac', oturum: 'kalici-test', cwd: KOK, cols: 100, rows: 30 });
  const hazirG = await G.bekleTip('hazir');
  kontrol('7. var olan kimlige ac yeni surec acmadi (pid ayni)', !!hazirG && hazirG.baglandi === true && hazirG.pid === pid);
  G.gonder({ t: 'liste' });
  const liste3 = await G.bekleTip('liste');
  kontrol(
    '7. liste tek oturum kaydi',
    !!liste3 && liste3.oturumlar.filter((o) => o.oturum === 'kalici-test').length === 1
  );

  // 8) bitir: herkese bitti, oturum haritadan silinir.
  C.gonder({ t: 'bitir' });
  const bittiC = await C.bekleTip('bitti');
  const bittiG = await G.bekleTip('bitti');
  kontrol('8. bitir -> bitti bagli istemcilere geldi', !!bittiC && Number.isInteger(bittiC.kod) && !!bittiG);
  await bekle(600);

  const H = istemci(port);
  await H.acik;
  H.gonder({ t: 'liste' });
  const listeBos = await H.bekleTip('liste');
  kontrol('8. bitir sonrasi liste bos', !!listeBos && listeBos.oturumlar.length === 0);

  // --- 9: tampon siniri ------------------------------------------------------
  const s2 = sunucuBaslat({ KOKPIT_PTY_KALICI: '1', KOKPIT_PTY_TAMPON: '4000' });
  const port2 = await s2.port;
  const I = istemci(port2);
  await I.acik;
  I.gonder({ t: 'ac', oturum: 'tampon-test', cwd: KOK, cols: 100, rows: 30 });
  kontrol('9. tampon siniri sunucusu oturum acti', !!(await I.bekleTip('hazir')));
  await bekle(800);
  I.gonder({ t: 'veri', d: BUYUK_KOMUT + '\r' });
  kontrol('9. sinirdan buyuk cikti uretildi', !!(await I.bekleEkran('SON-9', 20000)));

  I.kapat();
  await bekle(800);

  const J = istemci(port2);
  await J.acik;
  J.gonder({ t: 'baglan', oturum: 'tampon-test', cols: 100, rows: 30 });
  const tekrar9 = await J.bekleTip('veri', (m) => m.tekrar === true, 5000);
  kontrol('9. tekrar verisi tampon sinirini asmiyor', !!tekrar9 && tekrar9.d.length <= 4000 + 100);
  kontrol('9. tekrar verisi SON yazilan isareti iceriyor', !!tekrar9 && tekrar9.d.includes('SON-9'));

  J.gonder({ t: 'bitir' });
  await J.bekleTip('bitti', () => true, 5000);
  try { s2.cocuk.stdin.end(); } catch { /* */ }

  // --- 10: bagimsiz kip (systemd) -------------------------------------------
  const s3 = sunucuBaslat({ KOKPIT_PTY_BAGIMSIZ: '1' });
  await s3.port;
  try { s3.cocuk.stdin.end(); } catch { /* */ }
  await bekle(1200);
  kontrol(
    '10. stdin kapaninca bagimsiz sunucu yasiyor',
    s3.cocuk.exitCode === null && s3.cocuk.signalCode === null
  );
  try { s3.cocuk.kill(); } catch { /* zaten olmus */ }
  const kapandi = await new Promise((coz) => {
    if (s3.cocuk.exitCode !== null || s3.cocuk.signalCode !== null) return coz(true);
    const z = setTimeout(() => coz(false), 5000);
    s3.cocuk.once('exit', () => { clearTimeout(z); coz(true); });
  });
  kontrol('10. SIGTERM/kill ile kapandi', kapandi);

  // --- 11: bayrak kapali eski davranis --------------------------------------
  const s4 = sunucuBaslat({});
  const port4 = await s4.port;
  const K = istemci(port4);
  await K.acik;
  K.gonder({ t: 'ac', oturum: 'eski-test', cwd: KOK, cols: 100, rows: 30 });
  const hazirK = await K.bekleTip('hazir');
  const pidK = hazirK ? hazirK.pid : null;
  kontrol('11. bayrak kapali: oturum acildi', Number.isInteger(pidK));

  K.kapat();
  await bekle(2000);
  kontrol('11. bayrak kapali: ws kapaninca surec oldu', pidK !== null && !yasiyor(pidK));

  const L = istemci(port4);
  await L.acik;
  L.gonder({ t: 'baglan', oturum: 'eski-test' });
  const yok11 = await L.bekleTip('yok');
  kontrol('11. bayrak kapali: baglan -> yok', !!yok11 && yok11.oturum === 'eski-test');

  // --- temizlik ve ozet ------------------------------------------------------
  for (const c of istemciListesi) c.kapat();
  for (const s of sunucular) { try { s.stdin.end(); } catch { /* */ } }
  await bekle(500);
  for (const s of sunucular) { try { s.kill(); } catch { /* */ } }

  console.log('\n=== SONUC ===');
  for (const [ad, gecti] of sonuclar) console.log((gecti ? 'PASS ' : 'FAIL ') + ad);
  const kalan = sonuclar.filter(([, g]) => !g).length;
  console.log(kalan === 0 ? '\nTUMU GECTI' : `\n${kalan} KONTROL BASARISIZ`);
  process.exit(kalan === 0 ? 0 : 1);
})().catch((e) => {
  console.log('TEST HATASI:', e && e.stack);
  for (const s of sunucular) { try { s.kill(); } catch { /* */ } }
  process.exit(1);
});

setTimeout(() => {
  console.log('ZAMAN ASIMI');
  for (const s of sunucular) { try { s.kill(); } catch { /* */ } }
  process.exit(1);
}, 180000);
