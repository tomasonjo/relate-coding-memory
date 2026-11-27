#!/bin/bash
# grade.sh <dir with predictions/> <run_id> — grade predictions with the benchmark's harness, keeping the images for the next arm
set -euo pipefail
S="${SWECB_WORK:?set SWECB_WORK to the work folder}"
dir="$1"; run="$2"
cd "$dir"
export PYTHONPATH="$S/repo" PYTHONDONTWRITEBYTECODE=1
python3 -m swebench_memory.harness.combine_instances --instances "$S/gold/instances" --predictions predictions --dataset-output dataset.json --predictions-output predictions.json
docker images jiayuanz3/swecontextbench:base -q | grep -q . || docker pull --platform linux/amd64 jiayuanz3/swecontextbench:base
python3 -m swebench_memory.harness.run_evaluation --dataset_name dataset.json --predictions_path predictions.json --run_id "$run" --no-remove-instance-image
