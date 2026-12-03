"""Real Fen Jue model continuation after importing an actual synthetic Codex reply."""
import os, pathlib, subprocess, sys
repo=pathlib.Path(__file__).resolve().parents[2]
root=pathlib.Path('/tmp/fenjue-codex-research')
db=root/'native-probe.sqlite'
node=os.environ.get('FENJUE_PROBE_NODE','node')
env={**os.environ,'ZCODE_SESSION_DB_PATH':str(db)}
cli=[node,str(repo/'apps/zcode-cli/packages/cli/dist/zcode.cjs')]
def run(args,log):
 with open(root/log,'w') as output:
  subprocess.run(args,cwd=repo,env=env,stdout=output,stderr=subprocess.STDOUT,check=True,timeout=180)
 return (root/log).read_text()
if not (root/'live-result.json').exists():sys.exit('Run verify-live.py first.')
if db.exists():sys.exit('Use a fresh synthetic database: move native-probe.sqlite and its sidecars before repeating. Never target a real user database.')
run(cli+['--prompt','Synthetic test. Do not use tools. Reply FENJUE-READY.','--cwd',str(root),'--mode','guarded'],'native-isolated.log')
run([node,str(repo/'node_modules/tsx/dist/cli.mjs'),str(repo/'scripts/codex-context/import-native.ts')],'native-import.log')
sid=(root/'native-session.txt').read_text().strip()
answer=run(cli+['--resume',sid,'--prompt','Do not use tools. From the previous history, report project codename, release color and build number.','--cwd',str(root),'--mode','guarded'],'native-reverse-live.log')
assert all(x.lower()in answer.lower() for x in ['ORCHID-731','violet','4826']),answer
(root/'native-reverse-pass.txt').write_text('PASS\n')
print('PASS: real Fen Jue CLI cold-resume continuation after structured Codex import.')
