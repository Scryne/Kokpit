import { useEffect, useRef, useSyncExternalStore } from 'react';
import { siradakiSoru, soruDinle, soruyuYanitla } from './kopru';

/**
 * Tarayicida Electron'un sistem diyalogu yok: sunucu `kabuk:sor` ile onay/secim sorusunu
 * yollar, bu bilesen gosterir ve yaniti `kabuk:yanit` ile geri verir (bkz. kopru.ts).
 * Yerel <dialog>: odak tuzagi ve Escape tarayicidan gelir (not kutusuyla ayni desen).
 * Dugmeler ve varsayilanlar Electron diyaloguyla ayni (electron/main.cjs):
 *  - onay: [secenek.onayla ya da "Devam", "Vazgeç"], varsayilan "Vazgeç", Esc = Vazgeç
 *  - secim: sunucunun dugmeleri, varsayilan ilk dugme, Esc = son dugme (iptal)
 */
export default function SunucuDiyalogu() {
  const soru = useSyncExternalStore(soruDinle, siradakiSoru);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const varsayilanRef = useRef<HTMLButtonElement>(null);

  const dugmeler = !soru
    ? []
    : soru.tur === 'onay'
      ? [String(soru.secenek.onayla || 'Devam'), 'Vazgeç']
      : (soru.dugmeler ?? []).map(String);
  const varsayilan = soru?.tur === 'onay' ? 1 : 0;
  const iptal = soru?.tur === 'onay' ? 1 : dugmeler.length - 1;

  useEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (soru && !d.open) d.showModal();
    else if (!soru && d.open) d.close();
    if (soru) setTimeout(() => varsayilanRef.current?.focus(), 0);
  }, [soru]);

  const yanitla = (sira: number) => {
    if (!soru) return;
    soruyuYanitla(soru.n, soru.tur === 'onay' ? sira === 0 : sira);
  };

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="sunucu-diyalog-baslik"
      aria-describedby="sunucu-diyalog-mesaj"
      onCancel={(e) => {
        e.preventDefault();
        yanitla(iptal);
      }}
      className="halka m-auto w-[min(36rem,calc(100vw-2rem))] rounded-base bg-bg-base p-0 text-metin shadow-2xl shadow-black/60 backdrop:bg-black/50"
    >
      {soru && (
        <div key={soru.n} className="bg-yuzey-guclu p-5">
          <h2 id="sunucu-diyalog-baslik" className="text-sm font-medium">
            {String(soru.secenek.baslik || 'Kokpit')}
          </h2>
          <p id="sunucu-diyalog-mesaj" className="mt-3 text-sm text-metin-ikincil">
            {String(soru.secenek.mesaj || '')}
          </p>
          {soru.secenek.ayrinti && (
            <p className="mt-2 whitespace-pre-wrap text-xs text-metin-soluk">{String(soru.secenek.ayrinti)}</p>
          )}
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            {dugmeler.map((metin, i) => (
              <button
                key={i}
                ref={i === varsayilan ? varsayilanRef : undefined}
                type="button"
                onClick={() => yanitla(i)}
                className={
                  'cursor-pointer rounded-kontrol px-3 py-1.5 text-xs transition-colors duration-[180ms] ' +
                  (i === varsayilan
                    ? 'bg-birincil font-medium text-birincil-uzeri hover:bg-metin-ikincil'
                    : 'border border-kenar text-metin-ikincil hover:border-kenar-guclu hover:text-metin')
                }
              >
                {metin}
              </button>
            ))}
          </div>
        </div>
      )}
    </dialog>
  );
}
