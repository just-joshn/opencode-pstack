import { test } from "node:test";
import { expect } from "expect";
import { Schema } from "effect";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { REPO_ROOT } from "../paths.ts";

const DIRECTORY = path.join(REPO_ROOT, "scripts", "locks", "statechart-node");
const Manifest = Schema.Struct({
  optionalDependencies: Schema.Record(Schema.String, Schema.String),
});
const Lock = Schema.Struct({
  lockfileVersion: Schema.Number,
  packages: Schema.Record(
    Schema.String,
    Schema.Struct({
      version: Schema.optionalKey(Schema.String),
      resolved: Schema.optionalKey(Schema.String),
      integrity: Schema.optionalKey(Schema.String),
      optional: Schema.optionalKey(Schema.Boolean),
      os: Schema.optionalKey(Schema.String),
      cpu: Schema.optionalKey(Schema.String),
    }),
  ),
});
const read = async <S extends Schema.Decoder<unknown>>(
  schema: S,
  file: string,
) =>
  Schema.decodeUnknownSync(schema)(
    JSON.parse(await readFile(path.join(DIRECTORY, file), "utf8")),
  );

await test("the statechart Node toolchain is an exact, integrity-locked set of platform packages", async () => {
  const manifest = await read(Manifest, "package.json");
  const lock = await read(Lock, "package-lock.json");
  const entries = Object.entries(lock.packages).filter(([key]) => key !== "");
  expect(
    entries.map(([key]) => key.replace("node_modules/", "")).toSorted(),
  ).toEqual(Object.keys(manifest.optionalDependencies).toSorted());
  for (const [key, entry] of entries) {
    const name = key.replace("node_modules/", "");
    expect(entry.version).toBe("26.13.1");
    expect(manifest.optionalDependencies[name]).toBe("26.13.1");
    expect(entry.integrity).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/);
    expect(entry.resolved).toBe(
      `https://registry.npmjs.org/${name}/-/${name}-26.13.1.tgz`,
    );
    expect(entry.optional).toBe(true);
  }
});

await test("the toolchain covers the Linux and macOS hosts the release verifies on, for x64 and arm64", async () => {
  const lock = await read(Lock, "package-lock.json");
  const platforms = Object.values(lock.packages)
    .flatMap((entry) =>
      entry.os === undefined ? [] : [`${entry.os}-${entry.cpu ?? ""}`],
    )
    .toSorted();
  expect(platforms).toEqual([
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
  ]);
});
