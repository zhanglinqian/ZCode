"""Synthetic same-session V4 engine roundtrip against the built Fen Jue app server."""
import json, os, pathlib, queue, subprocess, threading, time, uuid, sqlite3, re, platform, tempfile
repo=pathlib.Path(__file__).resolve().parents[2]
media=pathlib.Path(os.environ['ZCODE_CODEX_MEDIA_FIXTURE_ROOT']).resolve()
root=pathlib.Path(os.environ.get('ZCODE_CODEX_MEDIA_PROBE_ROOT',str(pathlib.Path(tempfile.gettempdir())/'fenjue-codex-research'))).resolve()
target_os={'Darwin':'darwin','Windows':'win32','Linux':'linux'}[platform.system()]
target_arch='arm64' if platform.machine().lower() in ('arm64','aarch64') else 'x64'
sid=(root/'native-session.txt').read_text().strip()
with sqlite3.connect(root/'native-probe.sqlite') as db:
 native=json.loads(db.execute("select data from session_entry where session_id=? and type='runtime/model_selection'",(sid,)).fetchone()[0])['modelSelection']
node=os.environ.get('FENJUE_PROBE_NODE','node')
p=subprocess.Popen([node,str(repo/'apps/zcode-cli/packages/cli/dist/zcode.cjs'),'app-server','--cwd',str(root)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=open(root/'roundtrip-stderr.log','w'),text=True,env={**os.environ,'ZCODE_SESSION_DB_PATH':str(root/'native-probe.sqlite'),'ZCODE_STORAGE_DIR':str(media/'native-storage'),'ZCODE_CODEX_BUNDLE_ROOT':str(repo/'packages/desktop/bundled-tools'/f'{target_os}-{target_arch}'/'codex')})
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
 command('switchModelConfig',{'provider':native['providerId'],'model':native['modelId'],'thought':''})
 command('switchExecutionEngine',{'selection':{'kind':'zcode'}})
 a=ask('Do not use tools. Name the original filenames and media types in the most recent synthetic attachment message. If the selected model cannot natively view images, say so; do not invent image contents. End with NATIVE_MEDIA_ORIGINALS.')
 print('NATIVE ORIGINALS',a,flush=True)
 assert all(name in a for name in ['image.png','report.pdf','clip.mp4','voice.wav','archive.zip']),a
 command('switchExecutionEngine',{'selection':{'kind':'codex','modelId':'gpt-6.1-sol'}})
 b=ask('Do not use tools. Inspect the original synthetic image above again and report its printed code, rectangle color and count. Also report the original file types retained in the latest synthetic attachment message. End with CODEX_MEDIA_READ.')
 print('CODEX IMAGE',b,flush=True)
 assert 'AZURE-7284' in b and ('blue' in b.lower() or '蓝' in b),b
 command('switchExecutionEngine',{'selection':{'kind':'zcode'}})
 c=ask('Do not use tools. Repeat the printed code, rectangle count and color from the synthetic image and name the original PDF/video/audio/archive files in the latest synthetic media message. End with NATIVE_MEDIA_RETURNED.')
 print('NATIVE RETURN',c,flush=True)
 assert 'AZURE-7284' in c and ('blue' in c.lower() or '蓝' in c),c
 (media/'native-media-roundtrip.json').write_text(json.dumps({'native':a,'codex':b,'nativeReturned':c},indent=2))
 print('PASS real native -> Codex -> native with retained media originals',flush=True)
finally:
 p.terminate()
 try:p.wait(timeout=10)
 except subprocess.TimeoutExpired:p.kill();p.wait()
