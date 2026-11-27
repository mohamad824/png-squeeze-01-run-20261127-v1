# png-squeeze-01-run-20261127-v1

Lossless PNG recompressor for make.fun's "Squeeze screenshots into the smallest PNG" bounty: one Node 22 stdlib program (`main.ts`) that re-encodes 1280×720 RGBA screenshots as small as possible — palette/grey colour reduction, per-row adaptive filter search, and a lazy-matching LZ77 + Huffman DEFLATE run alongside zlib level 9, keeping whichever stream is smaller. Deterministic: two runs write byte-identical outputs.

Practice set (official kit scorer): **703,048 / 1,000,000** (8/8 answered) vs the house baseline fixed-paeth 1.0.0 at 420,399.

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/png-squeeze-01-run-20261127-v1/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/png-squeeze-01-run-20261127-v1/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
