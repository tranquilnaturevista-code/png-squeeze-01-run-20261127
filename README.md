[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/tranquilnaturevista-code/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/tranquilnaturevista-code/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze — Lossless Screenshot Re-encoder

Entry for the [make.fun bounty "Squeeze screenshots into the smallest PNG,
27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127):
one program, `main.ts`, that answers all 8 instances of a set in one run —
each a 1280×720 RGBA screenshot — writing each back as a PNG that decodes
pixel-for-pixel identically (including the colour of fully transparent
pixels) in as few bytes as possible.

## How it works

`main.ts` (Node 22, built-ins only, no dependencies) runs the same
deterministic pipeline for every instance — no clock, no randomness, so two
executions write byte-identical output:

1. **Decode** the stored input PNG (zlib inflate + PNG unfilter, all five
   filters, all accepted colour types) to RGBA.
2. **Analyse** the image: whether every pixel is opaque, whether every
   pixel is grey, and its colours when there are at most 256.
3. **Choose the smallest exact representation**, screened the way the
   kit's scale compressor screens — plus brute force:
   - a **palette** (colour type 3, transparent entries first so tRNS stays
     short) when the image has at most 256 colours, in count order and in
     luminance order;
   - **grey** (type 0) or **grey+alpha** (type 4) when every pixel is grey;
   - **RGB** (type 2) when opaque, **RGBA** (type 6) otherwise;
   - a single fully-transparent value is keyed by **tRNS** instead of an
     alpha channel whenever the image allows it.
4. **Filter each row on its own**: every row tries all five filters and
   keeps the best by minimum-sum, by fewest distinct byte pairs, or by
   brute force (each trial row deflated at level 4 against the 32 KiB
   written before it). The screen weighs every form × filter choice with
   a level-6 zlib stream and keeps the smallest, PLTE/tRNS overhead
   included.
5. **Deflate the winner twice over**: at level 9 (default and filtered
   strategies) and level 6 with zlib, and — in two tiers — with an
   optimal-parse deflate of its own: a hash-chain longest-match finder
   (4-byte and 8-byte chains), a shortest-path parse under Huffman bit
   costs, and a dynamic Huffman block. The tiers win on different data
   (measured on the practice set and a second generated set): where
   zlib's best stream is still over ~2.8% of the filtered size (noisy /
   photo-like data) a short-chain, 2-pass parse wins big (94–98% of
   zlib-9) and beats longer chains, which find longer but farther matches
   the parse then mis-prices; where the ratio is at or under ~2.8% the
   short-chain parse loses to zlib, but a 3-pass, chain-1024 parse wins
   on small (≤ 1 MB filtered) data — palette and grey forms — at 2–6 s
   a file. Large, low-ratio data is left to zlib: the 3-pass parse
   would cost 12–22 s a file for ~1% there. The smallest stream wins,
   so the optimal parse can only help. Block splitting was tried and
   rejected: splitting the stream into 128/256 KB blocks with separate
   Huffman tables is a wash overall (it wins on the most heterogeneous
   instance, loses on the rest), and extra palette orderings
   (luminance, RGB-lexicographic, greedy nearest-neighbour) do not beat
   count order on the flat instances.
   The output PNG holds only IHDR, PLTE, tRNS, IDAT and IEND (bit depth
   8, non-interlaced).

## Reproduce

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and
writes `/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`), creating the
output directories itself.

## Verification

On the kit's practice set (8 instances), the program answers all 8 exactly
and scores **718,969** with the kit scorer (`passed: 1, answered: 8`),
against **420,399** for the house baseline fixed-paeth 1.0.0 on the same
set — while the scale compressor itself scores 666,667 by construction.
Per-instance practice sizes (bytes) vs baseline:

| instance | theme | this entry | fixed-paeth | scale |
|----------|-------|-----------:|------------:|------:|
| i001 | flat  |     12,130 |      25,099 | 13,547 |
| i002 | rich  |     52,273 |      59,994 | 55,063 |
| i003 | alpha |    102,756 |     107,297 | 107,892 |
| i004 | grey  |     99,847 |     159,860 | 110,521 |
| i005 | flat  |     16,354 |      30,157 | 18,669 |
| i006 | rich  |    174,458 |     203,550 | 185,295 |
| i007 | alpha |     60,890 |      78,176 | 64,285 |
| i008 | grey  |     24,315 |      44,018 | 26,807 |

The entry was also run on a second, independently generated set (same
generator, different seed): **728,512** against a 463,497 baseline there
(the previous version scored 712,149 on that set, so the two-tier
optimal-parse improvement generalises — it is not fitted to the practice
set). The whole practice set runs in ~38 seconds on one CPU (second set
~43 seconds), inside the 60-second wall budget for 8 instances, with a
~17-second margin on the slowest set measured. Two runs over the practice
set write byte-identical outputs (verified with sha256).
