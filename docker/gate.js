// The gate: the only container with a route to the host. It sits on the sandbox's internal network
// and relays TCP :3128 to one session's proxy on the host. It forwards to that one fixed target and
// speaks no protocol of its own. It exits when the session's heartbeat on stdin stops.
const net = require('node:net');
const [host, port] = String(process.env.TARGET || '').split(/:(?=\d+$)/);
if (!host || !port) { console.error('TARGET=host:port required'); process.exit(2); }
net.createServer(c => {
  const u = net.connect(Number(port), host);
  c.on('error', () => u.destroy()); u.on('error', () => c.destroy());
  c.on('close', () => u.destroy()); u.on('close', () => c.destroy());
  c.pipe(u); u.pipe(c);
}).listen(3128, '0.0.0.0', () => console.log('ready'));
const bye = () => process.exit(0);
let dead = setTimeout(bye, 60_000);
process.stdin.on('data', () => { clearTimeout(dead); dead = setTimeout(bye, 60_000); }).on('end', bye).on('error', bye);
