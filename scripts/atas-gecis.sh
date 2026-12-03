#!/usr/bin/env bash
# atas-gecis.sh -- PC'deki projeleri, vault'u ve Claude oturum kayitlarini
# atas sunucusuna kopyalar, sonra bagimliliklari kurar.
#
# Kullanim: bash scripts/atas-gecis.sh [secenekler]
#
# Hicbir sey SILMEZ: --delete yok, rm yalnizca kendi mktemp dosyalari icin.
# Aktarim tar+ssh borusudur (PC'de rsync yok).

set -euo pipefail
export LC_ALL=C

# ---------------------------------------------------------------- sabitler
LOCAL_PROJECTS="$HOME/Documents/projects"
LOCAL_VAULT="$HOME/Documents/vault"
LOCAL_SESSIONS="$HOME/.claude/projects"

REMOTE_PROJECTS="/home/kaan/Documents/projects"
REMOTE_VAULT="/home/kaan/Documents/vault"
REMOTE_SESSIONS="/home/kaan/.claude/projects"

SSH=(ssh -o BatchMode=yes -o Compression=yes -J atas kaan@10.10.10.10)
if [[ -n "${ATAS_SSH:-}" ]]; then
  read -ra SSH <<< "$ATAS_SSH"
  if (( ${#SSH[@]} == 0 )); then
    echo "Hata: ATAS_SSH bos ya da gecersiz."
    exit 2
  fi
fi

DRY=0
YES=0
VAULT_GIT=0
NO_INSTALL=0
DETAY=1
ONLY="a,b,c,d"
PROJ_FILTER=""
RESYNC=""
EK_HARIC=""

MBPS=0.5
UZAK_SAAT=0

A_PROJE=0; A_DOSYA=0; A_BAYT=0
B_DOSYA=0; B_BAYT=0
C_DOSYA=0; C_BAYT=0; C_CANLI=0

KOPYALANAN=()
BASARISIZ=()
WT_PROJE=()
WT_ANA=()

SEC_LISTE=""
SEC_COUNT=0
SEC_BYTES=0
SEC_CANLI=0
SEC_UYARI=""

TMPD=""

# ---------------------------------------------------------------- yardimcilar
kullanim() {
  cat <<'EOF'
Kullanim: bash scripts/atas-gecis.sh [secenekler]
  --dry-run            Sunucuya hicbir sey yazma; yalniz say, bayt ve sure tahmini yaz.
  --only a,b,c,d       Yalniz verilen adimlari kos (a projeler, b vault, c oturumlar, d kurulum).
  --projects ad1,ad2   (a) ve (d) icin proje adi kisiti (varsayilan: hepsi).
  --resync ad1,ad2     Sunucuda zaten var olan bu projeleri "newer" kipiyle guncelle.
  --haric ad1,ad2      Her derinlikte bu ada sahip klasorleri de atla (orn. .ui-evidence).
  --vault-git          Vault'un .git klasorunu de kopyala (varsayilan haric).
  --no-install         (d) adimini atla.
  --yes                Gercek kosuda onay sorma.
  -h, --help           Bu metni yaz.
EOF
}

baslik() { echo; echo "== $1 =="; }

# Uzak yollari tek kabuk kelimesi olacak sekilde kacir (bash printf %q).
sq() { printf '%q' "$1"; }

# Uzak komut: node ~/.local/bin altinda oldugu icin PATH her zaman one eklenir.
uzak() { "${SSH[@]}" "export PATH=\$HOME/.local/bin:\$PATH; $1" </dev/null; }

liste_icerir() {
  local igne="$1" liste=",$2,"
  [[ $liste == *",$igne,"* ]]
}

adim_secili() {
  local liste=",$ONLY,"
  [[ $liste == *",$1,"* ]]
}

insan() {
  awk -v b="${1:-0}" 'BEGIN{
    split("B KB MB GB TB", u, " "); i = 1
    while (b >= 1024 && i < 5) { b /= 1024; i++ }
    if (i == 1) printf "%d %s", b, u[i]
    else printf "%.1f %s", b, u[i]
  }'
}

sure_yaz() {
  awk -v b="${1:-0}" -v m="${MBPS:-0.5}" 'BEGIN{
    if (m <= 0) m = 0.5
    s = b / (m * 1048576)
    if (s < 1) s = 1
    if (s < 60) printf "~%d sn", s
    else if (s < 3600) printf "~%d dk %d sn", s / 60, s % 60
    else printf "~%d sa %d dk", s / 3600, (s % 3600) / 60
  }'
}

# ---------------------------------------------------------------- temizlik
temizle() {
  if [[ -n "${TMPD:-}" && -d "${TMPD:-}" ]]; then
    find "$TMPD" -mindepth 1 -maxdepth 1 -type f -exec rm -f {} + 2>/dev/null || true
    rmdir "$TMPD" 2>/dev/null || true
  fi
}
trap temizle EXIT

# ---------------------------------------------------------------- argumanlar
while (($# > 0)); do
  case "$1" in
    --dry-run)   DRY=1 ;;
    --yes)       YES=1 ;;
    --vault-git) VAULT_GIT=1 ;;
    --no-install) NO_INSTALL=1 ;;
    -h|--help)   kullanim; exit 0 ;;
    --only|--projects|--resync|--haric)
      if (($# < 2)); then
        echo "Hata: $1 deger ister."
        kullanim
        exit 2
      fi
      case "$1" in
        --only)     ONLY="$2" ;;
        --projects) PROJ_FILTER="$2" ;;
        --resync)   RESYNC="$2" ;;
        --haric)    EK_HARIC="$2" ;;
      esac
      shift
      ;;
    --only=*)     ONLY="${1#*=}" ;;
    --projects=*) PROJ_FILTER="${1#*=}" ;;
    --resync=*)   RESYNC="${1#*=}" ;;
    --haric=*)    EK_HARIC="${1#*=}" ;;
    *)
      echo "Bilinmeyen arguman: $1"
      kullanim
      exit 2
      ;;
  esac
  shift
done

# --only dogrulama
if [[ -n $ONLY ]]; then
  IFS=, read -ra _adimlar <<< "$ONLY"
  for _a in "${_adimlar[@]}"; do
    case "$_a" in
      a|b|c|d) ;;
      *) echo "Gecersiz --only degeri: '$_a' (a,b,c,d)"; exit 2 ;;
    esac
  done
fi

# proje adi dogrulama (uzak yollara enjeksiyon olmasin)
dogrula_projeler() {
  local etiket="$1" deger="$2" _x
  if [[ -z $deger ]]; then return 0; fi
  IFS=, read -ra _adlar <<< "$deger"
  for _x in "${_adlar[@]}"; do
    if ! [[ $_x =~ ^[A-Za-z0-9._-]+$ ]]; then
      echo "Gecersiz $etiket ogesi: '$_x' (yalniz A-Z a-z 0-9 . _ -)"
      exit 2
    fi
  done
  return 0
}
dogrula_projeler "--projects" "$PROJ_FILTER"
dogrula_projeler "--resync" "$RESYNC"
dogrula_projeler "--haric" "$EK_HARIC"

# ---------------------------------------------------------------- on kontroller
on_kontroller() {
  local arac fver tver
  for arac in find tar awk ssh sort; do
    if ! command -v "$arac" >/dev/null 2>&1; then
      echo "Hata: gerekli arac yok: $arac"
      exit 1
    fi
  done

  fver=$(find --version 2>/dev/null | head -1 || true)
  case "$fver" in
    *"GNU findutils"*) ;;
    *) echo "Hata: GNU find gerekli (bulunan: ${fver:-yok})."; exit 1 ;;
  esac

  tver=$(tar --version 2>/dev/null | head -1 || true)
  case "$tver" in
    *"GNU tar"*) ;;
    *) echo "Uyari: tar GNU degil (${tver:-bilinmiyor}); --null/--transform sorun cikarabilir." ;;
  esac

  if ! "${SSH[@]}" true </dev/null 2>/dev/null; then
    echo "Hata: sunucuya baglanilamadi."
    echo "  Komut: ${SSH[*]}"
    echo "  ATAS_SSH ortam degiskeniyle degistirebilirsin."
    exit 3
  fi

  if ! UZAK_SAAT=$(uzak 'date +%s' </dev/null 2>/dev/null); then
    echo "Hata: uzak saat alinamadi."
    exit 3
  fi
  case "$UZAK_SAAT" in
    ''|*[!0-9]*) echo "Hata: uzak saat gecersiz: $UZAK_SAAT"; exit 3 ;;
  esac
}

# Verim olcumu (rastgele veri: sikistirma sismesin; jsonl gercekte daha hizli gider): 32 MB gonder, MB/s hesapla. ATAS_MBPS verilmisse olcme.
olcum() {
  if [[ -n "${ATAS_MBPS:-}" ]]; then
    MBPS="$ATAS_MBPS"
    echo "  verim (ATAS_MBPS): ${MBPS} MB/s"
    return 0
  fi
  local t0 t1 dt
  t0=$(date +%s.%N)
  if ! head -c 33554432 /dev/urandom | "${SSH[@]}" 'cat >/dev/null'; then
    MBPS=0.5
    echo "  not: verim olculemedi, 0.5 MB/s varsayildi."
    return 0
  fi
  t1=$(date +%s.%N)
  dt=$(awk -v a="$t0" -v b="$t1" 'BEGIN{ d=b-a; if (d <= 0.001) d = 0.001; printf "%.3f", d }')
  MBPS=$(awk -v d="$dt" 'BEGIN{ m=32/d; if (m < 0.5) m=0.5; printf "%.2f", m }')
  echo "  olculen verim: ${MBPS} MB/s"
}

# ---------------------------------------------------------------- cekirdek
# secili_dosyalar KAYNAK UZAK_KOK KIP [DONUSUM] [TIP]
#   KIP: hepsi | eksik | yeni
#   DONUSUM=1: ilk bilesende C--Users-kaan -> -home-kaan
#   TIP=vault: .git (VAULT_GIT degilse) ve .obsidian/cache haric
# Sonuc globalleri: SEC_LISTE (NUL ayarli goreli yollar), SEC_COUNT,
# SEC_BYTES, SEC_CANLI, SEC_UYARI
secili_dosyalar() {
  local kaynak="$1" uzak_kok="$2" kip="$3" donusum="${4:-0}" tip="${5:-}"
  local yerel="$TMPD/yerel.lst" uzak_lst="$TMPD/uzak.lst"
  local liste="$TMPD/aktar.nul" uy="$TMPD/uyari.lst"
  local -a fargs=( "$kaynak" )
  local ozet

  SEC_UYARI=""

  local -a hn=( -name node_modules -o -name .venv -o -name __pycache__ \
            -o -name dist -o -name build -o -name .next -o -name .turbo \
            -o -name '.pytest*' )
  if [[ -n $EK_HARIC ]]; then
    local -a ekn=()
    IFS=, read -ra ekn <<< "$EK_HARIC"
    local e
    for e in "${ekn[@]}"; do hn+=( -o -name "$e" ); done
  fi
  fargs+=( -type d \( "${hn[@]}" \) -prune -o )
  fargs+=( -type d -path '*/.claude/worktrees' -prune -o )
  if [[ $tip == vault ]]; then
    if (( ! VAULT_GIT )); then
      fargs+=( -type d -path "$kaynak/.git" -prune -o )
    fi
    fargs+=( -type d -path '*/.obsidian/cache' -prune -o )
  fi
  fargs+=( -type f -printf '%P\t%s\t%T@\n' )

  # find cikis 1 = okunamayan klasor (Windows ACL: .a4_cache, .pytest-tmp...); uyari, hata degil.
  local frc=0
  find "${fargs[@]}" > "$yerel" 2> "$TMPD/find.err" || frc=$?
  if (( frc > 1 )); then
    echo "  Hata: yerel tarama basarisiz: $kaynak"
    sed -n '1,3p' "$TMPD/find.err"
    return 1
  fi
  if (( frc == 1 )); then
    echo "     uyari: $(grep -c 'Permission denied' "$TMPD/find.err" || true) okunamayan klasor atlandi ($(basename "$kaynak"))"
  fi
  # Yerel listenin sonuna isaretci: awk iki dosyayi FILENAME'e guvenmeden ayirir.
  printf '\001SON\t0\t0\n' >> "$yerel"

  if ! uzak "test -d $(sq "$uzak_kok") || exit 0; find $(sq "$uzak_kok") -type f -printf '%P\t%s\t%T@\n'" > "$uzak_lst"; then
    echo "  Hata: uzak liste alinamadi: $uzak_kok"
    return 1
  fi

  : > "$liste"
  : > "$uy"

  ozet=$(awk -F'\t' \
      -v kip="$kip" -v now="$UZAK_SAAT" -v don="$donusum" \
      -v out="$liste" -v uy="$uy" '
    BEGIN { yerel = 1 }
    yerel && $1 == "\001SON" { yerel = 0; next }
    yerel {
      rel = $1; sz = $2 + 0; mt = $3 + 0; orig = rel
      if (don == "1") {
        n = split(rel, P, "/")
        if (P[1] ~ /^C--Users-kaan/) {
          P[1] = "-home-kaan" substr(P[1], 14)
          rel = P[1]
          for (i = 2; i <= n; i++) rel = rel "/" P[i]
        } else {
          print orig > uy
          next
        }
      }
      if (!(rel in lsz)) {
        sira[++cnt] = rel
        lsz[rel] = sz
        lmt[rel] = mt
        lor[rel] = orig
      }
      next
    }
    { rmt[$1] = $3 + 0 }
    END {
      for (i = 1; i <= cnt; i++) {
        r = sira[i]; sec = 0
        if (kip == "hepsi") sec = 1
        else if (!(r in rmt)) sec = 1
        else if (kip == "yeni") {
          li = int(lmt[r]); ri = int(rmt[r])
          if (li > ri) {
            if (rmt[r] <= now - 600) sec = 1
            else canli++
          }
        }
        if (sec) {
          printf "%s%c", lor[r], 0 > out
          adet++
          tot += lsz[r]
        }
      }
      printf "%d %.0f %d\n", adet + 0, tot + 0, canli + 0
    }' "$yerel" "$uzak_lst")

  if [[ -z $ozet ]]; then
    echo "  Hata: karsilastirma uretilemedi: $kaynak"
    return 1
  fi
  read -r SEC_COUNT SEC_BYTES SEC_CANLI <<< "$ozet" || true
  SEC_COUNT=${SEC_COUNT%$'\r'}
  SEC_BYTES=${SEC_BYTES%$'\r'}
  SEC_CANLI=${SEC_CANLI%$'\r'}
  case "$SEC_COUNT$SEC_BYTES$SEC_CANLI" in
    ''|*[!0-9]*) echo "  Hata: karsilastirma ciktisi gecersiz: $ozet"; return 1 ;;
  esac
  SEC_LISTE="$liste"

  if [[ -s $uy ]]; then
    SEC_UYARI=$(awk -F/ '{ print $1 }' "$uy" | sort -u | tr '\n' ' ' | tr -d '\r')
  fi
  return 0
}

# aktar LISTE KAYNAK UZAK_KOK [tar ek argumanlari...]
# tar+ssh borusu. tar cikisi 1 ("file changed as we read it") hata sayilmaz.
aktar() {
  local liste="$1" kaynak="$2" hedef="$3"; shift 3
  local -a ek=("$@")
  local hata="$TMPD/tar.err"
  local -a rc=()
  local t u

  : > "$hata"
  set +e
  tar -C "$kaynak" --null -T "$liste" -cf - "${ek[@]}" 2> "$hata" | \
    "${SSH[@]}" "export PATH=\$HOME/.local/bin:\$PATH; mkdir -p $(sq "$hedef") && tar -C $(sq "$hedef") -xf - --no-same-owner --no-same-permissions"
  rc=( "${PIPESTATUS[@]}" )
  set -e

  t="${rc[0]:-0}"
  u="${rc[1]:-0}"
  if (( t >= 2 )); then
    echo "  Hata: tar cikisi $t"
    sed -n '1,5p' "$hata"
    return 1
  fi
  if (( u != 0 && u != 1 )); then
    echo "  Hata: uzak tar/ssh cikisi $u"
    sed -n '1,5p' "$hata"
    return 1
  fi
  if (( t == 1 )); then
    echo "  not: tar 'file changed as we read it' uyarisi yok sayildi (canli dosya)."
  fi
  return 0
}

# ---------------------------------------------------------------- (a) projeler
adim_a() {
  baslik "(a) Projeler"
  A_PROJE=0; A_DOSYA=0; A_BAYT=0

  if [[ ! -d $LOCAL_PROJECTS ]]; then
    echo "  Hata: yerel kaynak yok: $LOCAL_PROJECTS"
    return 0
  fi

  local -a yereller=() projeler=() istenen=()
  local d p kip x n bas son aktarildi buyuk
  while IFS= read -r d; do
    if [[ -n $d ]]; then yereller+=("$d"); fi
  done < <(find "$LOCAL_PROJECTS" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort)

  if [[ -n $PROJ_FILTER ]]; then
    IFS=, read -ra istenen <<< "$PROJ_FILTER"
    for x in "${istenen[@]}"; do
      local bulundu=0
      for p in "${yereller[@]}"; do
        if [[ $p == "$x" ]]; then bulundu=1; break; fi
      done
      if (( ! bulundu )); then
        echo "  uyari: --projects listesinde yerelde olmayan proje: $x"
      fi
    done
  fi

  local uzak_adlar uzak_nl
  if ! uzak_adlar=$(uzak "test -d $(sq "$REMOTE_PROJECTS") || exit 0; find $(sq "$REMOTE_PROJECTS") -mindepth 1 -maxdepth 1 -type d -printf '%f\n'"); then
    echo "  Hata: uzak proje listesi alinamadi."
    return 0
  fi
  uzak_nl=$'\n'"$uzak_adlar"$'\n'

  for p in "${yereller[@]}"; do
    if [[ -n $PROJ_FILTER ]]; then
      if ! liste_icerir "$p" "$PROJ_FILTER"; then continue; fi
    fi
    if [[ $p == Kokpit ]]; then
      if (( DETAY )); then echo "  Kokpit: git ile gider, atlandi"; fi
      continue
    fi
    projeler+=("$p")
  done

  for p in "${projeler[@]}"; do
    if [[ $uzak_nl == *$'\n'"$p"$'\n'* ]]; then
      if liste_icerir "$p" "$RESYNC"; then
        kip=yeni
      else
        if (( DETAY )); then echo "  $p: sunucuda var, atlandi (--resync ile guncellenir)"; fi
        continue
      fi
    else
      kip=hepsi
    fi

    if ! secili_dosyalar "$LOCAL_PROJECTS/$p" "$REMOTE_PROJECTS/$p" "$kip" 0; then
      BASARISIZ+=("$p: tarama hatasi")
      continue
    fi

    buyuk=""
    if (( SEC_BYTES > 1073741824 )); then buyuk=" BUYUK"; fi

    if (( DETAY )); then
      echo "  $p [$kip]: $SEC_COUNT dosya, $(insan "$SEC_BYTES"), $(sure_yaz "$SEC_BYTES")$buyuk"
      if (( SEC_CANLI > 0 )); then
        echo "     $SEC_CANLI canli dosya atlandi"
      fi
      if [[ -d "$LOCAL_PROJECTS/$p/.git" ]]; then
        n=$(git -C "$LOCAL_PROJECTS/$p" ls-files 2>/dev/null \
              | awk '/(^|\/)(dist|build|\.next|\.turbo)\//' \
              | wc -l | tr -d ' ' || true)
        n=${n:-0}
        echo "     $n izlenen dosya haric klasorde; sunucuda git checkout -- <yol> ile geri gelir"
      elif [[ -f "$LOCAL_PROJECTS/$p/.git" ]]; then
        local gd wtana
        gd=$(sed -n 's/^gitdir: //p' "$LOCAL_PROJECTS/$p/.git" | tr -d '\r')
        if [[ $gd =~ /projects/([^/]+)/\.git/worktrees/[^/]+$ ]]; then
          wtana="${BASH_REMATCH[1]}"
          WT_PROJE+=("$p"); WT_ANA+=("$wtana")
          echo "     git worktree (ana: $wtana); sunucuda 'git worktree repair' ile onarilir"
        else
          echo "     .git dosyasi taninmayan bir gitdir gosteriyor: $gd"
        fi
      else
        echo "     git deposu degil"
      fi
    fi

    A_PROJE=$((A_PROJE + 1))
    A_DOSYA=$((A_DOSYA + SEC_COUNT))
    A_BAYT=$((A_BAYT + SEC_BYTES))

    aktarildi=1
    if (( ! DRY && SEC_COUNT > 0 )); then
      bas=$(date +%s)
      if aktar "$SEC_LISTE" "$LOCAL_PROJECTS/$p" "$REMOTE_PROJECTS/$p"; then
        son=$(date +%s)
        if (( DETAY )); then echo "     aktarildi: $((son - bas)) sn"; fi
      else
        aktarildi=0
        BASARISIZ+=("$p: aktarim hatasi")
      fi
    fi
    if (( aktarildi )); then KOPYALANAN+=("$p"); fi
  done

  echo "  Toplam: $A_PROJE proje, $A_DOSYA dosya, $(insan "$A_BAYT"), $(sure_yaz "$A_BAYT")"

  # git worktree'lerin .git dosyasi Windows yolu tasir; ana depo sunucuda varsa onar.
  if (( ! DRY && ${#WT_PROJE[@]} > 0 )); then
    local i
    for i in "${!WT_PROJE[@]}"; do
      if ! liste_icerir "${WT_PROJE[i]}" "$(IFS=,; echo "${KOPYALANAN[*]}")"; then continue; fi
      if uzak "test -d $(sq "$REMOTE_PROJECTS/${WT_ANA[i]}/.git")"; then
        if uzak "git -C $(sq "$REMOTE_PROJECTS/${WT_ANA[i]}") worktree repair $(sq "$REMOTE_PROJECTS/${WT_PROJE[i]}")" >/dev/null 2>&1; then
          echo "  worktree onarildi: ${WT_PROJE[i]} (ana: ${WT_ANA[i]})"
        else
          echo "  uyari: worktree onarilamadi: ${WT_PROJE[i]}"
        fi
      else
        echo "  uyari: ${WT_PROJE[i]} icin ana depo sunucuda yok: ${WT_ANA[i]}"
      fi
    done
  fi
}

# ---------------------------------------------------------------- (b) vault
adim_b() {
  baslik "(b) Vault"
  B_DOSYA=0; B_BAYT=0

  if [[ ! -d $LOCAL_VAULT ]]; then
    echo "  Hata: yerel kaynak yok: $LOCAL_VAULT"
    return 0
  fi

  if ! secili_dosyalar "$LOCAL_VAULT" "$REMOTE_VAULT" yeni 0 vault; then
    echo "  Hata: vault taramasi basarisiz."
    return 0
  fi

  B_DOSYA=$SEC_COUNT
  B_BAYT=$SEC_BYTES

  if (( DETAY )); then
    if (( VAULT_GIT )); then
      echo "  .git dahil"
    else
      echo "  .git haric (--vault-git ile dahil edilir)"
    fi
  fi
  echo "  $SEC_COUNT dosya, $(insan "$SEC_BYTES"), $(sure_yaz "$SEC_BYTES")"
  if (( SEC_CANLI > 0 )); then
    echo "  $SEC_CANLI canli dosya atlandi"
  fi
  echo "  not: vault'ta Syncthing isareti (.stfolder) var; sunucuda Syncthing yok."

  if (( ! DRY && SEC_COUNT > 0 )); then
    if aktar "$SEC_LISTE" "$LOCAL_VAULT" "$REMOTE_VAULT"; then
      if (( DETAY )); then echo "  vault aktarildi."; fi
    else
      BASARISIZ+=("vault: aktarim hatasi")
    fi
  fi
}

# ---------------------------------------------------------------- (c) oturumlar
adim_c() {
  baslik "(c) Oturum kayitlari"
  C_DOSYA=0; C_BAYT=0; C_CANLI=0

  if [[ ! -d $LOCAL_SESSIONS ]]; then
    echo "  Hata: yerel kaynak yok: $LOCAL_SESSIONS"
    return 0
  fi

  if ! secili_dosyalar "$LOCAL_SESSIONS" "$REMOTE_SESSIONS" yeni 1; then
    echo "  Hata: oturum taramasi basarisiz."
    return 0
  fi

  C_DOSYA=$SEC_COUNT
  C_BAYT=$SEC_BYTES
  C_CANLI=$SEC_CANLI

  if [[ -n $SEC_UYARI ]]; then
    echo "  uyari: su klasorler C--Users-kaan ile baslamadigi icin atlandi: $SEC_UYARI"
  fi
  echo "  $SEC_COUNT dosya, $(insan "$SEC_BYTES"), $(sure_yaz "$SEC_BYTES")"
  echo "  $SEC_CANLI canli dosya atlandi"

  if (( ! DRY && SEC_COUNT > 0 )); then
    if aktar "$SEC_LISTE" "$LOCAL_SESSIONS" "$REMOTE_SESSIONS" \
        '--transform=s,^C--Users-kaan,-home-kaan,'; then
      if (( DETAY )); then echo "  oturum kayitlari aktarildi."; fi
    else
      BASARISIZ+=("oturumlar: aktarim hatasi")
    fi
  fi

  echo "  not: PC'de oturum yazilirken kopyalanirsa son satir yarim olabilir."
}

# ---------------------------------------------------------------- (d) kurulum
# Hedefleri yerel dosyalara bakarak cikarir.
adim_d() {
  baslik "(d) Bagimlilik kurulumu"

  local -a kaynak_projeler=()
  local -a H_PROJE=() H_DIZIN=() H_KOMUT=() H_BILGI=()
  local p d rel kok

  if (( ${#KOPYALANAN[@]} > 0 )); then
    kaynak_projeler=("${KOPYALANAN[@]}")
  elif ! adim_secili a && [[ -n $PROJ_FILTER ]]; then
    # (a) kosmadiysa ve ad kisiti verildiyse onu kullan.
    IFS=, read -ra kaynak_projeler <<< "$PROJ_FILTER"
  else
    echo "  kurulacak hedef yok (once (a) adimi kosmali)."
    return 0
  fi

  for p in "${kaynak_projeler[@]}"; do
    if [[ $p == Kokpit ]]; then continue; fi
    kok="$LOCAL_PROJECTS/$p"
    if [[ ! -d $kok ]]; then
      if (( DETAY )); then echo "  $p: yerelde yok, atlandi"; fi
      continue
    fi

    local -a dizinler=("$kok")
    while IFS= read -r d; do
      if [[ -n $d ]]; then dizinler+=("$d"); fi
    done < <(find "$kok" -mindepth 1 -maxdepth 1 -type d \
               ! -name node_modules ! -name .git -printf '%p\n' | sort)

    for d in "${dizinler[@]}"; do
      rel="${d#"$kok"}"; rel="${rel#/}"
      if [[ -z $rel ]]; then rel="."; fi

      local ncmd="" pcmd="" bun="" docker=""

      if [[ -f "$d/pnpm-lock.yaml" ]]; then
        ncmd="pnpm install --frozen-lockfile"
      elif [[ -f "$d/yarn.lock" ]]; then
        ncmd="yarn install --frozen-lockfile"
      elif [[ -f "$d/package-lock.json" ]]; then
        ncmd="npm ci"
      elif [[ -f "$d/bun.lock" || -f "$d/bun.lockb" ]]; then
        bun=1
      elif [[ -f "$d/package.json" ]]; then
        ncmd="npm install"
      fi

      if [[ -f "$d/requirements.txt" ]]; then
        pcmd="python3 -m venv .venv && .venv/bin/pip install -r requirements.txt"
      elif [[ -f "$d/pyproject.toml" ]]; then
        pcmd="python3 -m venv .venv && .venv/bin/pip install -e ."
      fi

      if [[ -f "$d/Dockerfile" || -f "$d/docker-compose.yml" || -f "$d/docker-compose.yaml" \
            || -f "$d/compose.yml" || -f "$d/compose.yaml" ]]; then
        docker=1
      fi

      if [[ -n $ncmd ]]; then
        H_PROJE+=("$p"); H_DIZIN+=("$rel"); H_KOMUT+=("$ncmd")
      fi
      if [[ -n $pcmd ]]; then
        H_PROJE+=("$p"); H_DIZIN+=("$rel"); H_KOMUT+=("$pcmd")
      fi
      if (( bun )); then H_BILGI+=("$p/$rel: bun: elle"); fi
      if (( docker )); then H_BILGI+=("$p/$rel: docker: elle"); fi
    done
  done

  # ---- dry-run: yalniz plan
  if (( DRY )); then
    if (( DETAY )); then
      local i
      for i in "${!H_KOMUT[@]}"; do
        echo "  ${H_PROJE[i]}/${H_DIZIN[i]}: ${H_KOMUT[i]}"
      done
      local b
      for b in "${H_BILGI[@]}"; do echo "  $b"; done
    fi
    echo "  ${#H_KOMUT[@]} hedef, tahmini ~$(( ${#H_KOMUT[@]} * 2 )) dk"
    return 0
  fi

  if (( ${#H_KOMUT[@]} == 0 )); then
    echo "  kurulacak hedef yok."
    local b2
    for b2 in "${H_BILGI[@]}"; do echo "  $b2"; done
    return 0
  fi

  # ---- gercek kosu
  # Sunucuda corepack yok (node tarball'unda gelmedi): pnpm/yarn sudo'suz ~/.local'e npm ile kurulur.
  local i pm
  for pm in pnpm yarn; do
    for i in "${!H_KOMUT[@]}"; do
      case "${H_KOMUT[i]}" in
        "$pm "*)
          echo "  $pm kuruluyor (npm -g, ~/.local)..."
          if ! "${SSH[@]}" "export PATH=\$HOME/.local/bin:\$PATH; command -v $pm >/dev/null || npm install -g $pm --prefix \$HOME/.local" </dev/null; then
            echo "  uyari: $pm kurulamadi (o hedefler basarisiz olabilir)."
          fi
          break
          ;;
      esac
    done
  done

  local basarili=0 logad
  local -a loglar=() basarisiz_d=()
  for i in "${!H_KOMUT[@]}"; do
    logad="${H_PROJE[i]}"
    if [[ ${H_DIZIN[i]} != "." ]]; then logad="$logad-${H_DIZIN[i]//\//_}"; fi
    logad="${logad//[^A-Za-z0-9._-]/_}"

    if "${SSH[@]}" "export PATH=\$HOME/.local/bin:\$PATH; export ELECTRON_SKIP_BINARY_DOWNLOAD=1 PUPPETEER_SKIP_DOWNLOAD=1; mkdir -p \$HOME/atas-gecis-logs; cd $(sq "$REMOTE_PROJECTS/${H_PROJE[i]}/${H_DIZIN[i]}") && timeout 1800 sh -c $(sq "${H_KOMUT[i]}") > \$HOME/atas-gecis-logs/$logad.log 2>&1" </dev/null; then
      echo "  tamam: ${H_PROJE[i]}/${H_DIZIN[i]}"
      loglar+=("$logad")
      basarili=$((basarili + 1))
    else
      echo "  basarisiz: ${H_PROJE[i]}/${H_DIZIN[i]}"
      basarisiz_d+=("${H_PROJE[i]}/${H_DIZIN[i]}")
      BASARISIZ+=("${H_PROJE[i]}/${H_DIZIN[i]}: kurulum hatasi")
    fi
  done

  echo "  tamam: $basarili, basarisiz: ${#basarisiz_d[@]}"
  if (( ${#basarisiz_d[@]} > 0 )); then
    printf '  - %s\n' "${basarisiz_d[@]}"
  fi
  local l
  for l in "${loglar[@]}"; do echo "  log: ~/atas-gecis-logs/$l.log"; done
  local b3
  for b3 in "${H_BILGI[@]}"; do echo "  $b3"; done
}

# ---------------------------------------------------------------- akis
kos() {
  KOPYALANAN=()
  BASARISIZ=()
  WT_PROJE=()
  WT_ANA=()
  if adim_secili a; then adim_a; fi
  if adim_secili b; then adim_b; fi
  if adim_secili c; then adim_c; fi
  if adim_secili d && (( ! NO_INSTALL )); then adim_d; fi
  if (( ${#BASARISIZ[@]} > 0 )); then
    echo
    echo "== Basarisizlar =="
    printf '  - %s\n' "${BASARISIZ[@]}"
  fi
}

# ---------------------------------------------------------------- ana
if ! adim_secili a && ! adim_secili b && ! adim_secili c && ! adim_secili d; then
  echo "Kosulacak adim yok (--only bos)."
  exit 0
fi
if adim_secili d && (( NO_INSTALL )) \
   && ! adim_secili a && ! adim_secili b && ! adim_secili c; then
  echo "Kosulacak adim yok (--no-install ile d kapatildi)."
  exit 0
fi

on_kontroller

if adim_secili a || adim_secili b || adim_secili c; then
  baslik "Baglanti"
  olcum
fi

TMPD=$(mktemp -d)

if (( DRY )); then
  kos
else
  if (( ! YES )); then
    if [[ ! -t 0 ]]; then
      echo "Hata: stdin terminal degil; onay icin --yes kullan."
      exit 1
    fi
    echo
    echo "== Ozet (gercek kosu oncesi) =="
    _d=$DETAY
    DETAY=0
    DRY_SAKLA=$DRY
    DRY=1
    kos
    DRY=$DRY_SAKLA
    DETAY=$_d
    echo
    cevap=""
    read -r -p "Devam? (evet yaz): " cevap || true
    if [[ ${cevap:-} != "evet" ]]; then
      echo "Iptal."
      exit 1
    fi
  fi
  kos
fi

if (( ${#BASARISIZ[@]} > 0 )); then
  exit 1
fi
exit 0
