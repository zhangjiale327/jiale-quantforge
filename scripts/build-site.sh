#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
mkdir -p dist/strategies
cp index.html styles.css engine.js binance.js studio.js app.js dist/
cp strategies/*.js dist/strategies/
