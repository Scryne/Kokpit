// PTY sunucusu — AYRI, DUZ NODE SURECI.
//
// Neden ayri: node-pty native modul. Electron'un icinde calissa her Electron surumunde
// ABI uyusmazligi ve electron-rebuild derdi cikardi. Burada duz Node'a karsi bir kez
// derlenir ve Electron'un ABI'sini hic gormez. Ikinci fayda: bu surec cokerse pencere
// hayatta kalir. (Faz 0 spike'inda dogrulandi.)
//
// Ebeveyn (Electron main) bu dosyayi `spawn('node', [...])` ile baslatir, portu
// stdout'tan okur, kapanirken stdin'i kapatir -> bu surec temiz oler, yetim kalmaz.

const { WebSocketServer } = require('ws');
const pty = require('node-pty');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const platform = require('./platform.cjs');
const { adresBul } = require('./adres.cjs');

const TOKEN = process.env.KOKPIT_PTY_TOKEN || '';
// Kokpit'in veri dizini (config.cjs; testlerde KOKPIT_DIZIN ile ayrilir, ortamdan miras).
const LOG_DOSYA = path.join(require('./config.cjs').KOKPIT_DIZIN, 'pty-server.log');

// Kalici kip (F2a): PTY'nin omru WebSocket baglantisindan ayrilir. Bayrak yokken davranis
// bugunkunun aynisidir; iki kip ayni oturum yapisini kullanir.
const KALICI = process.env.KOKPIT_PTY_KALICI === '1';
// systemd altinda stdin /dev/null'dur ve hemen `end` gelir; bu kipte kapanis sinyalle istenir.
const BAGIMSIZ = process.env.KOKPIT_PTY_BAGIMSIZ === '1';
// Yeniden baglanan istemciye verilecek cikti gecmisi (karakter). Parca dizisi olarak tutulur.
const TAMPON_SINIRI = Number(process.env.KOKPIT_PTY_TAMPON) || 2_000_000;

fs.mkdirSync(path.dirname(LOG_DOSYA), { recursive: true });
function log(mesaj) {
  try {
    fs.appendFileSync(LOG_DOSYA, `[${new Date().toISOString()}] [pty ${process.pid}] ${mesaj}\n`);
  } catch { /* log yazamamak sunucuyu durdurmaz */ }
}

if (!TOKEN) {
  log('FAIL token yok, cikiliyor');
  process.exit(2);
}

// Kabuk/pwsh secimi ve cocuk surec islemleri platform.cjs'te (isletim sistemine bagli).

/**
 * Ebeveyn Claude oturumunun izlerini temizle.
 *
 * Kokpit bir BASLATICI, ic ice bir ajan degil. Eger Kokpit'in kendisi bir claude
 * oturumunun icinden acildiysa (`npm start` bir `claude` kabugundan calistirildiysa),
 * bu isaretler tum zincir boyunca miras kaliyor: kabuk -> npm -> node -> electron ->
 * pty-server -> pwsh -> claude. Sonuc olculdu ve goruldu:
 *
 *   "Transcript saving is off - inherited CLAUDE_CODE_CHILD_SESSION marker"
 *
 * Transcript yazilmazsa IKINCI BEYIN o oturumu GORMEZ: durum.py'nin butce kalemi
 * transcript'leri okuyor, SessionEnd hook'lari konusmayi oradan aliyor.
 *
 * Bu yuzden Kokpit'in actigi her terminal, Kokpit nasil baslatilmis olursa olsun,
 * tepe seviye bir oturum gibi davranir.
 */
const TEMIZLENECEK = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
];

function temizOrtam() {
  const ortam = { ...process.env };
  const silinen = [];
  for (const anahtar of TEMIZLENECEK) {
    if (anahtar in ortam) {
      delete ortam[anahtar];
      silinen.push(anahtar);
    }
  }
  if (silinen.length > 0) {
    log('ebeveyn oturum isaretleri temizlendi: ' + silinen.join(', '));
  }
  return ortam;
}

const ORTAM = temizOrtam();

// Model saglayicisi (~/.kokpit/saglayici.json). Yalniz claude/claude-devam oturumlarina uygulanir;
// servis ve duz kabuk oturumlari etkilenmez. Modul yuklenemezse oturum yine acilir.
let saglayici = null;
try {
  saglayici = require('./saglayici.cjs');
} catch (e) {
  log('FAIL saglayici modulu yuklenemedi: ' + e.message);
}

/** Sabit zamanli karsilastirma: token icerigi zamanlamadan sizmasin. */
function tokenGecerli(gelen) {
  const a = Buffer.from(String(gelen));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const uyu = (ms) => new Promise((r) => setTimeout(r, ms));

/** Kabugun dogrudan cocuklarinin adlari; kural ve gerekce platform.cocukAdlari'nda. */
function cocukAdlari(pid) {
  return platform.cocukAdlari(pid, log);
}

/**
 * Guvenli cikis: Esc (claude calisiyorsa turu keser, bossa etkisiz), sonra Ctrl+C iki kez
 * (ilki girdi satirini temizler, ikincisi cikar). claude kendi yoluyla cikinca SessionEnd
 * hook'lari calisir ve oturum beyne duser. PTY'yi oldurmek bunu YAPMAZ. Olculdu (2026-09-29,
 * gercek claude 2.1.284): p.kill() -> SessionEnd yok; bu dizi -> bos, yarim yazili ve mesgul
 * claude'da SessionEnd tamamlandi, cikis 3-10 sn.
 *
 * Dizi BIR KEZ gonderilir. Proje SessionEnd hook'u senkron `claude -p` calistiriyor (60 sn'ye
 * kadar); claude o sirada hala cocuk olarak gorunur. Tekrar Ctrl+C gondermek hook'u keserdi.
 */
const CIKIS_BEKLEME_MS = 90_000;

/**
 * Servis bolmeleri (Calistir: npm run dev, uvicorn...) kapaninca SUREC AGACI oldurulur.
 * p.kill() yalniz kabugu kapatir; npm -> node -> vite ya da uvicorn --reload isci surecleri
 * yetim kalip portu tutabiliyordu (hafiza: hayalet port tuzagi, TenderIQ 2026-09-26).
 * taskkill /T kabugun torunlarini da alir. Senkron: cikis yolunda da calisabilsin.
 */
const servisler = new Set(); // canli servis kabuklarinin pid'leri
/** true: agac olduruldu. Basarisizsa cagiran p.kill()'e duser. Govde: platform.agaciOldur. */
function agaciOldur(pid) {
  return platform.agaciOldur(pid, log);
}
/**
 * Bolme kapanisi icin ASENKRON surum: taskkill ~1 sn surer ve senkron hali sunucunun olay
 * dongusunu durdurup o arada TUM terminallerin ciktisini donduruyordu. Basarisizsa `yedek`
 * (p.kill) calisir. Cikis yolunda senkron olan kalir: surec cikmadan bitmeli.
 * Govde: platform.agaciOldurAsenkron; kume bakimi ve sonuc log'u burada kalir.
 */
function agaciOldurAsenkron(pid, yedek) {
  platform.agaciOldurAsenkron(pid, log, (hata) => {
    servisler.delete(pid);
    log('servis agaci olduruldu pid=' + pid + ' kod=' + (hata ? hata.code ?? 'hata' : 0));
    if (hata) yedek();
  });
}
function servisleriOldur() {
  for (const pid of servisler) agaciOldur(pid);
  servisler.clear();
}

/**
 * Oturumlar (F2a). Kalici kipte bir PTY'nin omru baglantidan bagimsizdir: ws kapaninca
 * surec yasamaya devam eder, ayni ya da baska bir istemci kimlikle yeniden baglanir.
 * Bayrak kapaliyken de ayni yapi kullanilir; fark, baglanti kopunca surecin bugunku
 * gibi oldurulmesidir.
 *
 * Anahtar oturum kimligidir (`ac` mesajindaki `m.oturum`). Kalici kipte kimliksiz acilis
 * icin sunucu kimlik uretir; bayrak kapaliyken kimlik yalniz `liste` icin tasinir.
 */
const oturumlar = new Map();

function gonder(ws, nesne) {
  if (ws.readyState === ws.OPEN) {
    try { ws.send(JSON.stringify(nesne)); } catch { /* kapaniyor */ }
  }
}

/** Oturumun TUM bagli istemcilerine ayni mesaji yollar. */
function yayin(oturum, nesne) {
  const veri = JSON.stringify(nesne);
  for (const ws of oturum.istemciler) {
    if (ws.readyState === ws.OPEN) {
      try { ws.send(veri); } catch { /* kapaniyor */ }
    }
  }
}

/** Istemcinin baglanma mesajinda verdigi boyut; verilmediyse null. */
function istenenBoyut(m) {
  if (m.cols === undefined || m.cols === null || m.rows === undefined || m.rows === null) return null;
  const cols = Number(m.cols);
  const rows = Number(m.rows);
  if (!Number.isFinite(cols) || !Number.isFinite(rows)) return null;
  return { cols: Math.max(2, Math.floor(cols)), rows: Math.max(2, Math.floor(rows)) };
}

/**
 * PTY'yi istenen boyuta getirir (son yazan kazanir). Ayni boyuta resize tek basina
 * SIGWINCH uretmez; tam ekran uygulamalarin kendini yeniden cizmesi icin once bir satir
 * eksik, hemen ardindan gercek boy uygulanir.
 */
function boyutUygula(oturum, cols, rows) {
  if (!oturum.p) return;
  cols = Math.max(2, Math.floor(Number(cols)) || 80);
  rows = Math.max(2, Math.floor(Number(rows)) || 24);
  try {
    if (oturum.cols === cols && oturum.rows === rows) {
      oturum.p.resize(cols, Math.max(2, rows - 1));
      oturum.p.resize(cols, rows);
    } else {
      oturum.p.resize(cols, rows);
    }
  } catch (e) {
    log('resize hatasi: ' + e.message);
  }
  oturum.cols = cols;
  oturum.rows = rows;
}

/** Cikti parcasini gecmise ekler ve siniri asinca en eski parcalardan atar. */
function tamponaEkle(oturum, d) {
  oturum.tampon.push(d);
  oturum.tamponBoy += d.length;
  while (oturum.tamponBoy > TAMPON_SINIRI && oturum.tampon.length > 0) {
    const ilk = oturum.tampon[0];
    const fazla = oturum.tamponBoy - TAMPON_SINIRI;
    // Parcanin tamami fazlaysa atilir; yalniz bir kismi fazlaysa tasan bastan kirpilir.
    // ConPTY tek blokta sinirdan buyuk cikti verebiliyor ve ardindan kucuk bir parca
    // (istem) gelebiliyor; blogu butunuyle atmak tamponu bosaltip son ciktiyi kaybettirirdi.
    if (ilk.length <= fazla) {
      oturum.tampon.shift();
      oturum.tamponBoy -= ilk.length;
    } else {
      oturum.tampon[0] = ilk.slice(fazla);
      oturum.tamponBoy = TAMPON_SINIRI;
    }
  }
}

/**
 * Baglantiyi yasayan bir oturuma ekler ve kaldigi yeri gosterir:
 * hazir -> tampon (tekrar) -> son adres -> istemcinin boyutu.
 */
function oturumaBaglan(ws, oturum, m) {
  oturum.istemciler.add(ws);
  gonder(ws, { t: 'hazir', pid: oturum.pid, baglandi: true, cols: oturum.cols, rows: oturum.rows });
  if (oturum.tamponBoy > 0) {
    gonder(ws, { t: 'veri', d: oturum.tampon.join(''), tekrar: true });
  }
  if (oturum.sonAdres) gonder(ws, { t: 'adres', adres: oturum.sonAdres });
  const boyut = istenenBoyut(m);
  if (boyut) boyutUygula(oturum, boyut.cols, boyut.rows);
}

/**
 * Yeni PTY acar ve oturumu haritaya koyar. Hata halinde istemciye `hata` gonderir ve
 * null doner (baglanti `ac`'i tekrar deneyebilir, bugunku gibi).
 */
function yeniOturumAc(ws, m, kimlik, anahtar) {
  const cwd = typeof m.cwd === 'string' ? path.resolve(m.cwd) : os.homedir();
  if (!fs.existsSync(cwd)) {
    log('FAIL cwd yok: ' + cwd);
    gonder(ws, { t: 'hata', mesaj: 'Klasör bulunamadı: ' + cwd });
    return null;
  }

  // Karttan "Baslat": o klasorde dogrudan claude. Kabuk sarmalayici olarak kaliyor ki
  // claude cikinca terminal olmesin, kullanici ayni yerde calismaya devam edebilsin.
  // TEST SEAM: UI testi (scripts/test-ui.cjs) gercek claude acmamali — her acilis
  // transcript ve hook tetikler. Bu degisken yalniz test kosucusundan gelir.
  const testKabugu = process.env.KOKPIT_TEST_KABUK === '1';
  // 'claude-devam': onceki calismadan geri yukleme, o klasordeki son konusmayi surdurur.
  const claudeIle = (m.komut === 'claude' || m.komut === 'claude-devam') && !testKabugu;
  // Kanca koprusu (Kokpit main, kanca.cjs): claude kendi ayar dosyasiyla acilir; hook'lar
  // projeninkilerle birlesir (olculdu 2026-10-03). Dosya yoksa duz claude.
  const kancaAyari = process.env.KOKPIT_KANCA_AYAR;
  const ayarArgumani =
    kancaAyari && fs.existsSync(kancaAyari) && !kancaAyari.includes("'")
      ? " --settings '" + kancaAyari + "'"
      : '';
  // Oturum kimligi Kokpit'te dogar (v2.3): yeni oturum `--session-id <uuid>`, geri yukleme /
  // surdurme `--resume <uuid>` — tam o konusma. Kimlik yoksa (eski defter kaydi) eskisi gibi
  // `--continue`: o klasordeki EN SON konusma, Kokpit disinda acilan baska bir oturum olabilir.
  const claudeId =
    typeof m.claude === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(m.claude)
      ? m.claude
      : '';
  const claudeKomutu =
    (m.komut === 'claude-devam'
      ? claudeId
        ? 'claude --resume ' + claudeId
        : 'claude --continue'
      : claudeId
        ? 'claude --session-id ' + claudeId
        : 'claude') + ayarArgumani;
  // Hook basligi bu degiskeni tasir: olayin hangi sekmeye ait oldugu buradan bilinir.
  const oturumId = kimlik;
  // Servis bolmesi (Calistir): projenin kendi komutu, claude degil. -NoExit: sunucu cokerse
  // hata ciktisi ekranda kalir. Komut tek satir ve sinirli (calistir.cjs ayni kurali uygular);
  // renderer zaten token'li bir kabuk acabildigi icin bu yeni bir yetki degil.
  const servisKomutu =
    m.komut === 'servis' && typeof m.calistir === 'string' && m.calistir.length <= 500 && !/[\r\n]/.test(m.calistir)
      ? m.calistir.trim()
      : '';
  if (m.komut === 'servis' && !servisKomutu) {
    gonder(ws, { t: 'hata', mesaj: 'Geçersiz çalıştırma komutu' });
    return null;
  }
  // Kabuk secimi isletim sistemine bagli: platform.cjs. Windows'ta claude/test/servis
  // pwsh, duz kabuk ComSpec; Windows disinda /bin/bash (claude ve servis bitince kabuk kalir).
  const tur = servisKomutu ? 'servis' : claudeIle ? 'claude' : 'duz';
  const { dosya, argumanlar } = platform.kabukSec({
    tur,
    komut: servisKomutu || claudeKomutu,
    testKabugu,
  });

  // Model saglayicisi (yalniz claude komutlu oturumlar; KOKPIT_TEST_KABUK seam'i dahil).
  // ORTAM mutate edilmez: temiz kopya uzerine once sil, sonra ekle. Duz kabuk ve servis
  // oturumlari etkilenmez. Hata oturumu engellemez; saglayicisiz devam edilir.
  let oturumOrtam = ORTAM;
  if ((m.komut === 'claude' || m.komut === 'claude-devam') && saglayici) {
    try {
      const s = saglayici.ortam();
      const kopya = { ...ORTAM };
      for (const ad of s.sil) delete kopya[ad];
      Object.assign(kopya, s.ekle);
      oturumOrtam = kopya;
      // Anahtar log'a yazilmaz; yalniz secim ve model adi.
      log(`saglayici=${s.secili} model=${(s.model || '-').slice(0, 80)} efor=${s.efor}`);
    } catch (e) {
      log('saglayici ortami uygulanamadi: ' + e.message);
    }
  }

  const ilkCols = Number(m.cols) || 100;
  const ilkRows = Number(m.rows) || 30;
  let p;
  try {
    p = pty.spawn(dosya, argumanlar, {
      name: 'xterm-256color',
      cols: ilkCols,
      rows: ilkRows,
      cwd,
      env: oturumId ? { ...oturumOrtam, KOKPIT_OTURUM: oturumId } : oturumOrtam,
    });
  } catch (e) {
    log('FAIL pty acilamadi: ' + e.message);
    gonder(ws, { t: 'hata', mesaj: 'Terminal açılamadı: ' + e.message });
    return null;
  }

  // pid'i burada sabitliyoruz: onExit'e kadar p null'lanmis olabiliyor
  // (ws.close handler'i once kosuyor) ve log kor kaliyordu.
  const pid = p.pid;
  const servis = Boolean(servisKomutu);
  if (servis) servisler.add(pid);
  log(`pty acildi pid=${pid} cwd=${cwd} komut=${servis ? 'servis: ' + servisKomutu : claudeIle ? claudeKomutu : 'kabuk'} kabuk=${path.basename(dosya)}`);

  const oturum = {
    id: anahtar,
    p,
    pid,
    cwd,
    komut: servis ? 'servis' : claudeIle ? m.komut : 'kabuk',
    servis,
    baslangic: Date.now(),
    cols: ilkCols,
    rows: ilkRows,
    istemciler: new Set([ws]),
    tampon: [],
    tamponBoy: 0,
    sonAdres: null,
  };
  oturumlar.set(anahtar, oturum);
  gonder(ws, { t: 'hazir', pid });

  // Servis ciktisindan yerel adres (Vite/Next/uvicorn): degistikce bir kez bildirilir.
  // Kuyruk tutulur: adres satiri iki veri parcasina bolunebiliyor. Kuyruk oturum omrunce
  // yasar; baglanti degisse de adres yakalama kesilmez.
  let kuyruk = '';
  p.onData((d) => {
    tamponaEkle(oturum, d);
    yayin(oturum, { t: 'veri', d });
    if (!servis) return;
    kuyruk = (kuyruk + d).slice(-2048);
    const adres = adresBul(kuyruk);
    if (adres && adres !== oturum.sonAdres) {
      oturum.sonAdres = adres;
      log('servis adresi pid=' + pid + ' ' + adres);
      yayin(oturum, { t: 'adres', adres });
    }
  });
  p.onExit(({ exitCode }) => {
    servisler.delete(pid);
    log(`pty kapandi pid=${pid} kod=${exitCode}`);
    oturum.p = null;
    yayin(oturum, { t: 'bitti', kod: exitCode });
    for (const istemci of [...oturum.istemciler]) {
      try { istemci.close(); } catch { /* zaten kapali */ }
    }
    // Ayni anahtar bu arada baska bir oturuma verilmisse onu silme.
    if (oturumlar.get(oturum.id) === oturum) oturumlar.delete(oturum.id);
  });

  return oturum;
}

const PORT = (() => {
  const ham = process.env.KOKPIT_PTY_PORT;
  if (ham === undefined || ham === '') return 0;
  const n = Number(ham);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : 0;
})();

const wss = new WebSocketServer({ host: '127.0.0.1', port: PORT });

wss.on('listening', () => {
  const port = wss.address().port;
  log('dinliyor port=' + port);
  // Ebeveyn bu satiri bekliyor.
  process.stdout.write(JSON.stringify({ hazir: true, port }) + '\n');
});

wss.on('error', (e) => {
  log('FAIL sunucu hatasi: ' + e.message);
  process.stdout.write(JSON.stringify({ hazir: false, hata: e.message }) + '\n');
  process.exit(1);
});

wss.on('connection', (ws, istek) => {
  // Yerel bir WS portu, tarayicidaki herhangi bir sayfanin da ulasabilecegi bir yuzeydir.
  // Token olmadan surec baslatilamaz.
  let gelenToken = '';
  try {
    gelenToken = new URL(istek.url, 'http://127.0.0.1').searchParams.get('token') || '';
  } catch { /* bozuk url -> bos token */ }

  if (!tokenGecerli(gelenToken)) {
    log('reddedildi: token uyusmadi');
    ws.close(4401, 'yetkisiz');
    return;
  }

  // Baglanti ayni anda tek oturuma baglidir; bagliyken gelen ac/baglan yok sayilir.
  let oturum = null;

  ws.on('message', (ham) => {
    let m;
    try { m = JSON.parse(ham.toString()); } catch { return; }

    if (m.t === 'ac' && !oturum) {
      const kimlik = typeof m.oturum === 'string' && /^[\w.-]{1,160}$/.test(m.oturum) ? m.oturum : '';

      if (KALICI) {
        // Kalici kipte kimliksiz acilis sunucuda kimlik kazanir; boylece baglanti kopsa da
        // ayni oturuma donulebilir.
        const anahtar = kimlik || crypto.randomUUID();
        const varOlan = oturumlar.get(anahtar);
        if (varOlan) {
          // Bu kimlikte yasayan oturum var: YENI SUREC ACILMAZ, baglanilir.
          oturum = varOlan;
          oturumaBaglan(ws, varOlan, m);
          return;
        }
        oturum = yeniOturumAc(ws, m, kimlik, anahtar);
        return;
      }

      // Bayrak kapali: bugunku davranis — her `ac` yeni bir surec. Harita anahtari yalniz
      // `liste` icindir; ayni kimlikle ikinci bir baglanti anahtari ezmesin diye benzersizlesir.
      let anahtar = kimlik || crypto.randomUUID();
      if (oturumlar.has(anahtar)) anahtar = anahtar + '#' + crypto.randomUUID().slice(0, 8);
      oturum = yeniOturumAc(ws, m, kimlik, anahtar);
      return;
    }

    if (m.t === 'baglan') {
      if (oturum) return;
      const kimlik = typeof m.oturum === 'string' && /^[\w.-]{1,160}$/.test(m.oturum) ? m.oturum : '';
      // Kalici olmayan kipte yasayan oturuma baglanma yoktur: davranis bugunkunun aynisi.
      const hedef = KALICI && kimlik ? oturumlar.get(kimlik) : null;
      if (hedef) {
        oturum = hedef;
        oturumaBaglan(ws, hedef, m);
      } else {
        gonder(ws, { t: 'yok', oturum: m.oturum });
      }
      return;
    }

    if (m.t === 'liste') {
      const liste = [];
      for (const o of oturumlar.values()) {
        liste.push({
          oturum: o.id,
          pid: o.pid,
          cwd: o.cwd,
          // Komut satirinin kendisi listeye yazilmaz; yalniz tur.
          komut: o.komut,
          servis: o.servis,
          baslangic: o.baslangic,
          istemci: o.istemciler.size,
          cols: o.cols,
          rows: o.rows,
          adres: o.sonAdres,
        });
      }
      gonder(ws, { t: 'liste', oturumlar: liste });
      return;
    }

    if (!oturum || !oturum.p) return;
    const o = oturum;

    if (m.t === 'bitir') {
      const hedef = o.p;
      log('bitir istendi pid=' + o.pid);
      // Servis: agac taskkill ile olunce kabuk da olmus olur. Ardindan p.kill() olu kabugun
      // konsolunu listelemeye calisiyor ve node-pty'nin yardimci sureci "AttachConsole failed"
      // ile cokuyordu (zararsiz ama gurultu; test:pty'de goruldu). Yalniz taskkill tutmazsa.
      const oldur = () => { try { hedef.kill(); } catch { /* zaten olmus */ } };
      if (o.servis) {
        agaciOldurAsenkron(o.pid, oldur);
      } else {
        oldur();
      }
      return;
    }

    if (m.t === 'veri' && typeof m.d === 'string') o.p.write(m.d);
    else if (m.t === 'cocuk') {
      // "Kabugun altinda hala bir sey calisiyor mu?" — kapatma onayi icin. Yalnizca
      // istek geldiginde sorulur (CIM sorgusu ~0.8 sn), asla surekli yoklanmaz.
      // `n` istek kimligi: ust uste iki soru gelirse cevaplar karismaz. Yanit YALNIZ sorana.
      const n = m.n;
      void cocukAdlari(o.pid).then((adlar) => gonder(ws, { t: 'cocuklar', n, adlar }));
    }
    else if (m.t === 'cik') {
      const n = m.n;
      const hedef = o.p;
      const pid = hedef.pid;
      log('guvenli cikis basladi pid=' + pid);
      void (async () => {
        const t0 = Date.now();
        hedef.write('\x1b');
        await uyu(800);
        if (o.p === hedef) hedef.write('\x03');
        await uyu(250);
        if (o.p === hedef) hedef.write('\x03');
        while (Date.now() - t0 < CIKIS_BEKLEME_MS) {
          await uyu(1000);
          // Kabugun kendisi bittiyse cocuk da yoktur.
          const adlar = o.p === hedef ? await cocukAdlari(pid) : [];
          if (adlar && adlar.length === 0) {
            log('guvenli cikis tamam pid=' + pid + ' (' + (Date.now() - t0) + ' ms)');
            gonder(ws, { t: 'cikis', n, temiz: true });
            return;
          }
        }
        log('guvenli cikis zaman asimi pid=' + pid);
        gonder(ws, { t: 'cikis', n, temiz: false });
      })();
    }
    else if (m.t === 'boyut') {
      boyutUygula(o, m.cols, m.rows);
      // Diger istemciler de ayni boyutu bilsin (son yazan kazanir).
      const haber = { t: 'boyut', cols: o.cols, rows: o.rows };
      for (const diger of o.istemciler) {
        if (diger === ws) continue;
        if (diger.readyState === diger.OPEN) {
          try { diger.send(JSON.stringify(haber)); } catch { /* kapaniyor */ }
        }
      }
    }
  });

  ws.on('close', () => {
    if (!oturum) return;
    const o = oturum;
    oturum = null;
    o.istemciler.delete(ws);

    if (KALICI) {
      // Kalici kipte surec yasar; yalniz baglanti ayrildi.
      log('ws ayrildi, oturum yasiyor pid=' + o.pid + ' istemci=' + o.istemciler.size);
      return;
    }

    // Bayrak kapali: bugunku davranis — baglanti kapaninca surec olur.
    if (o.p) {
      log('ws kapandi -> pty oldurulyor pid=' + o.p.pid);
      // Servis: agac taskkill ile olunce kabuk da olmus olur. Ardindan p.kill() olu kabugun
      // konsolunu listelemeye calisiyor ve node-pty'nin yardimci sureci "AttachConsole failed"
      // ile cokuyordu (zararsiz ama gurultu; test:pty'de goruldu). Yalniz taskkill tutmazsa.
      const hedef = o.p;
      const oldur = () => { try { hedef.kill(); } catch { /* zaten olmus */ } };
      if (o.servis) {
        // Kume'den taskkill bitince cikar: o arada sunucu kapanirsa cikis yolu da oldursun.
        agaciOldurAsenkron(hedef.pid, oldur);
      } else {
        oldur();
      }
      o.p = null;
    }
    if (oturumlar.get(o.id) === o) oturumlar.delete(o.id);
  });
});

if (BAGIMSIZ) {
  // systemd'de stdin /dev/null: hemen `end` gelir, bu yuzden stdin dinlenmez. Kapanis
  // sinyalle istenir; servis agaclari once oldurulur (yetim dev sunucusu kalmasin).
  const kapat = (sinyal) => {
    log(sinyal + ' -> servisler olduruluyor, cikiliyor');
    servisleriOldur();
    process.exit(0);
  };
  process.on('SIGTERM', () => kapat('SIGTERM'));
  process.on('SIGINT', () => kapat('SIGINT'));
} else {
  // Yetim birakmama: ebeveyn stdin'i kapatinca bu surec de kapanir. Servis agaclari once
  // oldurulur: ConPTY kapaninca dev sunucusunun torunlari yasamaya devam edebiliyor.
  process.stdin.on('end', () => { log('ebeveynin stdin"i kapandi -> cikiliyor'); servisleriOldur(); process.exit(0); });
  process.stdin.on('close', () => { servisleriOldur(); process.exit(0); });
  process.stdin.resume();
}

process.on('uncaughtException', (e) => { log('uncaughtException: ' + (e && e.stack)); });
