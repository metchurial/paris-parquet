# Codecs: JS vs wasm

v26.8.1 (V8 14.6.202.34-node.28), Apple M4 (10 cores), darwin arm64; kernels built with Homebrew clang version 23.1.4. 21 timed runs per cell after 3 warm-up runs.
One-minute load average 4.1 at the start and 4.1 at the end: other work shared the machine.
Milliseconds per page (per chunk on the chunk rows), median / p99. The wasm column includes copying the page into the arena and the result out.
BROTLI's JS column is Node's native DecompressionStream, awaited; Chromium has none, so there the kernel is the only decoder.

## Decoders

| codec | data | page | compressed | JS | wasm | wasm vs JS | wasm MB/s |
|---|---|---:|---:|---:|---:|---:|---:|
| SNAPPY | int64 | 64 KB | 50% | 0.29 / 0.47 | 0.08 / 0.12 | 3.5x | 751 |
| SNAPPY | int64 | 256 KB | 50% | 1.19 / 1.25 | 0.15 / 0.20 | 8.1x | 1700 |
| SNAPPY | int64 | 1024 KB | 50% | 4.62 / 5.10 | 0.57 / 0.59 | 8.2x | 1769 |
| SNAPPY | int64 | chunk (16 x 512 KB) | 50% | 39.06 / 92.03 | 4.42 / 5.42 | 8.8x | 1809 |
| SNAPPY | double | 64 KB | 70% | 0.35 / 0.40 | 0.05 / 0.12 | 7.0x | 1249 |
| SNAPPY | double | 256 KB | 70% | 1.35 / 1.52 | 0.19 / 0.21 | 7.2x | 1335 |
| SNAPPY | double | 1024 KB | 70% | 5.29 / 5.61 | 0.78 / 0.80 | 6.8x | 1284 |
| SNAPPY | double | chunk (16 x 512 KB) | 70% | 42.34 / 43.85 | 6.83 / 8.24 | 6.2x | 1171 |
| SNAPPY | strings | 64 KB | 36% | 0.15 / 0.21 | 0.03 / 0.70 | 5.7x | 2471 |
| SNAPPY | strings | 256 KB | 34% | 0.52 / 0.67 | 0.07 / 0.26 | 7.2x | 3444 |
| SNAPPY | strings | 1024 KB | 33% | 2.11 / 2.22 | 0.46 / 0.49 | 4.6x | 2184 |
| SNAPPY | strings | chunk (16 x 512 KB) | 34% | 18.44 / 20.12 | 4.54 / 4.98 | 4.1x | 1764 |
| LZ4_RAW | int64 | 64 KB | 50% | 0.09 / 0.09 | 0.06 / 0.07 | 1.5x | 1074 |
| LZ4_RAW | int64 | 256 KB | 50% | 0.36 / 0.40 | 0.11 / 0.12 | 3.3x | 2278 |
| LZ4_RAW | int64 | 1024 KB | 50% | 1.43 / 1.47 | 0.45 / 0.59 | 3.2x | 2212 |
| LZ4_RAW | int64 | chunk (16 x 512 KB) | 50% | 10.56 / 10.83 | 3.49 / 3.94 | 3.0x | 2292 |
| LZ4_RAW | double | 64 KB | 64% | 0.09 / 0.21 | 0.02 / 0.03 | 3.8x | 2564 |
| LZ4_RAW | double | 256 KB | 62% | 0.39 / 0.65 | 0.09 / 0.10 | 4.2x | 2697 |
| LZ4_RAW | double | 1024 KB | 62% | 1.57 / 1.60 | 0.39 / 0.42 | 4.0x | 2533 |
| LZ4_RAW | double | chunk (16 x 512 KB) | 62% | 12.71 / 13.15 | 3.01 / 3.40 | 4.2x | 2654 |
| LZ4_RAW | strings | 64 KB | 38% | 0.08 / 0.09 | 0.03 / 0.03 | 2.5x | 1956 |
| LZ4_RAW | strings | 256 KB | 36% | 0.42 / 0.44 | 0.12 / 0.13 | 3.5x | 2053 |
| LZ4_RAW | strings | 1024 KB | 36% | 1.81 / 1.83 | 0.48 / 0.49 | 3.7x | 2072 |
| LZ4_RAW | strings | chunk (16 x 512 KB) | 36% | 15.24 / 15.75 | 3.91 / 4.52 | 3.9x | 2045 |
| LZ4 | int64 | 64 KB | 50% | 0.08 / 0.09 | 0.03 / 0.03 | 3.1x | 2329 |
| LZ4 | int64 | 256 KB | 50% | 0.33 / 0.34 | 0.11 / 0.11 | 3.1x | 2320 |
| LZ4 | int64 | 1024 KB | 50% | 1.37 / 1.75 | 0.43 / 0.44 | 3.2x | 2318 |
| LZ4 | int64 | chunk (16 x 512 KB) | 50% | 10.82 / 11.35 | 3.48 / 3.96 | 3.1x | 2302 |
| LZ4 | double | 64 KB | 63% | 0.09 / 0.09 | 0.02 / 0.03 | 3.8x | 2618 |
| LZ4 | double | 256 KB | 63% | 0.39 / 0.40 | 0.09 / 0.09 | 4.3x | 2755 |
| LZ4 | double | 1024 KB | 62% | 1.61 / 2.05 | 0.37 / 0.38 | 4.4x | 2727 |
| LZ4 | double | chunk (16 x 512 KB) | 62% | 13.05 / 13.41 | 2.95 / 3.65 | 4.4x | 2713 |
| LZ4 | strings | 64 KB | 37% | 0.08 / 0.11 | 0.03 / 0.03 | 2.6x | 1963 |
| LZ4 | strings | 256 KB | 36% | 0.43 / 0.45 | 0.12 / 0.13 | 3.6x | 2065 |
| LZ4 | strings | 1024 KB | 35% | 1.84 / 2.28 | 0.48 / 0.50 | 3.8x | 2076 |
| LZ4 | strings | chunk (16 x 512 KB) | 36% | 15.53 / 17.80 | 3.95 / 4.41 | 3.9x | 2026 |
| ZSTD | int64 | 64 KB | 15% | 0.50 / 2.37 | 0.11 / 0.12 | 4.4x | 549 |
| ZSTD | int64 | 256 KB | 15% | 1.03 / 1.04 | 0.22 / 0.25 | 4.7x | 1133 |
| ZSTD | int64 | 1024 KB | 15% | 4.14 / 4.26 | 0.88 / 0.89 | 4.7x | 1138 |
| ZSTD | int64 | chunk (16 x 512 KB) | 15% | 32.78 / 33.70 | 6.94 / 7.67 | 4.7x | 1152 |
| ZSTD | double | 64 KB | 49% | 0.96 / 1.12 | 0.08 / 0.09 | 12.6x | 821 |
| ZSTD | double | 256 KB | 48% | 2.96 / 3.24 | 0.29 / 0.33 | 10.1x | 853 |
| ZSTD | double | 1024 KB | 66% | 15.16 / 15.84 | 1.15 / 1.17 | 13.2x | 871 |
| ZSTD | double | chunk (16 x 512 KB) | 67% | 123.15 / 125.03 | 9.54 / 10.09 | 12.9x | 838 |
| ZSTD | strings | 64 KB | 25% | 0.66 / 0.72 | 0.05 / 0.05 | 13.2x | 1241 |
| ZSTD | strings | 256 KB | 24% | 1.74 / 2.65 | 0.20 / 0.39 | 8.7x | 1244 |
| ZSTD | strings | 1024 KB | 23% | 6.22 / 7.15 | 0.78 / 0.80 | 7.9x | 1276 |
| ZSTD | strings | chunk (16 x 512 KB) | 23% | 51.87 / 52.26 | 6.86 / 7.33 | 7.6x | 1165 |
| BROTLI | int64 | 64 KB | 15% | 0.22 / 0.29 | 0.17 / 0.18 | 1.3x | 364 |
| BROTLI | int64 | 256 KB | 15% | 0.52 / 1.84 | 0.51 / 0.56 | 1.0x | 491 |
| BROTLI | int64 | 1024 KB | 15% | 1.83 / 2.80 | 2.08 / 2.17 | 0.9x | 482 |
| BROTLI | int64 | chunk (16 x 512 KB) | 15% | 13.60 / 15.22 | 16.26 / 17.10 | 0.8x | 492 |
| BROTLI | double | 64 KB | 46% | 0.21 / 0.27 | 0.25 / 0.27 | 0.8x | 247 |
| BROTLI | double | 256 KB | 45% | 0.73 / 0.80 | 0.93 / 0.95 | 0.8x | 270 |
| BROTLI | double | 1024 KB | 45% | 2.75 / 3.53 | 3.64 / 4.19 | 0.8x | 275 |
| BROTLI | double | chunk (16 x 512 KB) | 45% | 22.39 / 24.13 | 29.15 / 29.81 | 0.8x | 274 |
| BROTLI | strings | 64 KB | 19% | 0.12 / 0.15 | 0.13 / 0.14 | 1.0x | 496 |
| BROTLI | strings | 256 KB | 18% | 0.36 / 0.41 | 0.44 / 0.47 | 0.8x | 571 |
| BROTLI | strings | 1024 KB | 18% | 1.30 / 1.40 | 1.62 / 1.66 | 0.8x | 616 |
| BROTLI | strings | chunk (16 x 512 KB) | 18% | 11.14 / 12.62 | 13.43 / 27.43 | 0.8x | 596 |

## Encoders

ZSTD has no JS encoder; its last column is the size libzstd level 1 gets on the same page.

| codec | data | page | output | JS | wasm | wasm vs JS | wasm MB/s | libzstd -1 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| SNAPPY | int64 | 64 KB | 50% | 0.42 / 0.65 | 0.12 / 0.13 | 3.5x | 520 | - |
| SNAPPY | int64 | 256 KB | 50% | 1.60 / 1.61 | 0.43 / 0.45 | 3.7x | 579 | - |
| SNAPPY | int64 | 1024 KB | 50% | 6.23 / 6.35 | 1.66 / 1.68 | 3.8x | 603 | - |
| SNAPPY | double | 64 KB | 69% | 0.54 / 0.57 | 0.16 / 0.17 | 3.3x | 381 | - |
| SNAPPY | double | 256 KB | 70% | 2.04 / 2.08 | 0.59 / 0.60 | 3.5x | 427 | - |
| SNAPPY | double | 1024 KB | 70% | 7.97 / 8.32 | 2.29 / 2.31 | 3.5x | 436 | - |
| SNAPPY | strings | 64 KB | 36% | 0.26 / 0.33 | 0.08 / 0.09 | 3.4x | 817 | - |
| SNAPPY | strings | 256 KB | 34% | 1.05 / 1.13 | 0.35 / 0.36 | 3.0x | 723 | - |
| SNAPPY | strings | 1024 KB | 33% | 4.30 / 4.83 | 1.58 / 1.73 | 2.7x | 634 | - |
| LZ4_RAW | int64 | 64 KB | 50% | 0.39 / 0.61 | 0.09 / 0.10 | 4.3x | 682 | - |
| LZ4_RAW | int64 | 256 KB | 50% | 1.67 / 1.70 | 0.43 / 0.45 | 3.9x | 578 | - |
| LZ4_RAW | int64 | 1024 KB | 50% | 6.75 / 6.82 | 1.69 / 1.70 | 4.0x | 592 | - |
| LZ4_RAW | double | 64 KB | 64% | 0.50 / 0.54 | 0.15 / 0.16 | 3.4x | 422 | - |
| LZ4_RAW | double | 256 KB | 62% | 2.03 / 2.04 | 0.66 / 0.68 | 3.1x | 381 | - |
| LZ4_RAW | double | 1024 KB | 62% | 8.06 / 8.20 | 2.71 / 2.79 | 3.0x | 369 | - |
| LZ4_RAW | strings | 64 KB | 37% | 0.41 / 0.49 | 0.08 / 0.10 | 5.0x | 763 | - |
| LZ4_RAW | strings | 256 KB | 36% | 1.63 / 1.70 | 0.36 / 0.36 | 4.5x | 696 | - |
| LZ4_RAW | strings | 1024 KB | 36% | 6.50 / 6.62 | 1.53 / 1.91 | 4.3x | 655 | - |
| ZSTD | int64 | 64 KB | 15% | - | 0.46 / 0.47 | - | 136 | 15% |
| ZSTD | int64 | 256 KB | 15% | - | 1.33 / 1.34 | - | 188 | 15% |
| ZSTD | int64 | 1024 KB | 15% | - | 6.36 / 6.38 | - | 157 | 15% |
| ZSTD | double | 64 KB | 48% | - | 0.45 / 0.54 | - | 140 | 49% |
| ZSTD | double | 256 KB | 47% | - | 2.27 / 2.33 | - | 110 | 48% |
| ZSTD | double | 1024 KB | 47% | - | 10.03 / 10.12 | - | 100 | 66% |
| ZSTD | strings | 64 KB | 23% | - | 0.20 / 0.22 | - | 307 | 25% |
| ZSTD | strings | 256 KB | 21% | - | 1.14 / 1.18 | - | 219 | 24% |
| ZSTD | strings | 1024 KB | 21% | - | 4.98 / 5.17 | - | 201 | 23% |

## Small pages

Microseconds per call, median / p99, on string pages. "Routed" is where the page sends a call of that size; a * marks a size it sends to the slower path.

| op | codec | page bytes | JS | wasm | wasm vs JS | routed |
|---|---|---:|---:|---:|---:|---|
| decode | SNAPPY | 64 | 0.1 / 0.2 | 0.1 / 0.1 | 0.9x | js |
| decode | SNAPPY | 128 | 0.3 / 0.3 | 0.2 / 0.2 | 1.5x | wasm |
| decode | SNAPPY | 256 | 0.6 / 2.9 | 0.2 / 0.3 | 2.6x | wasm |
| decode | SNAPPY | 512 | 1.4 / 1.5 | 0.4 / 0.4 | 4.0x | wasm |
| decode | SNAPPY | 1024 | 3.0 / 3.2 | 0.5 / 0.7 | 5.6x | wasm |
| decode | SNAPPY | 2048 | 6.2 / 6.5 | 0.9 / 1.1 | 6.7x | wasm |
| decode | SNAPPY | 4096 | 12.5 / 12.8 | 1.8 / 2.1 | 7.1x | wasm |
| decode | SNAPPY | 8192 | 23.7 / 24.8 | 3.3 / 3.8 | 7.3x | wasm |
| decode | SNAPPY | 16384 | 45.9 / 49.6 | 6.3 / 6.5 | 7.2x | wasm |
| decode | LZ4_RAW | 64 | 0.1 / 0.2 | 0.1 / 0.1 | 0.8x | js |
| decode | LZ4_RAW | 128 | 0.2 / 0.3 | 0.2 / 0.2 | 1.2x | wasm |
| decode | LZ4_RAW | 256 | 0.4 / 0.4 | 0.2 / 0.3 | 1.6x | wasm |
| decode | LZ4_RAW | 512 | 0.7 / 0.8 | 0.3 / 0.4 | 2.1x | wasm |
| decode | LZ4_RAW | 1024 | 1.4 / 1.4 | 0.5 / 0.7 | 2.5x | wasm |
| decode | LZ4_RAW | 2048 | 2.7 / 2.8 | 1.1 / 1.2 | 2.4x | wasm |
| decode | LZ4_RAW | 4096 | 5.3 / 5.5 | 2.2 / 2.7 | 2.5x | wasm |
| decode | LZ4_RAW | 8192 | 10.6 / 11.0 | 4.4 / 5.1 | 2.4x | wasm |
| decode | LZ4_RAW | 16384 | 20.8 / 21.5 | 8.9 / 9.3 | 2.3x | wasm |
| decode | LZ4 | 64 | 0.2 / 0.5 | 0.1 / 0.1 | 1.7x | js * |
| decode | LZ4 | 128 | 0.4 / 0.5 | 0.2 / 0.2 | 2.3x | wasm |
| decode | LZ4 | 256 | 0.6 / 0.7 | 0.2 / 0.3 | 2.8x | wasm |
| decode | LZ4 | 512 | 1.0 / 1.1 | 0.3 / 0.4 | 3.5x | wasm |
| decode | LZ4 | 1024 | 1.9 / 2.0 | 0.5 / 0.7 | 3.5x | wasm |
| decode | LZ4 | 2048 | 3.6 / 4.0 | 0.9 / 1.0 | 3.9x | wasm |
| decode | LZ4 | 4096 | 7.2 / 7.4 | 2.1 / 10.8 | 3.4x | wasm |
| decode | LZ4 | 8192 | 14.4 / 14.8 | 4.4 / 5.2 | 3.2x | wasm |
| decode | LZ4 | 16384 | 26.7 / 28.2 | 8.8 / 10.0 | 3.0x | wasm |
| decode | ZSTD | 64 | 0.2 / 0.3 | 0.1 / 0.1 | 1.6x | wasm |
| decode | ZSTD | 128 | 4.8 / 6.1 | 1.0 / 1.1 | 4.6x | wasm |
| decode | ZSTD | 256 | 6.2 / 6.3 | 1.3 / 1.3 | 4.8x | wasm |
| decode | ZSTD | 512 | 8.3 / 8.4 | 1.6 / 1.7 | 5.1x | wasm |
| decode | ZSTD | 1024 | 13.1 / 13.7 | 1.8 / 1.9 | 7.1x | wasm |
| decode | ZSTD | 2048 | 19.8 / 20.5 | 2.7 / 2.8 | 7.4x | wasm |
| decode | ZSTD | 4096 | 32.8 / 33.7 | 4.3 / 4.4 | 7.6x | wasm |
| decode | ZSTD | 8192 | 59.7 / 61.2 | 7.9 / 8.0 | 7.6x | wasm |
| decode | ZSTD | 16384 | 112.6 / 122.0 | 15.2 / 15.5 | 7.4x | wasm |
| encode | SNAPPY | 64 | 2.8 / 3.3 | 0.9 / 1.0 | 3.1x | wasm |
| encode | SNAPPY | 128 | 3.4 / 3.8 | 1.3 / 1.3 | 2.7x | wasm |
| encode | SNAPPY | 256 | 4.2 / 5.3 | 1.5 / 1.8 | 2.8x | wasm |
| encode | SNAPPY | 512 | 5.5 / 7.9 | 2.0 / 2.6 | 2.7x | wasm |
| encode | SNAPPY | 1024 | 7.4 / 10.9 | 2.5 / 2.7 | 2.9x | wasm |
| encode | SNAPPY | 2048 | 11.8 / 17.0 | 4.1 / 4.3 | 2.9x | wasm |
| encode | SNAPPY | 4096 | 21.2 / 31.2 | 6.4 / 6.6 | 3.3x | wasm |
| encode | SNAPPY | 8192 | 37.6 / 41.0 | 10.4 / 11.3 | 3.6x | wasm |
| encode | SNAPPY | 16384 | 70.2 / 73.0 | 19.1 / 20.8 | 3.7x | wasm |
| encode | LZ4_RAW | 64 | 2.7 / 3.0 | 0.9 / 0.9 | 3.1x | wasm |
| encode | LZ4_RAW | 128 | 3.5 / 4.0 | 1.2 / 1.2 | 2.9x | wasm |
| encode | LZ4_RAW | 256 | 4.2 / 6.6 | 1.4 / 1.5 | 2.9x | wasm |
| encode | LZ4_RAW | 512 | 5.8 / 8.0 | 1.9 / 1.9 | 3.1x | wasm |
| encode | LZ4_RAW | 1024 | 8.0 / 12.0 | 2.7 / 2.8 | 3.0x | wasm |
| encode | LZ4_RAW | 2048 | 15.0 / 19.8 | 3.9 / 4.0 | 3.8x | wasm |
| encode | LZ4_RAW | 4096 | 29.6 / 116.0 | 6.1 / 6.2 | 4.8x | wasm |
| encode | LZ4_RAW | 8192 | 52.6 / 57.6 | 10.2 / 11.0 | 5.2x | wasm |
| encode | LZ4_RAW | 16384 | 103.4 / 110.2 | 18.2 / 18.8 | 5.7x | wasm |
