#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
rustc --edition 2021 --crate-type cdylib --target wasm32-unknown-unknown -C panic=abort -C opt-level=3 -C strip=symbols rust/charts.rs -o public/assets/charts.wasm
