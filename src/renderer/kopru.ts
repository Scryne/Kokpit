/**
 * Tarayici koprusu. Kokpit'in arayuzu her seyi `window.kokpit` uzerinden ister. Electron'da
 * bunu preload kurar (electron/preload.cjs); tarayicida kurulu degildir ve bu modul AYNI
 * arayuzu `/rpc` WebSocket'i uzerinden sunucuya (sunucu/kokpit-sunucu.cjs) baglar.
 *
 * Electron'da (`window.kokpit` zaten var) bu modul hicbir sey kurmaz, hicbir baglanti acmaz.
 * Tarayiciya ozgu davranis `sunucuModu` ile secilir.
 *
 * Protokol: istek `{n, ad, arg}` -> yanit `{n, sonuc|hata}`; `n`siz istek tek yonludur.
 * Sunucudan itme: `{kanal, veri: [...]}`.
 */
import type { SicilKaydi } from './types';

/** true: arayuz tarayicida, sunucuya baglanarak calisiyor. Electron'da false. */
export const sunucuModu: boolean = typeof window.kokpit === 'undefined';

// --- Sunucudan sorulan sorular (onay / secim diyalogu) -------------------------

export interface SunucuSorusu {
  n: number;
  tur: 'onay' | 'secim';
  secenek: { baslik?: string; mesaj?: string; ayrinti?: string; onayla?: string };
  /** `secim` icin dugme metinleri; `onay` icin null (dugmeleri arayuz kurar). */
  dugmeler: string[] | null;
}

type Giden = {
  n?: number;
  ad: string;
  arg: unknown[];
  coz?: (v: unknown) => void;
  red?: (e: Error) => void;
  zaman?: ReturnType<typeof setTimeout>;
};

const KUYRUK_ZAMAN_ASIMI_MS = 30_000;
const YENIDEN_ILK_MS = 1000;
const YENIDEN_TAVAN_MS = 15_000;
/** Yol kopyalama itmesi yalniz bu sure icinde bu istemcinin kendi istegine karsilik gelir. */
const YOL_BEKLEME_MS = 5000;

let ws: WebSocket | null = null;
let sayac = 0;
let bekleme = YENIDEN_ILK_MS;
let yenidenZamani: ReturnType<typeof setTimeout> | undefined;
let yolBeklenen = 0;
let sorular: SunucuSorusu[] = [];

const yanitBekleyen = new Map<number, Giden>();
const kuyruk: Giden[] = [];
const dinleyiciler = new Map<string, Set<(veri: unknown[]) => void>>();
const baglantiDinleyicileri = new Set<() => void>();
const soruDinleyicileri = new Set<() => void>();
const bildirimDinleyicileri = new Set<(metin: string) => void>();

const acikMi = () => ws !== null && ws.readyState === WebSocket.OPEN;

function soruDegisti() {
  for (const cb of soruDinleyicileri) cb();
}

function gonder(is: Giden) {
  if (!ws) return;
  if (is.n !== undefined) {
    yanitBekleyen.set(is.n, is);
    ws.send(JSON.stringify({ n: is.n, ad: is.ad, arg: is.arg }));
  } else {
    ws.send(JSON.stringify({ ad: is.ad, arg: is.arg }));
  }
}

/** Yanit bekleyen cagri. Kopukken kuyruga girer; 30 sn icinde baglanti gelmezse reddedilir. */
function cagir<T = unknown>(ad: string, ...arg: unknown[]): Promise<T> {
  return new Promise<T>((coz, red) => {
    const is: Giden = { n: ++sayac, ad, arg, coz: coz as (v: unknown) => void, red };
    if (acikMi()) {
      gonder(is);
      return;
    }
    is.zaman = setTimeout(() => {
      const i = kuyruk.indexOf(is);
      if (i >= 0) kuyruk.splice(i, 1);
      red(new Error('Sunucuya bağlanılamadı'));
    }, KUYRUK_ZAMAN_ASIMI_MS);
    kuyruk.push(is);
  });
}

/** Tek yonlu cagri (yanit yok). Kopukken ayni kuyruk ve ayni sure siniri. */
function yolla(ad: string, ...arg: unknown[]): void {
  const is: Giden = { ad, arg };
  if (acikMi()) {
    gonder(is);
    return;
  }
  is.zaman = setTimeout(() => {
    const i = kuyruk.indexOf(is);
    if (i >= 0) kuyruk.splice(i, 1);
  }, KUYRUK_ZAMAN_ASIMI_MS);
  kuyruk.push(is);
}

/** Itme kanalina abone ol; preload'daki gibi aboneligi kaldiran fonksiyon doner. */
function dinle(kanal: string, cb: (veri: unknown[]) => void): () => void {
  let kume = dinleyiciler.get(kanal);
  if (!kume) {
    kume = new Set();
    dinleyiciler.set(kanal, kume);
  }
  kume.add(cb);
  return () => {
    kume!.delete(cb);
  };
}

function itmeDagit(kanal: string, veri: unknown[]) {
  const kume = dinleyiciler.get(kanal);
  if (kume) for (const cb of [...kume]) cb(veri);
}

function bildir(metin: string) {
  for (const cb of bildirimDinleyicileri) cb(metin);
}

// --- Tarayiciya ozgu karsiliklar ----------------------------------------------

function yolKopyala(yol: unknown) {
  // Yalniz bu istemcinin kendi isteginin sonucu: baska cihazin tiklamasi bu panoyu ezmesin.
  if (Date.now() - yolBeklenen > YOL_BEKLEME_MS || typeof yol !== 'string') return;
  yolBeklenen = 0;
  void navigator.clipboard.writeText(yol).then(
    () => bildir('Yol panoya kopyalandı'),
    () => {
      /* pano izni yok: sessiz */
    }
  );
}

function odakBildirimi() {
  if (!document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
  const b = new Notification('Kokpit');
  b.onclick = () => {
    window.focus();
    b.close();
  };
}

function linkAcYerel(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  // Sunucudaki `link:ac` ile ayni kapi: yalniz http(s).
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  window.open(u.toString(), '_blank', 'noopener');
  return true;
}

async function dosyaYukle(dosya: File): Promise<string> {
  try {
    const yanit = await fetch('/yukle?ad=' + encodeURIComponent(dosya.name), { method: 'POST', body: dosya });
    if (!yanit.ok) return '';
    const j = (await yanit.json()) as { yol?: unknown };
    return typeof j.yol === 'string' ? j.yol : '';
  } catch {
    return '';
  }
}

function soruAl(): SunucuSorusu | null {
  return sorular[0] ?? null;
}

// --- Baglanti -------------------------------------------------------------------

function mesajIsle(ham: string) {
  let m: { n?: number; sonuc?: unknown; hata?: string; kanal?: string; veri?: unknown[] };
  try {
    m = JSON.parse(ham);
  } catch {
    return;
  }
  if (!m || typeof m !== 'object') return;
  if (typeof m.n === 'number') {
    const is = yanitBekleyen.get(m.n);
    if (!is) return;
    yanitBekleyen.delete(m.n);
    if (m.hata !== undefined) is.red?.(new Error(String(m.hata)));
    else is.coz?.(m.sonuc);
    return;
  }
  if (typeof m.kanal !== 'string') return;
  const veri = Array.isArray(m.veri) ? m.veri : [];
  switch (m.kanal) {
    case 'kabuk:sor': {
      const s = veri[0] as SunucuSorusu | undefined;
      if (!s || typeof s.n !== 'number' || (s.tur !== 'onay' && s.tur !== 'secim')) return;
      sorular = [...sorular, { n: s.n, tur: s.tur, secenek: s.secenek ?? {}, dugmeler: Array.isArray(s.dugmeler) ? s.dugmeler : null }];
      soruDegisti();
      return;
    }
    case 'kabuk:kapandi': {
      // Soru baska bir cihazda yanitlandi.
      const sayi = veri[0];
      if (sorular.some((s) => s.n === sayi)) {
        sorular = sorular.filter((s) => s.n !== sayi);
        soruDegisti();
      }
      return;
    }
    case 'kabuk:link':
      if (typeof veri[0] === 'string') linkAcYerel(veri[0]);
      return;
    case 'kabuk:yol':
      yolKopyala(veri[0]);
      return;
    case 'kabuk:odak':
      odakBildirimi();
      return;
    default:
      itmeDagit(m.kanal, veri);
  }
}

function baglan() {
  yenidenZamani = undefined;
  const adres = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/rpc';
  let yeni: WebSocket;
  try {
    yeni = new WebSocket(adres);
  } catch {
    yenidenPlanla();
    return;
  }
  ws = yeni;
  yeni.onopen = () => {
    bekleme = YENIDEN_ILK_MS;
    for (const is of kuyruk.splice(0)) {
      if (is.zaman) clearTimeout(is.zaman);
      gonder(is);
    }
    for (const cb of [...baglantiDinleyicileri]) cb();
  };
  yeni.onmessage = (ev) => mesajIsle(String(ev.data));
  yeni.onclose = () => {
    if (ws !== yeni) return;
    ws = null;
    // Yaniti gelmeyecek cagrilar: tekrar gondermek (ornegin sicil:ekle) ikilemeye yol acardi.
    for (const is of yanitBekleyen.values()) is.red?.(new Error('Sunucu bağlantısı koptu'));
    yanitBekleyen.clear();
    // Bekleyen diyaloglar eskidi: sunucu soruyu zaman asimiyla kendisi kapatir.
    if (sorular.length > 0) {
      sorular = [];
      soruDegisti();
    }
    yenidenPlanla();
  };
  // Hata olayindan sonra close da gelir; yeniden baglanma orada.
  yeni.onerror = () => {};
}

function yenidenPlanla() {
  if (yenidenZamani !== undefined) return;
  yenidenZamani = setTimeout(baglan, bekleme);
  bekleme = Math.min(bekleme * 2, YENIDEN_TAVAN_MS);
}

// --- Disa verilenler -------------------------------------------------------------

/** Diyalog bileseni icin: siradaki soru (kararli nesne; yoksa null). */
export const soruDinle = (cb: () => void): (() => void) => {
  soruDinleyicileri.add(cb);
  return () => {
    soruDinleyicileri.delete(cb);
  };
};
export const siradakiSoru = soruAl;

/** Soruyu yanitlar: onay icin true/false, secim icin dugme sirasi. */
export function soruyuYanitla(n: number, deger: boolean | number) {
  if (!sorular.some((s) => s.n === n)) return;
  sorular = sorular.filter((s) => s.n !== n);
  soruDegisti();
  yolla('kabuk:yanit', n, deger);
}

/** "Yol kopyalandi" gibi kisa bildirimler; App mevcut bildirim satirinda gosterir. */
export function bildirimDinle(cb: (metin: string) => void): () => void {
  bildirimDinleyicileri.add(cb);
  return () => {
    bildirimDinleyicileri.delete(cb);
  };
}

/** Ortak oturum sicili (yalniz sunucu modunda; Electron'da null). */
export const sicil = sunucuModu
  ? {
      liste: () => cagir<SicilKaydi[]>('sicil:liste'),
      ekle: (kayit: Partial<SicilKaydi>) => cagir<SicilKaydi>('sicil:ekle', kayit),
      guncelle: (oturum: string, alanlar: Partial<SicilKaydi>) =>
        cagir<SicilKaydi | null>('sicil:guncelle', oturum, alanlar),
      sil: (oturum: string) => cagir<boolean>('sicil:sil', oturum),
      /** Her degisiklikte sunucu tam listeyi iter. */
      degisti: (cb: (liste: SicilKaydi[]) => void) =>
        dinle('sicil:degisti', (v) => {
          if (Array.isArray(v[0])) cb(v[0] as SicilKaydi[]);
        }),
      /** /rpc baglantisi her (yeniden) kuruldugunda cagrilir; zaten aciksa hemen. */
      baglandi: (cb: () => void) => {
        baglantiDinleyicileri.add(cb);
        if (acikMi()) cb();
        return () => {
          baglantiDinleyicileri.delete(cb);
        };
      },
    }
  : null;

if (sunucuModu) {
  const kokpit: Window['kokpit'] = {
    durumGetir: () => cagir('durum:getir'),
    klasorAc: (yol) => {
      yolBeklenen = Date.now();
      return cagir('klasor:ac', yol);
    },
    ptyBilgi: async () => {
      try {
        const b = await cagir<{ yol?: unknown }>('pty:bilgi');
        return b && typeof b.yol === 'string' ? { bilgi: { yol: b.yol } } : { hata: 'Terminal sunucusu yolu alınamadı' };
      } catch (e) {
        return { hata: e instanceof Error ? e.message : String(e) };
      }
    },
    dosyaYolu: (dosya) => dosyaYukle(dosya),
    // Link yerelde acilir: sunucu yolundan donen itme tum cihazlarda sekme acardi ve tiklamadan
    // sonra gelen `window.open` acilir pencere engeline takilirdi.
    linkAc: async (url) => linkAcYerel(url),
    // Tarayici penceresi bu istemcinin kendisi; sunucu yolu baska cihazlara bildirim yollardi.
    pencereOdakla: async () => {
      window.focus();
    },
    onayla: (secenek) => cagir<boolean>('onay:sor', secenek).catch(() => false),
    sec: (secenek) => cagir<number>('secim:sor', secenek).catch(() => -1),
    ayarGetir: () => cagir('ayar:getir'),
    ayarKaydet: (yama) => cagir('ayar:kaydet', yama),
    saglayiciGetir: () => cagir('saglayici:getir'),
    saglayiciKaydet: (yama) => cagir('saglayici:kaydet', yama),
    kapanisSorulunca: (cb) => dinle('kapanis:sor', () => cb()),
    kapanisAlindi: () => yolla('kapanis:alindi'),
    kapanisIptal: () => yolla('kapanis:iptal'),
    kapanisOnayla: () => yolla('kapanis:onay'),
    defterOlay: (olay) => yolla('defter:olay', olay),
    defterOncekiler: () => cagir('defter:oncekiler'),
    defterSonlar: () => cagir('defter:sonlar'),
    notEkle: (metin, kaynak) => cagir('not:ekle', metin, kaynak),
    notAcSorulunca: (cb) => dinle('not:ac', () => cb()),
    oturumBaglami: (liste) => cagir('oturum:baglam', liste),
    vaultListe: (bolum) => cagir('vault:liste', bolum),
    vaultAkis: (n) => cagir('vault:akis', n),
    vaultOku: (yol) => cagir('vault:oku', yol),
    vaultCozumle: (hedef, kaynak) => cagir('vault:cozumle', hedef, kaynak),
    vaultProjeler: () => cagir('vault:projeler'),
    vaultOkundu: (yol, mtime) => cagir('vault:okundu', yol, mtime),
    vaultHepsiOkundu: () => cagir('vault:hepsi-okundu'),
    vaultOkunmamis: () => cagir('vault:okunmamis'),
    vaultTazele: () => cagir('vault:tazele'),
    beyinDoldur: (session, proje) => cagir('beyin:doldur', session, proje),
    etkinlikAnlik: () => cagir('etkinlik:anlik'),
    etkinlikDinle: (cb) => dinle('etkinlik:anlik', (v) => cb(v[0] as never)),
    sinyalDinle: (cb) => dinle('etkinlik:sinyal', (v) => cb(v[0] as never)),
    kimlikDinle: (cb) => dinle('oturum:kimlik', (v) => cb(v[0] as never)),
    calistirTarif: (yol) => cagir('calistir:tarif', yol),
    calistirKaydet: (yol, komut) => cagir('calistir:kaydet', yol, komut),
    komutlarGetir: () => cagir('komutlar:getir'),
    komutlarDuzenle: () => {
      yolBeklenen = Date.now();
      return cagir('komutlar:duzenle');
    },
    // Tarayicida "pencere arka planda" = sekme gizli.
    pencereOdakDinle: (cb) => {
      const d = () => cb(document.visibilityState === 'visible');
      document.addEventListener('visibilitychange', d);
      return () => document.removeEventListener('visibilitychange', d);
    },
    // Gece gorevi sunucuda yok (`desteklenmiyor`); arayuz bunu sunucuModu ile gizler.
    nightToggle: (x) => yolla('night:toggle', x),
    nightCancel: () => yolla('night:cancel'),
    nightResume: async () => {
      const r = await cagir<unknown>('night:resume');
      return Array.isArray(r) ? r : [];
    },
    nightStateListen: (cb) => dinle('night:state', (v) => cb(v[0] as never)),
    nightActionListen: (cb) => dinle('night:action', (v) => cb(v[0] as never)),
  };
  window.kokpit = kokpit;
  baglan();
}
