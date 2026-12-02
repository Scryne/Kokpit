// Acik oturumlarin cihazlar arasi ORTAK listesi.
//
// Bugune kadar bu liste yalniz arayuzun belleğinde yasiyordu: baska bir cihazdan (tablet,
// ikinci tarayici) bakan kullanici hangi claude oturumlarinin acik oldugunu goremiyordu.
// Bu modul listeyi `<KOKPIT_DIZIN>/sicil.json` altinda kalici tutar; sunucu her degisikligi
// `sicil:degisti` olarak yayinlar.
//
// `canli` alani PTY sunucusunun `liste` yanitiyla eslenir. PTY'de yasamayan kayit SILINMEZ:
// sunucu yeniden basladiysa arayuz kaydi `claude` kimligiyle surdurmeyi onerebilsin.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { KOKPIT_DIZIN } = require('./config.cjs');

const CLAUDE_KOMUTLARI = new Set(['claude', 'claude-devam']);

/** Diskten okunan ham kayitlari guvenli bir sekle indirger. Bozuk dosya listeyi durdurmaz. */
function kayitNormalle(k) {
  if (!k || typeof k !== 'object') return null;
  if (typeof k.oturum !== 'string' || !k.oturum) return null;
  return {
    oturum: k.oturum,
    baslik: typeof k.baslik === 'string' ? k.baslik : '',
    cwd: typeof k.cwd === 'string' ? k.cwd : '',
    komut: typeof k.komut === 'string' ? k.komut : 'kabuk',
    claude: typeof k.claude === 'string' && k.claude ? k.claude : null,
    calistir: typeof k.calistir === 'string' ? k.calistir : null,
    sira: Number.isFinite(k.sira) ? k.sira : 0,
    acildi: Number.isFinite(k.acildi) ? k.acildi : 0,
    canli: typeof k.canli === 'boolean' ? k.canli : true,
  };
}

/**
 * @param {object} [o]
 * @param {string} [o.dizin]  varsayilan KOKPIT_DIZIN
 * @param {(liste: object[]) => void} [o.degisti]  her degisiklikte tam liste
 */
function olustur(o = {}) {
  const dizin = o.dizin ? path.resolve(o.dizin) : KOKPIT_DIZIN;
  const dosya = path.join(dizin, 'sicil.json');
  const degisti = typeof o.degisti === 'function' ? o.degisti : () => {};

  let kayitlar = [];
  try {
    const ham = JSON.parse(fs.readFileSync(dosya, 'utf8'));
    if (Array.isArray(ham)) kayitlar = ham.map(kayitNormalle).filter(Boolean);
  } catch {
    // Dosya yok ya da bozuk: bos listeyle basla. Ilk yazimda duzelir.
  }

  function kopyala(liste) {
    return liste.map((k) => ({ ...k }));
  }

  /** Atomik yazim: gecici dosya + yeniden adlandirma (yarim JSON kalmasin). */
  function yaz() {
    fs.mkdirSync(dizin, { recursive: true });
    const gecici = dosya + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(gecici, JSON.stringify(kayitlar, null, 2) + '\n', 'utf8');
    fs.renameSync(gecici, dosya);
  }

  function bildir() {
    try {
      degisti(kopyala(kayitlar));
    } catch {
      // Dinleyici hatasi listeyi bozmaz; sunucu kendi yayin hatasini loglar.
    }
  }

  function degistirVeBildir() {
    yaz();
    bildir();
  }

  function ekle(kayit) {
    if (!kayit || typeof kayit !== 'object') throw new Error('kayit gerekli');
    // Yalniz bilinen alanlar alinir, metinler kesilir: istemciden gelen her sey diske yazilmaz.
    const kes = (v, n) => (typeof v === 'string' ? v.slice(0, n) : v);
    const k = {
      oturum: kes(kayit.oturum, 160),
      baslik: kes(kayit.baslik, 200),
      cwd: kes(kayit.cwd, 1024),
      komut: kes(kayit.komut, 32),
      claude: kes(kayit.claude, 64),
      calistir: kes(kayit.calistir, 500),
      sira: kayit.sira,
      acildi: kayit.acildi,
      canli: kayit.canli,
    };
    if (typeof k.oturum !== 'string' || !k.oturum) k.oturum = crypto.randomUUID();
    // Yeni claude oturumunun kimligi Kokpit'te dogar: `--session-id <uuid>` ile acilacak.
    if (CLAUDE_KOMUTLARI.has(k.komut) && (typeof k.claude !== 'string' || !k.claude)) {
      k.claude = crypto.randomUUID();
    }
    k.baslik = typeof k.baslik === 'string' ? k.baslik : '';
    k.cwd = typeof k.cwd === 'string' ? k.cwd : '';
    k.komut = typeof k.komut === 'string' ? k.komut : 'kabuk';
    k.claude = typeof k.claude === 'string' && k.claude ? k.claude : null;
    k.calistir = typeof k.calistir === 'string' ? k.calistir : null;
    k.sira = Number.isFinite(k.sira) ? k.sira : kayitlar.length;
    k.acildi = Number.isFinite(k.acildi) ? k.acildi : Date.now();
    k.canli = typeof k.canli === 'boolean' ? k.canli : true;

    const yer = kayitlar.findIndex((x) => x.oturum === k.oturum);
    if (yer >= 0) kayitlar[yer] = k;
    else kayitlar.push(k);
    degistirVeBildir();
    return { ...k };
  }

  function guncelle(oturum, alanlar) {
    const yer = kayitlar.findIndex((x) => x.oturum === oturum);
    if (yer < 0 || !alanlar || typeof alanlar !== 'object') return null;
    const yeni = { ...kayitlar[yer], ...alanlar };
    // Kimlik alani degismez: kaydin anahtaridir.
    yeni.oturum = oturum;
    kayitlar[yer] = kayitNormalle(yeni);
    degistirVeBildir();
    return { ...kayitlar[yer] };
  }

  function sil(oturum) {
    const once = kayitlar.length;
    kayitlar = kayitlar.filter((k) => k.oturum !== oturum);
    if (kayitlar.length === once) return false;
    degistirVeBildir();
    return true;
  }

  function liste() {
    return kopyala(kayitlar);
  }

  /** PTY `liste` yaniti (ya da dogrudan oturum dizisi) ile canli alanini esler. */
  function esle(ptyListesi) {
    const dizi = Array.isArray(ptyListesi)
      ? ptyListesi
      : ptyListesi && Array.isArray(ptyListesi.oturumlar)
        ? ptyListesi.oturumlar
        : null;
    if (!dizi) return liste();
    const canli = new Set(
      dizi.map((o) => (o && typeof o.oturum === 'string' ? o.oturum : null)).filter(Boolean)
    );
    let degistiMi = false;
    for (const k of kayitlar) {
      const yeni = canli.has(k.oturum);
      if (k.canli !== yeni) {
        k.canli = yeni;
        degistiMi = true;
      }
    }
    if (degistiMi) degistirVeBildir();
    return liste();
  }

  return { ekle, guncelle, sil, liste, esle, dosya };
}

module.exports = { olustur };
