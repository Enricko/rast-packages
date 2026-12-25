# Third-party notices — RAST AI

RAST AI is built on RAST's library (MIT License, Copyright (c) 2026 Enricko
Putra Hartono and RAST contributors). The Rust crates and frontend packages it
is built with are the ones RAST lists in its
[THIRD-PARTY-LICENSES.md](https://github.com/Enricko/rast/blob/main/docs/THIRD-PARTY-LICENSES.md)
for the RAST commit pinned in `Cargo.toml`.

The built-in model prices (`src/prices.rs`) are taken from 9router's price
table (`open-sse/providers/pricing.js`, <https://github.com/decolua/9router>),
MIT License, Copyright (c) 2024-2026 decolua and contributors; the Claude
prices are Anthropic's published ones.

The provider logos (`ui/logos.ts`) are taken from Lobe Icons
(`@lobehub/icons-static-svg` 1.106.0, <https://github.com/lobehub/lobe-icons>),
MIT License, Copyright (c) 2023 LobeHub. The logos are trademarks of their
owners and only name each provider.

The text of PDFs is read with pdf-extract and the crates it needs, which RAST's
own list does not have:

- adobe-cmap-parser 0.4.1, MIT, Copyright (c) Jeff Muizelaar (<https://github.com/jrmuizel/adobe-cmap-parser>)
- block-padding 0.3.3, MIT OR Apache-2.0, Copyright (c) RustCrypto Developers (<https://github.com/RustCrypto/utils>)
- cbc 0.1.2, MIT OR Apache-2.0, Copyright (c) RustCrypto Developers (<https://github.com/RustCrypto/block-modes>)
- cff-parser 0.2.0, MIT OR Apache-2.0, Copyright (c) Evgeniy Reizner, Jeff Muizelaar (<https://github.com/jrmuizel/cff-parser>)
- core_detect 1.0.0, MIT/Apache-2.0, Copyright (c) Thom Chiovoloni (<https://github.com/thomcc/core_detect>)
- ecb 0.1.2, MIT, Copyright (c) RustCrypto Developers, magic-akari (<https://github.com/magic-akari/ecb>)
- encoding_rs 0.8.44, (Apache-2.0 OR MIT) AND BSD-3-Clause, Copyright (c) Henri Sivonen (<https://github.com/hsivonen/encoding_rs>)
- euclid 0.20.14, MIT / Apache-2.0, Copyright (c) The Servo Project Developers (<https://github.com/servo/euclid>)
- lopdf 0.42.0, MIT, Copyright (c) Junfeng Liu, Emulator (<https://github.com/J-F-Liu/lopdf.git>)
- md-5 0.10.6, MIT OR Apache-2.0, Copyright (c) RustCrypto Developers (<https://github.com/RustCrypto/hashes>)
- multiversion_no_op 1.0.0, Apache-2.0 OR MIT, Copyright (c) Henri Sivonen (<https://github.com/hsivonen/multiversion_no_op>)
- nom 8.0.0, MIT, Copyright (c) contact@geoffroycouprie.com (<https://github.com/rust-bakery/nom>)
- pdf-extract 0.12.1, MIT, Copyright (c) Jeff Muizelaar (<https://github.com/jrmuizel/pdf-extract>)
- pom 1.1.0, MIT, Copyright (c) Junfeng Liu (<https://github.com/J-F-Liu/pom.git>)
- postscript 0.14.1, Apache-2.0/MIT, Copyright (c) Ivan Ukhov (<https://github.com/bodoni/postscript>)
- rangemap 1.10.0, MIT/Apache-2.0, Copyright (c) Jeff Parsons (<https://github.com/jeffparsons/rangemap>)
- simdutf8 0.1.5, MIT OR Apache-2.0, Copyright (c) Hans Kratz (<https://github.com/rusticstuff/simdutf8>)
- ttf-parser 0.25.1, MIT OR Apache-2.0, Copyright (c) Caleb Maclennan, Laurenz Stampfl, Yevhenii Reizner, خالد حسني (Khaled Hosny) (<https://github.com/harfbuzz/ttf-parser>)
- type1-encoding-parser 0.1.1, MIT, Copyright (c) Jeff Muizelaar (<https://github.com/jrmuizel/type1-encoding-parser>)
- weezl 0.1.12, MIT OR Apache-2.0, Copyright (c) The image-rs Developers (<https://github.com/image-rs/weezl>)
