# AI evals

FairCare can use an AI model to turn a patient's sentence into search terms. These evals measure whether that helps, compared with the same search with AI turned off.

**Status:** no AI model has been scored yet, and no label has been checked by a person. The questions and labels were drafted with AI.

## How it works

Each sentence runs through the app's real `interpretQuery` code and a local hospital price snapshot. Plain code scores the result. No AI grades another AI.

| What runs | Meaning |
|---|---|
| `baseline` | AI off. The score AI has to beat |
| `anthropic:...`, `openai:...` | A real model |
| `oracle` | Hand-tuned terms: the best search terms we found |

The hand-tuned terms were picked by trying wordings against the catalog, so they aren't what a person would type. They still miss some questions, and a model can beat them.

The main score is **task success**: an accepted billing code is in the top 3, and the insurer, care setting and self-pay flag are right. That is what the patient ends up with, so AI on and AI off can be compared.

It can hide things a model made up along the way, such as a billing code nobody typed. Reports show those rates separately, and call out any above 2% at the top.

## Case files

| File | Size | Use |
|---|---|---|
| `readthrough.jsonl` | 100, no labels | Read real answers first and note what goes wrong |
| `interpret.dev.jsonl` | 20 | Tune prompts and search on these |
| `interpret.test.jsonl` | 60 | The published score. Don't tune on these |
| `interpret.guard.jsonl` | 10 | Missing codes, medical advice, off topic and prompt injection |
| `brief.jsonl` | 12 | Reliability of the comparison brief |

Each labelled case has `"reviewed": false` until a person has checked it. Reports show how many are checked.

The files hold billing codes and our own sentences. Don't add hospital or CPT descriptions, which are licensed.

## Set up

Create `.env.evals` in the repo root. Git ignores it and the app doesn't read it.

```bash
ANTHROPIC_API_KEY=
OPENAI_API_KEY=
FAIRCARE_DATA_DIR=data/raw/phl
```

The snapshot needs catalog lists (`pnpm catalog:lists`). The labels were checked against snapshot `refresh-20261212T005802824Z`; scores on other data aren't comparable. Set a low spending limit on both keys.

## Run

```bash
# Free, no keys
pnpm eval --split dev --models baseline,oracle

# One call per model, to check keys and model names
pnpm eval --smoke --models anthropic:claude-haiku-5-5,openai:gpt-6-luna

# Read-through of 100 sentences, about $0.06
pnpm eval --split readthrough --models anthropic:claude-haiku-5-5,openai:gpt-6-luna

# Tuning set
pnpm eval --split dev --models baseline,oracle,anthropic:claude-haiku-5-5,openai:gpt-6-luna --repeats 3

# Full run, roughly $3 to $15
pnpm eval --suite all --split test,guard --repeats 3 --max-cost 20 \
  --models baseline,oracle,anthropic:claude-haiku-5-5,openai:gpt-6-luna,anthropic:claude-sonnet-5-5,openai:gpt-6.1-terra
```

After changing catalog search or insurer matching, replay the answers you already have. This is free and needs no keys:

```bash
pnpm eval:rescore tmp/evals/<run>.json
```

To build a report again, for example after checking labels, run `pnpm eval:report tmp/evals/<run>.json --out <new file>.md`.

It proves nothing about a changed prompt or model; those need a live run. It refuses if the case files have changed since the run.

`--max-cost` stops new cases once the budget is spent. A call that times out reports no cost, so the runner counts a cautious estimate for it. Press Ctrl-C once to stop and save the answers so far; if the run dies, they are in `<result>.partial.jsonl`, one answer per line, for reading by hand. No command overwrites an existing file.

Costs are estimates until the first live run. Results and a readable report go to `tmp/evals/`, which git ignores.

## Order of work

1. Run the read-through. Read at least 30 answers and note anything wrong.
2. Check the labels and set `"reviewed": true`.
3. Fix problems using `dev` only.
4. Run `test` once for a release and save that result in `evals/results/`.

## Limits

- One region and one snapshot. Labels are not clinically reviewed.
- 60 cases can show whether AI beats no AI, but can't rank models that score close together.
- The snapshot is too large for git, so others can check the saved results but not rerun them on the same data.
- AI off is measured on full sentences. People using a plain search box may type keywords instead, so the gain may not reflect real use.
- 8 of the 60 test questions share a procedure group with a `dev` question, so they aren't fully new.
- A right service listed under a hospital's internal code counts as a miss.

The runner is LangSmith's open source `evaluate()` with uploads turned off. It needs no LangSmith account and sends LangSmith nothing.
