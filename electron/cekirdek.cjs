// Kokpit cekirdegi: Electron'dan BAGIMSIZ is mantigi (F3a). main.cjs bunu ipcMain'e baglayan
// ince kabuktur; ayni cekirdek duz Node altinda bir Linux sunucusunda HTTP + WebSocket RPC
// olarak da kosacak. Bu dosya (ve require ettigi moduller) 'electron' ISTEMEZ; masaustune ozgu
// tek adimlar `kabuk` arayuzunden, renderer'a itme `yayin`dan gecer.
//
// Kanal tablosu: anahtar kanal adi, deger handler. Electron `event` parametresi YOKTUR.
// `tekYonlu` kumesindekiler ipcMain.on (renderer `send`), digerleri ipcMain.handle (`invoke`).

const fs = require('fs');
const { durumOku } = require('./durum.cjs');
const ayarlar = require('./ayarlar.cjs');
const defter = require('./defter.cjs');
const beyin = require('./beyin.cjs');
const inboxNotu = require('./not.cjs');
const geriDoldurma = require('./doldur.cjs');
const kanca = require('./kanca.cjs');
const komutlar = require('./komutlar.cjs');
const calistir = require('./calistir.cjs');
const okuyucu = require('./vault-okuyucu.cjs');
const saglayici = require('./saglayici.cjs');

/**
 * olustur(o) secenekleri:
 * @param {object} o
 * @param {(kanal: string, ...veri: any[]) => void} o.yayin  main -> renderer itme kanallari
 * @param {(satir: string) => void} o.log
 * @param {() => boolean} [o.kapaniyorMu]  uygulama kapaniyor mu (defter 'kabuk' kapanisini yoksayar)
 * @param {object} [o.gece]  night-host arayuzu: resumeIds(), closed(id), identity(id, claude), hook(...)
 * @param {object} o.kabuk  masaustune ozgu yetenekler:
 *   - pencereVar(): boolean                          acik bir pencere var mi (diyalog kapisi)
 *   - pencereOdakla(): void                          pencereyi one getir
 *   - onaySor(secenek): Promise<boolean>             onay diyalogu; ilk dugme secildiyse true
 *   - secimSor(secenek, dugmeler): Promise<number>   cok secenekli diyalog; secilen dugmenin sirasi
 *   - disLinkAc(url): Promise<void>                  dis linki sistem tarayicisinda ac
 *   - klasorAc(yol): Promise<string|null>            klasoru sistemde ac; hata metni ya da null
 *   - dosyaAc(yol): Promise<string|null>             dosyayi varsayilan uygulamada ac; hata metni ya da null
 */

// Test kabugu: yerel diyalog CDP'den tiklanamaz. Yalniz test kosucusu (KOKPIT_TEST_KABUK=1)
// KOKPIT_TEST_SECIM ile cevabi onceden verebilir; normal calismada hic okunmaz.
const TEST_SECIM =
  process.env.KOKPIT_TEST_KABUK === '1' && process.env.KOKPIT_TEST_SECIM !== undefined
    ? Number(process.env.KOKPIT_TEST_SECIM)
    : null;

// Oturum defteri (Kokpit'in kendi verisi; bkz. defter.cjs).
const DEFTER_SEBEP = new Set(['kullanici', 'kabuk']);
const UUID_GECERLI = /^[0-9a-f-]{36}$/i;

function ayarCevabi(a) {
  return {
    kenarAcik: a.kenarAcik,
    yaziBoyutu: a.yaziBoyutu,
    arsivAcik: a.arsivAcik,
    okumaTema: a.okumaTema === 'acik' ? 'acik' : 'koyu',
  };
}

const BOS_GECE = { resumeIds: () => new Set(), closed: () => {}, identity: () => {}, hook: () => {} };

function olustur(o) {
  const yayin = o.yayin || (() => {});
  const kabuk = o.kabuk || {};
  const log = o.log || (() => {});
  const gece = o.gece || BOS_GECE;
  const kapaniyorMu = o.kapaniyorMu || (() => false);
  const hata = (baglam, e) => log('HATA ' + baglam + ': ' + (e && e.stack ? e.stack : e));

  // Bu calismada defterde acik olan sekmeler -> defterdeki son claude kimligi (yoksa null).
  // Kimlik olayi yalniz bunlara yazilir (servis bolmesi, kapanmis sekme defter disi) ve
  // acilistaki --session-id ile ayni kimlik ikinci kez yazilmaz.
  const defterAcik = new Map();

  /**
   * Kanca koprusu sekmenin claude kimliginin degistigini gordu (/clear ayni surecte yeni uuid
   * acar, olculdu 2026-10-05). Deftere yazilmazsa geri yukleme ve Surdur /clear oncesini acar.
   */
  function kimlikDegisti(id, claude) {
    if (typeof id !== 'string' || typeof claude !== 'string' || !UUID_GECERLI.test(claude)) return;
    if (defterAcik.has(id) && defterAcik.get(id) !== claude) {
      defter.ekle({ olay: 'kimlik', id, claude });
      defterAcik.set(id, claude);
    }
    yayin('oturum:kimlik', { id, claude });
    gece.identity(id, claude);
  }

  let oncekilerVerildi = false;

  const isleyiciler = {
    'durum:getir': async () => durumOku(),

    'klasor:ac': async (yol) => {
      if (typeof yol !== 'string' || !yol) return false;
      // Yalniz klasor: shell.openPath bir .exe/.bat yolunu CALISTIRIR. Renderer'dan gelen yol
      // bu kapidan bir dosya olarak gecmez.
      try {
        if (!fs.statSync(yol).isDirectory()) throw new Error('klasor degil');
      } catch (e) {
        log(`klasor acma reddedildi (${yol}): ${e.message}`);
        return false;
      }
      const acmaHatasi = await kabuk.klasorAc(yol);
      if (acmaHatasi) log(`klasor acilamadi (${yol}): ${acmaHatasi}`);
      return !acmaHatasi;
    },

    // Terminaldeki link: yalniz http(s). Baska sema (file:, javascript:) tarayiciya gitmez.
    'link:ac': async (url) => {
      if (typeof url !== 'string') return false;
      let u;
      try { u = new URL(url); } catch { return false; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        log('link reddedildi: ' + url.slice(0, 80));
        return false;
      }
      await kabuk.disLinkAc(u.toString());
      return true;
    },

    'pencere:odakla': () => kabuk.pencereOdakla(),

    // Yerel onay diyalogu. Renderer window.confirm kullanmaz: Electron'da odak ve
    // erisilebilirlik acisindan sistem diyalogu daha dogru.
    'onay:sor': async (secenek) => {
      if (!kabuk.pencereVar() || !secenek || typeof secenek !== 'object') return false;
      return kabuk.onaySor(secenek);
    },

    // Cok secenekli diyalog (guvenli kapat / zorla kapat / vazgec). Son dugme her zaman iptal;
    // secilen dugmenin sirasini doner.
    'secim:sor': async (secenek) => {
      if (!kabuk.pencereVar() || !secenek || typeof secenek !== 'object') return -1;
      const dugmeler = Array.isArray(secenek.dugmeler)
        ? secenek.dugmeler.slice(0, 4).map((d) => String(d))
        : [];
      if (dugmeler.length < 2) return -1;
      if (TEST_SECIM !== null) {
        log('test: secim diyalogu atlandi -> ' + dugmeler[TEST_SECIM]);
        return TEST_SECIM;
      }
      return kabuk.secimSor(secenek, dugmeler);
    },

    'defter:olay': (o2) => {
      if (!o2 || typeof o2 !== 'object' || typeof o2.id !== 'string') return;
      if (o2.olay === 'acildi' && typeof o2.ad === 'string' && typeof o2.yol === 'string') {
        // claude oturum kimligi (uuid): geri yukleme / surdurme tam o konusmayi acar.
        const claude = typeof o2.claude === 'string' && UUID_GECERLI.test(o2.claude) ? o2.claude : undefined;
        defter.ekle({ olay: 'acildi', id: o2.id, ad: o2.ad, yol: o2.yol, ...(claude ? { claude } : {}) });
        defterAcik.set(o2.id, claude ?? null);
      } else if (o2.olay === 'kapandi') {
        if (kapaniyorMu() && o2.sebep === 'kabuk') return;
        // Kanca koprusunun tuttugu oturum ozeti (tur, arac, dosya, +/-) defterde kalir.
        const ozet = kanca.ozet(o2.id);
        defter.ekle({
          olay: 'kapandi',
          id: o2.id,
          kod: Number.isInteger(o2.kod) ? o2.kod : null,
          sebep: DEFTER_SEBEP.has(o2.sebep) ? o2.sebep : 'kullanici',
          ...(ozet ? { ozet } : {}),
        });
        defterAcik.delete(o2.id);
        kanca.unut(o2.id);
        gece.closed(o2.id);
      }
    },

    'defter:oncekiler': () => {
      // Bir kez: ayni calismada ikinci sorgu bos doner (StrictMode cift effect'i dahil).
      if (oncekilerVerildi) return [];
      oncekilerVerildi = true;
      // Gece sekmeleri seritte teklif edilmez: night:resume onlari kendiliginden acar.
      const geceIdler = gece.resumeIds();
      const liste = defter.oncekiAcikOturumlar().filter((k) => !geceIdler.has(k.id));
      if (liste.length > 0) log('onceki calismadan acik kalan oturum: ' + liste.map((k) => k.ad).join(', '));
      return liste;
    },

    'defter:sonlar': () => {
      // Her son oturuma "beyne dustu mu" eklenir (transcript + flush durumu, salt okuma).
      const sonlar = defter.sonOturumlar();
      for (const [yol, k] of Object.entries(sonlar)) {
        try {
          k.beyin = beyin.oturumBeyinDurumu(yol, k.baslangic, k.claude);
          // "Surdur" yalniz konusma diskte varsa: claude ilk mesajdan once kapandiysa yoktur.
          k.surdurulebilir = beyin.transcriptVar(yol, k.claude);
        } catch (e) {
          log('beyin durumu okunamadi (' + yol + '): ' + e.message);
          k.beyin = 'yok';
          k.surdurulebilir = false;
        }
      }
      return sonlar;
    },

    // Kanca koprusu: oturum etkinligi, limitler, statusline baglami. Ilk yukleme icin anlik.
    'etkinlik:anlik': async () => {
      await kanca.baslat().catch(() => {});
      return kanca.anlik();
    },

    // Calistir tarifi (~/.kokpit/calistir.json + package.json; bkz. calistir.cjs).
    'calistir:tarif': (yol) => calistir.tarif(yol),
    'calistir:kaydet': (yol, komut) => calistir.kaydet(yol, komut),

    // Hizli komutlar (~/.kokpit/komutlar.json, Kokpit'in kendi verisi). Duzenleme dosyayi
    // varsayilan uygulamada acar; yol sabit, renderer'dan yol alinmaz.
    'komutlar:getir': () => komutlar.oku(),
    'komutlar:duzenle': async () => {
      komutlar.oku(); // yoksa varsayilanlarla olusur
      const acmaHatasi = await kabuk.dosyaAc(komutlar.DOSYA);
      if (acmaHatasi) log('komutlar.json acilamadi: ' + acmaHatasi);
      return !acmaHatasi;
    },

    // Acik oturumlarin bağlam buyuklugu (transcript'in sonu, salt okuma).
    'oturum:baglam': (liste) => {
      const sonuc = {};
      if (!Array.isArray(liste)) return sonuc;
      for (const k of liste.slice(0, 24)) {
        if (!k || typeof k.id !== 'string' || typeof k.yol !== 'string' || !Number.isFinite(k.baslangic)) continue;
        try {
          sonuc[k.id] = beyin.oturumBaglami(k.yol, k.baslangic, typeof k.claude === 'string' ? k.claude : undefined);
        } catch (e) {
          log('bağlam okunamadi (' + k.yol + '): ' + e.message);
          sonuc[k.id] = null;
        }
      }
      return sonuc;
    },

    // Beyne dusmemis tek oturumu vault'un kendi betigiyle doldurur (bkz. doldur.cjs).
    'beyin:doldur': (session, proje) => geriDoldurma.doldur(session, proje),

    // Vault'a TEK yazma: Inbox notu (bkz. not.cjs). Sona ekleme, ustune yazma yok.
    'not:ekle': (metin, kaynak) =>
      inboxNotu.ekle(metin, typeof kaynak === 'string' ? kaynak.slice(0, 60) : null),

    // Okuma sayfasi (v2.9): vault'un dar kesimini SALT okur (bkz. vault-okuyucu.cjs).
    'vault:liste': (bolum) => okuyucu.liste(String(bolum)),
    'vault:akis': (n) => okuyucu.akis(n),
    'vault:oku': (yol) => okuyucu.oku(yol),
    'vault:cozumle': (hedef, kaynak) => okuyucu.cozumle(hedef, kaynak),
    'vault:projeler': () => okuyucu.projeOzetleri(),
    'vault:okundu': (yol, mtime) => okuyucu.okundu(yol, mtime),
    'vault:hepsi-okundu': () => okuyucu.hepsiOkundu(),
    'vault:okunmamis': () => okuyucu.okunmamisSayisi(),
    'vault:tazele': () => okuyucu.tazele(),

    'ayar:getir': () => ayarCevabi(ayarlar.oku()),
    'ayar:kaydet': (yama) => ayarCevabi(ayarlar.yaz(ayarlar.rendererYamasi(yama))),

    // Model saglayicisi (~/.kokpit/saglayici.json): anahtar renderer'a donmez, yalniz var/yok.
    'saglayici:getir': () => saglayici.gorunum(),
    'saglayici:kaydet': (yama) => saglayici.kaydet(yama),
  };

  // Tek yonlu kanallar (renderer `send`, `invoke` degil): deger dondurmezler.
  const tekYonlu = new Set(['defter:olay']);

  function cagir(ad, ...a) {
    if (!Object.prototype.hasOwnProperty.call(isleyiciler, ad)) {
      return Promise.reject(new Error('bilinmeyen kanal: ' + ad));
    }
    return Promise.resolve().then(() => isleyiciler[ad](...a));
  }

  /** Uygulama hazir olunca cekirdek kurulumlari: kanca koprusunu baslat. */
  function baslat() {
    kanca
      .baslat({
        yayin: (a) => yayin('etkinlik:anlik', a),
        sinyal: (id, sinyal, durum) => {
          // Durum sinyalle birlikte gider: yayin 80 ms kisiliyor, bildirim metni bayat olmasin.
          yayin('etkinlik:sinyal', { id, sinyal, durum });
        },
        kimlik: kimlikDegisti,
        hook: gece.hook,
      })
      .catch((e) => hata('kanca baslatilamadi', e));
  }

  /** Kapanista cekirdek temizligi: kanca koprusunu durdur. */
  function kapat() {
    kanca.durdur();
  }

  return { adlar: Object.keys(isleyiciler), tekYonlu, cagir, baslat, kapat };
}

module.exports = { olustur };
