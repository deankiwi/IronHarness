import http from 'node:http'; import net from 'node:net';
const MAP={'llm.cage.invalid':18080,'mcp.cage.invalid':18082};
http.createServer((req,res)=>{console.error('PROXY',req.method,req.url);res.writeHead(400);res.end()})
.on('connect',(req,sock,head)=>{const [h]=req.url.split(':');console.error('CONNECT',req.url);
 const port=MAP[h]; if(!port){return sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');}
 const up=net.connect(port,'127.0.0.1',()=>{sock.write('HTTP/1.1 200 OK\r\n\r\n');up.write(head);up.pipe(sock);sock.pipe(up)});up.on('error',()=>sock.destroy());}).listen(18081);
