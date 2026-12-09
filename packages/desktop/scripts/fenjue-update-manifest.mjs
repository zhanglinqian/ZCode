// Fen Jue 更新清单发布前改写：相对 url → 绝对 URL，并为每个文件条目显式写入验签签名地址。
//
// 规格见 docs/desktop/fen-jue-product-identity.md「验签规则（2026-12-09 起）」第 2 条。
// 此前三端发布脚本各自用 sed 改写 url，签名与包的对应关系完全靠客户端按扩展名/清单顺序推导，
// Linux 多格式清单因此拿错 .sig（线上 4.0.31 事故）。现在对应关系由清单自己声明（fenjueSigUrl），
// 客户端只读不猜。
//
// 用法：
//   node fenjue-update-manifest.mjs --manifest < electron-builder 产出的 latest*.yml> \
//        --out <发布目录/latest*.yml> --prefix http://host/<ver>/<platform-arch>/ --package-dir <发布目录>
//   可选 --prefer deb：把该格式的条目排到 files 最前并把顶层 path 指向它（Linux 发布用，见下）。
// 必须在签名（sign-fenjue-update.mjs）与拷贝产物到发布目录之后运行：目录里没有 <包>.sig 的条目
// 不会写入 fenjueSigUrl（例如不参与更新的 dmg、未发布的 rpm/pacman），并打印出来供人工确认。
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseDocument } from "yaml";

export function fileNameOfUrl(url) {
  const lastSegment = String(url).split("?")[0].split("/").pop() ?? "";
  return lastSegment;
}

export async function rewriteFenJueUpdateManifest({
  manifestPath,
  outputPath,
  urlPrefix,
  packageDir,
  preferExtension,
}) {
  const prefix = String(urlPrefix).replace(/\/?$/, "/");
  if (!/^https?:\/\//.test(prefix)) {
    throw new Error(`--prefix 必须是 http(s) 绝对地址: ${urlPrefix}`);
  }
  const document = parseDocument(await readFile(manifestPath, "utf8"));
  if (document.errors.length > 0) throw document.errors[0];
  const files = document.get("files", true);
  if (!files || typeof files.items === "undefined" || files.items.length === 0) {
    throw new Error(`${manifestPath}: 清单没有 files 条目`);
  }

  const unsigned = [];
  const resolvePublishedUrl = (value) => {
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`${manifestPath}: 清单存在没有 url 的文件条目`);
    }
    return `${prefix}${fileNameOfUrl(value)}`;
  };

  for (const entry of files.items) {
    const url = resolvePublishedUrl(entry.get("url"));
    entry.set("url", url);
    const fileName = decodeURIComponent(fileNameOfUrl(url));
    const hasSignature = await readFile(join(packageDir, `${fileName}.sig`), "utf8")
      .then((content) => content.trim().length > 0)
      .catch(() => false);
    if (hasSignature) {
      entry.set("fenjueSigUrl", `${url}.sig`);
    } else {
      entry.delete("fenjueSigUrl");
      unsigned.push(fileName);
    }
  }

  if (preferExtension) {
    // ≤4.0.37 的 Linux 客户端取「清单里第一个后缀匹配条目」的 .sig 去验任何实际下载的包；
    // 把已安装用户最多的格式排到最前，旧客户端才能升级。新客户端按扩展名选包，不受顺序影响。
    const extension = preferExtension.toLowerCase();
    const preferred = (entry) => String(entry.get("url")).toLowerCase().endsWith(extension);
    if (!files.items.some(preferred)) {
      throw new Error(`${manifestPath}: 清单里没有 .${extension} 条目，无法 --prefer ${extension}`);
    }
    files.items = [
      ...files.items.filter(preferred),
      ...files.items.filter((entry) => !preferred(entry)),
    ];
  }

  // electron-updater 以清单里的 path 作为默认更新文件；它必须与 files 里的绝对地址一致。
  // 指定 --prefer 时默认文件跟随排到最前的格式。
  const topLevelPath = document.get("path");
  if (typeof topLevelPath === "string" && topLevelPath.trim() !== "") {
    const fileName = fileNameOfUrl(topLevelPath);
    const sameFile = (entry) => fileNameOfUrl(entry.get("url")) === fileName;
    if (!files.items.some(sameFile)) {
      throw new Error(`${manifestPath}: path（${fileName}）在 files 里没有对应条目`);
    }
    const defaultEntry = preferExtension
      ? files.items[0]
      : files.items.find((entry) => fileNameOfUrl(entry.get("url")) === fileName);
    document.set("path", defaultEntry.get("url"));
  }

  const target = outputPath ?? manifestPath;
  await writeFile(target, document.toString(), "utf8");
  return { outputPath: target, unsigned };
}

async function main(argv) {
  const options = Object.fromEntries(
    argv.flatMap((argument, index) =>
      argument.startsWith("--") ? [[argument.slice(2), argv[index + 1]]] : [],
    ),
  );
  for (const required of ["manifest", "prefix", "package-dir"]) {
    if (!options[required]) throw new Error(`缺少 --${required}`);
  }
  const { unsigned } = await rewriteFenJueUpdateManifest({
    manifestPath: options.manifest,
    outputPath: options.out,
    urlPrefix: options.prefix,
    packageDir: options["package-dir"],
    preferExtension: options.prefer,
  });
  if (unsigned.length > 0) {
    console.log(
      `[fenjue-manifest] 无 .sig、未写入 fenjueSigUrl 的条目（确认它们不参与更新）: ${unsigned.join(", ")}`,
    );
  }
  console.log("[fenjue-manifest] ok");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
