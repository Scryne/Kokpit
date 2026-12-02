import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CornerDownLeft, Keyboard } from 'lucide-react';

interface Props {
  /** Tus dizisi dogrudan PTY'ye gider (yazma kutusuna dokunmaz). */
  onTus: (d: string) => void;
  /** Metni terminale yazar ve Enter yollar. */
  onGonder: (metin: string) => void;
  /** Terminale odak verir ve sistem klavyesini dogrudan ona acar. */
  onKlavye: () => void;
  /** Oturum acik degil: yazma ve tuslar kapali. */
  devre: boolean;
}

// Kutu 1 satirdan 5 satira buyur (text-base: 1.5rem satir yuksekligi).
const EN_COK_SATIR = 5;

const TUSLAR: { ad: string; etiket: React.ReactNode; d: string }[] = [
  { ad: 'Escape', etiket: 'Esc', d: '\x1b' },
  { ad: 'Tab', etiket: 'Tab', d: '\t' },
  { ad: 'Shift+Tab', etiket: '⇧Tab', d: '\x1b[Z' },
  { ad: 'Ctrl+C', etiket: 'Ctrl+C', d: '\x03' },
  { ad: 'Yukarı', etiket: <ArrowUp className="size-4" aria-hidden="true" />, d: '\x1b[A' },
  { ad: 'Aşağı', etiket: <ArrowDown className="size-4" aria-hidden="true" />, d: '\x1b[B' },
  { ad: 'Sol', etiket: <ArrowLeft className="size-4" aria-hidden="true" />, d: '\x1b[D' },
  { ad: 'Sağ', etiket: <ArrowRight className="size-4" aria-hidden="true" />, d: '\x1b[C' },
  { ad: 'Enter', etiket: <CornerDownLeft className="size-4" aria-hidden="true" />, d: '\r' },
];

const TUS_SINIFI =
  'enstruman flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-kontrol border border-kenar px-3 text-xs text-metin-ikincil transition-colors duration-[180ms] hover:border-kenar-guclu hover:text-metin active:bg-yuzey-guclu disabled:cursor-not-allowed disabled:opacity-50';

/**
 * Telefon icin yazma cubugu + tus seridi (yalniz dar ekranda, etkin terminalin altinda).
 * Soft klavye xterm'in gizli textarea'siyla ugrasmak yerine bu kutuya yazilir; Enter yeni satir
 * ekler, "Gonder" gonderir. Tuslar kutudan odagi almaz (mousedown iptal): klavye acik kalir.
 */
export default function TusSeridi({ onTus, onGonder, onKlavye, devre }: Props) {
  const [metin, setMetin] = useState('');
  const alanRef = useRef<HTMLTextAreaElement>(null);

  // Metne gore yukseklik: once sifirla, sonra icerik kadar (en fazla 5 satir). Seridin bulundugu
  // bolum gizliyken (Pano gorunumu) olcu 0 cikar; gorunur olunca genislik degisir, yeniden olc.
  const boyla = useCallback(() => {
    const a = alanRef.current;
    if (!a || a.offsetParent === null) return;
    a.style.height = 'auto';
    const satir = parseFloat(getComputedStyle(a).lineHeight) || 24;
    const dikey = a.offsetHeight - a.clientHeight;
    a.style.height = Math.min(a.scrollHeight + dikey, satir * EN_COK_SATIR + dikey + 16) + 'px';
  }, []);
  useLayoutEffect(boyla, [metin, boyla]);
  useEffect(() => {
    const a = alanRef.current;
    if (!a) return;
    const ro = new ResizeObserver(boyla);
    ro.observe(a);
    return () => ro.disconnect();
  }, [boyla]);

  const gonder = () => {
    if (devre || !metin.trim()) return;
    onGonder(metin);
    setMetin('');
  };

  // Odak kutuda kalsin: dokunma onceki odagi (klavyeyi) bozmasin.
  const odakiKoru = (e: React.MouseEvent) => e.preventDefault();

  return (
    <div className="shrink-0 border-t border-kenar bg-yuzey-guclu p-2">
      <div className="flex items-end gap-2">
        <textarea
          ref={alanRef}
          value={metin}
          onChange={(e) => setMetin(e.target.value)}
          rows={1}
          disabled={devre}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="enter"
          aria-label="Terminale mesaj"
          placeholder="Mesaj yaz"
          className="min-h-11 min-w-0 flex-1 resize-none rounded-kontrol border border-kenar bg-terminal px-3 py-2 text-base text-metin outline-none placeholder:text-metin-soluk focus-visible:border-aksan disabled:opacity-50"
        />
        <button
          type="button"
          onMouseDown={odakiKoru}
          onClick={gonder}
          disabled={devre || !metin.trim()}
          className="min-h-11 shrink-0 cursor-pointer rounded-kontrol bg-birincil px-4 text-xs font-medium text-birincil-uzeri transition-colors duration-[180ms] hover:bg-metin-ikincil disabled:cursor-not-allowed disabled:opacity-50"
        >
          Gönder
        </button>
      </div>
      <div role="toolbar" aria-label="Terminal tuşları" className="mt-2 flex gap-2 overflow-x-auto">
        {TUSLAR.map((t) => (
          <button
            key={t.ad}
            type="button"
            aria-label={t.ad}
            disabled={devre}
            onMouseDown={odakiKoru}
            onClick={() => onTus(t.d)}
            className={TUS_SINIFI}
          >
            {t.etiket}
          </button>
        ))}
        <button
          type="button"
          aria-label="Klavye"
          disabled={devre}
          onMouseDown={odakiKoru}
          onClick={onKlavye}
          className={TUS_SINIFI}
        >
          <Keyboard className="size-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
