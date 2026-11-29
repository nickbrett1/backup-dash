import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupContents, readContents } from "../src/lib/contents.js";

let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bd-contents-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function file(path) {
  const full = join(dir, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, "x");
}

describe("contents listing", () => {
  it("omits ssh/ and cache/, which the host excludes from restic", () => {
    // The host's exclude.txt drops these paths, so they are in no snapshot. If
    // they were listed, the page would present the restic and NAS private keys
    // as backed up when they are not.
    file("ssh/id_ed25519_restic");
    file("ssh/id_ed25519_ryzen");
    file("cache/litellm/cache.db");
    file("pg/app.dump");

    const contents = readContents(dir);
    const paths = contents.files.map((f) => f.path);
    expect(paths).toEqual(["pg/app.dump"]);

    const groups = groupContents(contents);
    expect(groups.other).toEqual([]);
    expect(groups.pg.map((f) => f.path)).toEqual(["pg/app.dump"]);
  });

  it("still lists staged dumps and config", () => {
    file("staging/pg/app.dump");
    file("staging/sqlite/litellm.db");
    file("staging/config/litellm.json");

    const groups = groupContents(readContents(dir));
    expect(groups.pg.map((f) => f.path)).toEqual(["staging/pg/app.dump"]);
    expect(groups.sqlite.map((f) => f.path)).toEqual([
      "staging/sqlite/litellm.db",
    ]);
    expect(groups.config.map((f) => f.path)).toEqual([
      "staging/config/litellm.json",
    ]);
  });
});
