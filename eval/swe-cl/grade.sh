#!/bin/bash
# grade.sh <work> <label> [instance_id ...] — grade a run's predictions with the SWE-bench harness (SWE-bench Verified).
# The label "gold" grades the reference fixes of the listed instances, or of every task in sequences.json.
# The harness runs in an isolated, uv-managed Python so packages installed elsewhere cannot leak in.
set -euo pipefail
work="$1"; label="$2"; shift 2
dir="$work/runs/$label"
mkdir -p "$dir"
cd "$dir"
ids=("$@")
if [ "$label" = gold ]; then
  [ ${#ids[@]} -gt 0 ] || ids=($(node -e 'for (const s of require(process.argv[1])) for (const t of s.tasks) console.log(t.instance_id)' "$work/sequences.json"))
  predictions=gold
else
  node -e 'const fs = require("fs"); const dir = "predictions"; fs.writeFileSync("predictions.jsonl", fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => fs.readFileSync(`${dir}/${f}`, "utf8").trim()).join("\n") + "\n")'
  predictions=predictions.jsonl
fi
# The published images are amd64 only, and the harness's own pull asks for the host's platform, which fails on Apple Silicon.
# They are pulled here first (and kept, so the next arm reuses them).
[ ${#ids[@]} -gt 0 ] || ids=($(node -e 'for (const l of require("fs").readFileSync("predictions.jsonl", "utf8").split("\n")) if (l.trim()) console.log(JSON.parse(l).instance_id)'))
for id in "${ids[@]}"; do
  image="swebench/sweb.eval.x86_64.$(echo "$id" | sed 's/__/_1776_/' | tr '[:upper:]' '[:lower:]'):latest"
  docker image inspect "$image" > /dev/null 2>&1 || docker pull -q --platform linux/amd64 "$image"
done
PYTHONNOUSERSITE=1 uv run -q --isolated --no-project --python-preference only-managed --python 3.12 --with swebench==5.0.2 \
  python -I -m swebench.harness.run_evaluation -d SWE-bench/SWE-bench_Verified -p "$predictions" -id "$label" \
  --max_workers "${GRADE_JOBS:-2}" --report_dir . ${ids[@]+-i "${ids[@]}"}
# The harness names its report <model>.<run_id>.json; keep one stable name for run.ts report.
report=$(ls -t ./*."$label".json 2>/dev/null | head -1)
[ -n "$report" ] && cp "$report" grade.json && echo "wrote $dir/grade.json"
