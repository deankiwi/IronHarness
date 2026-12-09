// localhost:<port> on your Mac, leading to localhost:<port> inside the sandbox, so you can open in
// your browser what the agent is running there.
//
//   browser --> 127.0.0.1:<port> on your Mac --(one `docker exec` per connection)--> localhost:<port> in the sandbox
//
// It listens on loopback only, and the sandbox's network stays as it is: nothing is published, and
// the sandbox still has no route out. Connecting from inside means a server there that only listens
// on 127.0.0.1 (most dev servers' default) works too.
import net from 'node:net';

// Runs inside the sandbox: stdin/stdout <-> localhost:<argv[1]>. Exits 3 if nothing is listening.
export const PIPE = `const net=require('net');const port=+process.argv[1];
const go=hosts=>{const s=net.connect(port,hosts[0]);let up=false;
s.once('connect',()=>{up=true;process.stdin.pipe(s);s.pipe(process.stdout);s.on('close',()=>process.exit(0));});
s.on('error',()=>{if(up)process.exit(0);else if(hosts.length>1)go(hosts.slice(1));else process.exit(3);});};
go(['127.0.0.1','::1']);`;

const page = (status, text) => `HTTP/1.1 ${status}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n` +
  `Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`;

/**
 * Listen on `macPort` and pass each connection to `open()`, which returns a child process whose
 * stdin/stdout is a connection to `port` in the sandbox (or null when the sandbox isn't running).
 * Resolves once listening; rejects if the port is taken on your Mac.
 */
export async function serve({ port, macPort = port, open }) {
  const sockets = new Set();
  const onClient = client => {
    sockets.add(client);
    const child = open();
    if (!child) return client.end(page('503 Service Unavailable', 'The IronHarness sandbox is not running right now.\n'));
    let sent = false;
    const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill(); };
    client.on('error', stop).on('close', () => { sockets.delete(client); stop(); });
    child.stdin.on('error', () => {});
    child.on('error', () => client.destroy());
    client.pipe(child.stdin);
    child.stdout.on('data', d => { sent = true; client.write(d); });
    child.on('close', code => {
      if (code === 3 && !sent) client.end(page('502 Bad Gateway', `Nothing is listening on port ${port} in the IronHarness sandbox yet.\n`));
      else client.end();
    });
  };
  const listen = (server, host) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(macPort, host, () => { server.off('error', reject); resolve(server); });
  });
  const servers = [await listen(net.createServer(onClient), '127.0.0.1')];
  // Browsers often try ::1 first for "localhost". Without IPv6 that's fine; something else already
  // there is not, since the browser would reach that instead.
  try { servers.push(await listen(net.createServer(onClient), '::1')); }
  catch (e) {
    if (e.code === 'EADDRINUSE') { servers[0].close(); throw e; }
  }
  return {
    port, macPort,
    close() {
      for (const s of servers) s.close();
      for (const c of sockets) c.destroy();
    },
  };
}
