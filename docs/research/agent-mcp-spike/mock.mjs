import http from 'node:http';
const log=[];
http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{
  console.error(req.method, req.url, req.headers['user-agent']);
  if(req.url.endsWith('/models')){res.setHeader('content-type','application/json');return res.end(JSON.stringify({data:[{id:'mock-1',object:'model'}]}));}
  const body=JSON.parse(b||'{}'); const msgs=body.messages||[];
  const last=msgs[msgs.length-1];
  console.error('tools offered:', (body.tools||[]).map(t=>t.function.name).join(','), 'last role:', last?.role);
  res.writeHead(200,{'content-type':'text/event-stream'});
  const send=o=>res.write('data: '+JSON.stringify(o)+'\n\n');
  const base={id:'c1',object:'chat.completion.chunk',created:0,model:body.model};
  const names=(body.tools||[]).map(t=>t.function.name); if(last?.role==='tool'){
    send({...base,choices:[{index:0,delta:{role:'assistant',content:'Tool said: '+String(last.content).slice(0,80)},finish_reason:null}]});
    send({...base,choices:[{index:0,delta:{},finish_reason:'stop'}]});
  } else {
    send({...base,choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'call_1',type:'function',function:names.includes('mcp__toy__echo')?{name:'mcp__toy__echo',arguments:JSON.stringify({text:'hi'})}:{name:'bash',arguments:JSON.stringify({command:'echo hello-from-mock'})}}]},finish_reason:null}]});
    send({...base,choices:[{index:0,delta:{},finish_reason:'tool_calls'}]});
  }
  send({...base,choices:[],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}});
  res.end('data: [DONE]\n\n');
});}).listen(18080,()=>console.error('mock on 18080'));
