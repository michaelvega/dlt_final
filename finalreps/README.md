# Generated structures from the perovskite RSI climb

Every POSCAR Claude Sonnet 5.5 wrote during the 23-epoch run
(see `experiments/perovskite-rsi/REPORT.md`), exported from
`experiments/perovskite-rsi/perovskite-rsi.db`.

```
finalreps/epoch<N>/training/<input>-<B><X>.vasp   24 train rows, written with the rules accepted before epoch N
finalreps/epoch<N>/holdout/<input>-<B><X>.vasp    12 holdout rows, written with epoch N's candidate rules
```

`<input>` is the input group from `data/perovskite-sft.csv` (e.g. `623-PbCl` = input 623, Pb, Cl).

`index.csv` lists every reply with its SMILES, B, X, checker reward (0–1) and
whether the structure is valid. Replies with no POSCAR (empty or cut off,
reward 0) have no file and are marked in the `note` column.

The final rules are epoch 22's: `epoch22/holdout/` holds the structures
written with them.
