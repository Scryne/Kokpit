// Platform katmani: isletim sistemine bagli isler tek yerde.
// pty-server.cjs bunlari kendi adlariyla ince sarmalar; cagiran yerler platform bilmez.
// Windows dallari eski pty-server kodunun AYNISI (davranis degismedi); Linux/macOS dallari yeni.

const path = require('path');
const { spawnSync, execFile } = require('child_process');

const WINDOWS = process.platform === 'win32';
const MACOS = process.platform === 'darwin';

// KURAL: Windows yollari path.resolve ile uretilir, string literal yazilmaz.
const KABUK = WINDOWS
  ? path.resolve(process.env.ComSpec || 'C:/WINDOWS/system32/cmd.exe')
  : '/bin/bash';

const POWERSHELL_5 = WINDOWS
  ? path.resolve(
      path.join(process.env.SystemRoot || 'C:/WINDOWS', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    )
  : null;

/**
 * pwsh 7 varsa ONCELIKLI. Sebep: Scryne'in PowerShell profili
 * `Documents/PowerShell/profile.ps1` yolunda ve orayi yalnizca pwsh 7 okuyor.
 * powershell.exe 5.1 `Documents/WindowsPowerShell/` bakiyor -> Kokpit'in kendi
 * terminallerinde `durum` ve `kokpit` komutlari tanimsiz kaliyordu.
 *
 * Tespit PATH uzerinden yapilir, dosya varligiyla DEGIL: WindowsApps altindaki
 * pwsh.exe bir uygulama-yurutme takma adi (sifir baytlik reparse point) ve
 * fs.existsSync onun icin yanlis negatif donuyor.
 */
function pwshBul() {
  try {
    const r = spawnSync('where', ['pwsh.exe'], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) return null;
    // Not: satir ayirici kacis dizisi yerine kod noktasiyla yaziliyor.
    const SATIR_SONU = String.fromCharCode(10);
    const ilk = String(r.stdout || '')
      .split(SATIR_SONU)
      .map((x) => x.trim())
      .filter(Boolean)[0];
    return ilk ? path.resolve(ilk) : null;
  } catch {
    return null;
  }
}

// Windows disinda `where` hic cagrilmaz.
const POWERSHELL = WINDOWS ? pwshBul() ?? POWERSHELL_5 : null;

/**
 * Oturumun acilacagi kabuk ve argumanlari. `tur`: 'claude' | 'servis' | 'duz'.
 * `testKabugu` yalniz test seam'idir (KOKPIT_TEST_KABUK=1): pwsh/bash kabugu acilir,
 * gercek claude calismaz.
 *
 * Windows argumanlari eski pty-server.cjs:297-304 ile birebir ayni.
 * Windows disinda is `/bin/bash`:
 *   - claude/servis: `-lc` ile komut kosar, bitince `exec bash -l` ile kabuk kalir
 *     (Windows'taki -NoExit karsiligi).
 *   - test kabugunda profil okunmaz (`--noprofile --norc`).
 *   - duz kabuk: `-l` (giris kabugu); test kabugunda yine profilsiz.
 */
function kabukSec({ tur, komut, testKabugu } = {}) {
  if (WINDOWS) {
    if (tur === 'claude') {
      return { dosya: POWERSHELL, argumanlar: ['-NoLogo', '-NoExit', '-Command', komut] };
    }
    if (tur === 'servis') {
      return {
        dosya: POWERSHELL,
        argumanlar: ['-NoLogo', ...(testKabugu ? ['-NoProfile'] : []), '-NoExit', '-Command', komut],
      };
    }
    return testKabugu
      ? { dosya: POWERSHELL, argumanlar: ['-NoLogo', '-NoProfile'] }
      : { dosya: KABUK, argumanlar: [] };
  }

  const KALSIN = '; exec bash -l';
  if (tur === 'claude') return { dosya: KABUK, argumanlar: ['-lc', komut + KALSIN] };
  if (tur === 'servis') {
    return testKabugu
      ? { dosya: KABUK, argumanlar: ['--noprofile', '--norc', '-c', komut + '; exec bash --noprofile --norc'] }
      : { dosya: KABUK, argumanlar: ['-lc', komut + KALSIN] };
  }
  return testKabugu
    ? { dosya: KABUK, argumanlar: ['--noprofile', '--norc'] }
    : { dosya: KABUK, argumanlar: ['-l'] };
}

/**
 * Kabugun dogrudan cocuklarinin adlari. Sorgu basarisiz olursa `null` ("bilinmiyor") doner,
 * ASLA bos liste degil: bos liste "calisan bir sey yok" demek ve kapatma onayini atlatir.
 * 2026-09-29'a kadar hata -> [] idi (fail-open): soguk pwsh + CIM zaman asimini gecince
 * claude sorusuz kapatilabiliyordu.
 */
function cocukAdlari(pid, log) {
  return new Promise((coz) => {
    if (WINDOWS) {
      execFile(
        POWERSHELL,
        ['-NoProfile', '-NonInteractive', '-Command',
         '(Get-CimInstance Win32_Process -Filter "ParentProcessId=' + pid + '").Name'],
        { timeout: 6000, windowsHide: true },
        (hata, stdout) => {
          if (hata) {
            log('cocuk sorgusu basarisiz pid=' + pid + ': ' + String(hata.message).split(/\r?\n/)[0]);
            coz(null);
            return;
          }
          coz(String(stdout).split(/\r?\n/).map((x) => x.trim()).filter(Boolean));
        }
      );
      return;
    }

    const hataLog = (hata) =>
      log('cocuk sorgusu basarisiz pid=' + pid + ': ' + String(hata.message).split(/\r?\n/)[0]);

    if (MACOS) {
      // macOS'un BSD `ps`'inde `--ppid` yok: tum surec tablosu tek cagrida alinip
      // ppid sutununa gore suzuluyor. comm alaninda bosluk olabilir, bu yuzden yalnizca
      // ilk bosluk dizisinden bolunuyor.
      execFile('ps', ['-axo', 'ppid=,comm='], { timeout: 6000 }, (hata, stdout) => {
        if (hata) {
          hataLog(hata);
          coz(null);
          return;
        }
        const adlar = String(stdout)
          .split('\n')
          .map((satir) => {
            const m = satir.match(/^\s*(\d+)\s+(.+?)\s*$/);
            return m && Number(m[1]) === pid ? m[2] : null;
          })
          .filter(Boolean);
        coz(adlar);
      });
      return;
    }

    execFile('ps', ['-o', 'comm=', '--ppid', String(pid)], { timeout: 6000 }, (hata, stdout, stderr) => {
      if (hata) {
        // Cocuk yoksa ps cikis kodu 1 + bos cikti verir; bu hata DEGIL, "cocuk yok" demek.
        // Baska her hata (zaman asimi, ps yok, stderr dolu) `null`.
        if (hata.code === 1 && String(stdout || '').trim() === '' && String(stderr || '').trim() === '') {
          coz([]);
          return;
        }
        hataLog(hata);
        coz(null);
        return;
      }
      coz(String(stdout).split('\n').map((x) => x.trim()).filter(Boolean));
    });
  });
}

/**
 * Servis bolmeleri (Calistir) kapaninca SUREC AGACI oldurulur.
 * Windows: `taskkill /T` kabugun torunlarini da alir.
 * POSIX: node-pty cocugu setsid ile acar; pid ayni zamanda surec grubu kimligidir,
 * bu yuzden `-pid` grubun tamami olur. `ESRCH` (grup zaten yok) basari sayilir.
 * Senkron: cikis yolunda da calisabilsin, bekleme yok.
 */
function agaciOldur(pid, log) {
  if (WINDOWS) {
    try {
      const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000, encoding: 'utf8' });
      log('servis agaci olduruldu pid=' + pid + ' kod=' + r.status);
      return r.status === 0;
    } catch (e) {
      log('servis agaci oldurulemedi pid=' + pid + ': ' + e.message);
      return false;
    }
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch (e) {
    if (e.code !== 'ESRCH') {
      log('servis agaci oldurulemedi pid=' + pid + ': ' + e.message);
      return false;
    }
  }
  // Bekleme yok: cikis yolunda SIGTERM'i isleyecek zaman olmayabilir, SIGKILL de gonderilir.
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (e) {
    if (e.code !== 'ESRCH') log('SIGKILL gonderilemedi pid=' + pid + ': ' + e.message);
  }
  log('servis agaci olduruldu pid=' + pid);
  return true;
}

/**
 * Bolme kapanisi icin ASENKRON surum: Windows'ta taskkill ~1 sn surer ve senkron hali
 * sunucunun olay dongusunu durdurup o arada TUM terminallerin ciktisini donduruyordu.
 * POSIX'te SIGTERM gonderilir; 3 sn sonra grup hala yasiyorsa SIGKILL.
 * Cikis yolunda senkron `agaciOldur` kalir. `bitti(hata)`: hata varsa cagiran `yedek`e duser.
 */
function agaciOldurAsenkron(pid, log, bitti) {
  if (WINDOWS) {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }, (hata) => {
      bitti(hata || null);
    });
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch (e) {
    if (e.code === 'ESRCH') {
      bitti(null);
      return;
    }
    log('servis agaci oldurulemedi pid=' + pid + ': ' + e.message);
    bitti(e);
    return;
  }

  setTimeout(() => {
    try {
      // 0 sinyali yalnizca varlik sorgusu: hata atmazsa grup hala yasiyor.
      process.kill(-pid, 0);
    } catch (e) {
      if (e.code === 'ESRCH') {
        bitti(null);
        return;
      }
      log('servis agaci durumu okunamadi pid=' + pid + ': ' + e.message);
      bitti(e);
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (e) {
      if (e.code !== 'ESRCH') {
        log('SIGKILL gonderilemedi pid=' + pid + ': ' + e.message);
        bitti(e);
        return;
      }
    }
    bitti(null);
  }, 3000);
}

module.exports = {
  WINDOWS,
  KABUK,
  POWERSHELL,
  POWERSHELL_5,
  pwshBul,
  kabukSec,
  cocukAdlari,
  agaciOldur,
  agaciOldurAsenkron,
};
