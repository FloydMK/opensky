const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const { ridge } = require("../app/wave");

test("ridge samples are unchanged when distant points share a cache slot", () => {
  const reference = (x, seed) => {
    const hash = (n) => {
      const s = Math.sin(n * 127.1) * 43758.5453;
      return s - Math.floor(s);
    };
    let value = 0,
      rate = 1,
      size = 0.56;
    for (let j = 0; j < 6; j++) {
      const p = x * rate + seed + j * 17;
      const i = Math.floor(p),
        f = p - i,
        u = f * f * (3 - 2 * f);
      const noise = hash(i) * (1 - u) + hash(i + 1) * u;
      value += size * (1 - Math.abs(2 * noise - 1));
      rate *= 2.07;
      size *= 0.46;
    }
    return value;
  };
  for (const x of [0, 0.2, 1024.2, -1023.8, 0.2, 1e6, -1024, 0])
    for (const seed of [0, 14, 20.3])
      assert.equal(ridge(x, seed), reference(x, seed));
});

function meter() {
  let next,
    draws = 0,
    id = 0;
  const sandbox = {
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame(fn) {
      next = fn;
      return ++id;
    },
    cancelAnimationFrame() {
      next = null;
    },
    draw() {
      draws++;
    },
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, "../app/wave.js"), "utf8") +
      "\ndrawWave=draw; this.wave=new Wave({});",
    sandbox,
  );
  return {
    wave: sandbox.wave,
    tick: (t) => next?.(t),
    draws: () => draws,
    queued: () => !!next,
  };
}

test("the voice meter follows elapsed time, not the monitor refresh rate", () => {
  for (const hz of [60, 120, 144]) {
    const { wave, tick, draws, queued } = meter();
    wave.set(1);
    wave.start();
    for (let i = 0; i < hz; i++) {
      tick((1000 * i) / hz);
      if (i === Math.ceil(hz / 10))
        assert.ok(wave.level > 0.72 && wave.level < 0.86);
    }
    assert.ok(draws() >= 29 && draws() <= 31, String(draws()));
    wave.stop();
    assert.equal(queued(), false);
  }
});

test("parking cancels animation only, with the latest level ready on return", () => {
  const { wave, tick, draws, queued } = meter();
  wave.start();
  tick(0);
  wave.visible(false);
  wave.start();
  wave.set(1);
  assert.equal(queued(), false);
  tick(1000);
  assert.equal(draws(), 1);
  wave.visible(true);
  tick(1020);
  assert.equal(draws(), 2);
  assert.ok(wave.level > 0);
  wave.visible(false);
  wave.stop();
  wave.visible(true);
  assert.equal(queued(), false);
});
