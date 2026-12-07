// The gate: the only container with a route to the host. It sits on the agent's internal network
// (alias "gate") and relays TCP :3128 to the IronHarness proxy on the host. It forwards to one fixed
// target and nothing else, and speaks no protocol of its own.
const net = require('node:net');
const [host, port] = String(process.env.TARGET || '').split(/:(?=\d+$)/);
if (!host || !port) { console.error('TARGET=host:port required'); process.exit(2); }
net.createServer(c => {
  const u = net.connect(Number(port), host);
  c.on('error', () => u.destroy()); u.on('error', () => c.destroy());
  c.on('close', () => u.destroy()); u.on('close', () => c.destroy());
  c.pipe(u); u.pipe(c);
}).listen(3128, '0.0.0.0', () => console.log(`gate: :3128 -> ${host}:${port}`));
