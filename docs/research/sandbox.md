# Sandbox research (Pi 5 now, Apple Silicon later)

Tested 2026-12-06 on a Pi 5, Debian 13 trixie, kernel 6.18.39 (aarch64), util-linux 2.41, node 24, python 3.13.
PoC scripts: `docs/research/poc/share.py` (hot mounts) and `poc/proxy.py` (test proxy).

## TL;DR

| Need | Pi (now) | Mac (later) |
|---|---|---|
| Isolation | **bubblewrap** (unprivileged user and mount namespaces), plus a `systemd-run --user` scope for limits | The same Linux stack inside a **Lima** VM (vz) |
| Network | `--unshare-net` (loopback only), plus a socat bridge from 127.0.0.1:3128 to a **unix socket** for the host proxy | The same stack inside the VM; the proxy socket is forwarded host to VM by Lima |
| Live folders | **`share.py`**: new mount API (`open_tree` / `move_mount` / `mount_setattr`) run from the host into the running sandbox's mount ns | The same `share.py` inside the VM, over one virtiofs share of `$HOME` (or a few roots) |

The core argument is to build one Linux design and, on the Mac, wrap it in a VM. Host-served FS (sshfs/WebDAV/9p with ACLs) would also work, but it is slower and has more moving parts. It is only needed if you want ACL enforcement *outside* the VM.

## 1. What exists on this Pi

- `unshare -Urn true`: **works**. Unprivileged user namespaces are enabled (`max_user_namespaces=32088`, no AppArmor userns restriction).
- `/etc/subuid` has `dean:100000:65536`, but `newuidmap` (package `uidmap`) is not installed. That only matters for rootless podman.
- `/dev/kvm` exists (`root:kvm 660`), but **dean is not in `kvm`**. Firecracker or QEMU would need `sudo usermod -aG kvm dean` and are much heavier. Skip them.
- `/dev/fuse` is 666, and fuse3 3.17 is installed, so unprivileged FUSE works.
- Kernel has `FUSE_FS`, `9P_FS`, and `OVERLAY_FS`. cgroup v2 user delegation gives `cpu memory pids`, and `systemd-run --user --scope -p MemoryMax=512M -p CPUQuota=200% -p TasksMax=256 …` was verified.
- Not installed, but apt has candidates: bubblewrap 0.12.0, passt/pasta, slirp4netns 1.2.1, socat 1.8, podman 5.4.2, systemd-container (nspawn), sshfs, bindfs, qemu-system-arm, uidmap.
- **No system install was done.** The tools were fetched into a local dir without sudo:
  ```sh
  mkdir debs root && cd debs && apt-get download bubblewrap socat passt sshfs bindfs
  for f in *.deb; do dpkg-deb -x $f ../root; done   # binaries in ../root/usr/bin, all libs resolve
  ```
  bwrap runs fine unprivileged and does not need setuid. For real use: `sudo apt install bubblewrap socat` (Dean to approve).

Options considered:
- **bwrap**: chosen. It is tiny, unprivileged, drops all caps, and sets no_new_privs. `--disable-userns` blocks nested userns. Flatpak and Claude Code's own Linux sandbox use it.
- unshare + hand-rolled pivot_root: possible, but you re-implement bwrap. Also, `unshare -Ur` leaves the agent with full caps in its userns, so it could remount things rw.
- systemd-nspawn: needs root. Rootless podman: needs `uidmap`, and adds image management with no gain here.
- Firecracker/QEMU: needs the kvm group, a kernel, and an image. Overkill on the Pi.
- Mac: no namespaces. The Linux VM options are **Lima** (vz + virtiofs, mature, scriptable) and Apple `container` (macOS 26, one micro-VM per container, mounts fixed at start). `sandbox-exec`/Seatbelt is deprecated and its profiles can't change at runtime. **Pick Lima** and run the same bwrap stack inside it.

## Base sandbox (verified)

```sh
bwrap --unshare-all --unshare-user --disable-userns --die-with-parent --new-session \
  --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/bin /bin \
  --ro-bind /etc/ssl /etc/ssl --ro-bind /etc/ca-certificates /etc/ca-certificates \
  --proc /proc --dev /dev --tmpfs /tmp --dir /mnt/share \
  --uid 1000 --gid 1000 --info-fd 3 \
  <cmd> 3>info.json      # info.json → {"child-pid": N, ...}; needed by share.py
```

Inside, the following was verified:
- `CapEff/CapBnd = 0`
- the only interface is `lo`
- `mount` fails ("must be superuser")
- `unshare -Urm` fails (userns disabled)
- node `fetch` fails with `EAI_AGAIN`

Still to add: a sandbox `$HOME` (tmpfs, or a dedicated state dir; **not** the host's `~/.pi`), `/etc/resolv.conf` is not needed, and the node/pi install is ro-bound.

## 2. Network: loopback-only netns plus a unix socket to the host proxy (verified)

- `--unshare-net` gives a netns with only `lo`. Nothing can route out, and host loopback services are unreachable too.
- The host proxy listens on a **unix socket** in a dir that is bind-mounted in (`--bind $RUN /run/host`).
- Inside, socat turns it back into TCP for clients that only speak `HTTP(S)_PROXY`:
  ```sh
  socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/run/host/proxy.sock &
  export HTTPS_PROXY=http://127.0.0.1:3128 HTTP_PROXY=$HTTPS_PROXY NODE_USE_ENV_PROXY=1
  ```
  `NODE_USE_ENV_PROXY=1` makes Node 24's global `fetch` honour the env proxy. A node fetch through the proxy was verified.
- No DNS is needed inside, because the proxy resolves names. With `curl --noproxy '*'`, a direct connection fails (000).
- Verified with `poc/proxy.py` (CONNECT-only, host allowlist): example.com was ALLOWed (200 from node and curl), and www.google.com was DENYed (403, so fetch fails).
- The real proxy should log every request and enforce the allowlist. If you want to keep API keys out of the sandbox, it can also inject them, which needs TLS termination or a plain-HTTP upstream mode. That belongs in a separate design (see `proxy.md`).
- pasta/slirp4netns were rejected because they give real NAT'd egress that you would then have to filter. With loopback plus a socket, the default is "no network", which is simpler and fails closed.
- Mac: Lima can forward a host unix socket into the VM (`portForwards: guestSocket/hostSocket`, reverse direction). The VM itself can keep normal network, because the agent's netns inside bwrap has none.

## 3. Live folder sharing: host-driven mount injection (verified)

`poc/share.py PID add|mode|umount …` is about 60 lines of Python ctypes with no deps. It runs as dean, with no sudo, while the agent keeps running:

1. It takes the user ns that **owns** the sandbox mount ns: `ioctl(NS_GET_USERNS)` on `/proc/PID/ns/mnt`. bwrap's `--disable-userns` adds an inner userns, so `/proc/PID/ns/user` is the wrong one. It then does `setns` into it, which gives CAP_SYS_ADMIN there.
2. `unshare(CLONE_NEWNS)` gives a private copy of the host view, owned by that userns.
3. `open_tree(src, OPEN_TREE_CLONE|AT_RECURSIVE)` creates a detached bind of the host folder.
4. `mount_setattr` sets ro (or rw), nosuid, nodev, and MS_PRIVATE.
5. `setns` into the sandbox mount ns, `mkdir` the target, then `move_mount` the tree onto it.
6. For `mode ro|rw`, it runs `mount_setattr` on the live mount. For `umount`, it runs `umount2(MNT_DETACH)` and then rmdir.

Commands verified:
```sh
python3 share.py $PID add ~/proj /mnt/share/proj ro   # agent sees files; writes → EROFS
python3 share.py $PID mode /mnt/share/proj rw          # agent write lands on host
python3 share.py $PID mode /mnt/share/proj ro          # back to EROFS immediately
python3 share.py $PID umount /mnt/share/proj           # gone
```
From inside the sandbox, the agent's `mount -o remount,bind,rw`, `umount`, and `unshare -Urm` all failed. The mount shows `ro,nosuid,nodev` with no shared or master propagation.

Notes and todo:
- The mount parent `/mnt/share` is writable by the agent. Before `move_mount`, the helper should resolve the target safely, using `openat2` with `RESOLVE_NO_SYMLINKS`, or create a fresh dir itself and refuse an existing one. Any damage is confined to the sandbox's own view, but this is still worth doing.
- A file the agent already has open stays writable after the switch to ro (normal Linux semantics). If that matters, use `umount` and then re-add the folder.
- Syscall numbers 428/429/442 are the same on aarch64 and x86_64. The new mount API needs kernel 5.12 or later, and cross-ns `move_mount` was verified on 6.18.
- Mac: Lima's virtiofs mounts are fixed at VM start and can't be hot-added. Share `$HOME` (or a few roots) **writable** into the VM once, at a path the agent never sees, and run `share.py` inside the VM. The VM is then the policy point: the agent only sees what is injected, with the per-folder ro/rw set.
- Alternative if host-side enforcement is required: run a host FUSE/sftp/WebDAV server (e.g. `rclone serve sftp|webdav` with per-path filters, or a small custom FUSE) and mount it inside with sshfs/davfs. This works on both platforms and gives a host-side ACL, but expect slower node_modules/git performance and more moving parts. Keep it as a fallback.

## Resource limits

Wrap the whole thing in `systemd-run --user --scope -p MemoryMax=… -p CPUQuota=… -p TasksMax=… bwrap …`. This was verified to work unprivileged.
