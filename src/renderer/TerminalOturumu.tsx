import { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import '@xterm/xterm/css/xterm.css';
import type { OturumDurumu, PtyBilgi, PtyYolBilgi } from './types';
import { sunucuModu } from './kopru';
import { darEkranMi, useDarEkran } from './dar';

/** App'in bir oturuma dokunabildigi dar yuzey (kapatma onayi ve guvenli cikis). */
export interface OturumApi {
  /**
   * Kabugun altinda calisan sureclerin adlari (ornegin claude.exe). `null` = bilinmiyor
   * (sorgu basarisiz / zaman asimi); cagiran bunu "calisiyor olabilir" diye ele alir.
   */
  cocuklar: () => Promise<string[] | null>;
  /** claude'a cikis tuslarini gonderir, SessionEnd bitene kadar bekler. Temiz ciktiysa true. */
  guvenliCik: () => Promise<boolean>;
  /**
   * Kabuga ham girdi: klavyeden yazilmis gibi. Hizli komut bunu kullanir.
   * Baglanti yoksa false.
   */
  yaz: (d: string) => boolean;
  /** Metni yapistirir (bracketed paste, satir sonlari terminale uygun). Baglanti yoksa false. */
  yapistir: (metin: string) => boolean;
  /** Terminale odak verir ve (dar ekranda) sistem klavyesini ona acar. */
  klavyeAc: () => void;
}

// Sunucu tarafi 90 sn bekliyor; ustune ag/olcum payi.
const COCUK_ZAMAN_ASIMI_MS = 8000;
const CIKIS_ZAMAN_ASIMI_MS = 100_000;
// Sunucu modu: WS koptugunda artan beklemeyle yeniden baglanma.
const YENIDEN_ILK_MS = 1000;
const YENIDEN_TAVAN_MS = 15_000;
// Baska cihazin yeni actigi sekmede `baglan`, sunucuda surec olusmadan gelebilir: `yok` gelirse
// sunucuya sureci olusturmasi icin zaman taninir, sonra sekme surdurme yoluna gider.
const YOK_DENEME = 2;
const YOK_BEKLEME_MS = 1200;

interface Props {
  id: string;
  yol: string;
  gorunur: boolean;
  /** Geri yukleme: claude --continue. */
  devam?: boolean;
  /** claude oturum kimligi (uuid): yeni oturumda --session-id, devamda --resume. */
  claudeId?: string;
  /** Servis bolmesi: claude yerine bu komut (Calistir). */
  servis?: string;
  /**
   * Yalniz sunucu modu: sekme sicilden geldi, sunucudaki PTY yasiyor olabilir. Ilk baglantida
   * `ac` yerine `baglan` yollanir. Yeni acilan sekmede false.
   */
  baglan?: boolean;
  /** Servis ciktisinda yerel adres goruldu (pty-server bildirir). */
  onAdres?: (id: string, adres: string) => void;
  yaziBoyutu: number;
  onDurum: (id: string, durumu: OturumDurumu, mesaj?: string) => void;
  /** Terminal zili: claude bitti ya da soru soruyor. */
  onZil: (id: string) => void;
  onKayit: (id: string, api: OturumApi | null) => void;
}

/**
 * Uygulamanin kendi kisayollari xterm'e ULASMAZ; yoksa hem claude'a kontrol karakteri
 * gider hem uygulama tepki verir (xterm keydown'i stopPropagation yapmaz, olculdu).
 * Ctrl+B bilerek listede DEGIL: Claude Code onu kullaniyor, terminal odaktayken onun.
 * Ctrl+V ozel isleyicide: metni tarayicinin yapistirmasi getirir, panoda yalniz resim varsa
 * ^V gider (bkz. `yapistir`).
 */
function uygulamaninKisayolu(e: KeyboardEvent) {
  if (!e.ctrlKey || e.altKey) return false;
  if (e.key === 'Tab') return true;
  if (e.shiftKey) return ['W', 'w', 'N', 'n', 'P', 'p'].includes(e.key);
  return ['1', '2', '3', '4', '5', '6', '=', '+', '-', '0'].includes(e.key);
}

/** Bosluk/tirnak iceren yol kabuga tek arguman olarak gitsin (Windows Terminal de boyle yapar). */
function yolTirnakla(yol: string) {
  return /[\s"']/.test(yol) ? '"' + yol.replace(/"/g, '\\"') + '"' : yol;
}

const ARAMA_SUSLEME = {
  matchBackground: '#323a47',
  matchBorder: '#4a5566',
  matchOverviewRuler: '#c3cedb',
  activeMatchBackground: '#5d6b80',
  activeMatchBorder: '#c3cedb',
  activeMatchColorOverviewRuler: '#f3f5f8',
};

/**
 * Bir PTY oturumu. KRITIK: bu bilesen oturum kapatilana kadar UNMOUNT EDILMEZ.
 * Gorunmedigi zaman gizlenir, sokulmez — yoksa Pano'ya her bakista WS kapanir,
 * PTY olur ve calisan claude oturumu kaybolur. Oturum listesi App'te yasar.
 */
export default function TerminalOturumu({
  id,
  yol,
  gorunur,
  devam = false,
  claudeId,
  servis,
  baglan: baglanIlk = false,
  yaziBoyutu,
  onDurum,
  onZil,
  onKayit,
  onAdres,
}: Props) {
  const kutuRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const aramaRef = useRef<SearchAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const onDurumRef = useRef(onDurum);
  onDurumRef.current = onDurum;
  const onZilRef = useRef(onZil);
  onZilRef.current = onZil;
  const onKayitRef = useRef(onKayit);
  onKayitRef.current = onKayit;
  const onAdresRef = useRef(onAdres);
  onAdresRef.current = onAdres;
  const gorunurRef = useRef(gorunur);
  gorunurRef.current = gorunur;
  // Sunucuya sorulan sorularin bekleyen cevaplari, istek kimligine gore (cocuk, cik).
  // `kopuk`: baglanti koparsa cagrilir. Kopuk terminalde calisan surec kalmaz; cevap
  // beklemek yerine hemen "baglanti yok" sonucu verilir.
  const bekleyenRef = useRef(
    new Map<number, { cevap: (m: { adlar?: unknown; temiz?: unknown }) => void; kopuk: () => void }>()
  );
  const istekSira = useRef(0);

  const [birakiliyor, setBirakiliyor] = useState(false);
  const [aramaAcik, setAramaAcik] = useState(false);
  const [arama, setArama] = useState('');
  const aramaKutuRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const kutu = kutuRef.current;
    if (!kutu) return;
    let kapandi = false;

    const term = new XTerm({
      fontFamily: "'JetBrains Mono Variable', ui-monospace, Consolas, monospace",
      fontSize: yaziBoyutu,
      lineHeight: 1.2,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 5000,
      // Terminal BILEREK opak (DESIGN.md: "cam degil, delik").
      theme: {
        background: '#07080a',
        foreground: '#e9edf4',
        cursor: '#d3dbe5',
        cursorAccent: '#07080a',
        selectionBackground: 'rgba(195,206,219,0.24)',
      },
      // OSC 8 hiperlinkleri (claude bunlari basar) WebLinksAddon'a degil buraya duser.
      // Verilmezse xterm "could potentially be dangerous" onayi sorup window.open cagirir,
      // o da main'de engellenir: link hic acilmaz. Ayni kapidan (http(s) dogrulamasi) gecer.
      linkHandler: {
        activate: (_e, uri) => void window.kokpit.linkAc(uri),
        allowNonHttpProtocols: false,
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // Emoji ve kutu cizimi genislikleri: claude TUI'si ikisini de kullanir, Unicode 6
    // tablosuyla imlec kayiyordu.
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';
    const aramaEklentisi = new SearchAddon();
    term.loadAddon(aramaEklentisi);
    aramaRef.current = aramaEklentisi;
    // Link tiklamasi renderer'dan disari cikmaz; main http(s) dogrulayip tarayiciya verir.
    term.loadAddon(new WebLinksAddon((_e, uri) => void window.kokpit.linkAc(uri)));

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return !uygulamaninKisayolu(e);
      if (uygulamaninKisayolu(e)) return false;
      if (!e.ctrlKey || e.altKey) return true;
      // Ctrl+Shift+F: bu terminalde ara.
      if (e.shiftKey && (e.key === 'F' || e.key === 'f')) {
        e.preventDefault();
        setAramaAcik(true);
        setTimeout(() => aramaKutuRef.current?.select(), 0);
        return false;
      }
      // Ctrl+Shift+C kopyala; Ctrl+C secim VARKEN kopyalar (Windows Terminal davranisi),
      // secim yokken ^C olarak claude'a gider.
      if ((e.key === 'C' || e.key === 'c') && (e.shiftKey || term.hasSelection())) {
        if (term.hasSelection()) {
          void navigator.clipboard.writeText(term.getSelection());
          term.clearSelection();
        }
        e.preventDefault();
        return false;
      }
      // Ctrl+V: xterm bunu ^V'ye cevirip yapistirmayi iptal ediyordu; panodaki METIN hic
      // gelmiyordu (olculdu 2026-10-04: PTY'ye yalniz 0x16 gitti, claude metinle bir sey yapmadi).
      // false + preventDefault YOK: tarayici kendi yapistirmasini calistirir, paste olayi xterm'e
      // gider (bracketed paste). Panoda metin yoksa `yapistir` ^V'yi geri koyar.
      // Ctrl+Shift+V: tarayicinin paste olayi zaten xterm'e ulasiyor; dokunma.
      if (!e.shiftKey && (e.key === 'v' || e.key === 'V')) return false;
      return true;
    });

    term.open(kutu);
    termRef.current = term;
    fitRef.current = fit;

    // WebGL: claude TUI'si cok cizim yapar, DOM/canvas renderer'da kaydirma takiliyordu.
    // Baglam kaybinda eklenti kendini soker, xterm canvas'a geri duser.
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        console.warn('[terminal] webgl baglami kayboldu, canvas renderer');
        webgl.dispose();
      });
      term.loadAddon(webgl);
      console.info('[terminal] webgl renderer aktif');
    } catch (e) {
      console.warn('[terminal] webgl yuklenemedi, canvas renderer: ' + String(e));
    }

    // Sag tik: yapistir (Windows Terminal davranisi). Uygulama fareyi izliyorsa (claude izliyor:
    // ?1000/1002/1003/1006) xterm sag tiki ona fare olayi olarak zaten iletti ve claude panoyu
    // KENDISI yapistiriyor; Kokpit de yapistirinca metin iki kez dusuyordu (olculdu 2026-10-04:
    // tek sag tikta PTY'ye \e[<2;..M/m + metin). O zaman sag tik uygulamanindir. Shift'le xterm
    // fare olayi gondermez (secim zorlanir), yapistirma Kokpit'te kalir.
    const sagTik = (e: MouseEvent) => {
      e.preventDefault();
      if (term.modes.mouseTrackingMode !== 'none' && !e.shiftKey) return;
      void navigator.clipboard.readText().then((metin) => {
        if (metin) term.paste(metin);
      });
    };
    kutu.addEventListener('contextmenu', sagTik);

    // Yapistirma olayi xterm'in textarea dinleyicisinden ONCE (yakalama asamasi). Metin varsa
    // dokunulmaz, xterm yapistirir. Yoksa (panoda resim) xterm bos bir bracketed paste
    // gonderirdi; onun yerine ^V gider: Claude Code panodaki resmi onunla kendisi okur.
    const yapistir = (e: ClipboardEvent) => {
      if (!e.clipboardData || e.clipboardData.getData('text/plain')) return;
      e.preventDefault();
      e.stopPropagation();
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'veri', d: '\x16' }));
    };
    kutu.addEventListener('paste', yapistir, true);

    term.onBell(() => onZilRef.current(id));

    // PTY'ye boyut yalnizca DEGISINCE gider. Ayirici suruklenirken ResizeObserver her
    // mousemove'da tetikleniyor; sutun/satir sayisi ayniyken resize gondermek claude
    // TUI'sini bosuna yeniden cizdiriyordu.
    let sonCols = -1;
    let sonRows = -1;
    const boyutGonder = () => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (term.cols === sonCols && term.rows === sonRows) return;
      sonCols = term.cols;
      sonRows = term.rows;
      ws.send(JSON.stringify({ t: 'boyut', cols: term.cols, rows: term.rows }));
    };

    // Olcum kare basina en fazla bir kez: pes pese RO tetiklemeleri tek fit'e iner.
    let olcumKaresi = 0;
    const gozlemci = new ResizeObserver(() => {
      if (olcumKaresi) return;
      olcumKaresi = requestAnimationFrame(() => {
        olcumKaresi = 0;
        // Gizliyken olcum 0 doner ve satir sayisi bozulur.
        if (!kutu.offsetParent) return;
        try {
          fit.fit();
          boyutGonder();
        } catch {
          /* olcum sirasinda gizlenmis olabilir */
        }
      });
    });
    gozlemci.observe(kutu);

    // Sunucu modu: ayni PTY'ye baska cihaz da baglanabilir ve boyutu son yazan belirler. Baska
    // istemcinin boyutu bu terminale UYGULANMAZ; sekme yeniden gorunur ya da pencere odaklanir
    // odaklanmaz kendi olcusunu geri yollar.
    const boyutuTazele = () => {
      if (!kutu.offsetParent) return;
      try {
        fit.fit();
      } catch {
        /* olcum basarisiz, sonraki resize duzeltir */
      }
      sonCols = -1;
      sonRows = -1;
      boyutGonder();
    };
    const gorunurOlunca = () => {
      if (document.visibilityState === 'visible') boyutuTazele();
    };
    if (sunucuModu) {
      document.addEventListener('visibilitychange', gorunurOlunca);
      window.addEventListener('focus', boyutuTazele);
    }

    // Sunucu modunda baglanti koparsa yeniden baglanma zamanlayicisi ve "bitir" bayragi (temizlik okur).
    let yenidenZamani: ReturnType<typeof setTimeout> | undefined;
    let oturumSunucuda = false;

    /**
     * Sunucuya kimlikli bir soru sorar. Baglanti yoksa `bagliDegil`, zaman asiminda
     * `zamanAsimi` doner — ikisi ayri: baglantisiz terminalde calisan surec yoktur, zaman
     * asiminda ise bilinmez.
     */
    const sor = <T,>(
      t: 'cocuk' | 'cik',
      ms: number,
      coz: (m: { adlar?: unknown; temiz?: unknown }) => T,
      bagliDegil: T,
      zamanAsimi: T
    ) =>
      new Promise<T>((bitir) => {
        const ws = wsRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          bitir(bagliDegil);
          return;
        }
        const n = ++istekSira.current;
        const zaman = setTimeout(() => {
          if (bekleyenRef.current.delete(n)) bitir(zamanAsimi);
        }, ms);
        bekleyenRef.current.set(n, {
          cevap: (m) => {
            clearTimeout(zaman);
            bitir(coz(m));
          },
          kopuk: () => {
            clearTimeout(zaman);
            bitir(bagliDegil);
          },
        });
        ws.send(JSON.stringify({ t, n }));
      });

    onKayitRef.current(id, {
      cocuklar: () =>
        sor<string[] | null>(
          'cocuk',
          COCUK_ZAMAN_ASIMI_MS,
          (m) => (Array.isArray(m.adlar) ? (m.adlar as string[]) : null),
          [],
          null
        ),
      // Baglanti yoksa kabuk da yok: cikacak bir sey kalmamis, temiz sayilir.
      guvenliCik: () =>
        sor<boolean>('cik', CIKIS_ZAMAN_ASIMI_MS, (m) => m.temiz === true, true, false),
      yaz: (d) => {
        const ws = wsRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) return false;
        ws.send(JSON.stringify({ t: 'veri', d }));
        return true;
      },
      yapistir: (metin) => {
        const ws = wsRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) return false;
        // term.paste: uygulama bracketed paste istiyorsa sarar, satir sonlarini terminale uydurur;
        // veriyi onData uzerinden ayni WebSocket'e yollar.
        term.paste(metin);
        return true;
      },
      klavyeAc: () => {
        const t = term.textarea;
        if (!t) return;
        // Dar ekranda textarea inputmode=none (dokununca klavye acilmasin); burada bilincli acilir
        // ve odak kaybedince yine kapanir.
        if (darEkranMi()) {
          t.blur();
          t.inputMode = 'text';
          t.addEventListener('blur', () => darEkranMi() && (t.inputMode = 'none'), { once: true });
        }
        term.focus();
      },
    });

    void (async () => {
      // Font yarisi: fit() yedek fontun hucre olculeriyle calisirsa satir sayisi yanlis
      // hesaplanir ve TUI kayar. Once fontu bekle, sonra olc.
      try {
        await document.fonts.load('13px "JetBrains Mono Variable"');
        await document.fonts.ready;
      } catch {
        /* font API yoksa yedek olculerle devam */
      }
      if (kapandi) return;
      try {
        fit.fit();
      } catch {
        /* gizliyse sonra olculecek */
      }

      // Son durum (bitti/hata) bir kez bildirilir. `bitti` mesajindan hemen sonra sunucu
      // soketi kapatiyor; onclose ikinci kez 'bitti' bildirince mesaj satiri ("Oturum
      // kapandi · beyne dustu") siliniyordu. onerror'dan sonraki onclose da hatayi eziyordu.
      let sonBildirildi = false;
      const sonDurum = (durumu: 'bitti' | 'hata', mesaj?: string) => {
        if (sonBildirildi || kapandi) return;
        sonBildirildi = true;
        onDurumRef.current(id, durumu, mesaj);
      };
      const bekleyenleriKopar = () => {
        for (const b of bekleyenRef.current.values()) b.kopuk();
        bekleyenRef.current.clear();
      };

      // Sunucu modu: yeniden baglanma dongusunun durumu.
      let bekleme = YENIDEN_ILK_MS;
      let yokDeneme = 0;
      // Bu sekmenin oturumu sunucuda en az bir kez `hazir` dedi: sonraki baglantilar `baglan`dir.
      let baglandiBir = false;

      const adresKur = (bilgi: PtyBilgi | PtyYolBilgi) =>
        'yol' in bilgi
          ? // Tarayici: sayfayla ayni kok, token yok (vekil kimligi kendi denetler).
            (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + bilgi.yol
          : 'ws://127.0.0.1:' + bilgi.port + '/?token=' + bilgi.token;

      /** `ac` mesaji. `surdur`: sunucuda oturum yok, claude konusmasi `--resume` ile acilir. */
      const acMesaji = (surdur: boolean) =>
        servis
          ? // Servis: claude yok, kanca kimligi yok (hook'u olmayan duz kabuk).
            {
              t: 'ac',
              cwd: yol,
              komut: 'servis',
              calistir: servis,
              // Sunucu modunda servis de kimlik tasir: yoksa sunucu rastgele kimlik verir ve
              // sayfa yenilenince `baglan` o oturumu bulamaz.
              ...(sunucuModu ? { oturum: id } : {}),
              cols: term.cols,
              rows: term.rows,
            }
          : {
              t: 'ac',
              cwd: yol,
              komut: devam || surdur ? 'claude-devam' : 'claude',
              claude: claudeId,
              // Kanca koprusu bu kimlikle olaylari sekmeye baglar (KOKPIT_OTURUM).
              oturum: id,
              cols: term.cols,
              rows: term.rows,
            };

      const yenidenPlanla = () => {
        if (kapandi || sonBildirildi || yenidenZamani !== undefined) return;
        onDurumRef.current(id, 'baglaniyor', 'Yeniden bağlanıyor…');
        yenidenZamani = setTimeout(() => {
          yenidenZamani = undefined;
          void baglan();
        }, bekleme);
        bekleme = Math.min(bekleme * 2, YENIDEN_TAVAN_MS);
      };

      const baglan = async () => {
        const sonuc = await window.kokpit.ptyBilgi();
        if (kapandi) return;
        if (!sonuc.bilgi) {
          // Sunucu modu: sunucuya o an ulasilamiyor olabilir, yeniden dene. Electron: bugunku hata.
          if (sunucuModu) {
            yenidenPlanla();
            return;
          }
          onDurumRef.current(id, 'hata', sonuc.hata ?? 'PTY sunucusu başlatılamadı');
          return;
        }

        const ws = new WebSocket(adresKur(sonuc.bilgi));
        // Sunucu vekili PTY mesajlarini ikili cerceveyle iletebilir (ws v8 Buffer'i oldugu gibi
        // yollar); tarayici bunu Blob verir ve JSON.parse edemez. ArrayBuffer isteyip metne ceviriyoruz.
        if (sunucuModu) ws.binaryType = 'arraybuffer';
        wsRef.current = ws;

        let acildi = false;
        ws.onopen = () => {
          acildi = true;
          // Sunucu modunda sicilden gelen sekme (ya da kopup donen baglanti) var olan oturuma
          // baglanir; sicilde olmayan yeni sekme bugunku gibi `ac` ile baslar.
          if (sunucuModu && (baglandiBir || baglanIlk)) {
            ws.send(JSON.stringify({ t: 'baglan', oturum: id, cols: term.cols, rows: term.rows }));
          } else {
            ws.send(JSON.stringify(acMesaji(false)));
          }
        };
        ws.onmessage = (ev) => {
          let m;
          try {
            m = JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
          } catch {
            return;
          }
          if (m.t === 'hazir') {
            if (sunucuModu) {
              baglandiBir = true;
              oturumSunucuda = true;
              yokDeneme = 0;
              bekleme = YENIDEN_ILK_MS;
            }
            onDurumRef.current(id, 'acik');
            if (gorunurRef.current) term.focus();
          } else if (m.t === 'veri') {
            // Sunucunun geri verdigi gecmis: yazilmadan once terminal temizlenir, yoksa yeniden
            // baglanista ayni cikti iki kez gorunur.
            if (sunucuModu && m.tekrar === true) term.reset();
            term.write(m.d);
          } else if (m.t === 'bitti') sonDurum('bitti', 'Oturum kapandı (çıkış kodu ' + m.kod + ')');
          else if (m.t === 'hata') sonDurum('hata', m.mesaj);
          else if (m.t === 'adres' && typeof m.adres === 'string') onAdresRef.current?.(id, m.adres);
          else if (m.t === 'yok' && sunucuModu) {
            // Sunucuda bu oturum yok: sunucu yeniden basladi ya da baska cihazin `ac`'i henuz gelmedi.
            if (yokDeneme < YOK_DENEME) {
              yokDeneme++;
              setTimeout(() => {
                if (!kapandi && wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ t: 'baglan', oturum: id, cols: term.cols, rows: term.rows }));
                }
              }, YOK_BEKLEME_MS);
            } else if (!servis && claudeId && ws.readyState === WebSocket.OPEN) {
              // claude konusmasi diskte duruyor: ayni kimlikle surdur.
              ws.send(JSON.stringify(acMesaji(true)));
            } else {
              sonDurum('bitti', 'Oturum sunucuda bulunamadı');
            }
          }
          // `boyut` (baska istemci boyut degistirdi) bilerek yok sayilir: terminal yalniz kendi
          // fit sonucunu yollar, son yazan kazanir.
          else if (m.t === 'cocuklar' || m.t === 'cikis') {
            const b = bekleyenRef.current.get(m.n);
            bekleyenRef.current.delete(m.n);
            b?.cevap(m);
          }
        };
        if (sunucuModu) {
          // Hata olayindan sonra close da gelir. `bitti` gelmediyse sekme bitmis sayilmaz.
          ws.onerror = () => {};
          ws.onclose = () => {
            bekleyenleriKopar();
            if (wsRef.current !== ws) return;
            yenidenPlanla();
          };
        } else {
          ws.onerror = () =>
            sonDurum(
              'hata',
              ws.readyState === WebSocket.CONNECTING || !acildi
                ? 'Terminal sunucusuna bağlanılamadı'
                : 'Terminal sunucusuyla bağlantı koptu'
            );
          ws.onclose = () => {
            bekleyenleriKopar();
            sonDurum('bitti', 'Terminal bağlantısı kapandı');
          };
        }
      };

      // Yazma her seferinde guncel soketi kullanir (sunucu modunda soket degisebilir).
      term.onData((d) => {
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'veri', d }));
      });
      await baglan();
    })();

    return () => {
      kapandi = true;
      onKayitRef.current(id, null);
      // Bekleyen sorular askida kalmasin: bilesen gidince baglanti da gider.
      for (const b of bekleyenRef.current.values()) b.kopuk();
      bekleyenRef.current.clear();
      gozlemci.disconnect();
      if (olcumKaresi) cancelAnimationFrame(olcumKaresi);
      kutu.removeEventListener('contextmenu', sagTik);
      kutu.removeEventListener('paste', yapistir, true);
      if (sunucuModu) {
        document.removeEventListener('visibilitychange', gorunurOlunca);
        window.removeEventListener('focus', boyutuTazele);
        if (yenidenZamani !== undefined) clearTimeout(yenidenZamani);
        // Sekme kapatildi: sunucu modunda bu "oturumu bitir" demek. Sayfayi kapatmak ya da
        // yenilemek bu temizligi calistirmaz, oturumlar sunucuda yasar.
        const ws = wsRef.current;
        if (oturumSunucuda && ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ t: 'bitir' }));
          } catch {
            /* kapaniyor */
          }
        }
      }
      try {
        wsRef.current?.close();
      } catch {
        /* zaten kapali */
      }
      term.dispose();
      termRef.current = null;
      aramaRef.current = null;
    };
    // id/yol degismez; oturum bir kez kurulur ve kapatilana kadar yasar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Dar ekran: terminale dokununca sistem klavyesi acilmasin (yazma cubugu var, cift giris olmasin).
  // Klavye yalniz tus seridindeki "Klavye" tusuyla (klavyeAc) acilir.
  const dar = useDarEkran();
  useEffect(() => {
    const t = termRef.current?.textarea;
    if (!t) return;
    if (dar) t.inputMode = 'none';
    else t.removeAttribute('inputmode');
  }, [dar]);

  // Dar ekran: dikey parmak surukleme = tekerlek. xterm dokunmatik kaydirmayi kendisi yapmaz; tekerlek
  // olayini ise hem normal ekranda (gecmis) hem fare raporlama aciksa (alternatif ekran, uygulamaya
  // tekerlek dizisi) kendisi isler. Yatay surukleme ve dokunup birakma (tap) degismez.
  useEffect(() => {
    const kutu = kutuRef.current;
    if (!dar || !kutu) return;
    let y0 = 0;
    let x0 = 0;
    let son = 0;
    let yon: 'dikey' | 'yatay' | null = null;
    // Dinleyici belgede (yakalama): xterm kendi alt agacinda olayi yutabilir; hedef bu terminalin
    // kutusunda degilse (baska bolme, serit, vb.) dokunulmaz.
    const bas = (e: TouchEvent) => {
      if (e.touches.length !== 1 || !kutu.contains(e.target as Node)) {
        yon = 'yatay';
        return;
      }
      x0 = e.touches[0].clientX;
      y0 = son = e.touches[0].clientY;
      yon = null;
    };
    const kay = (e: TouchEvent) => {
      if (e.touches.length !== 1 || !kutu.contains(e.target as Node)) return;
      const t = e.touches[0];
      if (!yon) {
        const dx = Math.abs(t.clientX - x0);
        const dy = Math.abs(t.clientY - y0);
        if (dx < 6 && dy < 6) return;
        yon = dy >= dx ? 'dikey' : 'yatay';
      }
      if (yon !== 'dikey') return;
      e.preventDefault();
      const fark = son - t.clientY; // parmak yukari = icerik yukari = tekerlek asagi (+)
      son = t.clientY;
      const hedef = termRef.current?.element?.querySelector('.xterm-screen') ?? termRef.current?.element;
      if (!hedef || fark === 0) return;
      const olay = new WheelEvent('wheel', {
        deltaY: fark,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        clientX: t.clientX,
        clientY: t.clientY,
        bubbles: true,
        cancelable: true,
      });
      // xterm normal ekran gecmisini eski `wheelDeltaY` ile okur (isaret: yukari +). Yapici ile uretilen
      // olayda Chromium bunu deltaY ile AYNI isaretle koyar (gercek tekerlekte ters), gecmis ters
      // kayar. Gercek tekerlek gibi acikca yazilir (Chromium'da gozlendi: 2026-12-03).
      for (const ad of ['wheelDeltaY', 'wheelDelta']) Object.defineProperty(olay, ad, { value: -fark });
      hedef.dispatchEvent(olay);
    };
    document.addEventListener('touchstart', bas, { passive: true, capture: true });
    document.addEventListener('touchmove', kay, { passive: false, capture: true });
    return () => {
      document.removeEventListener('touchstart', bas, true);
      document.removeEventListener('touchmove', kay, true);
    };
  }, [dar]);

  // Yazi boyutu tum terminallerde ortak; degisince yeniden olc.
  useEffect(() => {
    const term = termRef.current;
    if (!term || term.options.fontSize === yaziBoyutu) return;
    term.options.fontSize = yaziBoyutu;
    if (kutuRef.current?.offsetParent) {
      try {
        fitRef.current?.fit();
      } catch {
        /* sonraki resize duzeltir */
      }
    }
  }, [yaziBoyutu]);

  // Gizliden gorunure gecerken yeniden olc: display:none iken xterm olcemez.
  useEffect(() => {
    if (!gorunur) return;
    const zaman = setTimeout(() => {
      try {
        fitRef.current?.fit();
        const ws = wsRef.current;
        const term = termRef.current;
        if (ws && term && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ t: 'boyut', cols: term.cols, rows: term.rows }));
        }
        if (!aramaAcik) term?.focus();
      } catch {
        /* olcum basarisiz, sonraki resize duzeltir */
      }
    }, 0);
    return () => clearTimeout(zaman);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gorunur]);

  // Arama metni degisince artimli ara; kapaninca susleme temizlenir, odak terminale doner.
  useEffect(() => {
    const a = aramaRef.current;
    if (!a) return;
    if (!aramaAcik) {
      a.clearDecorations();
      return;
    }
    if (arama) a.findNext(arama, { incremental: true, decorations: ARAMA_SUSLEME });
    else a.clearDecorations();
  }, [arama, aramaAcik]);

  const aramaKapat = () => {
    setAramaAcik(false);
    termRef.current?.focus();
  };
  const sonraki = () => aramaRef.current?.findNext(arama, { decorations: ARAMA_SUSLEME });
  const onceki = () => aramaRef.current?.findPrevious(arama, { decorations: ARAMA_SUSLEME });

  /**
   * Dosya birakma: yol(lar) terminale yazilir, tipki Windows Terminal'e surukler gibi.
   * Claude Code yapistirilan resim yolunu kendisi taniyor; burada yalnizca yol gider.
   * `File.path` yok (Electron 32+); yol preload'daki webUtils'ten geliyor. Tarayicida dosya
   * sunucuya yuklenir ve yol eszamansiz gelir; Electron'da yol eszamanli kalir.
   */
  const birak = async (e: React.DragEvent) => {
    e.preventDefault();
    setBirakiliyor(false);
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    // Dosya listesi olay bitince bosalir: yollar (ya da yukleme sozleri) burada, esitzamanli alinir.
    const ham = [...e.dataTransfer.files].map((d) => window.kokpit.dosyaYolu(d));
    const cozulmus = ham.some((y) => typeof y !== 'string') ? await Promise.all(ham) : (ham as string[]);
    const yollar = cozulmus.filter((y) => y.length > 0).map(yolTirnakla);
    if (yollar.length === 0) return;
    const guncel = wsRef.current;
    if (!guncel || guncel.readyState !== WebSocket.OPEN) return;
    guncel.send(JSON.stringify({ t: 'veri', d: yollar.join(' ') + ' ' }));
    termRef.current?.focus();
  };

  return (
    <div
      onDragOver={(e) => {
        if (![...e.dataTransfer.types].includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (!birakiliyor) setBirakiliyor(true);
      }}
      onDragLeave={(e) => {
        // Cocuk elemanlar arasinda gecis de dragleave uretir; yalnizca kutudan cikinca kapat.
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setBirakiliyor(false);
      }}
      onDrop={birak}
      className={
        (gorunur ? 'block' : 'hidden') +
        ' relative h-full w-full rounded-kontrol ' +
        (birakiliyor ? 'outline-2 outline-dashed outline-aksan/70 -outline-offset-2' : '')
      }
    >
      {aramaAcik && (
        <div
          role="search"
          className="halka absolute top-1 right-3 z-10 flex items-center gap-1 rounded-kontrol bg-yuzey-guclu px-1.5 py-1 shadow-lg shadow-black/40"
        >
          <input
            ref={aramaKutuRef}
            type="text"
            value={arama}
            onChange={(e) => setArama(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (e.shiftKey) onceki();
                else sonraki();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                aramaKapat();
              }
            }}
            placeholder="Terminalde ara"
            aria-label="Terminalde ara"
            spellCheck={false}
            className="enstruman w-48 bg-transparent px-1.5 text-xs text-metin outline-none placeholder:text-metin-soluk"
          />
          <button
            type="button"
            onClick={onceki}
            aria-label="Önceki eşleşme (Shift+Enter)"
            title="Önceki (Shift+Enter)"
            className="cursor-pointer rounded p-0.5 text-metin-soluk hover:text-metin"
          >
            <ChevronUp className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={sonraki}
            aria-label="Sonraki eşleşme (Enter)"
            title="Sonraki (Enter)"
            className="cursor-pointer rounded p-0.5 text-metin-soluk hover:text-metin"
          >
            <ChevronDown className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={aramaKapat}
            aria-label="Aramayı kapat (Escape)"
            title="Kapat (Escape)"
            className="cursor-pointer rounded p-0.5 text-metin-soluk hover:text-metin"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}
      <div ref={kutuRef} className="h-full w-full overflow-hidden" />
    </div>
  );
}
