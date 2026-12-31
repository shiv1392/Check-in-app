#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/certs"
HOST="${1:-$(hostname -I 2>/dev/null | awk '{print $1}')}"
HOST="${HOST:-localhost}"
openssl req -x509 -newkey rsa:2048 -sha256 -days 825 -nodes \
  -keyout "$ROOT/certs/lan-key.pem" \
  -out "$ROOT/certs/lan-cert.pem" \
  -subj "/CN=kumon-attendance.local" \
  -addext "subjectAltName=DNS:localhost,DNS:kumon-attendance.local,IP:127.0.0.1,IP:${HOST}"
echo "Wrote $ROOT/certs/lan-cert.pem and lan-key.pem"
echo "Start with: TLS_CERT=certs/lan-cert.pem TLS_KEY=certs/lan-key.pem npm start"
