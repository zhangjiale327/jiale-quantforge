#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
mkdir -p dist
cp index.html styles.css engine.js app.js dist/
