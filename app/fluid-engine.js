// Optional, explicitly assembled Windows bundle. The renderer has no handle
// to the worker or its paths. Audio travels over private pipes, never a port.
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { readFile, lstat } = require("node:fs/promises");
const { join, parse } = require("node:path");
const profile = require("./fluid-profile.json");

const limit = 30 * 32000;
const failure = () => Error("Fluid Speech Pro couldn’t transcribe locally.");
async function launch(directory) {
  const { SystemRoot } = process.env;
  const home = join(parse(SystemRoot).root, "Python314");
  const source = await readFile(join(__dirname, "fluid-worker.py"), "utf8");
  for (const [file, hash] of Object.entries(profile.python)) {
    const path = join(home, file);
    const stat = await lstat(path);
    if (
      !stat.isFile() ||
      stat.size > 16000000 ||
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex") !== hash
    )
      throw failure();
  }
  // The program text comes from the same verified ASAR as this module. The
  // only arguments are public package metadata and a fixed resource folder.
  return spawn(
    join(home, "python.exe"),
    ["-I", "-S", "-B", "-u", "-c", source, directory, JSON.stringify(profile)],
    {
      cwd: home,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        SystemRoot,
        WINDIR: SystemRoot,
        PATH: join(SystemRoot, "System32"),
        HF_HUB_OFFLINE: "1",
        HF_HUB_DISABLE_TELEMETRY: "1",
        DO_NOT_TRACK: "1",
        OPENBLAS_NUM_THREADS: "1",
        OMP_NUM_THREADS: "1",
      },
    },
  );
}

// One active inference and at most one waiting request. Cancellation asks
// ONNX Runtime to stop the obsolete run. Only its matching acknowledgement
// may release the slot, so a late preview cannot overtake the final result.
class FluidEngine {
  constructor(
    directory,
    { open = launch, startup = 45000, deadline = 20000, idle = 90000 } = {},
  ) {
    Object.assign(this, { directory, open, startup, deadline, idle });
    this.sequence = 0;
  }
  start() {
    if (this.session) return this.session.ready.promise;
    const s = (this.session = {
      ready: Promise.withResolvers(),
      bytes: Buffer.alloc(0),
    });
    const fail = () => this.close(s);
    s.timer = setTimeout(fail, this.startup);
    this.open(this.directory)
      .then((child) => {
        child.on("error", fail);
        child.on("exit", fail);
        child.stdin.on("error", fail);
        child.stdout.on("error", fail);
        child.stdout.on("end", fail);
        if (this.session !== s) {
          child.kill();
          return;
        }
        s.child = child;
        child.stdout.on("data", (chunk) => {
          if (this.session !== s) return;
          try {
            this.receive(s, chunk);
          } catch {
            fail();
          }
        });
      })
      .catch(fail);
    return s.ready.promise;
  }
  receive(s, chunk) {
    if (s.bytes.length + chunk.length > 32768) throw failure();
    s.bytes = Buffer.concat([s.bytes, chunk]);
    const end = s.bytes.indexOf(10);
    if (end < 0) return;
    if (end !== s.bytes.length - 1) throw failure();
    const line = new TextDecoder("utf-8", { fatal: true }).decode(s.bytes);
    const msg = JSON.parse(line);
    s.bytes = Buffer.alloc(0);
    if (!s.online) {
      if (msg?.ready !== true || Object.keys(msg).length !== 1) throw failure();
      s.online = true;
      s.ready.resolve();
    } else {
      const current = s.active;
      if (
        !current ||
        msg?.id !== current.id ||
        Object.keys(msg).length !== 2 ||
        typeof msg.text !== "string" ||
        msg.text.length > 4096 ||
        /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(
          msg.text,
        )
      )
        throw failure();
      s.active = null;
      current.resolve(msg.text.trim().replace(/\s+/gu, " "));
    }
    this.pump(s);
  }
  pump(s) {
    if (!s.online || s.active) return;
    clearTimeout(s.timer);
    if (!s.next) {
      s.timer = setTimeout(() => this.close(s), this.idle);
      s.timer.unref?.();
      return;
    }
    const job = (s.active = s.next);
    s.next = null;
    s.timer = setTimeout(() => this.close(s), this.deadline);
    const packet = Buffer.allocUnsafe(8 + job.pcm.length);
    packet.writeUInt32LE(job.id, 0);
    packet.writeUInt32LE(job.pcm.length, 4);
    job.pcm.copy(packet, 8);
    job.pcm = null;
    s.child.stdin.write(packet);
  }
  async decode(pcm, signal) {
    signal.throwIfAborted();
    if (
      !Buffer.isBuffer(pcm) ||
      !pcm.length ||
      pcm.length > limit ||
      pcm.length % 2
    )
      throw failure();
    const ready = this.start();
    const s = this.session;
    if (s.next) throw failure();
    const job = {
      ...Promise.withResolvers(),
      pcm,
      id: (this.sequence = (this.sequence % 0xffffffff) + 1),
    };
    const cancelled = () => {
      if (s.next === job) s.next = null;
      if (s.active === job && s === this.session) {
        // A zero-size header cancels this ID only. The worker must still
        // acknowledge it before another request can use the inference slot.
        const abort = Buffer.alloc(8);
        abort.writeUInt32LE(job.id, 0);
        try {
          s.child.stdin.write(abort);
        } catch {
          this.close(s);
        }
      }
      job.reject(signal.reason);
    };
    signal.addEventListener("abort", cancelled, { once: true });
    s.next = job;
    ready.catch(() => this.close(s));
    try {
      try {
        this.pump(s);
      } catch {
        this.close(s);
      }
      const text = await job.promise;
      signal.throwIfAborted();
      return text;
    } finally {
      signal.removeEventListener("abort", cancelled);
    }
  }
  close(s = this.session) {
    if (!s || this.session !== s) return;
    this.session = null;
    clearTimeout(s.timer);
    s.ready.reject(failure());
    s.active?.reject(failure());
    s.next?.reject(failure());
    s.child?.kill();
  }
}
function bundledFluid(resources) {
  if (!resources) return null;
  const directory = join(resources, "fluid");
  return require("node:fs").existsSync(directory)
    ? new FluidEngine(directory)
    : null;
}
module.exports = { FluidEngine, bundledFluid };
