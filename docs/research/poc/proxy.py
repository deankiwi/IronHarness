#!/usr/bin/env python3
"""Tiny host-side HTTP CONNECT proxy on a unix socket with a host allowlist (test only)."""
import asyncio, sys, os
SOCK, ALLOW = sys.argv[1], set(sys.argv[2].split(","))

async def pipe(r, w):
    try:
        while (d := await r.read(65536)): w.write(d); await w.drain()
    finally: w.close()

async def handle(r, w):
    head = await r.readuntil(b"\r\n\r\n")
    method, target, _ = head.split(b"\r\n")[0].decode().split(" ", 2)
    host, _, port = target.rpartition(":")
    if method != "CONNECT" or host not in ALLOW:
        print("DENY", method, target, flush=True)
        w.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"); await w.drain(); w.close(); return
    print("ALLOW", target, flush=True)
    ur, uw = await asyncio.open_connection(host, int(port))
    w.write(b"HTTP/1.1 200 Connection established\r\n\r\n"); await w.drain()
    await asyncio.gather(pipe(r, uw), pipe(ur, w))

async def main():
    if os.path.exists(SOCK): os.unlink(SOCK)
    srv = await asyncio.start_unix_server(handle, SOCK)
    async with srv: await srv.serve_forever()
asyncio.run(main())
