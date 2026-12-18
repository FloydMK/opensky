const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { compileFunction } = require("node:vm");

function images(frames) {
  const decoded = [];
  const nativeImage = {
    createFromDataURL(id) {
      decoded.push(id);
      const { width, height, bytes } = frames[id];
      return {
        isEmpty: () => !width || !height,
        getSize: () => ({ width, height }),
        crop: (box) => ({ toDataURL: () => box }),
        toBitmap: () => bytes,
      };
    },
  };
  const path = require.resolve("../app/controls/review");
  const load = createRequire(path);
  const api = compileFunction(
    readFileSync(path, "utf8") + "\nreturn {pictureOf, patchMatches};",
    ["require", "module"],
  )((name) => (name === "electron" ? { nativeImage } : load(name)), {
    exports: {},
  });
  return { ...api, decoded };
}

test("a click preview gets both crop and target dimensions from one decode", () => {
  const { pictureOf, decoded } = images({
    frame: { width: 1440, height: 810 },
  });
  assert.deepEqual(
    pictureOf({ action: "click", x: 900, y: 0 }, "frame", { w: 50, h: 20 }),
    {
      picture: { x: 1176, y: 0, width: 240, height: 108 },
      marker: { x: 120, y: 0, w: 72, h: 16.2 },
    },
  );
  assert.deepEqual(decoded, ["frame"]);
});

test("matching pixels keep the existing empty, size and change checks", () => {
  const data = (size = 400) => ({
    width: 10,
    height: 10,
    bytes: Buffer.alloc(size),
  });
  const a = data(),
    b = data();
  const { patchMatches } = images({
    a,
    b,
    empty: data(0),
    different: { ...data(), width: 5 },
    missing: { width: 0, height: 0 },
  });
  const step = { action: "type" };
  assert.equal(patchMatches("missing", "missing", step), false);
  assert.equal(patchMatches("empty", "a", step), false);
  assert.equal(patchMatches("a", "different", step), false);
  assert.equal(patchMatches("a", "b", step), true);
  b.bytes[0] = 255;
  assert.equal(patchMatches("a", "b", step), true);
  b.bytes[4] = 255;
  assert.equal(patchMatches("a", "b", step), false);
});
