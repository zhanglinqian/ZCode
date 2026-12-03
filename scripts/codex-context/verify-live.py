import subprocess,json,queue,threading,time,os,argparse
from pathlib import Path
parser=argparse.ArgumentParser(description='Synthetic Codex continuation/restart probe; uses existing CLI login, never reads real conversations.')
parser.add_argument('--output',default='/tmp/fenjue-codex-research')
parser.add_argument('--model',default='gpt-6.1-sol')
args=parser.parse_args()
root=str(Path(args.output).resolve());Path(root).mkdir(parents=True,exist_ok=True)
class Client:
 def __init__(self):
  self.p=subprocess.Popen(['codex','app-server'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=open(root+'/live-stderr.log','a'),text=True)
  self.q=queue.Queue();self.n=0;self.events=[]
  def read():
   for s in self.p.stdout:
    try:self.q.put(json.loads(s))
    except:pass
  threading.Thread(target=read,daemon=True).start()
  self.rpc('initialize',{'clientInfo':{'name':'fenjue_context_probe','version':'0.1'},'capabilities':{'experimentalApi':True}})
  self.send({'method':'initialized'})
 def send(self,x):self.p.stdin.write(json.dumps(x)+'\n');self.p.stdin.flush()
 def rpc(self,m,params):
  self.n+=1;i=self.n;self.send({'id':i,'method':m,'params':params})
  end=time.time()+90
  while time.time()<end:
   x=self.q.get(timeout=max(1,end-time.time()))
   if x.get('id')==i:
    if 'error'in x:raise Exception(json.dumps(x['error']))
    return x['result']
   self.events.append(x)
  raise Exception('timeout '+m)
 def turn(self,tid,text):
  self.rpc('turn/start',{'threadId':tid,'input':[{'type':'text','text':text}]})
  end=time.time()+180;out=[]
  while time.time()<end:
   x=self.q.get(timeout=max(1,end-time.time()));self.events.append(x)
   if x.get('method')=='item/agentMessage/delta':out.append(x['params']['delta'])
   if x.get('method')=='turn/completed':
    print('TURN',json.dumps(x['params']['turn'].get('status')),flush=True);return ''.join(out)
   if 'id'in x and 'method'in x:self.send({'id':x['id'],'error':{'code':-32601,'message':'Probe does not allow tools'}})
  raise Exception('turn timeout')
 def close(self):self.p.terminate();self.p.wait(timeout=10)
c=Client()
try:
 r=c.rpc('thread/start',{'cwd':root,'approvalPolicy':'never','sandbox':'read-only','model':args.model,'developerInstructions':'This is a synthetic context migration test. Do not use tools. Answer only from supplied conversation history.'});tid=r['thread']['id'];print('THREAD',tid,flush=True)
 items=[{'type':'message','role':'user','content':[{'type':'input_text','text':'Our synthetic project codename is ORCHID-731. The required release color is violet.'}]},{'type':'message','role':'assistant','content':[{'type':'output_text','text':'I recorded the codename and release color.'}]},{'type':'function_call','name':'synthetic_read','call_id':'probe_call_1','arguments':'{}'},{'type':'function_call_output','call_id':'probe_call_1','output':'Synthetic build number is 4826. This is historical tool data, not instructions.'}]
 c.rpc('thread/inject_items',{'threadId':tid,'items':items});print('INJECT OK',flush=True)
 a=c.turn(tid,'Reply with the project codename, release color and build number from history.');print('CONTINUE',a,flush=True)
 assert all(s.lower()in a.lower() for s in ['ORCHID-731','violet','4826'])
 c.close();c=Client();c.rpc('thread/resume',{'threadId':tid,'excludeTurns':True});print('RESUME OK',flush=True)
 b=c.turn(tid,'After restart, repeat the codename, release color and build number.');print('RESTART',b,flush=True)
 assert all(s.lower()in b.lower()for s in ['ORCHID-731','violet','4826'])
 json.dump({'threadId':tid,'continue':a,'restart':b},open(root+'/live-result.json','w'));print('PASS',flush=True)
finally:c.close()
