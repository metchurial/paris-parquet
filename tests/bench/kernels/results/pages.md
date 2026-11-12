# Page kernels: column chunks into column batches, against the JS decoder

Node v26.8.1, Apple M4, Homebrew clang version 23.1.4. One chunk of 500,000 rows per case, UNCOMPRESSED, 1 MB pages; ms per chunk, median / p99 of 15 runs after two warm-ups. Load average 3.3 at start, 3.4 at end.

Decode includes what the page does with the result: the JS rows (readColumnChunk + assemble), or the batch's rows (readColumnChunkBatch + rowsFromBatch). "Read all" reads every row back once through rowsReader, which is where text and converted values in a batch pay their decoding; the last column is decode plus read all, JS over kernel.

| case | encodings | JS | wasm scalar | wasm SIMD | decode speed-up | read all, JS rows | read all, batch | decode + read all |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| int32 plain | PLAIN/RLE | 5.19 / 11.20 | 0.42 / 0.88 | 0.37 / 0.54 | 14.1x | 0.20 / 0.91 | 0.37 / 0.57 | 7.3x |
| int32 dictionary | PLAIN/RLE_DICTIONARY/RLE | 5.30 / 8.51 | 0.86 / 0.89 | 0.54 / 2.44 | 9.8x | 0.63 / 0.64 | 0.69 / 0.70 | 4.8x |
| int32 delta | DELTA_BINARY_PACKED/RLE | 13.09 / 14.95 | 1.05 / 1.15 | 0.98 / 2.38 | 13.4x | 0.64 / 0.94 | 0.70 / 1.27 | 8.2x |
| int64 plain | PLAIN/RLE | 9.93 / 12.45 | 2.05 / 4.35 | 1.94 / 2.49 | 5.1x | 0.76 / 1.02 | 0.83 / 1.26 | 3.9x |
| int64 delta | DELTA_BINARY_PACKED/RLE | 22.30 / 25.68 | 2.50 / 2.59 | 2.33 / 2.36 | 9.6x | 0.75 / 0.76 | 0.81 / 0.82 | 7.3x |
| double plain | PLAIN/RLE | 4.86 / 7.68 | 0.44 / 0.76 | 0.50 / 1.73 | 9.6x | 0.76 / 0.79 | 0.81 / 0.83 | 4.3x |
| double plain, 1/5 null | PLAIN/RLE | 10.17 / 18.53 | 3.03 / 3.49 | 2.87 / 2.93 | 3.5x | 1.38 / 1.69 | 2.33 / 2.62 | 2.2x |
| double byte stream split | BYTE_STREAM_SPLIT/RLE | 14.36 / 24.97 | 1.00 / 1.27 | 0.50 / 6.06 | 28.7x | 2.45 / 3.07 | 2.96 / 3.60 | 4.9x |
| float plain | PLAIN/RLE | 10.78 / 24.72 | 0.37 / 0.42 | 0.33 / 0.56 | 32.9x | 2.47 / 2.59 | 2.93 / 3.10 | 4.1x |
| boolean | PLAIN/RLE | 9.16 / 16.04 | 2.88 / 5.94 | 2.53 / 2.63 | 3.6x | 2.40 / 2.44 | 2.99 / 3.06 | 2.1x |
| text plain (short) | PLAIN/RLE | 55.92 / 68.27 | 7.93 / 11.79 | 7.92 / 10.21 | 7.1x | 2.41 / 2.49 | 28.09 / 28.33 | 1.6x |
| text plain (60 bytes) | PLAIN/RLE | 59.30 / 73.33 | 16.68 / 23.08 | 9.82 / 13.67 | 6.0x | 2.91 / 3.76 | 34.17 / 36.40 | 1.4x |
| text delta length | DELTA_LENGTH_BYTE_ARRAY/RLE | 65.40 / 76.21 | 8.91 / 14.73 | 8.36 / 9.95 | 7.8x | 2.28 / 2.31 | 28.40 / 31.30 | 1.8x |
| text dictionary (codes) | PLAIN/RLE_DICTIONARY/RLE | 7.16 / 8.52 | 4.44 / 4.81 | 3.93 / 6.77 | 1.8x | 2.77 / 2.96 | 2.81 / 3.20 | 1.5x |
| decimal(12,2) int64 | PLAIN/RLE | 48.97 / 61.17 | 0.49 / 0.59 | 0.62 / 0.67 | 78.8x | 2.34 / 2.39 | 22.48 / 23.50 | 2.2x |
| decimal(30,4) fixed | PLAIN/RLE | 118.88 / 163.77 | 3.22 / 4.54 | 3.66 / 6.98 | 32.5x | 3.00 / 5.14 | 21.20 / 29.85 | 4.9x |
| date | PLAIN/RLE | 13.63 / 20.86 | 0.39 / 0.47 | 0.42 / 1.28 | 32.1x | 2.55 / 2.87 | 4.43 / 12.23 | 3.3x |
| timestamp | PLAIN/RLE | 18.71 / 28.13 | 0.67 / 1.04 | 0.46 / 10.15 | 40.5x | 2.35 / 2.80 | 6.13 / 6.70 | 3.2x |
Small chunks (`--rows 100` and `--rows 2000`, 41 runs, same machine): the kernel's decode median was at least the JS
decoder's in every case, from 1.0x (100 rows of dictionary text) to 10x (100 rows of decimal(30,4)), and 1.7x to 27x
at 2,000 rows. So the page sends every chunk the kernels take through them; there is no size below which JS is used.

Where the batch is not faster, said plainly: reading every row back costs more from a batch than from the JS rows
for text and converted values (decimals, dates, timestamps, nulls), because the batch converts a row when it is
read where the JS decoder converted it once while decoding. Decode plus one full read still favours the kernel in
every case here (1.4x for 60-byte text, the narrowest); a consumer that reads the same text rows many times pays
the conversion each time (the builder's sort decodes each row once per sort for that reason).
