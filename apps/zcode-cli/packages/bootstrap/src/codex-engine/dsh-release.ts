import { createHash, verify } from "node:crypto";
import { snapshot } from "./dsh-snapshot.js";

const keys = [
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==",
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==",
].map((s) => Buffer.from(s, "base64"));

export function compatibleNode(version: string) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  if (!m) return false;
  const major = Number(m[1]),
    minor = Number(m[2]),
    patch = Number(m[3]);
  return (
    major > 26 ||
    (major === 26 && (minor > 13 || (minor === 13 && patch >= 1))) ||
    (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))
  );
}
interface ReleaseFile {
  path: string;
  name: string;
  version: string;
  integrity: string;
  signature: string;
  published: string;
}
export function verifyRelease(file: ReleaseFile) {
  const { name, version, integrity, signature, published } = file;
  // 旧密钥仅能核对此快照内截止日前的包，不能从镜像接收发布时间。
  if (published && !(Date.parse(published) < Date.parse("2025-01-29T00:00:00.000Z")))
    throw Error("Expired registry signature");
  const key = keys[published ? 1 : 0]!;
  if (
    !verify(
      "sha256",
      Buffer.from(name + "@" + version + ":" + integrity),
      { key, format: "der", type: "spki" },
      Buffer.from(signature, "base64"),
    )
  )
    throw Error("Invalid registry signature");
}
export function releaseFiles(target: string) {
  const index = ["darwin-arm64", "win32-x64", "linux-x64"].indexOf(target);
  if (index < 0) throw Error("Unsupported DSH target");
  if (
    createHash("sha256").update(JSON.stringify(snapshot)).digest("hex") !==
    "a8517be89bf51fd1feb4bf0f6c3e1bc06a42ac2fd08671e7e567bcf1a47b340a"
  )
    throw Error("DSH snapshot changed");
  return snapshot
    .filter((row) => row[5] & (1 << index))
    .map(([path, version, integrity, signature, published]) => {
      const file = {
        path,
        name: path.split("node_modules/").at(-1)!,
        version,
        integrity,
        signature,
        published,
      };
      verifyRelease(file);
      return file;
    });
}
