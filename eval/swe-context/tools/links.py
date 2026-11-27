import sys, json, re, collections, glob, os
import pyarrow.parquet as pq
hf, repo = sys.argv[1], sys.argv[2]
rel = pq.read_table(hf + '/SWEContextBench_Relationship.parquet').to_pylist()
lite = {r['instance_id']: r for r in pq.read_table(hf + '/SWEContextBench_Related_Lite.parquet').to_pylist()}
exp = {r['instance_id']: r for r in pq.read_table(hf + '/SWEContextBench_Lite_Experience.parquet').to_pylist()}
print('relationship rows', len(rel), 'cols', list(rel[0].keys()))
print('lite related', len(lite), 'lite experience', len(exp))
def files(patch): return set(re.findall(r'^diff --git a/(\S+)', patch, re.M))
# transcripts by instance id
pat = re.compile(r'instance_id: (\S+)')
tr = collections.defaultdict(list)
for f in glob.glob(repo + '/cases/SWEContextBench Lite Past Experience/*.jsonl'):
    for line in open(f):
        j = json.loads(line)
        if j.get('type') == 'user' and isinstance(j.get('message', {}).get('content'), str):
            m = pat.search(j['message']['content'])
            if m: tr[m.group(1)].append(os.path.basename(f)); break
print('transcripts mapped', sum(len(v) for v in tr.values()), 'distinct ids', len(tr))
links = collections.defaultdict(list)
for r in rel:
    if r['related_instance_id'] in lite: links[r['related_instance_id']].append(r['experience_instance_id'])
out = []
for rid, eids in sorted(links.items()):
    rf = files(lite[rid]['patch'])
    row = dict(id=rid, repo=lite[rid]['repo'], created=lite[rid]['created_at'][:10], files=sorted(rf), exp=[])
    for e in eids:
        ef = files(exp[e]['patch']) if e in exp else None
        row['exp'].append(dict(id=e, in_lite=e in exp, transcript=tr.get(e, []), created=exp[e]['created_at'][:10] if e in exp else None,
                               shared=sorted(rf & ef) if ef is not None else None))
    out.append(row)
json.dump(out, open(hf + '/links.json', 'w'), indent=1)
n = len(out)
print('lite related with links', n)
print('links per task', collections.Counter(len(r['exp']) for r in out))
print('all exp have transcript', sum(all(e['transcript'] for e in r['exp']) for r in out))
print('tasks sharing a gold file with an experience', sum(any(e['shared'] for e in r['exp']) for r in out))
print('exp later than related', sum(1 for r in out for e in r['exp'] if e['created'] and e['created'] > r['created']))
for r in out[:8]: print(r['id'], r['created'], r['files'], [(e['id'], e['created'], e['shared'], e['transcript']) for e in r['exp']])
