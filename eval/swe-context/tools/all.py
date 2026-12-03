# Every task of the Lite set whose earlier tasks all have a recorded session: 97 of 99.
# Writes <out>/tasks-all.json and the gold instances. The 20 tasks of tasks.json keep their role (pilot, holdout);
# the others get "rest". Run after links.py and select.py:  python3 -P tools/all.py $SWECB_WORK/hf $SWECB_WORK/repo $SWECB_WORK
import sys, json, os
hf, repo, out = sys.argv[1], sys.argv[2], sys.argv[3]
roles = {r['id']: r['role'] for r in json.load(open(out + '/tasks.json'))}
rows = [dict(r, role=roles.get(r['id'], 'rest')) for r in json.load(open(hf + '/links.json')) if all(e['transcript'] for e in r['exp'])]
os.makedirs(out + '/gold/instances', exist_ok=True)
for r in rows:
    target = f"{out}/gold/instances/{r['id']}.json"
    if not os.path.exists(target):
        json.dump(json.load(open(f"{repo}/cases/SWEContextBench Lite/{r['id']}.json")), open(target, 'w'))
json.dump(rows, open(out + '/tasks-all.json', 'w'), indent=1)
print(len(rows), 'tasks:', {k: sum(1 for r in rows if r['role'] == k) for k in ('pilot', 'holdout', 'rest')})
