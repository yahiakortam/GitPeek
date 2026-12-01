#!/usr/bin/env bash
# Creates .env from .env.example with a freshly generated LiteLLM master key.
# Leaves an existing .env untouched.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f .env ]; then
  echo ".env already exists; leaving it unchanged."
else
  key="sk-$(openssl rand -hex 24)"
  sed "s|^LITELLM_MASTER_KEY=.*|LITELLM_MASTER_KEY=${key}|" .env.example > .env
  chmod 600 .env
  echo "Created .env with a new LITELLM_MASTER_KEY."
fi

missing=()
for name in GITPEEK_UPSTREAM_MODEL GITPEEK_UPSTREAM_API_KEY LENS_TRACING_KEY; do
  if ! grep -Eq "^${name}=.+" .env; then missing+=("$name"); fi
done
if [ ${#missing[@]} -gt 0 ]; then
  echo "Open .env and fill in: ${missing[*]}"
  echo "GITHUB_TOKEN is optional but recommended."
fi
echo "Then start everything with: docker compose up --build -d"
