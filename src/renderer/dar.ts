import { useSyncExternalStore } from 'react';
import { sunucuModu } from './kopru';

/**
 * Dar ekran (telefon): yalniz tarayici/sunucu modunda ve genislik < 768px ya da birincil
 * isaretleyici dokunmatik iken. Electron ve masaustu tarayici her zaman false: bu bayrakla
 * secilmeyen hicbir gorunum degismez.
 */
const SORGU = '(max-width: 767px), (pointer: coarse)';
const mq = sunucuModu ? window.matchMedia(SORGU) : null;

export const darEkranMi = () => mq?.matches === true;

const abone = (cb: () => void) => {
  mq?.addEventListener('change', cb);
  return () => mq?.removeEventListener('change', cb);
};

export function useDarEkran(): boolean {
  return useSyncExternalStore(abone, darEkranMi);
}
