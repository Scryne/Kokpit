// Cekirdek testi (F3a): electron/main.cjs'in is mantigi Electron'suz, duz node altinda kosuyor mu.
// KOKPIT_DIZIN ve KOKPIT_VAULT gecici dizinlere cevrilir (moduller yuklenmeden ONCE); gercek
// ~/.kokpit ve vault'a dokunulmaz. Bicim scripts/test-kanca.cjs ile ayni: PASS/FAIL satirlari.
const os = require('os');
const path = require('path');
const fs = require('fs');
const Module = require('module');

const GECICI = fs.mkdtempSync(path.join(os.tmpdir(), 'kokpit-cekirdek-'));
process.env.KOKPIT_DIZIN = path.join(GECICI, 'kokpit');
process.env.KOKPIT_VAULT = path.join(GECICI, 'vault');
fs.mkdirSync(process.env.KOKPIT_VAULT, { recursive: true });

const KOK = path.join(__dirname, '..');

let gecen = 0;
let kalan = 0;
function kontrol(ad, kosul, ayrinti) {
  if (kosul) {
    gecen++;
    console.log('PASS ' + ad);
  } else {
    kalan++;
    console.log('FAIL ' + ad + (ayrinti !== undefined ? '  -> ' + JSON.stringify(ayrinti) : ''));
  }
}

// --- 1. Yukleme sirasinda electron ISTENMIYOR ---
// Module._load sarmalanir: cekirdek (ve require ettigi moduller) 'electron' isterse test duser.
const eskiYukle = Module._load;
Module._load = function (istek, ...geri) {
  if (istek === 'electron') throw new Error('cekirdek.cjs electron istedi');
  return eskiYukle.call(this, istek, ...geri);
};
let modul = null;
try {
  modul = require(path.join(KOK, 'electron', 'cekirdek.cjs'));
  kontrol('cekirdek electron istemeden yuklendi', true);
} catch (e) {
  kontrol('cekirdek electron istemeden yuklendi', false, e.message);
} finally {
  Module._load = eskiYukle;
}

(async () => {
  if (!modul) {
    console.log('\n0 gecti, ' + kalan + ' kaldi');
    process.exit(1);
  }

  // --- 2. olustur: sahte yayin/kabuk/log ---
  const cagrilar = [];
  const yayinlar = [];
  const kabuk = {
    pencereVar: () => true,
    pencereOdakla: () => cagrilar.push(['pencereOdakla']),
    onaySor: async () => true,
    secimSor: async () => 0,
    disLinkAc: async (url) => cagrilar.push(['disLinkAc', url]),
    klasorAc: async (yol) => { cagrilar.push(['klasorAc', yol]); return null; },
    dosyaAc: async (yol) => { cagrilar.push(['dosyaAc', yol]); return null; },
  };
  const cekirdek = modul.olustur({
    yayin: (kanal, ...veri) => yayinlar.push([kanal, ...veri]),
    kabuk,
    log: () => {},
  });
  kontrol('adlar bos degil', Array.isArray(cekirdek.adlar) && cekirdek.adlar.length > 0, cekirdek.adlar);

  const preload = fs.readFileSync(path.join(KOK, 'electron', 'preload.cjs'), 'utf8');
  const preloadKanallari = new Set(preload.match(/[a-z][a-z0-9-]*:[a-z][a-z0-9-]*/g) || []);
  const disarida = cekirdek.adlar.filter((ad) => !preloadKanallari.has(ad));
  kontrol('adlar preload kanallarinin alt kumesi', disarida.length === 0, disarida);

  // --- 3. Bilinmeyen kanal reddediliyor ---
  let reddedildi = false;
  try {
    await cekirdek.cagir('yok:kanal');
  } catch (e) {
    reddedildi = /bilinmeyen/.test(e.message);
  }
  kontrol('bilinmeyen kanal reddediliyor', reddedildi);

  // --- 4. Ayar yazilip okunuyor ---
  const ayar0 = await cekirdek.cagir('ayar:getir');
  await cekirdek.cagir('ayar:kaydet', { kenarAcik: false, yaziBoyutu: 18 });
  const ayar1 = await cekirdek.cagir('ayar:getir');
  kontrol(
    'ayar yazilip okunuyor',
    ayar0.yaziBoyutu === 13 && ayar1.kenarAcik === false && ayar1.yaziBoyutu === 18,
    { ayar0, ayar1 }
  );

  // --- 5. Komut listesi bos dizinde hatasiz ---
  const komutListesi = await cekirdek.cagir('komutlar:getir');
  kontrol('komut listesi bos dizinde hatasiz', Array.isArray(komutListesi) && komutListesi.length > 0, komutListesi && komutListesi.length);

  // --- 6. Defter sorgusu bos dizinde hatasiz ---
  const sonlar = await cekirdek.cagir('defter:sonlar');
  kontrol('defter sorgusu bos dizinde hatasiz', sonlar && typeof sonlar === 'object' && Object.keys(sonlar).length === 0, sonlar);
  const oncekiler = await cekirdek.cagir('defter:oncekiler');
  kontrol('defter oncekiler bos dizinde hatasiz', Array.isArray(oncekiler) && oncekiler.length === 0, oncekiler);

  // --- 7. kabuk'a inen handler ---
  await cekirdek.cagir('pencere:odakla');
  kontrol('kabuk.pencereOdakla cagrildi', cagrilar.some(([ad]) => ad === 'pencereOdakla'), cagrilar);
  await cekirdek.cagir('link:ac', 'https://example.com/x');
  kontrol('dis link kabuk uzerinden acilir', cagrilar.some(([ad, url]) => ad === 'disLinkAc' && url === 'https://example.com/x'), cagrilar);
  const kotuLink = await cekirdek.cagir('link:ac', 'file:///etc/passwd');
  kontrol('http(s) disi link reddedilir', kotuLink === false);

  // --- 8. kapat hatasiz ve surec asili kalmaz ---
  let kapandi = true;
  try {
    cekirdek.kapat();
  } catch {
    kapandi = false;
  }
  kontrol('kapat hatasiz donuyor', kapandi);

  fs.rmSync(GECICI, { recursive: true, force: true });
  console.log('\n' + gecen + ' gecti, ' + kalan + ' kaldi');
  if (kalan === 0) console.log('TUMU GECTI');
  process.exit(kalan === 0 ? 0 : 1);
})();
