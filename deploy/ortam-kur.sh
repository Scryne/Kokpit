#!/usr/bin/env bash
# Kokpit bassiz sunucu ortam dosyasi. Ilk kurulumda bir kez calistirilir.
# Dosya varsa DOKUNMAZ: token'lar ve kullanici ayari elle duzenlenir.
set -euo pipefail

DOSYA="${KOKPIT_ENV:-/home/kaan/.kokpit/sunucu.env}"

if [ -e "$DOSYA" ]; then
  echo "ortam dosyasi zaten var: $DOSYA (dokunulmadi)"
  exit 0
fi

token_uret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))"
  fi
}

umask 077
mkdir -p "$(dirname "$DOSYA")"
chmod 700 "$(dirname "$DOSYA")"

PTY_TOKEN="$(token_uret)"
KANCA_TOKEN="$(token_uret)"

cat > "$DOSYA" <<EOF
# Kokpit bassiz sunucu ortami (systemd EnvironmentFile). Bu dosya 600 olmali.
KOKPIT_PTY_TOKEN=$PTY_TOKEN
KOKPIT_PTY_PORT=7422
KOKPIT_PTY_KALICI=1
KOKPIT_PTY_BAGIMSIZ=1
KOKPIT_KANCA_SABIT=1
KOKPIT_KANCA_PORT=7421
KOKPIT_KANCA_AYAR=/home/kaan/.kokpit/kanca/ayar-sunucu.json
# PTY sunucusu bu token'i claude'lara gecirir; kanca sunucusu ayni token'i kullanir.
KOKPIT_KANCA_TOKEN=$KANCA_TOKEN
KOKPIT_DINLE=10.10.10.10:7420
KOKPIT_VEKIL_IP=10.10.10.1
KOKPIT_VAULT=/home/kaan/vault
# elle doldur: izinli Tailscale giris adi (e-posta)
KOKPIT_KULLANICI=
PATH=/home/kaan/.local/bin:/usr/local/bin:/usr/bin:/bin
EOF

chmod 600 "$DOSYA"
echo "ortam dosyasi olusturuldu: $DOSYA"
echo "KOKPIT_KULLANICI satirini elle doldurmayi unutma."
