// Tarayicida `window.kokpit` yok: kopru onu /rpc uzerinden kurar. Electron'da preload kurmustur
// ve kopru hicbir sey yapmaz. Bu import App'ten ONCE gelmeli.
import { sunucuModu } from './kopru';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import SunucuDiyalogu from './Diyalog';
import './index.css';

// Pencerenin herhangi bir yerine birakilan dosya sayfayi o dosyaya GOTURMESIN.
// Terminal kendi drop'unu isler; geri kalan her yer birakmayi yutar.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

// Pencere arka plandayken sureklilik animasyonlari durur. Olculdu 2026-10-04: arka plandaki
// pencerenin nabzi tek basina ~%7 cekirdek.
window.kokpit.pencereOdakDinle((odakta) => document.documentElement.classList.toggle('arka-plan', !odakta));

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    {sunucuModu && <SunucuDiyalogu />}
  </StrictMode>
);
