"""Judges that only exist as Python packages, run over the benchmark's comparisons.

    uv venv .venv && uv pip install --python .venv/bin/python "laya[serve]" "gliner2[local]"
    .venv/bin/python eval/judge-bench/py_judges.py gliner            # fastino/GLiNER2.5-Decide
    .venv/bin/python eval/judge-bench/py_judges.py gliner-short      # the same, shown only the two statements
    .venv/bin/python eval/judge-bench/py_judges.py laya-vega         # laya.Agent(), 0.8B reader
    .venv/bin/python eval/judge-bench/py_judges.py laya-vega-4b      # laya.Agent(vegaml="4b")

Writes results/judges/py_<name>.jsonl in the format judge.ts writes, so report.ts
scores them like any other judge (`--judges py:gliner`). Keep the virtual
environment outside this repository. Models that speak `/v1/systemone` over HTTP
(Ollama's, `laya-serve`) need no script: judge.ts calls them as `s1:<model>@<port>`.
"""
import datetime
import json
import pathlib
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent.parent
KINDS = ["same", "supersedes", "refines", "contradicts", "unrelated"]
CRITERIA = {
    "same": "The new one says what the existing one already says, or only a part of it. Nothing added.",
    "supersedes": "The new one replaces the existing one: same question, both cannot hold, and the new one is the later state after a deliberate change.",
    "refines": "The new one adds detail, a condition or an exception. Both still hold.",
    "contradicts": "They conflict, but nothing shows the new one is a deliberate change.",
    "unrelated": "About different things, even if they mention the same file or term.",
}
QUESTION = "How does the existing item stand now that the new knowledge exists?"


def rules() -> str:
    """The judge's rules, read from the source so they cannot drift from what the other judges get."""
    script = "import('./src/extract/prompt.ts').then(m => process.stdout.write(m.RELATION_RULES))"
    return subprocess.run(["node", "-e", script], cwd=REPO, capture_output=True, text=True, check=True).stdout


def incoming_text(incoming: dict) -> str:
    lines = ["New knowledge:", f"[{incoming['kind']}] {incoming['statement']}"]
    if incoming.get("rationale"):
        lines.append(f"Rationale: {incoming['rationale'][:600]}")
    if incoming.get("appliesTo"):
        lines.append(f"Applies to: {', '.join(incoming['appliesTo'])}")
    if incoming.get("narrative"):
        lines.append(f"How it was recorded: {incoming['narrative'][:800]}")
    if incoming.get("request"):
        lines.append(f"The user request being worked on: {incoming['request'][:600]}")
    return "\n".join(lines)


def item_text(candidate: dict) -> str:
    recorded = "earlier in the same session" if candidate["sameSession"] else datetime.datetime.fromtimestamp(candidate["createdAt"] / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
    lines = [f'<item id="{candidate["id"]}" kind="{candidate["kind"]}" recorded="{recorded}">', candidate["statement"]]
    if candidate.get("rationale"):
        lines.append(f"Rationale: {candidate['rationale'][:400]}")
    lines.append("</item>")
    return "\n".join(lines)


def gliner():
    from gliner2 import AutoExtractor

    model = AutoExtractor.from_pretrained("fastino/GLiNER2.5-Decide")

    def ask(comparison: dict) -> list:
        new = incoming_text(comparison["incoming"])
        verdicts = []
        # The model labels one text, so each pair is its own call.
        for candidate in comparison["candidates"]:
            text = f"{new}\n\nExisting knowledge:\n{item_text(candidate)}"
            out = model.classify_text(text, {"relation": {"labels": CRITERIA}}, include_confidence=True)
            answer = out.get("relation")
            if isinstance(answer, list):
                answer = answer[0] if answer else None
            label = answer.get("label") if isinstance(answer, dict) else answer
            confidence = float(answer.get("confidence", 0)) if isinstance(answer, dict) else 0.0
            if label in KINDS:
                verdicts.append({"id": candidate["id"], "relation": label, "confidence": max(0.0, min(1.0, confidence))})
        return verdicts

    return ask


SHORT_CRITERIA = {
    "same": "The new one repeats the existing one and adds nothing.",
    "supersedes": "The new one replaces the existing one. Both cannot hold.",
    "refines": "The new one adds detail to the existing one. Both hold.",
    "contradicts": "They conflict, and it is not clear which holds.",
    "unrelated": "They are about different things.",
}


def gliner_short():
    """The two statements only: the encoder was trained on inputs of at most 512 tokens."""
    from gliner2 import AutoExtractor

    model = AutoExtractor.from_pretrained("fastino/GLiNER2.5-Decide")

    def ask(comparison: dict) -> list:
        verdicts = []
        for candidate in comparison["candidates"]:
            recorded = "earlier in the same session" if candidate["sameSession"] else "in an earlier session"
            text = f"New knowledge: {comparison['incoming']['statement'][:500]}\nExisting knowledge, recorded {recorded}: {candidate['statement'][:500]}"
            out = model.classify_text(text, {"relation": {"labels": SHORT_CRITERIA}}, include_confidence=True)
            answer = out.get("relation")
            if isinstance(answer, list):
                answer = answer[0] if answer else None
            label = answer.get("label") if isinstance(answer, dict) else answer
            confidence = float(answer.get("confidence", 0)) if isinstance(answer, dict) else 0.0
            if label in KINDS:
                verdicts.append({"id": candidate["id"], "relation": label, "confidence": max(0.0, min(1.0, confidence))})
        return verdicts

    return ask


def laya_vega(reader=None):
    import laya

    agent = laya.Agent(vegaml=reader) if reader else laya.Agent()
    guidance = rules()

    def ask(comparison: dict) -> list:
        state = f"{guidance}\n\n{incoming_text(comparison['incoming'])}"
        questions = {
            f"item_{c['id']}": {"type": "choice", "instructions": f"Existing knowledge:\n{item_text(c)}\n\n{QUESTION}", "criteria": CRITERIA}
            for c in comparison["candidates"]
        }
        answers = agent.predict(state, questions)["answers"]
        verdicts = []
        for candidate in comparison["candidates"]:
            answer = answers.get(f"item_{candidate['id']}") or {}
            label = answer.get("choice")
            if label in KINDS:
                verdicts.append({"id": candidate["id"], "relation": label, "confidence": float((answer.get("probabilities") or {}).get(label, 0))})
        return verdicts

    return ask


JUDGES = {"gliner": gliner, "gliner-short": gliner_short, "laya-vega": laya_vega, "laya-vega-4b": lambda: laya_vega("4b")}

if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    limit = int(sys.argv[sys.argv.index("--limit") + 1]) if "--limit" in sys.argv else None
    if limit is not None:
        args = [a for a in args if a != str(limit)]
    if len(args) != 1 or args[0] not in JUDGES:
        sys.exit(f"usage: py_judges.py {'|'.join(JUDGES)} [--limit n]")
    name = args[0]
    out = HERE / "results" / "judges" / f"py_{name}.jsonl"
    done = set()
    if out.exists():
        done = {json.loads(line)["comparison"] for line in out.read_text().splitlines() if line and "error" not in json.loads(line)}
    everything = json.loads((HERE / "data" / "dataset.json").read_text())["comparisons"]
    constructed = HERE / "data" / "constructed.jsonl"  # written by construct.ts
    if constructed.exists():
        everything += [json.loads(line) for line in constructed.read_text().splitlines() if line]
    comparisons = [c for c in everything if c["candidates"] and c["id"] not in done]
    if limit is not None:
        comparisons = comparisons[:limit]
    print(f"py:{name}: {len(done)} answered, {len(comparisons)} to ask", file=sys.stderr)
    ask = JUDGES[name]()
    with out.open("a") as file:
        for n, comparison in enumerate(comparisons):
            started = time.time()
            try:
                row = {"comparison": comparison["id"], "ms": 0, "verdicts": ask(comparison), "usd": 0}
            except Exception as error:  # recorded and retried on the next run, like judge.ts
                row = {"comparison": comparison["id"], "ms": 0, "verdicts": [], "error": str(error)[:300]}
            row["ms"] = round((time.time() - started) * 1000)
            file.write(json.dumps(row) + "\n")
            file.flush()
            if (n + 1) % 50 == 0:
                print(f"py:{name}: {n + 1}/{len(comparisons)}", file=sys.stderr)
    print(f"py:{name}: done", file=sys.stderr)
