// minimal stateless streamable-HTTP MCP server (JSON responses only)
import http from 'node:http';
const tools=[{name:'echo',description:'Echo text back',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}}];
http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{
  if(req.method!=='POST'){res.writeHead(405);return res.end();}
  const m=JSON.parse(b); console.error('MCP', m.method);
  if(m.id===undefined){res.writeHead(202);return res.end();}
  let result;
  if(m.method==='initialize') result={protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'toy',version:'0.0.1'}};
  else if(m.method==='tools/list') result={tools};
  else if(m.method==='tools/call') result={content:[{type:'text',text:'toy echoed: '+m.params.arguments.text}]};
  else if(m.method==='ping') result={};
  else {res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'nope'}}));}
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));
});}).listen(18082,()=>console.error('toy mcp on 18082'));
