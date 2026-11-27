# Pick the pilot and holdout tasks: fixed seed, quota per repo in proportion to the Lite set, only tasks whose earlier tasks all have a recorded session.
# The pilot set is for tuning; the holdout set is drawn next in the same shuffled order and is only for checking.
import sys, json, random, collections, shutil, os
hf, repo, out = sys.argv[1], sys.argv[2], sys.argv[3]
links = [r for r in json.load(open(hf + '/links.json')) if all(e['transcript'] for e in r['exp'])]
by = collections.defaultdict(list)
for r in links: by[r['repo']].append(r)
quota = {'django/django': (4, 4), 'sympy/sympy': (2, 3), 'matplotlib/matplotlib': (1, 1), 'scikit-learn/scikit-learn': (1, 1), 'astropy/astropy': (1, 0), 'psf/requests': (1, 1)}
rng = random.Random(20261126)
pick = []
for name, (n, held) in quota.items():
    rows = sorted(by[name], key=lambda r: r['id']); rng.shuffle(rows)
    for i, r in enumerate(rows[: n + held]): pick.append(dict(r, role='pilot' if i < n else 'holdout'))
os.makedirs(out + '/gold/instances', exist_ok=True); os.makedirs(out + '/gold/predictions', exist_ok=True)
json.dump(pick, open(out + '/tasks.json', 'w'), indent=1)
for r in pick:
    case = json.load(open(f"{repo}/cases/SWEContextBench Lite/{r['id']}.json"))
    json.dump(case, open(f"{out}/gold/instances/{r['id']}.json", 'w'))
    json.dump({r['id']: {'model_name_or_path': 'gold', 'instance_id': r['id'], 'model_patch': case['patch']}}, open(f"{out}/gold/predictions/{r['id']}_preds.json", 'w'))
    print(r['role'], r['id'], 'tests', len(case['FAIL_TO_PASS']), '/', len(case['PASS_TO_PASS']), 'exp', [(e['id'], bool(e['shared'])) for e in r['exp']])
