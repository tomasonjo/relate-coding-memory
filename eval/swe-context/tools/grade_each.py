"""Grade runs task by task, so that only a few task images are on disk at once.

    python3 -P tools/grade_each.py --labels none-all,summary-all [--tasks-file tasks-all.json] [-j 2]

grade.sh grades one run at a time and keeps every task image for the next run, about 2.6 GB a task
(0.2 to 1.6 GB of it not shared with other tasks). Docker Desktop's disk is about 60 GB, so 97 tasks do
not fit. Here each task is graded for every run that has a prediction for it, in parallel, and its image
is then removed, unless the task is one of the 20 in tasks.json, whose images are kept for tuning.

Each grade is kept in runs/<label>/grades/<task>.json, so a stopped run picks up where it was; at the
end they are merged into runs/<label>/<label>.json, the file run.ts report reads.
Needs SWECB_WORK and the benchmark's Python environment on PATH, as grade.sh does.
"""
import argparse, json, os, shutil, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

S = os.environ['SWECB_WORK']
ENV = dict(os.environ, PYTHONPATH=f"{S}/repo", PYTHONDONTWRITEBYTECODE='1')


def image(task):
    return 'jiayuanz3/swecontextbench:' + task.replace('__', '.')


def grade(label, task):
    out = f"{S}/runs/{label}/grades/{task}.json"
    pred = f"{S}/runs/{label}/predictions/{task}_preds.json"
    if os.path.exists(out) or not os.path.exists(pred):
        return
    tmp = f"{S}/runs/{label}/grades/.{task}"
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(f"{tmp}/predictions")
    shutil.copy(pred, f"{tmp}/predictions/")
    log = open(f"{tmp}/grade.log", 'w')
    py = sys.executable
    subprocess.run([py, '-m', 'swebench_memory.harness.combine_instances', '--instances', f"{S}/gold/instances", '--predictions', 'predictions',
                    '--dataset-output', 'dataset.json', '--predictions-output', 'predictions.json'], cwd=tmp, env=ENV, stdout=log, stderr=log, check=True)
    subprocess.run([py, '-m', 'swebench_memory.harness.run_evaluation', '--dataset_name', 'dataset.json', '--predictions_path', 'predictions.json',
                    '--run_id', label, '--no-remove-instance-image'], cwd=tmp, env=ENV, stdout=log, stderr=log)
    summary = f"{tmp}/{label}.json"
    if not os.path.exists(summary):
        print(f"{task} {label}: no result, see {tmp}/grade.log", flush=True)
        return
    result = json.load(open(summary))
    json.dump(result, open(out, 'w'))
    shutil.rmtree(tmp, ignore_errors=True)
    print(f"{task} {label}: {'resolved' if task in result.get('resolved_ids', []) else 'not resolved'}", flush=True)


def one_task(task, labels, keep):
    with ThreadPoolExecutor(len(labels)) as pool:
        list(pool.map(lambda label: grade(label, task), labels))
    if task not in keep:
        subprocess.run(['docker', 'rmi', image(task)], capture_output=True)


def merge(label, tasks):
    # Into what the run's file already holds (grade.sh's, or an earlier merge): a task graded here replaces its entry.
    target = f"{S}/runs/{label}/{label}.json"
    merged = json.load(open(target)) if os.path.exists(target) else {}
    for key in ('resolved_ids', 'unresolved_ids', 'error_ids'):
        merged[key] = list(merged.get(key) or [])
    for task in tasks:
        f = f"{S}/runs/{label}/grades/{task}.json"
        if not os.path.exists(f):
            continue
        r = json.load(open(f))
        for key in ('resolved_ids', 'unresolved_ids', 'error_ids'):
            merged[key] = [t for t in merged[key] if t != task] + [t for t in r.get(key, []) if t == task]
        merged[task] = r.get(task)
    json.dump(merged, open(f"{S}/runs/{label}/{label}.json", 'w'))
    print(f"{label}: {len(merged['resolved_ids'])} resolved of {len(merged['resolved_ids']) + len(merged['unresolved_ids'])} graded", flush=True)


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--labels', required=True)
    p.add_argument('--tasks-file', default='tasks-all.json')
    p.add_argument('-j', type=int, default=2)
    a = p.parse_args()
    labels = a.labels.split(',')
    tasks = [t['id'] for t in json.load(open(f"{S}/{a.tasks_file}"))]
    keep = {t['id'] for t in json.load(open(f"{S}/tasks.json"))}
    if subprocess.run(['docker', 'images', '-q', 'jiayuanz3/swecontextbench:base'], capture_output=True, text=True).stdout.strip() == '':
        subprocess.run(['docker', 'pull', '--platform', 'linux/amd64', 'jiayuanz3/swecontextbench:base'], check=True)
    with ThreadPoolExecutor(a.j) as pool:
        list(pool.map(lambda task: one_task(task, labels, keep), tasks))
    for label in labels:
        merge(label, tasks)


main()
