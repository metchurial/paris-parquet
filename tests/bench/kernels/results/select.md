# A percentile's values: radix selection in the order kernels against a JS sort

`node tests/bench/kernels/select.mjs`, headless Chromium and WebKit (Playwright) from file://, Apple M4. Load average 13.0 at the start, 10.8 at the end.

Median ms per call of 15 samples after two untimed (a sample is enough calls for 262,144 values, since a page from file:// may time to a whole ms). *JS* sorts a copy of the values with the comparator and reads the two places a median
lies between (the JS path PERCENTILE_CONT, PERCENTILE_DISC and the builder's percentiles take below the kernel's threshold); *kernel* stages the values in an
order-kernel instance and runs order_select (expressions/select.js selectRows, one instance serving a task's calls, as a query's
groups are). Every case gave the same answer both ways.

| browser | values | n | JS ms | kernel ms | speedup |
|---|---|---:|---:|---:|---:|
| chromium | first call of a task (4,096 doubles) | | | 0.300 | |
| chromium | double | 1,024 | 0.119 | 0.042 | 2.8x |
| chromium | double | 4,096 | 0.620 | 0.073 | 8.4x |
| chromium | double | 8,192 | 1.381 | 0.094 | 14.7x |
| chromium | double | 16,384 | 3.000 | 0.150 | 20.0x |
| chromium | double | 32,768 | 6.600 | 0.238 | 27.8x |
| chromium | double | 65,536 | 14.975 | 0.400 | 37.4x |
| chromium | double | 131,072 | 34.450 | 0.750 | 45.9x |
| chromium | double | 1,048,576 | 353.700 | 6.000 | 59.0x |
| chromium | text | 1,024 | 0.114 | 0.063 | 1.8x |
| chromium | text | 4,096 | 0.597 | 0.194 | 3.1x |
| chromium | text | 8,192 | 1.375 | 0.350 | 3.9x |
| chromium | text | 16,384 | 3.269 | 0.719 | 4.5x |
| chromium | text | 32,768 | 7.263 | 1.388 | 5.2x |
| chromium | text | 65,536 | 15.275 | 2.950 | 5.2x |
| chromium | text | 131,072 | 35.500 | 7.100 | 5.0x |
| chromium | text | 1,048,576 | 364.900 | 46.700 | 7.8x |
| webkit | first call of a task (4,096 doubles) | | | 1.000 | |
| webkit | double | 1,024 | 0.074 | 0.039 | 1.9x |
| webkit | double | 4,096 | 0.406 | 0.063 | 6.5x |
| webkit | double | 8,192 | 0.938 | 0.094 | 10.0x |
| webkit | double | 16,384 | 2.375 | 0.125 | 19.0x |
| webkit | double | 32,768 | 5.000 | 0.250 | 20.0x |
| webkit | double | 65,536 | 10.750 | 0.250 | 43.0x |
| webkit | double | 131,072 | 23.000 | 1.000 | 23.0x |
| webkit | double | 1,048,576 | 222.000 | 5.000 | 44.4x |
| webkit | text | 1,024 | 0.098 | 0.063 | 1.6x |
| webkit | text | 4,096 | 0.531 | 0.203 | 2.6x |
| webkit | text | 8,192 | 1.219 | 0.406 | 3.0x |
| webkit | text | 16,384 | 2.938 | 0.750 | 3.9x |
| webkit | text | 32,768 | 6.125 | 1.500 | 4.1x |
| webkit | text | 65,536 | 14.750 | 3.000 | 4.9x |
| webkit | text | 131,072 | 31.500 | 6.500 | 4.8x |
| webkit | text | 1,048,576 | 497.000 | 50.000 | 9.9x |
The first call of a task opens the instance the task's other calls share (a query's groups); a percentile alone in its query
pays it. expressions/select.js SELECT_KERNEL_MIN is 16,384 values: from there the kernel is faster in both browsers with that
opening counted; below it a JS sort costs a few ms at most.

