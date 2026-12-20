# Synthetic standalone WebAssembly backend fixture

This package ships a standalone core WebAssembly module (`backend.wasm`) with zero imports, an exported 32-bit linear `memory` bounded to 2 MiB (32 pages), and no JavaScript wrapper. It implements the same Kiroshi backend contract `1.0` conformance modes as [`../synthetic-js-plugin`](../synthetic-js-plugin/package.json).

## Reproducible build command

```sh
rustc --edition=2021 --target wasm32-unknown-unknown --crate-type=cdylib -C opt-level=z -C strip=symbols -C link-arg=--max-memory=2097152 src/lib.rs -o backend.wasm
```
