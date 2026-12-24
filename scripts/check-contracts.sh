#!/bin/bash
# Every contract schema compiles, every example validates against its schema
# (examples/<schema>.<case>.json), and known-bad variants are refused.
set -euo pipefail
cd "$(dirname "$0")/.."
exec node tests/contracts/check.mjs
