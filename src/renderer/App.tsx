import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Boxes,
  ChevronRight,
  ExternalLink,
  History,
  Inbox,
  LayoutDashboard,
  Moon,
  PanelLeft,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  SplitSquareHorizontal,
  TerminalSquare,
  X,
} from 'lucide-react';
import type {
  AyarBolumu,
  Durum,
  Efor,
  EtkinlikAnlik,
  GonderIstegi,
  HizliKomut,
  NightTabState,
  NightView,
  OkumaBolumu,
  OkumaTema,
  OturumEtkinligi,
  OncekiOturum,
  Oturum,
  OturumBaglami,
  OturumDurumu,
  Proje,
  SaglayiciGorunum,
  SaglayiciKimligi,
  SicilKaydi,
  SonOturum,
} from './types';
import Pano from './Pano';
import Saglik from './Saglik';
import Envanter from './Envanter';
import Okuma from './Okuma';
import NotKutusu from './NotKutusu';
import Ayarlar from './Ayarlar';
import ProjeSecici from './ProjeSecici';
import TerminalOturumu, { type OturumApi } from './TerminalOturumu';
import KomutPaleti, { type Komut } from './KomutPaleti';
import HizliKomutMenusu from './HizliKomutlar';
import CalistirKutusu from './CalistirKutusu';
import { DurumIsareti, EtkinlikSeridi, LimitGostergesi, etkinlikCumlesi } from './Etkinlik';
import { BeyinKaydiRozeti, GRUP_BASLIK, projeGruplari, tokenMetni } from './parcalar';
import { Sure } from './saat';
import { bildirimDinle, sicil as sicilApi, sunucuModu } from './kopru';
import { darEkranMi, useDarEkran } from './dar';
import TusSeridi from './TusSeridi';

// durum.py her cagrida ~2 sn'lik bir Python sureci demek (09-29 olcumu). Iki koruma:
// - ayni anda tek istek (StrictMode'un cift effect'ini de yutar)
// - odak olayi bu araliktan sik tazeleyemez (alt-tab firtinasi)
const ODAK_ASGARI_ARALIK_MS = 30_000;
const ASGARI_ORAN = 0.15;
const YAZI_BOYUTU = { enAz: 9, enCok: 28, varsayilan: 13 };

/** Oturum noktasinin rengi: kapaniyor > dikkat > acik > baglaniyor > hata > bitti. */
function noktaSinifi(o: Pick<Oturum, 'durumu' | 'dikkat' | 'kapaniyor'>) {
  if (o.kapaniyor) return 'animate-pulse bg-dikkat';
  if (o.dikkat) return 'bg-dikkat ring-2 ring-dikkat/30';
  if (o.durumu === 'acik') return 'bg-aksan';
  if (o.durumu === 'baglaniyor') return 'animate-pulse bg-dikkat';
  if (o.durumu === 'hata') return 'bg-hata';
  return 'bg-metin-soluk';
}

/** Gece sekmesinin tek kelimelik durumu (sekme seridi). */
const GECE_DURUMU: Record<NightTabState, string> = {
  working: 'çalışıyor',
  asked: 'soruldu',
  confirmed: 'onayladı',
  closed: 'kapandı',
};

type Gorunum = 'pano' | 'terminal' | 'saglik' | 'envanter' | 'okuma' | 'ayarlar';
const GORUNUM_BASLIK: Record<Gorunum, string> = {
  pano: 'Pano',
  terminal: 'Terminaller',
  saglik: 'Sağlık',
  envanter: 'Envanter',
  okuma: 'Okuma',
  ayarlar: 'Ayarlar',
};

// Baslik rozeti ve komut paleti ipucu (model saglayicisi, v3.0).
const SAGLAYICI_ADI: Record<SaglayiciKimligi, string> = {
  varsayilan: 'Varsayılan',
  anthropic: 'Anthropic',
  opencode: 'OpenCode Go',
  deepseek: 'DeepSeek',
  ozel: 'Özel API',
};
const EFOR_ADI: Record<Efor, string> = {
  varsayilan: '',
  low: 'düşük',
  medium: 'orta',
  high: 'yüksek',
  xhigh: 'çok yüksek',
  max: 'en yüksek',
};

/** Sicil kaydi -> sekme (sunucu modu). Sicilde bolme bilgisi yok: her kayit kendi grubudur. */
function sicilOturumu(k: SicilKaydi, grupId = 'g-' + k.oturum, oran = 1): Oturum {
  const ad = k.baslik || k.cwd.split(/[\\/]/).filter(Boolean).pop() || 'oturum';
  return {
    id: k.oturum,
    ad,
    yol: k.cwd,
    durumu: 'baglaniyor',
    baslangic: k.acildi || Date.now(),
    grupId,
    oran,
    ...(k.claude ? { claude: k.claude } : {}),
    ...(k.komut === 'servis' ? { servis: { komut: k.calistir ?? '' } } : {}),
    // Sunucudaki PTY yasiyorsa baglanilir; yasamiyorsa claude konusmasi surdurulur.
    devam: !k.canli,
    baglan: k.canli,
  };
}
const sicilSirasi = (a: SicilKaydi, b: SicilKaydi) => a.sira - b.sira || a.acildi - b.acildi;

// Bolme duzeni ve etkin sekme cihaza ozgudur: sicile yazilmaz, bu tarayicida tutulur.
const YERLESIM_ANAHTARI = 'kokpit.yerlesim';
interface Yerlesim {
  oturumlar: Record<string, { g: string; o: number }>;
  aktif: string | null;
  terminalde: boolean;
}
function yerlesimOku(): Yerlesim | null {
  try {
    const ham = JSON.parse(localStorage.getItem(YERLESIM_ANAHTARI) ?? 'null');
    return ham && typeof ham === 'object' && ham.oturumlar && typeof ham.oturumlar === 'object' ? ham : null;
  } catch {
    return null;
  }
}

/** Onceki calismadan kalan oturumlar icin tek satirlik teklif. Bir kez gorunur. */
function GeriYuklemeSeridi({
  oncekiler,
  onYukle,
  onYoksay,
}: {
  oncekiler: OncekiOturum[];
  onYukle: () => void;
  onYoksay: () => void;
}) {
  return (
    <div
      role="status"
      className="halka relative mb-5 flex flex-wrap items-center gap-3 rounded-base border border-aksan/30 bg-aksan/10 px-4 py-3"
    >
      <History className="size-4 shrink-0 text-aksan-metin" aria-hidden="true" />
      <p className="min-w-0 flex-1 text-sm text-metin">
        Önceki çalışmada {oncekiler.length} oturum açıktı:{' '}
        <span className="enstruman text-metin-ikincil">{oncekiler.map((o) => o.ad).join(', ')}</span>
        <span className="block text-xs text-metin-soluk">
          Geri yüklemek her klasörde <span className="enstruman">claude --continue</span> ile son
          konuşmayı sürdürür.
        </span>
      </p>
      <button
        type="button"
        onClick={onYukle}
        className="cursor-pointer rounded-kontrol bg-birincil px-3 py-1.5 text-xs font-medium text-birincil-uzeri transition-colors duration-[180ms] hover:bg-metin-ikincil"
      >
        Geri yükle
      </button>
      <button
        type="button"
        onClick={onYoksay}
        className="cursor-pointer rounded-kontrol border border-kenar px-3 py-1.5 text-xs text-metin-ikincil transition-colors duration-[180ms] hover:border-kenar-guclu hover:text-metin"
      >
        Yoksay
      </button>
    </div>
  );
}

export default function App() {
  const [durum, setDurum] = useState<Durum | null>(null);
  const [hata, setHata] = useState<string | null>(null);
  const [yukleniyor, setYukleniyor] = useState(true);
  const [gorunum, setGorunum] = useState<Gorunum>('pano');
  const [kenarAcik, setKenarAcik] = useState(true);
  // Dar ekran (telefon, yalniz sunucu modu): gezinme cekmeceye iner. `kenarAcik` masaustu
  // duzenidir ve kalici ayardir; cekmece ona dokunmaz.
  const dar = useDarEkran();
  const [cekmeceAcik, setCekmeceAcik] = useState(false);
  const kenarSunucuda = useRef(true);
  const [yaziBoyutu, setYaziBoyutu] = useState(YAZI_BOYUTU.varsayilan);
  // Proje listelerinde arsiv grubu (olduğu gibi / donduruldu / birakildi) acik mi. Kalici.
  const [arsivAcik, setArsivAcik] = useState(false);
  const [paletAcik, setPaletAcik] = useState(false);
  // Acik oturumlarin bağlam buyuklugu (transcript'ten, 20 sn'de bir).
  const [baglamlar, setBaglamlar] = useState<Record<string, OturumBaglami | null>>({});
  // Kanca koprusu (electron/kanca.cjs): oturum etkinligi, limitler, statusline baglami.
  const [etkinlik, setEtkinlik] = useState<EtkinlikAnlik>({ oturumlar: {}, baglamlar: {}, limitler: null });
  const etkinlikRef = useRef(etkinlik);
  etkinlikRef.current = etkinlik;
  // Okuma sayfasi (v2.9): temasi kalici; okunmamis not sayisi nav rozeti ve Pano icin.
  const [okumaTema, setOkumaTema] = useState<OkumaTema>('koyu');
  const [okunmamisNot, setOkunmamisNot] = useState(0);
  const [okumaIstegi, setOkumaIstegi] = useState<{ bolum: OkumaBolumu; n: number } | null>(null);
  const okumayaGit = useCallback((bolum: OkumaBolumu) => {
    setOkumaIstegi((i) => ({ bolum, n: (i?.n ?? 0) + 1 }));
    setGorunum('okuma');
  }, []);
  // Ayarlar sayfasi (v3.2): palet ve baslik rozeti belirli bir bolumu acar.
  const [ayarIstegi, setAyarIstegi] = useState<{ bolum: AyarBolumu; n: number } | null>(null);
  const ayarlaraGit = useCallback((bolum: AyarBolumu) => {
    setAyarIstegi((i) => ({ bolum, n: (i?.n ?? 0) + 1 }));
    setGorunum('ayarlar');
  }, []);
  // Ayarlar diskten gelene kadar yazma; yoksa varsayilan degerler ustune yazilir.
  const ayarHazir = useRef(false);

  // Oturumlar BURADA yasar. Gorunum degisince unmount olmazlar, yoksa Pano'ya her
  // bakista WS kapanir ve calisan claude oturumu olur.
  const [oturumlar, setOturumlar] = useState<Oturum[]>([]);
  const [aktifGrupId, setAktifGrupId] = useState<string | null>(null);
  const [aktifOturumId, setAktifOturumId] = useState<string | null>(null);
  // Onceki calismada acik kalmis oturumlar: geri yukleme teklifi (bir kez).
  const [oncekiler, setOncekiler] = useState<OncekiOturum[]>([]);
  const [sonOturumlar, setSonOturumlar] = useState<Record<string, SonOturum>>({});
  // Inbox notu (Ctrl+Shift+N) ve kaydedildi bildirimi (4 sn).
  const [notAcik, setNotAcik] = useState(false);
  const [notBildirimi, setNotBildirimi] = useState<string | null>(null);
  // Model saglayicisi (v3.0): yeni claude sekmeleri bununla acilir. Anahtar renderer'a gelmez.
  const [saglayici, setSaglayici] = useState<SaglayiciGorunum | null>(null);
  useEffect(() => {
    void window.kokpit.saglayiciGetir().then(setSaglayici).catch(() => {});
  }, []);
  useEffect(() => {
    if (!notBildirimi) return;
    const t = setTimeout(() => setNotBildirimi(null), 4000);
    return () => clearTimeout(t);
  }, [notBildirimi]);

  const ucusta = useRef(false);
  const sonOkuma = useRef(0);
  // Her terminalin App'e actigi dar yuzey (kapatma onayi icin cocuk surec sorgusu).
  const oturumApileri = useRef(new Map<string, OturumApi>());
  const onKayit = useCallback((id: string, api: OturumApi | null) => {
    if (api) oturumApileri.current.set(id, api);
    else oturumApileri.current.delete(id);
  }, []);

  // --- Ayarlar: kenar cubugu + yazi boyutu kalici (~/.kokpit/ayarlar.json, main yazar) ---
  useEffect(() => {
    let iptal = false;
    void window.kokpit.ayarGetir().then((a) => {
      if (iptal) return;
      setKenarAcik(a.kenarAcik);
      kenarSunucuda.current = a.kenarAcik;
      setYaziBoyutu(a.yaziBoyutu);
      setArsivAcik(a.arsivAcik === true);
      setOkumaTema(a.okumaTema === 'acik' ? 'acik' : 'koyu');
      ayarHazir.current = true;
    });
    return () => {
      iptal = true;
    };
  }, []);
  useEffect(() => {
    if (!ayarHazir.current) return;
    // Dar ekranda kenarAcik sekme acarken kendiliginden degisir; bu cihazin degisikligi kalici ayara
    // (masaustunun) yazilmaz.
    if (!dar) kenarSunucuda.current = kenarAcik;
    void window.kokpit.ayarKaydet({ kenarAcik: kenarSunucuda.current, yaziBoyutu, arsivAcik, okumaTema });
  }, [kenarAcik, yaziBoyutu, arsivAcik, okumaTema, dar]);

  // Dar ekran: html sinifi (asiri kaydirma/yenile-cek kapali) ve klavye acilinca gorunur yukseklik
  // (visualViewport). Yazma cubugu klavyenin ustunde kalsin diye kok yukseklik buna baglanir.
  useEffect(() => {
    const kok = document.documentElement;
    kok.classList.toggle('dar-ekran', dar);
    if (!dar) {
      kok.style.removeProperty('--vvh');
      setCekmeceAcik(false);
      return;
    }
    const vv = window.visualViewport;
    const uygula = () => {
      if (vv) kok.style.setProperty('--vvh', vv.height + 'px');
    };
    uygula();
    vv?.addEventListener('resize', uygula);
    vv?.addEventListener('scroll', uygula);
    return () => {
      vv?.removeEventListener('resize', uygula);
      vv?.removeEventListener('scroll', uygula);
      kok.style.removeProperty('--vvh');
    };
  }, [dar]);

  useEffect(() => {
    void window.kokpit.etkinlikAnlik().then(setEtkinlik);
    return window.kokpit.etkinlikDinle(setEtkinlik);
  }, []);

  // /clear ayni surecte yeni bir claude kimligi acar (kanca koprusu yakalar, main deftere
  // yazar). Sekmenin kimligi guncellenir: Surdur kontrolu ve baglam yoklamasi yeni konusmaya
  // bakar. Calisan PTY'ye dokunulmaz (TerminalOturumu kimligi yalniz acilista okur).
  useEffect(
    () =>
      window.kokpit.kimlikDinle(({ id, claude }) => {
        setOturumlar((l) =>
          l.some((x) => x.id === id && !x.servis && x.claude !== claude)
            ? l.map((x) => (x.id === id ? { ...x, claude } : x))
            : l
        );
        // Sunucu modu: ortak sicil de yeni kimligi bilsin; baska cihaz ve sunucu yeniden baslayinca
        // surdurme oradan okur.
        if (sicilApi) void sicilApi.guncelle(id, { claude }).catch(() => {});
      }),
    []
  );

  // Sunucu modunda "yol panoya kopyalandi" gibi kisa bildirimler mevcut bildirim satirinda gorunur.
  useEffect(() => (sunucuModu ? bildirimDinle(setNotBildirimi) : undefined), []);

  // Gece gorevi (electron/night.cjs): main sekme durumlarini yollar; isaret Scryne'in acik eylemi.
  const [gece, setGece] = useState<NightView>({ active: false, done: false, tabs: {} });
  const geceRef = useRef(gece);
  geceRef.current = gece;
  useEffect(() => window.kokpit.nightStateListen(setGece), []);
  const geceDegistir = useCallback((id: string) => {
    const o = oturumlarRef.current.find((x) => x.id === id);
    if (!o || o.servis) return;
    const durum = geceRef.current.tabs[id];
    window.kokpit.nightToggle({ id, on: !durum || durum === 'closed', name: o.ad, claude: o.claude ?? null });
  }, []);

  // Genel kisayol (Ctrl+Alt+Shift+N, Kokpit arka plandayken de): main pencereyi one getirir,
  // burada not kutusu acilir.
  useEffect(() => window.kokpit.notAcSorulunca(() => setNotAcik(true)), []);

  // Hizli komutlar: acilista ve pencere odaga her geldiginde (dosya elle duzenlenince
  // yeniden baslatma gerekmesin). Kucuk bir JSON, okuma ucuz.
  const [hizliKomutlar, setHizliKomutlar] = useState<HizliKomut[]>([]);
  useEffect(() => {
    const yukle = () => void window.kokpit.komutlarGetir().then(setHizliKomutlar);
    yukle();
    window.addEventListener('focus', yukle);
    return () => window.removeEventListener('focus', yukle);
  }, []);

  const yaziBoyutuDegistir = useCallback((fark: number | null) => {
    setYaziBoyutu((b) =>
      fark === null
        ? YAZI_BOYUTU.varsayilan
        : Math.min(YAZI_BOYUTU.enCok, Math.max(YAZI_BOYUTU.enAz, b + fark))
    );
  }, []);

  // Saat artik burada yasamiyor: saniyelik "simdi"yi yalniz suresi gorunen en kucuk bilesen
  // kendi icinde alir (./saat.ts). Eskiden App saniyede bir bastan ciziliyordu.

  // Bağlam yoklamasi: yalniz acik oturum varken ve pencere gorunurken, 20 sn'de bir.
  // Okuma transcript'in son 512 KB'i (~3 ms); claude'un yazdigi dosyaya dokunmaz.
  const acikOturumAnahtari = oturumlar
    .filter((o) => o.durumu === 'acik' && !o.servis)
    .map((o) => o.id)
    .join('|');
  useEffect(() => {
    if (!acikOturumAnahtari) {
      setBaglamlar({});
      return;
    }
    let iptal = false;
    const yokla = () => {
      if (document.visibilityState !== 'visible') return;
      const liste = oturumlarRef.current
        .filter((o) => o.durumu === 'acik' && !o.servis)
        .map((o) => ({ id: o.id, yol: o.yol, baslangic: o.baslangic, claude: o.claude }));
      void window.kokpit.oturumBaglami(liste).then((b) => {
        if (!iptal) setBaglamlar(b);
      });
    };
    yokla();
    const t = setInterval(yokla, 20_000);
    return () => {
      iptal = true;
      clearInterval(t);
    };
  }, [acikOturumAnahtari]);

  // Async akislar (diyalog, guvenli cikis) saniyeler surer; bittiklerinde o anki listeye
  // bakmalari gerekir, akisin basladigi andaki kapanisa degil.
  const oturumlarRef = useRef(oturumlar);
  oturumlarRef.current = oturumlar;
  const aktifOturumRef = useRef(aktifOturumId);
  aktifOturumRef.current = aktifOturumId;
  const aktifGrupRef = useRef(aktifGrupId);
  aktifGrupRef.current = aktifGrupId;

  const tazele = useCallback(async (sebep: 'acilis' | 'odak' | 'elle') => {
    if (ucusta.current) return;
    if (sebep === 'odak' && Date.now() - sonOkuma.current < ODAK_ASGARI_ARALIK_MS) return;

    ucusta.current = true;
    setYukleniyor(true);
    try {
      const sonuc = await window.kokpit.durumGetir();
      if (sonuc.veri) {
        setDurum(sonuc.veri);
        setHata(null);
      } else {
        setHata(sonuc.hata + (sonuc.stderr ? '\n' + sonuc.stderr : ''));
        setDurum(null);
      }
      sonOkuma.current = Date.now();
    } finally {
      ucusta.current = false;
      setYukleniyor(false);
    }
  }, []);

  // Tazeleme karari (A-04): acilista + pencere odaga gelince + elle. Dosya izleyici YOK.
  useEffect(() => {
    void tazele('acilis');
    const odak = () => void tazele('odak');
    window.addEventListener('focus', odak);
    return () => window.removeEventListener('focus', odak);
  }, [tazele]);

  const yeniId = (p: Pick<Proje, 'ad'>) =>
    p.ad + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

  // --- Oturum defteri: acilis/kapanis main'e bildirilir, "son oturum" oradan okunur ---
  const sonlariYenile = useCallback(() => {
    void window.kokpit.defterSonlar().then(setSonOturumlar);
  }, []);
  // "Beyne dusuyor..." durumundaki bir oturum varken 30 sn'de bir yeniden bak; flush
  // arka planda ~1 dk surer. Bekleyen yoksa yoklama yok.
  useEffect(() => {
    if (!Object.values(sonOturumlar).some((s) => s.beyin === 'bekliyor')) return;
    // Pencere gizliyken yoklama yok (baglam yoklamasiyla ayni kalip); gorunur olunca bir kez
    // hemen yenilenir.
    const yokla = () => {
      if (document.visibilityState !== 'visible') return;
      sonlariYenile();
    };
    const t = setInterval(yokla, 30_000);
    document.addEventListener('visibilitychange', yokla);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', yokla);
    };
  }, [sonOturumlar, sonlariYenile]);
  useEffect(() => {
    sonlariYenile();
    // Sunucu modunda "onceki calisma" teklifi yok: acik oturumlar sicilden kendiliginden geri gelir.
    if (sunucuModu) return;
    void window.kokpit.defterOncekiler().then((liste) => {
      if (liste.length > 0) setOncekiler(liste);
    });
  }, [sonlariYenile]);
  // Ayni oturum icin iki 'kapandi' yazilmasin (kullanici kapatti + kabuk bitti).
  const defterKapananlar = useRef(new Set<string>());
  const defterKapandi = useCallback(
    (id: string, sebep: 'kullanici' | 'kabuk', kod?: number | null) => {
      if (defterKapananlar.current.has(id)) return;
      defterKapananlar.current.add(id);
      window.kokpit.defterOlay({ olay: 'kapandi', id, kod: kod ?? null, sebep });
      sonlariYenile();
    },
    [sonlariYenile]
  );

  // --- Sunucu modu (tarayici): oturum listesi sunucudaki ORTAK sicilde yasar -------------------
  // Sekme kimlikleri (oturum + claude) sunucuda uretilir; yerel uretim yalniz Electron'da kalir.
  // Bu cihazda kapatilan sekmeler: gec gelen eski bir sicil listesi onlari geri diriltmesin.
  const kapatilanlar = useRef(new Set<string>());
  const sicilKayitlari = useRef(new Map<string, SicilKaydi>());
  // Yerel `sicil:ekle` suruyorken gelen liste ertelenir: yanit gelmeden sekmeyi "baska cihazdan
  // gelmis" sanip `baglan` ile acmak, oysa sunucuda henuz surec yok.
  const ekleBekleyen = useRef(0);
  const bekleyenUzlastirma = useRef<SicilKaydi[] | null>(null);
  const uzlastirRef = useRef<(liste: SicilKaydi[]) => void>(() => {});
  const sicilHazir = useRef(false);
  const ekleBitti = useCallback(() => {
    ekleBekleyen.current = Math.max(0, ekleBekleyen.current - 1);
    const liste = bekleyenUzlastirma.current;
    if (ekleBekleyen.current === 0 && liste) {
      bekleyenUzlastirma.current = null;
      uzlastirRef.current(liste);
    }
  }, []);
  const sonrakiSira = () => 1 + Math.max(-1, ...[...sicilKayitlari.current.values()].map((k) => k.sira));

  /** Yeni sekme / bolme / servis: once sicile yazilir, sunucunun verdigi kimliklerle acilir. */
  const sunucuAc = useCallback(
    async (
      p: Pick<Proje, 'ad' | 'yol'>,
      tur: 'sekme' | 'bolme' | 'servis',
      secim: { devam?: boolean; claudeId?: string | null; komut?: string } = {}
    ) => {
      const claudeSekmesi =
        tur === 'servis'
          ? oturumlarRef.current.find((o) => o.yol === p.yol && !o.servis && o.durumu === 'acik')
          : undefined;
      const hedefGrup = tur === 'bolme' ? aktifGrupRef.current : (claudeSekmesi?.grupId ?? null);
      const devam = tur === 'sekme' && secim.devam === true;
      ekleBekleyen.current++;
      let k: SicilKaydi | null = null;
      try {
        k = await sicilApi!.ekle({
          baslik: p.ad,
          cwd: p.yol,
          komut: tur === 'servis' ? 'servis' : devam ? 'claude-devam' : 'claude',
          ...(devam && secim.claudeId ? { claude: secim.claudeId } : {}),
          calistir: tur === 'servis' ? (secim.komut ?? null) : null,
          sira: sonrakiSira(),
          acildi: Date.now(),
        });
      } catch {
        k = null;
      }
      if (!k) {
        ekleBitti();
        setNotBildirimi('Oturum açılamadı: sunucuya ulaşılamadı');
        return;
      }
      sicilKayitlari.current.set(k.oturum, k);
      const id = k.oturum;
      const claude = k.claude ?? undefined;
      const grupId = hedefGrup ?? 'g-' + id;
      if (tur !== 'servis') {
        window.kokpit.defterOlay({ olay: 'acildi', id, ad: p.ad, yol: p.yol, ...(claude ? { claude } : {}) });
      }
      const yeni: Oturum = {
        id,
        ad: p.ad,
        yol: p.yol,
        durumu: 'baglaniyor',
        baslangic: Date.now(),
        grupId,
        oran: 1,
        ...(devam ? { devam: true } : {}),
        ...(claude ? { claude } : {}),
        ...(tur === 'servis' ? { servis: { komut: secim.komut ?? '' } } : {}),
      };
      setOturumlar((o) => {
        const kalan = o.filter((x) => x.id !== id);
        if (!hedefGrup) return [...kalan, yeni];
        const grup = kalan.filter((x) => x.grupId === hedefGrup);
        const yeniOran = grup.length > 0 ? 1 / (grup.length + 1) : 1;
        const olcek = 1 - yeniOran;
        return [
          ...kalan.map((x) => (x.grupId === hedefGrup ? { ...x, oran: x.oran * olcek } : x)),
          { ...yeni, oran: yeniOran },
        ];
      });
      if (tur === 'bolme') {
        setAktifOturumId(id);
      } else {
        setAktifGrupId(grupId);
        // Servis: odak claude'da kalsin (varsa): sunucu ciktisi izlenir, yazilmaz.
        setAktifOturumId(tur === 'servis' && claudeSekmesi ? claudeSekmesi.id : id);
        setGorunum('terminal');
        setKenarAcik(false);
      }
      ekleBitti();
    },
    [ekleBitti]
  );

  /**
   * Yeni sekme: kendi grubunda tek bolme. `devam` geri yukleme / surdurme: kimlik varsa
   * `claude --resume <kimlik>` (tam o konusma), yoksa `--continue` (eski defter kaydi).
   * Yeni oturumun kimligi burada dogar (`--session-id`): defter, beyin durumu ve sonraki
   * surdurme tahmin yerine bu kimlige bakar.
   */
  const sekmeAc = useCallback((p: Pick<Proje, 'ad' | 'yol'>, devam = false, claudeId?: string | null) => {
    // Sunucu modu: kimlikleri sunucu uretir, sekme yanit gelince acilir (donen deger kullanilmaz).
    if (sunucuModu) {
      void sunucuAc(p, 'sekme', { devam, claudeId });
      return '';
    }
    const id = yeniId(p);
    const grupId = 'g-' + id;
    const claude = devam ? claudeId ?? undefined : crypto.randomUUID();
    window.kokpit.defterOlay({ olay: 'acildi', id, ad: p.ad, yol: p.yol, ...(claude ? { claude } : {}) });
    setOturumlar((o) => [
      ...o,
      {
        id,
        ad: p.ad,
        yol: p.yol,
        durumu: 'baglaniyor',
        baslangic: Date.now(),
        grupId,
        oran: 1,
        devam,
        claude,
      },
    ]);
    setAktifGrupId(grupId);
    setAktifOturumId(id);
    // Kenar terminale gecerken otomatik daralir; alani terminale birakir (Ctrl+B geri acar).
    setGorunum('terminal');
    setKenarAcik(false);
    return id;
  }, [sunucuAc]);

  /** Bolme: aktif sekmenin icine yan yana ikinci (ucuncu...) terminal. */
  const bolmeAc = useCallback(
    (p: Proje) => {
      if (!aktifGrupId) {
        sekmeAc(p);
        return;
      }
      if (sunucuModu) {
        void sunucuAc(p, 'bolme');
        return;
      }
      const id = yeniId(p);
      const claude = crypto.randomUUID();
      window.kokpit.defterOlay({ olay: 'acildi', id, ad: p.ad, yol: p.yol, claude });
      setOturumlar((o) => {
        const grup = o.filter((x) => x.grupId === aktifGrupId);
        const yeniOran = 1 / (grup.length + 1);
        const olcek = 1 - yeniOran;
        return [
          ...o.map((x) => (x.grupId === aktifGrupId ? { ...x, oran: x.oran * olcek } : x)),
          {
            id,
            ad: p.ad,
            yol: p.yol,
            durumu: 'baglaniyor' as OturumDurumu,
            baslangic: Date.now(),
            grupId: aktifGrupId,
            oran: yeniOran,
            claude,
          },
        ];
      });
      setAktifOturumId(id);
    },
    [aktifGrupId, sekmeAc, sunucuAc]
  );

  /**
   * Servis bolmesi (Calistir): projenin uygulamasi claude'un YANINDA. O projede acik bir claude
   * sekmesi varsa onun icine bolme olarak acilir (sol claude, sag sunucu ciktisi); yoksa yeni
   * sekme. Ayni projede zaten calisan servis varsa ikincisi acilmaz, ona gidilir (iki dev
   * sunucusu ayni portu yarisirdi).
   */
  const servisAc = useCallback(
    (p: Pick<Proje, 'ad' | 'yol'>, komut: string) => {
      const simdiki = oturumlarRef.current;
      const mevcut = simdiki.find((o) => o.yol === p.yol && o.servis && o.durumu !== 'bitti' && o.durumu !== 'hata');
      if (mevcut) {
        grubaGit(mevcut.grupId, mevcut.id);
        return;
      }
      if (sunucuModu) {
        void sunucuAc(p, 'servis', { komut });
        return;
      }
      const claude = simdiki.find((o) => o.yol === p.yol && !o.servis && o.durumu === 'acik');
      const id = yeniId(p);
      const grupId = claude ? claude.grupId : 'g-' + id;
      setOturumlar((o) => {
        const grup = o.filter((x) => x.grupId === grupId);
        const yeniOran = grup.length > 0 ? 1 / (grup.length + 1) : 1;
        const olcek = 1 - yeniOran;
        return [
          ...o.map((x) => (x.grupId === grupId ? { ...x, oran: x.oran * olcek } : x)),
          {
            id,
            ad: p.ad,
            yol: p.yol,
            durumu: 'baglaniyor' as OturumDurumu,
            baslangic: Date.now(),
            grupId,
            oran: yeniOran,
            servis: { komut },
          },
        ];
      });
      setAktifGrupId(grupId);
      // Odak claude'da kalsin (varsa): sunucu ciktisi izlenir, yazilmaz.
      setAktifOturumId(claude ? claude.id : id);
      setGorunum('terminal');
      setKenarAcik(false);
      console.info('[calistir] ' + p.ad + ': ' + komut);
    },
    // grubaGit asagida tanimli ama kararli (bagimliliksiz useCallback); cagri aninda hazir.
    [sunucuAc]
  );

  // Komutu bilinmeyen projede sorulan kutu (CalistirKutusu).
  const [calistirSor, setCalistirSor] = useState<{
    proje: Pick<Proje, 'ad' | 'yol'>;
    neden: string | null;
    baslangic: string;
  } | null>(null);

  /** Calistir: tarif varsa hemen servis, yoksa komut sorulur (bir kez, sonra hatirlanir). */
  const calistirIste = useCallback(
    async (p: Pick<Proje, 'ad' | 'yol'>, degistir = false) => {
      const t = await window.kokpit.calistirTarif(p.yol);
      // Kokpit kendini calistirmaz: komut sormak anlamsiz, yalniz durumu soyle.
      if (t.komut === null && t.kendisi) setNotBildirimi(t.neden);
      else if (t.komut !== null && !degistir) servisAc(p, t.komut);
      else setCalistirSor({ proje: p, neden: degistir ? null : t.neden ?? null, baslangic: t.komut ?? '' });
    },
    [servisAc]
  );

  /** Yeniden baslat: bolme yerinde kalir, kimligi degisir (eski PTY + agac oldurulur, yenisi acilir). */
  const servisYenidenBaslat = useCallback((id: string) => {
    const o = oturumlarRef.current.find((x) => x.id === id);
    if (!o?.servis) return;
    if (sunucuModu) {
      // Yeni kimlik sunucudan: yeni kayit yazilir, eskisi silinir (eski sekmenin kapanisi eski sureci bitirir).
      const servis = o.servis;
      void (async () => {
        ekleBekleyen.current++;
        let k: SicilKaydi | null = null;
        try {
          k = await sicilApi!.ekle({
            baslik: o.ad,
            cwd: o.yol,
            komut: 'servis',
            calistir: servis.komut,
            sira: sonrakiSira(),
            acildi: Date.now(),
          });
        } catch {
          k = null;
        }
        if (!k) {
          ekleBitti();
          setNotBildirimi('Oturum açılamadı: sunucuya ulaşılamadı');
          return;
        }
        const yeniKimlik = k.oturum;
        sicilKayitlari.current.set(yeniKimlik, k);
        kapatilanlar.current.add(id);
        void sicilApi!.sil(id).catch(() => {});
        setOturumlar((l) =>
          l.map((x) =>
            x.id === id && x.servis
              ? { ...x, id: yeniKimlik, durumu: 'baglaniyor', mesaj: undefined, baslangic: Date.now(), servis: { komut: x.servis.komut }, baglan: false }
              : x
          )
        );
        setAktifOturumId((a) => (a === id ? yeniKimlik : a));
        ekleBitti();
      })();
      return;
    }
    const yeni = yeniId(o);
    setOturumlar((l) =>
      l.map((x) =>
        x.id === id && x.servis
          ? { ...x, id: yeni, durumu: 'baglaniyor', mesaj: undefined, baslangic: Date.now(), servis: { komut: x.servis.komut } }
          : x
      )
    );
    setAktifOturumId((a) => (a === id ? yeni : a));
  }, [ekleBitti]);

  const onAdres = useCallback((id: string, adres: string) => {
    setOturumlar((l) => l.map((x) => (x.id === id && x.servis ? { ...x, servis: { ...x.servis, adres } } : x)));
  }, []);

  /**
   * Verilen oturumlari kapatir ve odagi tutarli birakir.
   *
   * ONEMLI: guncelleyicinin icine setState/yan etki konmaz; React onu (StrictMode'da ve
   * concurrent modda) birden fazla kez cagirabilir. Liste SAF bir fonksiyonla, o anki
   * duruma karsi guncellenir (async bir akistan saniyeler sonra cagrilsa da arada gelen
   * degisiklikler ezilmez); odak ve defter yan etkileri disarida bir kez yapilir.
   */
  const kapat = useCallback(
    (idler: string[], uzak = false) => {
      const kume = new Set(idler);
      const simdiki = oturumlarRef.current;
      const kapanan = simdiki.filter((x) => kume.has(x.id));
      if (kapanan.length === 0) return;

      const etkilenenGruplar = new Set(kapanan.map((x) => x.grupId));
      // Servis bolmeleri claude oturumu degil: deftere girmezler (geri yukleme claude acardi).
      // `uzak`: sekme baska cihazda kapatildi, defteri o yazdi; sicil kaydi da zaten silindi.
      for (const x of kapanan) if (!x.servis && !uzak) defterKapandi(x.id, 'kullanici');
      if (sunucuModu) {
        for (const x of kapanan) {
          kapatilanlar.current.add(x.id);
          if (!uzak) void sicilApi!.sil(x.id).catch(() => {});
        }
      }

      // Etkilenen gruplarda kalan bolmeler bosalan payi paylasir.
      const cikar = (liste: Oturum[]) => {
        const kalan = liste.filter((x) => !kume.has(x.id));
        return kalan.map((x) => {
          if (!etkilenenGruplar.has(x.grupId)) return x;
          const kardesler = kalan.filter((y) => y.grupId === x.grupId);
          const toplam = kardesler.reduce((t, y) => t + y.oran, 0) || 1;
          return { ...x, oran: x.oran / toplam };
        });
      };
      setOturumlar(cikar);
      const yeni = cikar(simdiki);

      // Odak: once ayni grupta kalan bir bolme, yoksa son grup, o da yoksa Pano.
      const aktifOturumId = aktifOturumRef.current;
      const aktifGrupId = aktifGrupRef.current;
      const aktifSilindi = aktifOturumId !== null && kume.has(aktifOturumId);
      if (!aktifSilindi) return;

      const ayniGrupta = aktifGrupId ? yeni.filter((x) => x.grupId === aktifGrupId) : [];
      if (ayniGrupta.length > 0) {
        setAktifOturumId(ayniGrupta[ayniGrupta.length - 1].id);
        return;
      }
      const sonraki = yeni.length > 0 ? yeni[yeni.length - 1] : null;
      setAktifGrupId(sonraki ? sonraki.grupId : null);
      setAktifOturumId(sonraki ? sonraki.id : null);
      if (!sonraki) {
        setGorunum('pano');
        setKenarAcik(true);
      }
    },
    [defterKapandi]
  );

  /**
   * `sicil:degisti` ya da (yeniden) baglanma sonrasi liste: bu cihazin sekmeleri sicile uyar.
   * Baska cihazda acilan sekme burada belirir (etkin sekme degismez), kapatilan kapanir.
   * Bolme duzeni ve etkin sekmeye dokunulmaz.
   */
  const uzlastir = useCallback(
    (liste: SicilKaydi[]) => {
      if (ekleBekleyen.current > 0) {
        bekleyenUzlastirma.current = liste;
        return;
      }
      const harita = new Map(liste.map((k) => [k.oturum, k]));
      sicilKayitlari.current = harita;
      const mevcut = oturumlarRef.current;
      const varOlan = new Set(mevcut.map((x) => x.id));
      const eklenecek = liste
        .filter((k) => !varOlan.has(k.oturum) && !kapatilanlar.current.has(k.oturum) && (k.canli || k.claude))
        .sort(sicilSirasi);
      const silinecek = mevcut.filter((x) => !harita.has(x.id)).map((x) => x.id);
      const kimlikDegisen = (x: Oturum) => {
        const k = harita.get(x.id);
        return !!k && !x.servis && !!k.claude && k.claude !== x.claude;
      };
      if (eklenecek.length > 0) {
        setOturumlar((o) => {
          const idler = new Set(o.map((x) => x.id));
          const yeni = eklenecek.filter((k) => !idler.has(k.oturum)).map((k) => sicilOturumu(k));
          return yeni.length > 0 ? [...o, ...yeni] : o;
        });
        // Bu cihazin etkin sekmesi yoksa (hepsi kapanmis) gelen sekme secili olsun; varsa dokunulmaz.
        if (aktifOturumRef.current === null) {
          setAktifGrupId('g-' + eklenecek[0].oturum);
          setAktifOturumId(eklenecek[0].oturum);
        }
      }
      if (mevcut.some(kimlikDegisen)) {
        setOturumlar((o) => o.map((x) => (kimlikDegisen(x) ? { ...x, claude: harita.get(x.id)!.claude! } : x)));
      }
      if (silinecek.length > 0) kapat(silinecek, true);
    },
    [kapat]
  );
  uzlastirRef.current = uzlastir;

  /** Acilis: sicildeki sekmeler geri kurulur; canli olmayan ve claude'suz kayitlar (servis, duz kabuk) silinir. */
  const sicilIlkYukle = useCallback((liste: SicilKaydi[]) => {
    sicilKayitlari.current = new Map(liste.map((k) => [k.oturum, k]));
    const tutulan: SicilKaydi[] = [];
    for (const k of liste) {
      if (!k.canli && !k.claude) void sicilApi!.sil(k.oturum).catch(() => {});
      else tutulan.push(k);
    }
    tutulan.sort(sicilSirasi);
    const yerlesim = yerlesimOku();
    const grupAdi = (k: SicilKaydi) => yerlesim?.oturumlar[k.oturum]?.g ?? 'g-' + k.oturum;
    const uyeSayisi = new Map<string, number>();
    for (const k of tutulan) uyeSayisi.set(grupAdi(k), (uyeSayisi.get(grupAdi(k)) ?? 0) + 1);
    const ham = tutulan.map((k) => ({
      k,
      grup: grupAdi(k),
      oran: yerlesim?.oturumlar[k.oturum]?.o ?? 1 / (uyeSayisi.get(grupAdi(k)) ?? 1),
    }));
    const toplam = new Map<string, number>();
    for (const h of ham) toplam.set(h.grup, (toplam.get(h.grup) ?? 0) + h.oran);
    const kurulan = ham.map((h) => sicilOturumu(h.k, h.grup, h.oran / (toplam.get(h.grup) || 1)));
    if (kurulan.length === 0) return;
    setOturumlar((o) => {
      const idler = new Set(o.map((x) => x.id));
      const yeni = kurulan.filter((x) => !idler.has(x.id) && !kapatilanlar.current.has(x.id));
      return yeni.length > 0 ? [...o, ...yeni] : o;
    });
    if (aktifOturumRef.current === null) {
      const aktif = kurulan.find((x) => x.id === yerlesim?.aktif) ?? kurulan[0];
      setAktifGrupId(aktif.grupId);
      setAktifOturumId(aktif.id);
      // Dar ekranda (telefon) kayitli duzen yokken (ilk acilis) canli oturum varsa Pano degil terminal
      // acilir; kayitli duzen varsa onun gorunumu, oturum yoksa Pano. Masaustu ve Electron degismez.
      if (yerlesim ? yerlesim.terminalde : darEkranMi() && tutulan.some((k) => k.canli)) setGorunum('terminal');
    }
  }, []);

  useEffect(() => {
    const api = sicilApi;
    if (!api) return;
    let iptal = false;
    const yukle = () => {
      void api.liste().then(
        (liste) => {
          if (iptal || !Array.isArray(liste)) return;
          if (!sicilHazir.current) {
            sicilHazir.current = true;
            sicilIlkYukle(liste);
          } else {
            uzlastir(liste);
          }
        },
        () => {}
      );
    };
    // Her (yeniden) baglanmada liste yeniden okunur: kopukken kacan degisiklikler uzlasir.
    const baglandiBirak = api.baglandi(yukle);
    const degistiBirak = api.degisti((liste) => {
      if (sicilHazir.current) uzlastir(liste);
    });
    return () => {
      iptal = true;
      baglandiBirak();
      degistiBirak();
    };
  }, [sicilIlkYukle, uzlastir]);

  // Bolme duzeni ve etkin sekme bu tarayicida kalir (sicil cihazlar arasi ortaktir, duzen degil).
  useEffect(() => {
    if (!sunucuModu || !sicilHazir.current) return;
    const kayit: Yerlesim = {
      oturumlar: Object.fromEntries(oturumlar.map((o) => [o.id, { g: o.grupId, o: o.oran }])),
      aktif: aktifOturumId,
      terminalde: gorunum === 'terminal',
    };
    try {
      localStorage.setItem(YERLESIM_ANAHTARI, JSON.stringify(kayit));
    } catch {
      /* depolama dolu ya da kapali: duzen hatirlanmaz */
    }
  }, [oturumlar, aktifOturumId, gorunum]);

  const oturumDurumu = useCallback(
    (id: string, durumu: OturumDurumu, mesaj?: string) => {
      setOturumlar((o) => o.map((x) => (x.id === id ? { ...x, durumu, mesaj } : x)));
      if (durumu === 'bitti' && !oturumlarRef.current.find((x) => x.id === id)?.servis) {
        const kod = mesaj ? Number(/çıkış kodu (-?\d+)/.exec(mesaj)?.[1]) : NaN;
        defterKapandi(id, 'kabuk', Number.isInteger(kod) ? kod : null);
      }
    },
    [defterKapandi]
  );

  // Gece yarisi yeniden baslama: bitmemis gece sekmeleri kendi konusmalariyla geri acilir ve yeniden
  // gece isaretlenir (main bir kez verir). Devam mesajini main ilk olayda ya da 30 sn sonra yollar.
  useEffect(() => {
    void window.kokpit.nightResume().then((liste) => {
      for (const o of liste) {
        const id = sekmeAc(o, true, o.claude);
        window.kokpit.nightToggle({ id, on: true, name: o.ad, claude: o.claude, resume: true });
      }
    });
  }, [sekmeAc]);

  const geriYukle = useCallback(() => {
    const liste = oncekiler;
    setOncekiler([]);
    for (const o of liste) sekmeAc(o, true, o.claude);
  }, [oncekiler, sekmeAc]);

  /** Son oturumu surdur: Pano / palet. Kapanmis bir konusmaya `--resume` ile donulur. */
  const surdur = useCallback(
    (p: Pick<Proje, 'ad' | 'yol'>, claudeId: string) => {
      // Ayni konusma zaten acik bir bolmedeyse ikinci kez acilmaz (iki claude ayni dosyaya yazardi).
      const ayni = oturumlarRef.current.find((o) => o.claude === claudeId && o.durumu === 'acik');
      if (ayni) {
        grubaGit(ayni.grupId, ayni.id);
        return;
      }
      sekmeAc(p, true, claudeId);
    },
    // grubaGit asagida tanimli ve kararli (bagimliliksiz useCallback); cagri aninda hazir.
    [sekmeAc]
  );

  const grubaGit = useCallback((grupId: string, oturumId?: string) => {
    setAktifGrupId(grupId);
    if (oturumId) setAktifOturumId(oturumId);
    setGorunum('terminal');
    setKenarAcik(false);
  }, []);

  /**
   * Zil: claude bitti ya da soru soruyor. Kullanici o an o bolmeye bakiyorsa hicbir sey
   * yapilmaz; bakmiyorsa rozet, pencere odakta degilse Windows bildirimi.
   *
   * Iki kaynak: kanca koprusunun sinyali ('bitti' / 'bekliyor', sebebi bilir) ve xterm zili
   * ('zil', sebebi bilmez). Kopru o oturumu goruyorsa zil yok sayilir; yoksa ikisi birden
   * cift rozet ve cift bildirim uretirdi. Kopru kurulamadiysa zil eskisi gibi calisir.
   */
  const onZil = useCallback(
    (id: string, sebep: 'bitti' | 'bekliyor' | 'zil', e?: OturumEtkinligi) => {
      const o = oturumlar.find((x) => x.id === id);
      // Servis ciktisindaki zil (BEL) bir sunucu satiridir, "claude seni bekliyor" degil.
      if (!o || o.servis) return;
      const kopru = e ?? etkinlikRef.current.oturumlar[id];
      if (sebep === 'zil' && kopru) return;
      const bakiyor =
        document.hasFocus() && gorunum === 'terminal' && aktifGrupId === o.grupId;
      if (bakiyor) return;
      setOturumlar((liste) => liste.map((x) => (x.id === id ? { ...x, dikkat: true } : x)));
      if (!document.hasFocus() && 'Notification' in window) {
        const goster = () => {
          const baslik =
            sebep === 'bekliyor' ? o.ad + ' seni bekliyor' : sebep === 'bitti' ? o.ad + ' bitti' : o.ad;
          // Bitti: govdede claude'un son sozunun basi (ne dedigini bilmeden cevap verilmez).
          const soz = sebep === 'bitti' && kopru?.sonSoz ? kopru.sonSoz.replace(/\s+/g, ' ').slice(0, 140) : '';
          const b = new Notification(baslik, {
            body: kopru
              ? etkinlikCumlesi(kopru, Date.now()) + (soz ? '\n' + soz : '')
              : 'Oturum dikkat bekliyor — claude bitti ya da soru soruyor.',
            tag: 'kokpit-' + id,
          });
          b.onclick = () => {
            void window.kokpit.pencereOdakla();
            grubaGit(o.grupId, o.id);
          };
        };
        if (Notification.permission === 'granted') goster();
        else if (Notification.permission !== 'denied') {
          void Notification.requestPermission().then((izin) => izin === 'granted' && goster());
        }
      }
    },
    [oturumlar, gorunum, aktifGrupId, grubaGit]
  );
  const onZilRef = useRef(onZil);
  onZilRef.current = onZil;
  const onZilXterm = useCallback((id: string) => onZilRef.current(id, 'zil'), []);
  useEffect(() => window.kokpit.sinyalDinle((s) => onZilRef.current(s.id, s.sinyal, s.durum)), []);

  /**
   * Oturuma gonderme: hizli komut. Klavyeden yazilmis gibi PTY'ye gider; claude'un kendi
   * girdisi kaynak olarak kalir.
   */
  const gonderiliyor = useRef(new Set<string>());
  const oturumaGonder = useCallback(async (istek: GonderIstegi): Promise<string | null> => {
    const o = oturumlarRef.current.find((x) => x.id === istek.id);
    const api = oturumApileri.current.get(istek.id);
    if (!o || o.durumu !== 'acik' || !api) return 'Oturum açık değil';
    // Ayni oturuma iki dizi ust uste binerse tuslar karisir (cift tik).
    if (gonderiliyor.current.has(istek.id)) return 'Önceki gönderim sürüyor';
    gonderiliyor.current.add(istek.id);
    const bekle = (ms: number) => new Promise((r) => setTimeout(r, ms));
    try {
      if (!api.yaz(istek.metin)) return 'Terminal bağlantısı yok';
      await bekle(350);
      api.yaz('\r');
    } finally {
      gonderiliyor.current.delete(istek.id);
    }
    console.info('[gonder] ' + o.ad + ': ' + istek.tur);
    setOturumlar((l) => (l.some((x) => x.id === istek.id && x.dikkat) ? l.map((x) => (x.id === istek.id ? { ...x, dikkat: false } : x)) : l));
    return null;
  }, []);

  // Dar ekran yazma cubugu / tus seridi: etkin terminale. Tuslar dogrudan PTY'ye, metin yapistirilip
  // ardindan Enter (hizli komutla ayni 350 ms ara: claude yapistirmayi Enter'dan ayirsin).
  const tusGonder = useCallback((d: string) => {
    const id = aktifOturumRef.current;
    if (id) oturumApileri.current.get(id)?.yaz(d);
  }, []);
  const klavyeAc = useCallback(() => {
    const id = aktifOturumRef.current;
    if (id) oturumApileri.current.get(id)?.klavyeAc();
  }, []);
  const metinGonder = useCallback(async (metin: string) => {
    const id = aktifOturumRef.current;
    const api = id ? oturumApileri.current.get(id) : undefined;
    if (!id || !api || gonderiliyor.current.has(id)) return;
    gonderiliyor.current.add(id);
    try {
      if (!api.yapistir(metin)) return;
      await new Promise((r) => setTimeout(r, 350));
      api.yaz('\r');
    } finally {
      gonderiliyor.current.delete(id);
    }
    setOturumlar((l) => (l.some((x) => x.id === id && x.dikkat) ? l.map((x) => (x.id === id ? { ...x, dikkat: false } : x)) : l));
  }, []);

  // Rozet, kullanici o bolmeye BAKINCA duser: aktif grup + terminal gorunumu + pencere odakta.
  useEffect(() => {
    const temizle = () => {
      if (!document.hasFocus() || gorunum !== 'terminal' || !aktifGrupId) return;
      setOturumlar((liste) =>
        liste.some((x) => x.dikkat && x.grupId === aktifGrupId)
          ? liste.map((x) => (x.grupId === aktifGrupId && x.dikkat ? { ...x, dikkat: false } : x))
          : liste
      );
    };
    temizle();
    window.addEventListener('focus', temizle);
    return () => window.removeEventListener('focus', temizle);
  }, [gorunum, aktifGrupId, oturumlar]);

  /**
   * Kapatma korumasi. Kabugun altinda hala bir surec (claude) varsa kullaniciya sorulur.
   * PTY'yi oldurmek claude'u keser ve SessionEnd hook'u CALISMAZ: oturum beyne dusmez
   * (olculdu 2026-09-29; o gun vault oturumu 01baf5c3 bu yoldan kayboldu). Varsayilan yol
   * "Guvenli kapat": claude'a cikis tuslari gider, kendi kapanmasi beklenir.
   */
  const canliOturumlar = useCallback(async (idler: string[]) => {
    const sonuc: { id: string; ad: string; cocuklar: string[] | null }[] = [];
    await Promise.all(
      idler.map(async (id) => {
        const o = oturumlarRef.current.find((x) => x.id === id);
        const api = oturumApileri.current.get(id);
        // Servis bolmesi sorusuz kapanir: kapaninca surec agaci oldurulur (pty-server), SessionEnd
        // gibi korunacak bir sey yok.
        if (!o || o.durumu !== 'acik' || !api || o.servis) return;
        const cocuklar = await api.cocuklar();
        // Sorgu cevapsiz kaldiysa "calisiyor olabilir": sormadan kapatmak yerine sor.
        if (cocuklar === null) console.warn('[kapatma] süreç sorgusu yanıtsız: ' + o.ad);
        if (cocuklar === null || cocuklar.length > 0) sonuc.push({ id, ad: o.ad, cocuklar });
      })
    );
    return sonuc;
  }, []);

  const kapatmaSor = useCallback(
    async (
      canli: { ad: string; cocuklar: string[] | null }[],
      uygulama: boolean
    ): Promise<'guvenli' | 'zorla' | 'iptal'> => {
      const tanim = (c: { cocuklar: string[] | null }) =>
        c.cocuklar === null
          ? 'çalışan süreç okunamadı'
          : c.cocuklar.some((a) => /claude/i.test(a))
            ? 'claude çalışıyor'
            : c.cocuklar.join(', ') + ' çalışıyor';
      const liste =
        canli.length > 1 ? canli.map((c) => '• ' + c.ad + ': ' + tanim(c)).join('\n') + '\n\n' : '';
      const secim = await window.kokpit.sec({
        baslik: uygulama ? "Kokpit'i kapat" : 'Oturumu kapat',
        mesaj:
          canli.length === 1
            ? canli[0].ad + ': ' + tanim(canli[0]) + '.'
            : canli.length + ' oturumda süreç çalışıyor.',
        ayrinti:
          liste +
          "Güvenli kapat: claude'a çıkış tuşları gider (Esc, Ctrl+C ×2) ve kendi kapanması beklenir. " +
          "SessionEnd hook'u çalışır, oturum beyne düşer. Birkaç saniye, proje hook'uyla bir dakikaya kadar sürebilir.\n\n" +
          'Zorla kapat: süreç hemen kesilir. SessionEnd çalışmaz, oturum beyne düşmez.' +
          (uygulama ? '\n\nİki yolda da açık oturumlar bir sonraki açılışta geri yüklenebilir.' : ''),
        dugmeler: ['Güvenli kapat', 'Zorla kapat', 'Vazgeç'],
      });
      if (secim === 0) console.info('[kapatma] güvenli kapat: ' + canli.map((c) => c.ad).join(', '));
      if (secim === 1) console.info('[kapatma] zorla kapat: ' + canli.map((c) => c.ad).join(', '));
      return secim === 0 ? 'guvenli' : secim === 1 ? 'zorla' : 'iptal';
    },
    []
  );

  /**
   * Guvenli cikis: her oturum paralel. `kaldir` true ise temiz cikan bolme hemen kapanir
   * (sekme kapatma); false ise yerinde kalir (uygulama kapanisi: defterde acik kalsin ki bir
   * sonraki acilista geri yukleme teklif edilsin). Hepsi temiz ciktiysa true.
   */
  const guvenliKapat = useCallback(
    async (idler: string[], kaldir: boolean) => {
      const kume = new Set(idler);
      setOturumlar((l) =>
        l.map((x) => (kume.has(x.id) ? { ...x, kapaniyor: true, mesaj: undefined } : x))
      );
      const sonuclar = await Promise.all(
        idler.map(async (id) => {
          const api = oturumApileri.current.get(id);
          const temiz = api ? await api.guvenliCik() : true;
          if (temiz && kaldir) {
            kapat([id]);
          } else {
            setOturumlar((l) =>
              l.map((x) =>
                x.id === id
                  ? {
                      ...x,
                      kapaniyor: false,
                      mesaj: temiz
                        ? undefined
                        : "claude 90 sn içinde kapanmadı. Terminalde /exit yaz ya da sekmeyi zorla kapat.",
                    }
                  : x
              )
            );
          }
          return temiz;
        })
      );
      return sonuclar.every(Boolean);
    },
    [kapat]
  );

  /**
   * Bolme/sekme kapatma. Bir sekmenin tum bolmeleri TEK cagriyla gelir: tek tek kapatmak
   * her birine ayri diyalog acardi.
   */
  const oturumlariKapat = useCallback(
    (idler: string[]) => {
      void (async () => {
        // Guvenli cikisi suren bolmede ikinci X: zorla kapatma istegi.
        if (idler.some((id) => oturumlarRef.current.find((x) => x.id === id)?.kapaniyor)) {
          const tamam = await window.kokpit.onayla({
            baslik: 'Zorla kapat',
            mesaj: 'claude hâlâ kapanıyor.',
            ayrinti:
              "SessionEnd hook'u çalışıyor olabilir. Şimdi kapatırsan oturum beyne düşmeyebilir.",
            onayla: 'Zorla kapat',
          });
          if (tamam) kapat(idler);
          return;
        }
        const canli = await canliOturumlar(idler);
        if (canli.length === 0) {
          kapat(idler);
          return;
        }
        const secim = await kapatmaSor(canli, false);
        if (secim === 'iptal') return;
        if (secim === 'zorla') {
          kapat(idler);
          return;
        }
        const canliIdler = new Set(canli.map((c) => c.id));
        kapat(idler.filter((id) => !canliIdler.has(id)));
        await guvenliKapat([...canliIdler], true);
      })();
    },
    [canliOturumlar, kapatmaSor, guvenliKapat, kapat]
  );

  const oturumKapat = useCallback((id: string) => oturumlariKapat([id]), [oturumlariKapat]);
  const grupKapat = useCallback(
    (grupId: string) =>
      oturumlariKapat(oturumlarRef.current.filter((o) => o.grupId === grupId).map((o) => o.id)),
    [oturumlariKapat]
  );

  // Gece eylemleri (main, night-host.cjs). Soru, durt ve devam mesaji oturumaGonder yolundan; onaydan
  // sonra guvenli kapat. 90 sn'de kapanmazsa zorla: ajan onay verdi, gece bitmeli.
  useEffect(
    () =>
      window.kokpit.nightActionListen((a) => {
        void (async () => {
          if (a.type === 'close') {
            console.info('[gece] onaylandı, güvenli kapatılıyor: ' + a.id);
            if (!(await guvenliKapat([a.id], true))) kapat([a.id]);
            return;
          }
          if (a.type === 'nudge') {
            oturumApileri.current.get(a.id)?.yaz('\x1b');
            await new Promise((r) => setTimeout(r, 1000));
          }
          const hata = await oturumaGonder({ id: a.id, tur: 'metin', metin: a.text ?? '' });
          console.info('[gece] ' + a.type + ' -> ' + a.id + (hata ? ' gönderilemedi: ' + hata : ''));
        })();
      }),
    [guvenliKapat, kapat, oturumaGonder]
  );

  // Uygulama kapanisi. Main 'kapanis:sor' gonderir; renderer hemen 'alindi' der (main'in 3 sn
  // bekcisi durur), sonra kullanicinin kararina gore 'onay' ya da 'iptal'.
  useEffect(() => {
    return window.kokpit.kapanisSorulunca(() => {
      window.kokpit.kapanisAlindi();
      void (async () => {
        const acik = oturumlarRef.current.filter((o) => o.durumu === 'acik').map((o) => o.id);
        const canli = await canliOturumlar(acik);
        if (canli.length === 0) {
          window.kokpit.kapanisOnayla();
          return;
        }
        const secim = await kapatmaSor(canli, true);
        if (secim === 'iptal') {
          window.kokpit.kapanisIptal();
          return;
        }
        if (secim === 'zorla') {
          window.kokpit.kapanisOnayla();
          return;
        }
        // Kullanici kapanisi izleyebilsin.
        setGorunum('terminal');
        if (await guvenliKapat(canli.map((c) => c.id), false)) {
          window.kokpit.kapanisOnayla();
          return;
        }
        const yine = await window.kokpit.onayla({
          baslik: "Kokpit'i kapat",
          mesaj: 'Bazı oturumlar kapanmadı.',
          ayrinti: 'claude 90 sn içinde çıkmadı. Yine de kapatırsan bu oturumlar beyne düşmeyebilir.',
          onayla: 'Yine de kapat',
        });
        if (yine) window.kokpit.kapanisOnayla();
        else window.kokpit.kapanisIptal();
      })();
    });
  }, [canliOturumlar, kapatmaSor, guvenliKapat]);

  // Gruplar olusturulma sirasini korur.
  const gruplar = useMemo(() => {
    const harita = new Map<string, Oturum[]>();
    for (const o of oturumlar) {
      const dizi = harita.get(o.grupId);
      if (dizi) dizi.push(o);
      else harita.set(o.grupId, [o]);
    }
    return [...harita.entries()].map(([id, uyeler]) => ({ id, uyeler }));
  }, [oturumlar]);

  // Secicilerde de ayni sira: aktif, kullanimda, arsiv.
  const siraliProjeler = useMemo(
    () => projeGruplari(durum?.projeler ?? []).flatMap((g) => g.projeler),
    [durum]
  );

  const aktifOturum = oturumlar.find((o) => o.id === aktifOturumId) ?? null;

  // Gorunen dikkat: zil rozeti (bakinca duser) VEYA kanca koprusunde "seni bekliyor" durumu
  // (cevaplanana kadar surer — bakmak soruyu cevaplamaz). Yalniz gosterim; rozet mantigi
  // `oturumlar` uzerinde kalir.
  const gorunenOturumlar = useMemo(
    () =>
      oturumlar.map((o) =>
        !o.dikkat && etkinlik.oturumlar[o.id]?.durum === 'bekliyor' ? { ...o, dikkat: true } : o
      ),
    [oturumlar, etkinlik]
  );

  // Saglik rozeti: beyne dusmemis oturum + saglik nobeti alarmi.
  const saglikSayisi = (() => {
    const dusmemis = durum?.beyin.kapsama?.dusmemis.length ?? 0;
    const alarm = durum?.saglik?.alarmlar.length ?? 0;
    const parca = [];
    if (dusmemis) parca.push(dusmemis + ' oturum beyne düşmedi');
    if (alarm) parca.push(alarm + ' sağlık nöbeti alarmı');
    return { toplam: dusmemis + alarm, baslik: parca.join(' · ') };
  })();

  // Komut paleti icerigi: sayfalar, projeler (ac / git / klasor), eylemler.
  const komutlar = useMemo<Komut[]>(() => {
    const k: Komut[] = [
      { id: 's-pano', grup: 'Sayfa', baslik: 'Pano', ipucu: 'Ctrl+1', calistir: () => setGorunum('pano') },
      { id: 's-term', grup: 'Sayfa', baslik: 'Terminaller', ipucu: 'Ctrl+2', calistir: () => setGorunum('terminal') },
      { id: 's-saglik', grup: 'Sayfa', baslik: 'Sağlık', ipucu: 'Ctrl+3', calistir: () => setGorunum('saglik') },
      { id: 's-env', grup: 'Sayfa', baslik: 'Envanter', ipucu: 'Ctrl+4', calistir: () => setGorunum('envanter') },
      { id: 's-okuma', grup: 'Sayfa', baslik: 'Okuma', ipucu: 'Ctrl+5', calistir: () => setGorunum('okuma') },
      { id: 's-ayarlar', grup: 'Sayfa', baslik: 'Ayarlar', ipucu: 'Ctrl+6', calistir: () => setGorunum('ayarlar') },
      { id: 's-okuma-proje', grup: 'Sayfa', baslik: 'Okuma: projelerde en son ne oldu', calistir: () => okumayaGit('projeler') },
      { id: 's-okuma-son', grup: 'Sayfa', baslik: 'Okuma: Defter ve Threads', calistir: () => okumayaGit('companion') },
    ];
    for (const p of siraliProjeler) {
      const acik = oturumlar.find((o) => o.yol === p.yol && o.durumu === 'acik' && !o.servis);
      k.push(
        acik
          ? { id: 'g-' + p.ad, grup: 'Git', baslik: p.ad, ipucu: 'açık oturum', calistir: () => grubaGit(acik.grupId, acik.id) }
          : { id: 'a-' + p.ad, grup: 'Aç', baslik: p.ad, calistir: () => sekmeAc(p) }
      );
    }
    if (durum) {
      k.push({
        id: 'a-vault',
        grup: 'Aç',
        baslik: 'Aria ile konuş (vault)',
        ipucu: 'claude oturumu',
        calistir: () => sekmeAc({ ad: 'ScryneOS', yol: durum.vault }),
      });
    }
    if (oncekiler.length > 0) {
      k.push({ id: 'e-geri', grup: 'Eylem', baslik: 'Önceki oturumları geri yükle', ipucu: oncekiler.length + ' oturum', calistir: () => geriYukle() });
    }
    k.push(
      { id: 'e-not', grup: 'Eylem', baslik: "Inbox'a not", ipucu: 'Ctrl+Shift+N', calistir: () => setNotAcik(true) },
      {
        id: 'e-saglayici',
        grup: 'Eylem',
        baslik: 'Model sağlayıcısı',
        ipucu: saglayici && saglayici.secili !== 'varsayilan' ? SAGLAYICI_ADI[saglayici.secili] : 'ortam',
        calistir: () => ayarlaraGit('saglayici'),
      },
      { id: 'e-tazele', grup: 'Eylem', baslik: 'Durumu tazele', calistir: () => void tazele('elle') },
      { id: 'e-kenar', grup: 'Eylem', baslik: 'Kenar çubuğunu aç/kapat', ipucu: 'Ctrl+B', calistir: () => setKenarAcik((a) => !a) },
      { id: 'e-arsiv', grup: 'Eylem', baslik: arsivAcik ? 'Arşivi gizle' : 'Arşivi göster', calistir: () => setArsivAcik((a) => !a) },
      {
        id: 'e-okuma-tema',
        grup: 'Eylem',
        baslik: okumaTema === 'acik' ? 'Okuma: koyu temaya geç' : 'Okuma: aydınlık temaya geç',
        calistir: () => setOkumaTema((t) => (t === 'acik' ? 'koyu' : 'acik')),
      }
    );
    for (const p of siraliProjeler) {
      k.push({ id: 'k-' + p.ad, grup: 'Klasör', baslik: p.ad, ipucu: 'Gezgin', calistir: () => void window.kokpit.klasorAc(p.yol) });
    }
    // Surdur: son konusmasi diskte olan ve su an acik oturumu olmayan projeler.
    for (const p of siraliProjeler) {
      const son = sonOturumlar[p.yol];
      const acik = oturumlar.some((o) => o.yol === p.yol && !o.servis && o.durumu === 'acik');
      if (son?.surdurulebilir && son.claude && !acik) {
        const claude = son.claude;
        k.push({ id: 'su-' + p.ad, grup: 'Sürdür', baslik: p.ad, ipucu: 'son konuşma', calistir: () => surdur(p, claude) });
      }
    }
    // Calistir: arsiv disindaki projeler (arsivdekiler "olduğu gibi"; yine de paletten aranabilir
    // olmalari icin klasor listesinde kaliyorlar).
    for (const p of siraliProjeler) {
      const servis = oturumlar.find((o) => o.yol === p.yol && o.servis && o.durumu === 'acik');
      k.push(
        servis
          ? { id: 'c-' + p.ad, grup: 'Çalıştır', baslik: p.ad, ipucu: servis.servis?.adres ?? 'çalışıyor', calistir: () => grubaGit(servis.grupId, servis.id) }
          : { id: 'c-' + p.ad, grup: 'Çalıştır', baslik: p.ad, calistir: () => void calistirIste(p) }
      );
      k.push({ id: 'cd-' + p.ad, grup: 'Çalıştır', baslik: p.ad + ': komutu değiştir', calistir: () => void calistirIste(p, true) });
    }
    // Hizli komutlar aktif oturuma ("devam" yazip Enter). Terminal gorunumu disinda da calisir.
    const hedef = oturumlar.find((o) => o.id === aktifOturumId && o.durumu === 'acik' && !o.servis);
    if (hedef) {
      // Gece gorevi sunucu modunda yok: palette gosterilmez.
      const geceMi = !!gece.tabs[hedef.id] && gece.tabs[hedef.id] !== 'closed';
      if (!sunucuModu) {
        k.push({
          id: 'e-gece',
          grup: 'Eylem',
          baslik: geceMi ? 'Gece görevini kaldır' : 'Gece görevi olarak işaretle',
          ipucu: hedef.ad,
          calistir: () => geceDegistir(hedef.id),
        });
      }
      hizliKomutlar.forEach((hk, i) =>
        k.push({
          id: 'h-' + i,
          grup: 'Gönder',
          baslik: hk.ad,
          ipucu: hedef.ad,
          calistir: () => void oturumaGonder({ id: hedef.id, tur: 'metin', metin: hk.metin }),
        })
      );
    }
    if (gece.active) {
      k.push({ id: 'e-gece-iptal', grup: 'Eylem', baslik: 'Gece modunu iptal et', ipucu: 'kapanma olmaz', calistir: () => window.kokpit.nightCancel() });
    }
    k.push({ id: 'e-komutlar', grup: 'Eylem', baslik: 'Hızlı komutları düzenle', ipucu: 'komutlar.json', calistir: () => void window.kokpit.komutlarDuzenle() });
    return k;
  }, [siraliProjeler, oturumlar, durum, oncekiler, arsivAcik, saglayici, ayarlaraGit, grubaGit, sekmeAc, geriYukle, tazele, hizliKomutlar, aktifOturumId, oturumaGonder, calistirIste, sonOturumlar, surdur, gece, geceDegistir]);

  // Bağlam: statusline'dan (kesin, her turda) varsa o; yoksa transcript yoklamasi (20 sn).
  const baglamOku = (id: string) => {
    const ds = etkinlik.baglamlar[id];
    if (ds) return { token: ds.token, yuzde: ds.yuzde, model: ds.model, kaynak: 'durum-satiri' as const };
    const t = baglamlar[id];
    return t ? { token: t.token, yuzde: null, model: t.model, kaynak: 'transcript' as const } : null;
  };
  const aktifBaglam = aktifOturum ? baglamOku(aktifOturum.id) : null;

  // Pencere basligi Alt+Tab'da hangi projede oldugunu soyler; dikkat bekleyen varsa sayar.
  useEffect(() => {
    const dikkat = oturumlar.filter((o) => o.dikkat).length;
    const on = dikkat > 0 ? '(' + dikkat + ') ' : '';
    const yer = gorunum === 'terminal' && aktifOturum ? aktifOturum.ad : GORUNUM_BASLIK[gorunum];
    document.title = on + 'Kokpit — ' + yer;
  }, [gorunum, aktifOturum, oturumlar]);

  // --- Klavye: bir terminal uygulamasinin asgarisi ---
  useEffect(() => {
    const tus = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey) return;
      if (e.key === 'b' || e.key === 'B') {
        // Claude Code'un kendi Ctrl+B'si var (arka plana at). Odak terminaldeyse tus onundur;
        // kenar cubugu icin baslik cubugundaki dugme ya da terminal disindan Ctrl+B kalir.
        if ((e.target as HTMLElement | null)?.closest('.xterm')) return;
        e.preventDefault();
        setKenarAcik((a) => !a);
      } else if (e.key === '1') {
        e.preventDefault();
        setGorunum('pano');
      } else if (e.key === '2') {
        e.preventDefault();
        setGorunum('terminal');
      } else if (e.key === '3') {
        e.preventDefault();
        setGorunum('saglik');
      } else if (e.key === '4') {
        e.preventDefault();
        setGorunum('envanter');
      } else if (e.key === '5') {
        e.preventDefault();
        setGorunum('okuma');
      } else if (e.key === '6') {
        e.preventDefault();
        setGorunum('ayarlar');
      } else if (e.shiftKey && (e.key === 'P' || e.key === 'p')) {
        // Ctrl+Shift+P: komut paleti. Ctrl+K degil: claude'da satir sonuna kadar siler.
        e.preventDefault();
        setPaletAcik(true);
      } else if (e.shiftKey && (e.key === 'N' || e.key === 'n')) {
        // Ctrl+Shift+N: Inbox'a not. Kutu acikken tekrar basmak kapatmaz.
        e.preventDefault();
        setNotAcik(true);
      } else if (e.shiftKey && (e.key === 'W' || e.key === 'w') && aktifOturumId) {
        // Ctrl+Shift+W bolmeyi kapatir. Ctrl+W terminalin kendisine ait, ona dokunulmaz.
        e.preventDefault();
        oturumKapat(aktifOturumId);
      } else if (e.key === 'Tab') {
        // Ctrl+Tab / Ctrl+Shift+Tab: sekme dongusu.
        if (gruplar.length < 2) return;
        e.preventDefault();
        const i = gruplar.findIndex((g) => g.id === aktifGrupId);
        const hedef = gruplar[(i + (e.shiftKey ? -1 : 1) + gruplar.length) % gruplar.length];
        grubaGit(hedef.id, hedef.uyeler[0].id);
      } else if (
        (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '0') &&
        (e.target as HTMLElement | null)?.closest('.xterm')
      ) {
        // Yazi boyutu yalniz terminal odaktayken; uygulama zoom'u kilitli kalir.
        e.preventDefault();
        yaziBoyutuDegistir(e.key === '0' ? null : e.key === '-' ? -1 : 1);
      }
    };
    window.addEventListener('keydown', tus);
    return () => window.removeEventListener('keydown', tus);
  }, [aktifOturumId, oturumKapat, gruplar, aktifGrupId, grubaGit, yaziBoyutuDegistir]);

  // --- Bolme ayiricisi surukleme ---
  const surukleRef = useRef<{ solId: string; sagId: string; x: number; genislik: number } | null>(
    null
  );

  /** Iki komsu bolme arasindaki payi `fark` kadar (grubun orani cinsinden) kaydirir. */
  const oranKaydir = useCallback((solId: string, sagId: string, fark: number) => {
    setOturumlar((o) => {
      const sol = o.find((x) => x.id === solId);
      const sag = o.find((x) => x.id === sagId);
      if (!sol || !sag) return o;
      const toplam = sol.oran + sag.oran;
      const enAz = ASGARI_ORAN * toplam;
      const yeniSol = Math.min(Math.max(sol.oran + fark, enAz), toplam - enAz);
      if (yeniSol === sol.oran) return o;
      return o.map((x) =>
        x.id === solId
          ? { ...x, oran: yeniSol }
          : x.id === sagId
            ? { ...x, oran: toplam - yeniSol }
            : x
      );
    });
  }, []);

  useEffect(() => {
    const hareket = (e: MouseEvent) => {
      const s = surukleRef.current;
      if (!s) return;
      oranKaydir(s.solId, s.sagId, (e.clientX - s.x) / s.genislik);
      surukleRef.current = { ...s, x: e.clientX };
    };
    const birak = () => {
      if (!surukleRef.current) return;
      surukleRef.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', hareket);
    window.addEventListener('mouseup', birak);
    return () => {
      window.removeEventListener('mousemove', hareket);
      window.removeEventListener('mouseup', birak);
    };
  }, [oranKaydir]);

  const surukleBasla = (e: React.MouseEvent<HTMLDivElement>, solId: string, sagId: string) => {
    const kap = e.currentTarget.parentElement;
    surukleRef.current = {
      solId,
      sagId,
      x: e.clientX,
      genislik: kap ? kap.getBoundingClientRect().width : window.innerWidth,
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  // Cekmecede icerik her zaman genis (etiketli); masaustunda kenarAcik.
  const kenarGoster = dar || kenarAcik;

  // Dar ekranda bir sekme = bir bolme (etkin bolme tam genislik, digerleri sekme seridinden secilir);
  // gruplama verisi degismez, masaustunde ayni duzen geri gelir.
  const gorunenUye = (uyeler: Oturum[]) => (uyeler.find((x) => x.id === aktifOturumId) ?? uyeler[0]).id;
  const seritOgeleri = dar
    ? oturumlar.map((o) => ({ id: o.id, grupId: o.grupId, uyeler: [o], secili: o.id === gorunenUye(gruplar.find((g) => g.id === aktifGrupId)?.uyeler ?? [o]) && o.grupId === aktifGrupId }))
    : gruplar.map((g) => ({ id: g.id, grupId: g.id, uyeler: g.uyeler, secili: g.id === aktifGrupId }));

  return (
    <div
      className={dar ? 'flex gap-0 p-2' : 'flex h-dvh gap-3 p-3'}
      style={
        dar
          ? {
              height: 'var(--vvh, 100dvh)',
              paddingTop: 'max(0.5rem, env(safe-area-inset-top))',
              paddingRight: 'max(0.5rem, env(safe-area-inset-right))',
              paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom))',
              paddingLeft: 'max(0.5rem, env(safe-area-inset-left))',
            }
          : undefined
      }
    >
      {dar && cekmeceAcik && (
        <button
          type="button"
          aria-label="Menüyü kapat"
          onClick={() => setCekmeceAcik(false)}
          className="fixed inset-0 z-30 cursor-default bg-black/50"
        />
      )}
      {/* ---- Sol kenar: terminale gecince daralir, Ctrl+B geri acar. Dar ekranda cekmece. ---- */}
      <aside
        // Cekmecede bir dugmeye basilinca (sayfa, proje, ayarlar) kapanir.
        onClick={(e) => {
          if (dar && (e.target as HTMLElement).closest('button')) setCekmeceAcik(false);
        }}
        style={dar ? { paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' } : undefined}
        className={
          dar
            ? // Cekmece opak: arkadaki sayfa metni icinden okunmasin (not kutusuyla ayni taban).
              'halka fixed inset-y-0 left-0 z-40 w-64 max-w-[85vw] flex-col overflow-hidden rounded-r-base bg-bg-base ' +
              (cekmeceAcik ? 'flex' : 'hidden')
            : // Genislik BILEREK anime edilmiyor: blur'lu bir yuzeyin boyutunu anime etmek her karede
              // yeniden blur + ana alanda layout + xterm fit + PTY resize demek (DESIGN.md kurali).
              'cam halka relative flex shrink-0 flex-col overflow-hidden rounded-base bg-cam ' +
              (kenarAcik ? 'w-56' : 'w-14')
        }
      >
        <div className={'py-4 ' + (kenarGoster ? 'px-4' : 'px-0 text-center')}>
          <p className="enstruman text-sm font-semibold tracking-tight text-metin">
            {kenarGoster ? 'Kokpit' : 'K'}
          </p>
          {kenarGoster && (
            <p className="mt-0.5 text-xs text-metin-soluk">
              {durum ? new Date(durum.olculdu).toLocaleTimeString('tr-TR') + ' ölçümü' : 'okunuyor'}
            </p>
          )}
        </div>

        <nav className="px-2">
          <button
            type="button"
            onClick={() => setGorunum('pano')}
            title="Pano (Ctrl+1)"
            aria-label="Pano"
            aria-current={gorunum === 'pano' ? 'page' : undefined}
            className={
              'flex w-full cursor-pointer items-center gap-2.5 rounded-kontrol px-2.5 py-2 text-sm transition-colors duration-[180ms] ' +
              (kenarGoster ? '' : 'justify-center ') +
              (gorunum === 'pano'
                ? 'bg-yuzey text-metin'
                : 'text-metin-ikincil hover:bg-yuzey hover:text-metin')
            }
          >
            <LayoutDashboard className="size-4 shrink-0" aria-hidden="true" />
            {kenarGoster && 'Pano'}
          </button>
          <button
            type="button"
            onClick={() => setGorunum('terminal')}
            title="Terminaller (Ctrl+2)"
            aria-label="Terminaller"
            aria-current={gorunum === 'terminal' ? 'page' : undefined}
            className={
              'mt-1 flex w-full cursor-pointer items-center gap-2.5 rounded-kontrol px-2.5 py-2 text-sm transition-colors duration-[180ms] ' +
              (kenarGoster ? '' : 'justify-center ') +
              (gorunum === 'terminal'
                ? 'bg-yuzey text-metin'
                : 'text-metin-ikincil hover:bg-yuzey hover:text-metin')
            }
          >
            <TerminalSquare className="size-4 shrink-0" aria-hidden="true" />
            {kenarGoster && 'Terminaller'}
            {kenarGoster && oturumlar.length > 0 && (
              <span className="enstruman ml-auto text-xs text-metin-soluk">{oturumlar.length}</span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setGorunum('saglik')}
            title="Sağlık (Ctrl+3)"
            aria-label="Sağlık"
            aria-current={gorunum === 'saglik' ? 'page' : undefined}
            className={
              'mt-1 flex w-full cursor-pointer items-center gap-2.5 rounded-kontrol px-2.5 py-2 text-sm transition-colors duration-[180ms] ' +
              (kenarGoster ? '' : 'justify-center ') +
              (gorunum === 'saglik'
                ? 'bg-yuzey text-metin'
                : 'text-metin-ikincil hover:bg-yuzey hover:text-metin')
            }
          >
            <Activity className="size-4 shrink-0" aria-hidden="true" />
            {kenarGoster && 'Sağlık'}
            {kenarGoster && saglikSayisi.toplam > 0 && (
              <span className="enstruman ml-auto text-xs text-dikkat-metin" title={saglikSayisi.baslik}>
                {saglikSayisi.toplam}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setGorunum('envanter')}
            title="Envanter (Ctrl+4)"
            aria-label="Envanter"
            aria-current={gorunum === 'envanter' ? 'page' : undefined}
            className={
              'mt-1 flex w-full cursor-pointer items-center gap-2.5 rounded-kontrol px-2.5 py-2 text-sm transition-colors duration-[180ms] ' +
              (kenarGoster ? '' : 'justify-center ') +
              (gorunum === 'envanter'
                ? 'bg-yuzey text-metin'
                : 'text-metin-ikincil hover:bg-yuzey hover:text-metin')
            }
          >
            <Boxes className="size-4 shrink-0" aria-hidden="true" />
            {kenarGoster && 'Envanter'}
            {kenarGoster &&
              durum &&
              durum.envanter.drift_kayitsiz.length + durum.envanter.drift_hayalet.length > 0 && (
                <span
                  className="enstruman ml-auto text-xs text-dikkat-metin"
                  title="CLAUDE.md drift"
                >
                  {durum.envanter.drift_kayitsiz.length + durum.envanter.drift_hayalet.length}
                </span>
              )}
          </button>
          <button
            type="button"
            onClick={() => setGorunum('okuma')}
            title="Okuma (Ctrl+5)"
            aria-label="Okuma"
            aria-current={gorunum === 'okuma' ? 'page' : undefined}
            className={
              'mt-1 flex w-full cursor-pointer items-center gap-2.5 rounded-kontrol px-2.5 py-2 text-sm transition-colors duration-[180ms] ' +
              (kenarGoster ? '' : 'justify-center ') +
              (gorunum === 'okuma'
                ? 'bg-yuzey text-metin'
                : 'text-metin-ikincil hover:bg-yuzey hover:text-metin')
            }
          >
            <BookOpen className="size-4 shrink-0" aria-hidden="true" />
            {kenarGoster && 'Okuma'}
            {kenarGoster && okunmamisNot > 0 && (
              <span className="enstruman ml-auto text-xs text-aksan-metin" title={okunmamisNot + ' okunmamış not'}>
                {okunmamisNot}
              </span>
            )}
          </button>
        </nav>

        {/* Projeler, envanter grubuna gore. Arsiv (olduğu gibi / donduruldu / birakildi)
            varsayilan kapali: Scryne 09-29'da eski projelere donmeme karari verdi, 15 satirin
            10'u her gun gozun onunde duruyordu. */}
        {kenarGoster && (
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 mt-4">
          {projeGruplari(durum?.projeler ?? []).map(({ grup, projeler }) => {
            const arsiv = grup === 'arsiv';
            const gorunur = !arsiv || arsivAcik;
            return (
              <div key={grup} className="mb-3">
                {arsiv ? (
                    <button
                      type="button"
                      onClick={() => setArsivAcik((a) => !a)}
                      aria-expanded={arsivAcik}
                      aria-controls="kenar-arsiv"
                      className="etiket flex w-full cursor-pointer items-center gap-1.5 rounded-kontrol px-2.5 py-1 text-left transition-colors duration-[180ms] hover:text-metin-ikincil"
                    >
                      <ChevronRight
                        className={'size-3 shrink-0 ' + (arsivAcik ? 'rotate-90' : '')}
                        aria-hidden="true"
                      />
                      {GRUP_BASLIK[grup]}
                      <span className="enstruman ml-auto">{projeler.length}</span>
                    </button>
                  ) : (
                    <p className="etiket px-2.5 py-1">{GRUP_BASLIK[grup]}</p>
                  )}
                {gorunur && (
                  <ul aria-label={GRUP_BASLIK[grup] + ' projeler'} id={arsiv ? 'kenar-arsiv' : undefined}>
                    {projeler.map((p) => {
                      const oturum = oturumlar.find((o) => o.yol === p.yol && o.durumu === 'acik' && !o.servis);
                      const dikkat = gorunenOturumlar.some((o) => o.yol === p.yol && o.dikkat);
                      return (
                        <li key={p.ad}>
                          <button
                            type="button"
                            onClick={() => (oturum ? grubaGit(oturum.grupId, oturum.id) : sekmeAc(p))}
                            title={oturum ? p.ad + ' — açık oturuma git' : p.ad + ' klasöründe oturum aç'}
                            aria-label={oturum ? p.ad + ' — açık oturuma git' : p.ad + ' klasöründe oturum aç'}
                            className="group flex w-full cursor-pointer items-center gap-2 rounded-kontrol px-2.5 py-1.5 text-left transition-colors duration-[180ms] hover:bg-yuzey"
                          >
                            <span
                              className={
                                'size-1.5 shrink-0 rounded-full ' +
                                (dikkat
                                  ? noktaSinifi({ durumu: 'acik', dikkat: true })
                                  : oturum
                                    ? 'bg-aksan'
                                    : 'bg-kenar-guclu')
                              }
                              aria-hidden="true"
                            />
                            <span
                              className={
                                'enstruman truncate text-xs group-hover:text-metin ' +
                                (arsiv ? 'text-metin-soluk' : 'text-metin-ikincil')
                              }
                            >
                              {p.ad}
                            </span>
                            {!oturum && (
                              <Plus
                                className="ml-auto size-3.5 shrink-0 text-transparent group-hover:text-metin-soluk"
                                aria-hidden="true"
                              />
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
        )}

        {kenarGoster && etkinlik.limitler && (
          <div className="border-t border-kenar px-4 py-3">
            <LimitGostergesi limitler={etkinlik.limitler} />
          </div>
        )}

        {kenarGoster && durum && (
          <div className="border-t border-kenar px-4 py-3">
            <p className="etiket">Bilgi tabanı</p>
            <p className="enstruman mt-1 text-xs text-metin-ikincil">
              {durum.beyin.makale}
              <span className="font-arayuz text-metin-soluk"> makale · </span>
              {durum.beyin.baglanti}
              <span className="font-arayuz text-metin-soluk"> bağlantı</span>
            </p>
          </div>
        )}

        {/* Ayarlar sayfa listesinden ayri, rayin en altinda; daralmis halde de altta kalir. */}
        <div className="mt-auto border-t border-kenar px-2 py-2">
          <button
            type="button"
            onClick={() => setGorunum('ayarlar')}
            title="Ayarlar (Ctrl+6)"
            aria-label="Ayarlar"
            aria-current={gorunum === 'ayarlar' ? 'page' : undefined}
            className={
              'flex w-full cursor-pointer items-center gap-2.5 rounded-kontrol px-2.5 py-2 text-sm transition-colors duration-[180ms] ' +
              (kenarGoster ? '' : 'justify-center ') +
              (gorunum === 'ayarlar'
                ? 'bg-yuzey text-metin'
                : 'text-metin-ikincil hover:bg-yuzey hover:text-metin')
            }
          >
            <Settings className="size-4 shrink-0" aria-hidden="true" />
            {kenarGoster && 'Ayarlar'}
          </button>
        </div>
      </aside>

      {/* ---- Ana alan ---- */}
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <header className="halka relative flex shrink-0 items-center justify-between gap-4 rounded-base bg-yuzey px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => (dar ? setCekmeceAcik((a) => !a) : setKenarAcik((a) => !a))}
              title={
                dar
                  ? 'Menü'
                  : (kenarAcik ? 'Kenar çubuğunu daralt' : 'Kenar çubuğunu genişlet') + ' (Ctrl+B)'
              }
              aria-label={dar ? 'Menü' : kenarAcik ? 'Kenar çubuğunu daralt' : 'Kenar çubuğunu genişlet'}
              aria-expanded={dar ? cekmeceAcik : kenarAcik}
              className="shrink-0 cursor-pointer rounded-kontrol border border-kenar p-1.5 text-metin-soluk transition-colors duration-[180ms] hover:border-kenar-guclu hover:text-metin"
            >
              <PanelLeft className="size-4" aria-hidden="true" />
            </button>
            <h1 className="min-w-0 truncate text-sm font-medium text-metin">
              {gorunum === 'terminal' ? (aktifOturum?.ad ?? 'Terminaller') : GORUNUM_BASLIK[gorunum]}
            </h1>
            {!dar && saglayici && saglayici.secili !== 'varsayilan' && (
              <button
                type="button"
                onClick={() => ayarlaraGit('saglayici')}
                title="Model sağlayıcısı — değiştir"
                className="shrink-0 cursor-pointer rounded-rozet border border-kenar px-2 py-0.5 text-xs text-metin-ikincil transition-colors duration-[180ms] hover:border-kenar-guclu hover:text-metin"
              >
                {SAGLAYICI_ADI[saglayici.secili]}
                {saglayici.efor !== 'varsayilan' && (
                  <span className="text-metin-soluk"> · {EFOR_ADI[saglayici.efor]}</span>
                )}
              </button>
            )}
            {!dar && gorunum === 'pano' && durum && (
              <span className="enstruman text-xs text-metin-soluk">
                {durum.projeler.length} proje
              </span>
            )}
            {!dar && gorunum === 'terminal' && aktifOturum && (
              <span className="enstruman truncate text-xs text-metin-soluk">{aktifOturum.yol}</span>
            )}
            {!dar && gorunum === 'terminal' && aktifBaglam && (
              <span
                className="enstruman shrink-0 rounded-rozet border border-kenar px-2 py-0.5 text-xs text-metin-ikincil"
                title={
                  'Bağlam: son turda modele giden ' +
                  aktifBaglam.token.toLocaleString('tr-TR') +
                  ' token' +
                  (aktifBaglam.model ? ' (' + aktifBaglam.model + ')' : '') +
                  (aktifBaglam.kaynak === 'durum-satiri'
                    ? '. Durum satırından, her turda.'
                    : ". 20 sn'de bir transcript'ten okunur.")
                }
              >
                bağlam {tokenMetni(aktifBaglam.token)}
                {aktifBaglam.yuzde !== null && ' · %' + Math.round(aktifBaglam.yuzde)}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {notBildirimi && (
              <span role="status" className="text-xs text-metin-soluk">
                {notBildirimi}
              </span>
            )}
            <button
              type="button"
              onClick={() => setNotAcik(true)}
              title="Inbox'a not (Ctrl+Shift+N)"
              aria-label="Inbox'a not"
              className="shrink-0 cursor-pointer rounded-kontrol border border-kenar p-1.5 text-metin-soluk transition-colors duration-[180ms] hover:border-kenar-guclu hover:text-metin"
            >
              <Inbox className="size-4" aria-hidden="true" />
            </button>
          <button
            type="button"
            onClick={() => void tazele('elle')}
            disabled={yukleniyor}
            className="inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-kontrol border border-kenar px-3 py-1.5 text-xs text-metin-ikincil transition-colors duration-[180ms] hover:border-kenar-guclu hover:text-metin disabled:opacity-50"
          >
            <RefreshCw
              className={'size-3.5 ' + (yukleniyor ? 'animate-spin' : '')}
              aria-hidden="true"
            />
            {yukleniyor ? 'Okunuyor' : 'Tazele'}
          </button>
          </div>
        </header>

        <KomutPaleti acik={paletAcik} komutlar={komutlar} onKapat={() => setPaletAcik(false)} />

        <CalistirKutusu
          proje={calistirSor?.proje ?? null}
          neden={calistirSor?.neden ?? null}
          baslangic={calistirSor?.baslangic ?? ''}
          onKapat={() => setCalistirSor(null)}
          onKaydedildi={(komut) => {
            const p = calistirSor?.proje;
            setCalistirSor(null);
            if (p) servisAc(p, komut);
          }}
        />

        <NotKutusu
          acik={notAcik}
          kaynak={gorunum === 'terminal' && aktifOturum ? aktifOturum.ad : null}
          onKapat={() => setNotAcik(false)}
          onKaydedildi={() => {
            setNotAcik(false);
            setNotBildirimi("Not Inbox'a düştü");
          }}
        />

        {/* Pano: gizlenir, sokulmez — tazeleme durumu korunur. */}
        <main
          className={
            (gorunum === 'pano' ? 'block' : 'hidden') + ' min-h-0 flex-1 overflow-y-auto pr-1'
          }
        >
          {oncekiler.length > 0 && (
            <GeriYuklemeSeridi oncekiler={oncekiler} onYukle={geriYukle} onYoksay={() => setOncekiler([])} />
          )}
          {hata && (
            <div role="alert" className="mb-5 rounded-base border border-hata/40 bg-hata/10 p-4">
              <p className="flex items-center gap-2 text-sm font-medium text-hata-metin">
                <AlertTriangle className="size-4" aria-hidden="true" />
                Durum okunamadı
              </p>
              <p className="mt-1 text-xs text-metin-ikincil">
                durum.py çalıştırılamadı. Ayrıntı için ~/.kokpit/kokpit.log dosyasına bak.
              </p>
              <pre className="enstruman mt-2 whitespace-pre-wrap text-xs text-metin-soluk">
                {hata}
              </pre>
            </div>
          )}
          {durum && (
            <Pano
              durum={durum}
              oturumlar={gorunenOturumlar}
              sonOturumlar={sonOturumlar}
              arsivAcik={arsivAcik}
              onArsivDegistir={() => setArsivAcik((a) => !a)}
              onSaglik={() => setGorunum('saglik')}
              okunmamisNot={okunmamisNot}
              onOku={() => okumayaGit('akis')}
              onBaslat={sekmeAc}
              onCalistir={(p) => void calistirIste(p)}
              onSurdur={surdur}
              onOturumaGit={(id) => {
                const o = oturumlar.find((x) => x.id === id);
                if (o) grubaGit(o.grupId, o.id);
              }}
            />
          )}
        </main>

        <section
          aria-label="Sağlık"
          className={(gorunum === 'saglik' ? 'block' : 'hidden') + ' min-h-0 flex-1 overflow-y-auto pr-1'}
        >
          {durum && (
            <Saglik
              durum={durum}
              acikYollar={oturumlar.filter((o) => o.durumu === 'acik').map((o) => o.yol)}
              onVaultOturumu={() => sekmeAc({ ad: 'ScryneOS', yol: durum.vault })}
              onTazele={() => void tazele('elle')}
            />
          )}
        </section>

        <section
          aria-label="Envanter"
          className={(gorunum === 'envanter' ? 'block' : 'hidden') + ' min-h-0 flex-1 overflow-y-auto pr-1'}
        >
          {durum && <Envanter durum={durum} />}
        </section>

        {/* Okuma: gizlenir, sokulmez — acik not ve geri yigini korunur. */}
        <section
          aria-label="Okuma"
          className={(gorunum === 'okuma' ? 'flex' : 'hidden') + ' min-h-0 flex-1 flex-col'}
        >
          <Okuma
            aktif={gorunum === 'okuma'}
            tema={okumaTema}
            onTema={setOkumaTema}
            projeler={durum?.projeler ?? []}
            onOkunmamis={setOkunmamisNot}
            istek={okumaIstegi}
          />
        </section>

        {/* Ayarlar: gizlenir, sokulmez; saglayici formu gorunurluk degisince sifirlanir. */}
        <section
          aria-label="Ayarlar"
          className={(gorunum === 'ayarlar' ? 'flex' : 'hidden') + ' min-h-0 flex-1 flex-col'}
        >
          <Ayarlar
            aktif={gorunum === 'ayarlar'}
            istek={ayarIstegi}
            saglayici={saglayici}
            onSaglayiciKaydedildi={setSaglayici}
            yaziBoyutu={yaziBoyutu}
            yaziSiniri={YAZI_BOYUTU}
            onYaziBoyutu={yaziBoyutuDegistir}
            okumaTema={okumaTema}
            onOkumaTema={setOkumaTema}
            arsivAcik={arsivAcik}
            onArsivAcik={setArsivAcik}
          />
        </section>

        {/* Terminaller: sekmeler + yan yana bolmeler. Hepsi mount kalir, biri gorunur. */}
        <section
          className={
            (gorunum === 'terminal' ? 'flex' : 'hidden') +
            ' halka relative min-h-0 flex-1 flex-col overflow-hidden rounded-base bg-yuzey'
          }
        >
          <div className="cam flex shrink-0 items-center gap-2 border-b border-kenar bg-cam px-2 py-1.5">
            <div
              role="tablist"
              aria-label="Açık sekmeler"
              onKeyDown={(e) => {
                // Sekme deseni: sol/sag ok komsu sekmeye gecer. Tab sirasi bozulmaz.
                if (!aktifGrupId || gruplar.length < 2) return;
                const i = gruplar.findIndex((g) => g.id === aktifGrupId);
                let hedef: number;
                if (e.key === 'ArrowLeft') hedef = (i - 1 + gruplar.length) % gruplar.length;
                else if (e.key === 'ArrowRight') hedef = (i + 1) % gruplar.length;
                else if (e.key === 'Home') hedef = 0;
                else if (e.key === 'End') hedef = gruplar.length - 1;
                else return;
                e.preventDefault();
                const g = gruplar[hedef];
                grubaGit(g.id, g.uyeler[0].id);
                document.getElementById('sekme-' + g.id)?.focus();
              }}
              className="flex min-w-0 flex-1 gap-1 overflow-x-auto"
            >
              {seritOgeleri.map((g) => {
                const secili = g.secili;
                const ilk = g.uyeler[0];
                const etiket = g.uyeler.length > 1 ? ilk.ad + ' +' + (g.uyeler.length - 1) : ilk.ad;
                const dikkat = g.uyeler.some(
                  (o) => o.dikkat || etkinlik.oturumlar[o.id]?.durum === 'bekliyor'
                );
                const kapaniyor = g.uyeler.some((o) => o.kapaniyor);
                const calisiyor = g.uyeler.some((o) => etkinlik.oturumlar[o.id]?.durum === 'calisiyor');
                const geceDurumu = g.uyeler.map((o) => gece.tabs[o.id]).find(Boolean);
                const nokta = kapaniyor
                  ? 'animate-pulse bg-dikkat'
                  : dikkat
                  ? noktaSinifi({ durumu: 'acik', dikkat: true })
                  : g.uyeler.some((o) => o.durumu === 'acik')
                    ? 'bg-aksan'
                    : g.uyeler.some((o) => o.durumu === 'baglaniyor')
                      ? 'animate-pulse bg-dikkat'
                      : g.uyeler.some((o) => o.durumu === 'hata')
                        ? 'bg-hata'
                        : 'bg-metin-soluk';
                return (
                  <div
                    key={g.id}
                    className={
                      'flex shrink-0 items-center gap-2 rounded-kontrol border px-2.5 py-1.5 transition-colors duration-[180ms] ' +
                      (secili
                        ? 'border-kenar-guclu bg-yuzey-guclu'
                        : 'border-transparent hover:bg-yuzey')
                    }
                  >
                    <button
                      type="button"
                      role="tab"
                      id={'sekme-' + g.id}
                      aria-selected={secili}
                      aria-controls={'panel-' + g.id}
                      onClick={() => grubaGit(g.grupId, ilk.id)}
                      title={dikkat ? etiket + ' — dikkat bekliyor' : undefined}
                      className={'flex cursor-pointer items-center gap-2' + (dar ? ' min-h-8' : '')}
                    >
                      {g.uyeler.every((o) => o.servis) ? (
                        // Yalniz servis tasiyan sekme: claude yok, nokta yerine calistir isareti.
                        <Play className="size-3 shrink-0 text-metin-ikincil" aria-hidden="true" />
                      ) : calisiyor && !dikkat && !kapaniyor ? (
                        <DurumIsareti durum="calisiyor" />
                      ) : (
                        <span className={'size-1.5 shrink-0 rounded-full ' + nokta} aria-hidden="true" />
                      )}
                      {dikkat && <span className="sr-only">dikkat bekliyor</span>}
                      {calisiyor && <span className="sr-only">çalışıyor</span>}
                      <span
                        className={
                          'enstruman text-xs ' + (secili ? 'text-metin' : 'text-metin-ikincil')
                        }
                      >
                        {etiket}
                      </span>
                      {geceDurumu && (
                        <span className="inline-flex items-center gap-1 rounded-rozet border border-kenar px-1.5 text-xs text-metin-soluk">
                          <Moon className="size-3 text-aksan-metin" aria-hidden="true" />
                          <span className="sr-only">gece görevi:</span>
                          {GECE_DURUMU[geceDurumu]}
                        </span>
                      )}
                      {g.uyeler.length === 1 && ilk.durumu === 'acik' && (
                        <span className="enstruman text-xs text-metin-soluk">
                          <Sure baslangic={ilk.baslangic} />
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => (dar ? oturumKapat(ilk.id) : grupKapat(g.id))}
                      aria-label={etiket + ' sekmesini kapat'}
                      className={'cursor-pointer rounded text-metin-soluk transition-colors duration-[180ms] hover:text-metin' + (dar ? ' p-2' : '')}
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {gece.active && (
                <button
                  type="button"
                  onClick={() => window.kokpit.nightCancel()}
                  title="Gece işaretlerini kaldırır; bilgisayar kapanmaz, bekleyen kapanma durur"
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-kontrol border border-kenar px-2 py-1 text-xs text-metin-ikincil transition-colors duration-[180ms] hover:border-kenar-guclu hover:text-metin"
                >
                  <Moon className="size-3.5" aria-hidden="true" />
                  Gece modunu iptal et
                </button>
              )}
              {aktifGrupId && !dar && (
                <ProjeSecici
                  projeler={siraliProjeler}
                  ikon={SplitSquareHorizontal}
                  baslik="Yana böl"
                  onSec={bolmeAc}
                />
              )}
              <ProjeSecici
                projeler={siraliProjeler}
                ikon={Plus}
                baslik="Yeni sekme"
                onSec={sekmeAc}
              />
            </div>
          </div>

          {gruplar.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
              {oncekiler.length > 0 && (
                <div className="mb-3 w-full max-w-xl text-left">
                  <GeriYuklemeSeridi
                    oncekiler={oncekiler}
                    onYukle={geriYukle}
                    onYoksay={() => setOncekiler([])}
                  />
                </div>
              )}
              <TerminalSquare className="size-8 text-metin-soluk" aria-hidden="true" />
              <p className="text-sm text-metin-ikincil">Açık oturum yok.</p>
              <p className="max-w-[46ch] text-xs text-metin-soluk">
                Soldaki listeden bir proje seç; o klasörde bir claude oturumu açılır. Aynı sekmede
                yan yana ikinci bir terminal için sağ üstteki böl düğmesini kullan.
              </p>
            </div>
          ) : (
            <div className="relative min-h-0 flex-1">
              {gruplar.map((g) => (
                <div
                  key={g.id}
                  role="tabpanel"
                  id={'panel-' + g.id}
                  aria-labelledby={'sekme-' + g.id}
                  className={(g.id === aktifGrupId ? 'flex' : 'hidden') + ' absolute inset-0 m-2'}
                >
                  {g.uyeler.map((o, i) => (
                    <Fragment key={o.id}>
                      {i > 0 && !dar && (
                        <div
                          role="separator"
                          aria-orientation="vertical"
                          aria-label={g.uyeler[i - 1].ad + ' / ' + o.ad + ' bölme genişliği'}
                          aria-valuenow={Math.round(g.uyeler[i - 1].oran * 100)}
                          aria-valuemin={Math.round(ASGARI_ORAN * 100)}
                          aria-valuemax={100 - Math.round(ASGARI_ORAN * 100)}
                          tabIndex={0}
                          onMouseDown={(e) => surukleBasla(e, g.uyeler[i - 1].id, o.id)}
                          onKeyDown={(e) => {
                            // Fareyle surukleme klavyede ok tuslariyla: her basim %5.
                            const solId = g.uyeler[i - 1].id;
                            if (e.key === 'ArrowLeft') oranKaydir(solId, o.id, -0.05);
                            else if (e.key === 'ArrowRight') oranKaydir(solId, o.id, 0.05);
                            else return;
                            e.preventDefault();
                          }}
                          className="group w-2 shrink-0 cursor-col-resize rounded-sm focus-visible:outline-offset-0"
                        >
                          <div className="mx-auto h-full w-px bg-kenar transition-colors duration-[180ms] group-hover:bg-aksan group-focus-visible:bg-aksan" />
                        </div>
                      )}
                      <div
                        className={
                          'flex min-w-0 flex-col' +
                          (dar ? (o.id === gorunenUye(g.uyeler) ? ' flex-1' : ' hidden') : '')
                        }
                        style={dar ? undefined : { flexBasis: o.oran * 100 + '%' }}
                      >
                        {o.servis ? (
                          // Servis basligi tek bolmede de gorunur: ne calisiyor, adresi nerede,
                          // yeniden baslat. Adres mono (olculmus deger), tiklayinca tarayicida.
                          <div
                            className={
                              'flex shrink-0 items-center gap-2 rounded-t-kontrol border-b px-2 py-1 text-xs ' +
                              (o.id === aktifOturumId ? 'border-kenar-guclu bg-yuzey-guclu' : 'border-kenar bg-yuzey')
                            }
                          >
                            <button
                              type="button"
                              onClick={() => setAktifOturumId(o.id)}
                              title={o.servis.komut}
                              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                            >
                              <Play className="size-3.5 shrink-0 text-metin-ikincil" aria-hidden="true" />
                              <span className="enstruman shrink-0 text-metin-ikincil">{o.ad}</span>
                              <span className="enstruman min-w-0 truncate text-metin-soluk">{o.servis.komut}</span>
                            </button>
                            {o.servis.adres ? (
                              <button
                                type="button"
                                onClick={() => void window.kokpit.linkAc(o.servis!.adres!)}
                                title={o.servis.adres + ' tarayıcıda aç'}
                                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-kontrol border border-kenar px-2 py-0.5 text-metin transition-colors duration-[180ms] hover:border-kenar-guclu hover:bg-yuzey-guclu"
                              >
                                <span className="enstruman">{o.servis.adres.replace(/^https?:\/\//, '').replace(/\/$/, '')}</span>
                                <ExternalLink className="size-3 text-metin-soluk" aria-hidden="true" />
                              </button>
                            ) : (
                              o.durumu === 'acik' && <span className="shrink-0 text-metin-soluk">adres bekleniyor</span>
                            )}
                            <button
                              type="button"
                              onClick={() => servisYenidenBaslat(o.id)}
                              aria-label={o.ad + ' uygulamasını yeniden başlat'}
                              title="Yeniden başlat"
                              className="shrink-0 cursor-pointer rounded p-0.5 text-metin-soluk transition-colors duration-[180ms] hover:text-metin"
                            >
                              <RotateCcw className="size-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              onClick={() => oturumKapat(o.id)}
                              aria-label={o.ad + ' uygulamasını durdur'}
                              title="Durdur (süreç ağacı kapatılır)"
                              className="shrink-0 cursor-pointer rounded p-0.5 text-metin-soluk transition-colors duration-[180ms] hover:text-metin"
                            >
                              <X className="size-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        ) : g.uyeler.length > 1 && !dar && (
                          <div
                            className={
                              'flex shrink-0 items-center justify-between gap-2 rounded-t-kontrol border-b px-2 py-1 ' +
                              (o.id === aktifOturumId
                                ? 'border-kenar-guclu bg-yuzey-guclu'
                                : 'border-kenar bg-yuzey')
                            }
                          >
                            <button
                              type="button"
                              onClick={() => setAktifOturumId(o.id)}
                              className="flex min-w-0 cursor-pointer items-center gap-2"
                            >
                              <span
                                className={'size-1.5 shrink-0 rounded-full ' + noktaSinifi(o)}
                                aria-hidden="true"
                              />
                              {o.dikkat && <span className="sr-only">dikkat bekliyor</span>}
                              <span className="enstruman truncate text-xs text-metin-ikincil">
                                {o.ad}
                              </span>
                              {o.durumu === 'acik' && (
                                <span className="enstruman text-xs text-metin-soluk">
                                  <Sure baslangic={o.baslangic} />
                                  {baglamOku(o.id) && ' · ' + tokenMetni(baglamOku(o.id)!.token)}
                                </span>
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => oturumKapat(o.id)}
                              aria-label={o.ad + ' bölmesini kapat'}
                              className="cursor-pointer rounded text-metin-soluk transition-colors duration-[180ms] hover:text-metin"
                            >
                              <X className="size-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        )}
                        {o.kapaniyor && (
                          <p
                            role="status"
                            className="flex shrink-0 items-center gap-2 border-b border-kenar bg-yuzey px-2 py-1 text-xs text-metin-ikincil"
                          >
                            <span
                              className="size-1.5 shrink-0 animate-pulse rounded-full bg-dikkat"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 flex-1 truncate">
                              Güvenli kapatılıyor: SessionEnd hook'u bekleniyor, bir dakikaya
                              kadar sürebilir.
                            </span>
                            <button
                              type="button"
                              onClick={() => oturumKapat(o.id)}
                              className="shrink-0 cursor-pointer rounded-kontrol border border-kenar px-2 py-0.5 text-metin-soluk transition-colors duration-[180ms] hover:border-kenar-guclu hover:text-metin"
                            >
                              Zorla kapat
                            </button>
                          </p>
                        )}
                        {o.mesaj && (
                          <p
                            role="status"
                            className={
                              'shrink-0 border-b px-2 py-1 text-xs ' +
                              (o.durumu === 'hata'
                                ? 'border-hata/40 bg-hata/10 text-hata-metin'
                                : 'border-kenar bg-yuzey text-metin-ikincil')
                            }
                          >
                            {o.mesaj}
                            {o.durumu === 'bitti' && sonOturumlar[o.yol] && (
                              <>
                                {' · '}
                                <BeyinKaydiRozeti kaydi={sonOturumlar[o.yol].beyin} />
                              </>
                            )}
                          </p>
                        )}
                        {o.durumu === 'acik' && etkinlik.oturumlar[o.id] && (
                          <EtkinlikSeridi
                            e={etkinlik.oturumlar[o.id]}
                            sag={
                              <>
                                {!sunucuModu && (
                                <button
                                  type="button"
                                  aria-pressed={!!gece.tabs[o.id] && gece.tabs[o.id] !== 'closed'}
                                  aria-label={o.ad + ': gece görevi'}
                                  title="Gece görevi: tur bitince Kokpit bitti mi diye sorar, onaydan sonra güvenli kapatır; hepsi kapanınca bilgisayar kapanır"
                                  onClick={() => geceDegistir(o.id)}
                                  className="flex h-full cursor-pointer items-center gap-1 border-b border-l border-kenar bg-yuzey px-2 text-xs text-metin-soluk transition-colors duration-[120ms] hover:bg-yuzey-guclu hover:text-metin aria-pressed:bg-yuzey-guclu aria-pressed:text-aksan-metin"
                                >
                                  <Moon className="size-3.5" aria-hidden="true" />
                                  Gece görevi
                                </button>
                                )}
                                {hizliKomutlar.length > 0 && (
                                  <HizliKomutMenusu
                                    komutlar={hizliKomutlar}
                                    oturumAdi={o.ad}
                                    onSec={(hk) => void oturumaGonder({ id: o.id, tur: 'metin', metin: hk.metin })}
                                  />
                                )}
                              </>
                            }
                          />
                        )}
                        <div
                          onMouseDown={() => setAktifOturumId(o.id)}
                          onFocus={() => setAktifOturumId(o.id)}
                          className="min-h-0 flex-1 overflow-hidden rounded-kontrol bg-terminal p-2"
                        >
                          <TerminalOturumu
                            key={o.id}
                            id={o.id}
                            yol={o.yol}
                            gorunur={g.id === aktifGrupId && (!dar || o.id === gorunenUye(g.uyeler))}
                            devam={o.devam}
                            claudeId={o.claude}
                            servis={o.servis?.komut}
                            baglan={o.baglan}
                            onAdres={onAdres}
                            yaziBoyutu={yaziBoyutu}
                            onDurum={oturumDurumu}
                            onZil={onZilXterm}
                            onKayit={onKayit}
                          />
                        </div>
                      </div>
                    </Fragment>
                  ))}
                </div>
              ))}
            </div>
          )}
          {dar && aktifOturum && (
            <TusSeridi
              onTus={tusGonder}
              onGonder={(m) => void metinGonder(m)}
              onKlavye={klavyeAc}
              devre={aktifOturum.durumu !== 'acik'}
            />
          )}
        </section>
      </div>
    </div>
  );
}
