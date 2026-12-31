#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
mkdir -p dist/strategies
cp market.html market-data.js market-ui.js market.css dist/
cp index.html styles.css engine.js market-cache.js binance.js market-picker.js studio.js app.js robot.html robot.css robot-ui.js position-ui.js dist/
cp strategies/*.js dist/strategies/
