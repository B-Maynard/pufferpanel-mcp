#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build --silent
node --test test/unit.test.mjs
