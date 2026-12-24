import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import {
  LARGE_MIN_FILES,
  SMALL_MAX_FILES,
  TIERS,
  inspectCheckout,
  readIndexEntryCount,
  repositoryFromRemote,
  tierFor,
} from "../../plugins/graphify/hooks/lib/repository.mjs";
import { cleanupTemps, headOf, makeCheckout, tempDir } from "./helpers.mjs";

after(cleanupTemps);

describe("repositoryFromRemote", () => {
  const cases = {
    "https://github.com/acme/widgets.git": "acme/widgets",
    "https://github.com/acme/widgets": "acme/widgets",
    "git@github.com:acme/widgets.git": "acme/widgets",
    "ssh://git@github.com/acme/widgets.git": "acme/widgets",
    "https://user:s3cret@github.com/acme/widgets.git": "acme/widgets",
    "https://x-access-token:ghs_abc@github.com/acme/widgets": "acme/widgets",
    "https://gitlab.com/group/sub/widgets.git": "group/sub/widgets",
    "/srv/git/widgets.git": null,
    "file:///srv/git/widgets.git": null,
    "C:\\repos\\widgets": null,
    "https://github.com/widgets": null,
    "": null,
  };
  for (const [url, expected] of Object.entries(cases)) {
    test(JSON.stringify(url), () => {
      const got = repositoryFromRemote(url);
      assert.equal(got, expected);
      if (got) assert.doesNotMatch(got, /s3cret|ghs_|token|user/);
    });
  }
});

describe("size tier", () => {
  test("thresholds", () => {
    assert.equal(tierFor(0), TIERS.small);
    assert.equal(tierFor(SMALL_MAX_FILES), TIERS.small);
    assert.equal(tierFor(SMALL_MAX_FILES + 1), TIERS.medium);
    assert.equal(tierFor(LARGE_MIN_FILES - 1), TIERS.medium);
    assert.equal(tierFor(LARGE_MIN_FILES), TIERS.large);
    assert.equal(tierFor(500_000), TIERS.large);
  });

  test("an unknown size is medium", () => {
    for (const value of [null, undefined, -1, 1.5, "100"]) assert.equal(tierFor(value), TIERS.medium);
  });

  test("lookup depth grows with size", () => {
    const [s, m, l] = [TIERS.small, TIERS.medium, TIERS.large];
    for (const key of ["maxSymbols", "limit", "sourceLines", "listRows", "relationRows", "maxChars"]) {
      assert.ok(s[key] <= m[key] && m[key] <= l[key], key);
    }
    assert.equal(s.sourceLines, 0);
    assert.equal(s.listRows, 0);
  });
});

describe("readIndexEntryCount", () => {
  test("reads the entry count from the index header", async () => {
    const dir = tempDir();
    const file = path.join(dir, "index");
    const header = Buffer.alloc(12);
    header.write("DIRC", 0, "latin1");
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(123_456, 8);
    writeFileSync(file, header);
    assert.equal(await readIndexEntryCount(file), 123_456);
  });

  test("anything else is null", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "bad"), "not an index at all");
    writeFileSync(path.join(dir, "short"), "DIRC");
    assert.equal(await readIndexEntryCount(path.join(dir, "bad")), null);
    assert.equal(await readIndexEntryCount(path.join(dir, "short")), null);
    assert.equal(await readIndexEntryCount(path.join(dir, "missing")), null);
  });
});

describe("inspectCheckout", () => {
  test("a real checkout: root, repository, HEAD and tracked files", async () => {
    const dir = makeCheckout({ files: 7 });
    const found = await inspectCheckout(path.join(dir, "src"));
    assert.equal(found.repository, "acme/widgets");
    assert.equal(found.head, headOf(dir));
    assert.equal(found.trackedFiles, 7);
  });

  test("a directory outside git is null", async () => {
    assert.equal(await inspectCheckout(tempDir()), null);
  });

  test("the override wins over the remote", async () => {
    const dir = makeCheckout({ files: 1, remote: null });
    const found = await inspectCheckout(dir, { repositoryOverride: "acme/other" });
    assert.equal(found.repository, "acme/other");
  });
});
