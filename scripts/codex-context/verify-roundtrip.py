"""Synthetic same-session V4 engine roundtrip against the built Fen Jue app server."""
import json, os, pathlib, queue, subprocess, threading, time, uuid, sqlite3, re
repo=pathlib.Path(__file__).resolve().parents[2]
root=pathlib.Path('/tmp/fenjue-codex-research')
sid=(root/'native-session.txt').read_text().strip()
with sqlite3.connect(root/'native-probe.sqlite') as db:
 native=json.loads(db.execute("select data from session_entry where session_id=? and type='runtime/model_selection'",(sid,)).fetchone()[0])['modelSelection']
node=os.environ.get('FENJUE_PROBE_NODE','node')
p=subprocess.Popen([node,str(repo/'apps/zcode-cli/packages/cli/dist/zcode.cjs'),'app-server','--cwd',str(root)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=open(root/'roundtrip-stderr.log','w'),text=True,env={**os.environ,'ZCODE_SESSION_DB_PATH':str(root/'native-probe.sqlite')})
q=queue.Queue();lock=threading.Lock();counter=0
def send(message):
 with lock:p.stdin.write(json.dumps(message)+'\n');p.stdin.flush()
def reader():
 for line in p.stdout:
  try:m=json.loads(line)
  except:continue
  if 'id'in m and 'method'in m:
   method=m['method']
   if method=='session/readReplyLanguage':send({'id':m['id'],'result':{'language':None}})
   elif method=='session/requestRuntimePreferences':send({'id':m['id'],'result':{'nativeSearchEnhancementsEnabled':False,'memoryEnabled':False}})
   else:send({'id':m['id'],'error':{'code':-32601,'message':'Synthetic probe does not approve interactive requests'}})
  else:q.put(m)
threading.Thread(target=reader,daemon=True).start()
def rpc(method,params):
 global counter
 counter+=1;i=counter;send({'id':i,'method':method,'params':params});end=time.time()+180
 while time.time()<end:
  m=q.get(timeout=max(1,end-time.time()))
  if m.get('id')==i:
   if 'error'in m:raise RuntimeError(str(m['error']))
   return m['result']
 raise RuntimeError('RPC timeout: '+method)
def command(kind,payload):
 cid=str(uuid.uuid4());rev=0
 for _ in range(8):
  ack=rpc('v4/command',{'workspace':{'workspacePath':str(root),'workspaceKey':str(root)},'commandId':cid,'clientId':'fenjue-engine-probe','sessionId':sid,'baseRevision':rev,'type':kind,'payload':payload,'issuedAt':int(time.time()*1000)})
  if ack['status']=='stale':rev=ack['revisionAtDecision'];continue
  if ack['status'] not in ['accepted','noop','duplicate']:raise RuntimeError('Command rejected: '+json.dumps(ack))
  return ack
 raise RuntimeError('CAS retry exceeded')
def texts(snapshot):
 return {m['info']['messageId']:''.join(part.get('text','')for part in m.get('parts',[])if part.get('type')=='text') for m in snapshot.get('messages',[])if m['info']['role']=='assistant' and m['info'].get('time',{}).get('completed') is not None}
def ask(prompt):
 beforeSnapshot=rpc('session/read',{'sessionId':sid});before={m['info']['messageId'] for m in beforeSnapshot.get('messages',[])};command('sendText',{'text':prompt,'requestedDelivery':'startNow'})
 end=time.time()+180
 while time.time()<end:
  snapshot=rpc('session/read',{'sessionId':sid})
  for m in snapshot.get('messages',[]):
   if m['info']['messageId'] not in before and m['info'].get('error'):raise RuntimeError(str(m['info']['error']))
  current=texts(snapshot)
  answers=[value for key,value in current.items()if key not in before and value.strip()]
  if answers and snapshot.get('projection',{}).get('status') in ['idle','completed']:return answers[-1]
  threading.Event().wait(.3)
 raise RuntimeError('No completed assistant response')
try:
 rpc('session/resume',{'sessionId':sid,'workspace':{'workspacePath':str(root),'workspaceKey':str(root)}})
 rpc('v4/conversation/subscribe',{'topic':'conversation/'+sid,'connectionId':'fenjue-engine-probe','clientMode':'desktop-continuous','workspace':{'workspacePath':str(root),'workspaceKey':str(root)}})
 print('RESUMED',sid,flush=True)
 command('switchModelConfig',{'provider':native['providerId'],'model':native['modelId'],'thought':''})
 print('NATIVE model rebound to current registry capabilities',flush=True)
 command('switchExecutionEngine',{'selection':{'kind':'codex','modelId':'gpt-6.1-sol'}});print('SWITCH CODEX accepted',flush=True)
 a=ask('Do not use tools. From our history report project codename, release color and build number. Also remember our new synthetic milestone is RIVER-920. Invent a new bridge token and output it as BRIDGE_TOKEN: five uppercase letters, a hyphen, and four digits.');print('CODEX',a,flush=True)
 assert all(x.lower()in a.lower()for x in ['ORCHID-731','violet','4826'])
 tokenMatch=re.search(r'BRIDGE_TOKEN:\s*([A-Z]{5}-[0-9]{4})',a);assert tokenMatch,a
 bridgeToken=tokenMatch.group(1)
 toolAnswer=ask('Use your shell to execute exactly this read-only command once: printf BRIDGE-TOOL-4826. Then report its output. Do not modify files.')
 with sqlite3.connect(root/'native-probe.sqlite') as db:
  toolCount=db.execute("select count(*) from part where session_id=? and json_extract(data,'$.type')='tool' and json_extract(data,'$.tool') like 'Codex%'",(sid,)).fetchone()[0]
 assert toolCount>0,'No persisted Codex tool result'
 assert 'BRIDGE-TOOL-4826' in toolAnswer
 print('CODEX TOOL persisted',toolCount,flush=True)
 command('switchExecutionEngine',{'selection':{'kind':'zcode'}});print('SWITCH NATIVE accepted',flush=True)
 b=ask('Do not use tools. Report the project codename, color, build number and the synthetic milestone, the bridge token invented earlier by Codex, and the shell output marker from the previous tool result.');print('NATIVE',b,flush=True)
 assert all(x.lower()in b.lower()for x in ['ORCHID-731','violet','4826','RIVER-920',bridgeToken,'BRIDGE-TOOL-4826'])
 command('switchExecutionEngine',{'selection':{'kind':'codex','modelId':'gpt-6.1-sol'}})
 c=ask('Do not use tools. Repeat the codename, color, build number, milestone and bridge token from the full conversation.');print('CODEX AGAIN',c,flush=True)
 assert all(x.lower()in c.lower()for x in ['ORCHID-731','violet','4826','RIVER-920',bridgeToken])
 (root/'roundtrip-engine-left.txt').write_text('codex')
 (root/'roundtrip-result.json').write_text(json.dumps({'sessionId':sid,'codex':a,'native':b,'codexAgain':c},indent=2))
 print('PASS same-session native -> Codex -> native -> Codex',flush=True)
finally:
 p.terminate()
 try:p.wait(timeout=10)
 except subprocess.TimeoutExpired:p.kill();p.wait()
