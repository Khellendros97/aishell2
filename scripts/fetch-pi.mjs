#!/usr/bin/env node
/**
 * 拉取 pi (earendil-works/pi) 分发版到 src-tauri/resources/pi/。
 * 按当前平台自动选资产（见 TARGETS）：Windows 是 .zip（.NET ZipFile 解压），
 * macOS/Linux 是 .tar.gz（系统 tar 解压）；二进制名 Windows 为 pi.exe，其余为 pi。
 * 构建前门（tauri.conf.json beforeBuildCommand 调用）：
 * - 二进制已存在时跳过（幂等，本机构建零开销）；
 * - 默认下载锁定版本 PI_VERSION（可用 AISHELL_PI_VERSION 环境变量覆盖）的直接 release 资产
 *   （不调 GitHub API，免鉴权免限流）并解压；锁定版本保证 CI 与本地可复现构建，避免上游
 *   latest 新版突然变更行为导致发布构建失败。
 * 强制更新：node scripts/fetch-pi.mjs --force（等价于手动跑 fetch-pi.sh）。
 * 不依赖 Git Bash：下载走 Node fetch，解压走系统自带组件。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, readdirSync, rmSync, cpSync, renameSync, writeFileSync, chmodSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 平台 → 上游 release 资产名与二进制名（与 earendil-works/pi release 资产一一对应）。 */
const TARGETS = {
  'win32-x64': { asset: 'pi-windows-x64.zip', bin: 'pi.exe' },
  'win32-arm64': { asset: 'pi-windows-arm64.zip', bin: 'pi.exe' },
  'darwin-arm64': { asset: 'pi-darwin-arm64.tar.gz', bin: 'pi' },
  'darwin-x64': { asset: 'pi-darwin-x64.tar.gz', bin: 'pi' },
  'linux-x64': { asset: 'pi-linux-x64.tar.gz', bin: 'pi' },
  'linux-arm64': { asset: 'pi-linux-arm64.tar.gz', bin: 'pi' },
};

const platformKey = `${process.platform}-${process.arch}`;
const target = TARGETS[platformKey];
if (!target) {
  console.error(`!! 当前平台无对应 pi 分发版：${platformKey}（支持：${Object.keys(TARGETS).join(', ')}）`);
  process.exit(1);
}

const FORCE = process.argv.includes('--force');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEST = path.join(ROOT, 'src-tauri', 'resources', 'pi');
const PI_BIN = path.join(DEST, target.bin);

/** 锁定默认 pi 版本（已通过 pi_guard_modes 集成测试验证）；env AISHELL_PI_VERSION 可临时指定其它版本。 */
const PI_VERSION = process.env.AISHELL_PI_VERSION || 'v1.11.0';
const VERSION_FILE = path.join(DEST, 'VERSION');
const localVersion = existsSync(VERSION_FILE) ? readFileSync(VERSION_FILE, 'utf8').trim() : '';
if (existsSync(PI_BIN) && localVersion === PI_VERSION && !FORCE) {
  console.log(`==> pi ${PI_VERSION} 已就绪，跳过下载（强制更新请用 --force）`);
  process.exit(0);
}

/** 失败输出：GHA 下用 ::error:: 工作流命令让原因进运行注解（无日志权限也能从注解定位）。
 * 必须用 writeSync 直写 fd：POSIX 下 console 写管道是异步的，随后 process.exit 会丢弃缓冲。 */
function fail(msg) {
  if (process.env.GITHUB_ACTIONS) writeSync(1, `::error::${msg}\n`);
  writeSync(2, `!! ${msg}\n`);
  process.exit(1);
}
// 兜底：任何未捕获异常/拒绝（如下载中断 arrayBuffer 抛错）都走 fail 进注解
process.on('unhandledRejection', (e) => fail(`未捕获异常：${e?.stack || e}`));
process.on('uncaughtException', (e) => fail(`未捕获异常：${e?.stack || e}`));

/** HTTP 错误时输出状态码与响应体片段（GitHub 限流/鉴权错误的体里有明确原因）。 */
async function dumpHttpError(prefix, r) {
  const body = (await r.text().catch(() => '')).slice(0, 300);
  fail(`${prefix}：HTTP ${r.status}${body ? ` — ${body}` : ''}`);
}

// 直接按锁定 tag 拼 release 资产地址（不走 /latest/ 重定向，保证版本确定可复现）；
// 下载时 fetch 自动跟随 GitHub 资产到 CDN 的 302，全程无需 GitHub API 鉴权。
const version = PI_VERSION;
const downloadUrl = `https://github.com/earendil-works/pi/releases/download/${version}/${target.asset}`;
const UA = { 'User-Agent': 'aishell-build' };
console.log(`==> 目标 pi 版本：${version}（平台 ${platformKey}）`);

const isZip = target.asset.endsWith('.zip');
const pkgPath = path.join(tmpdir(), `pi-${Date.now()}${isZip ? '.zip' : '.tar.gz'}`);
const tmpDir = path.join(tmpdir(), `pi-extract-${Date.now()}`);
mkdirSync(tmpDir, { recursive: true });
try {
  console.log(`==> 下载 ${downloadUrl}`);
  const dl = await fetch(downloadUrl, { headers: UA }).catch((e) => fail(`下载请求失败：${e.message}`));
  if (!dl.ok) {
    await dumpHttpError('下载失败', dl);
  }
  writeFileSync(pkgPath, Buffer.from(await dl.arrayBuffer()));

  if (isZip) {
    // 直接调 .NET ZipFile 解压而不走 Expand-Archive：CI windows-latest 上 PowerShell 5.1
    // 会经 PSModulePath 误载 PS7 的 Microsoft.PowerShell.Archive 模块，报
    // ExtractToDirectory 无 3 参数重载而失败；ZipFile 双参数重载在 .NET 4.5+/5+ 均一致。
    console.log('==> 解压（.NET ZipFile）...');
    const psq = (s) => s.replace(/'/g, "''");
    const r = spawnSync('powershell', [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${psq(pkgPath)}', '${psq(tmpDir)}')`,
    ], { stdio: 'inherit' });
    if (r.status !== 0) fail('解压失败（.NET ZipFile）');
  } else {
    console.log('==> 解压（tar）...');
    const r = spawnSync('tar', ['-xzf', pkgPath, '-C', tmpDir], { stdio: 'inherit' });
    if (r.status !== 0) fail('解压失败（tar）');
  }

  // 包顶层若嵌套一层目录（如 pi-win32-x64/、pi/）则摊平，保证二进制直接位于 DEST 下。
  // 嵌套目录名可能与二进制同名（darwin 包结构是 pi/pi）：直接往 tmpDir 搬会让文件覆盖
  // 同名目录（ENOTDIR），先整体改名挪出再搬回内容。
  const inner = readdirSync(tmpDir);
  if (inner.length === 1 && existsSync(path.join(tmpDir, inner[0], target.bin))) {
    const nested = path.join(tmpDir, inner[0]);
    const aside = `${tmpDir}-aside`;
    rmSync(aside, { recursive: true, force: true });
    renameSync(nested, aside); // 同卷 rename，零拷贝
    for (const f of readdirSync(aside)) {
      cpSync(path.join(aside, f), path.join(tmpDir, f), { recursive: true, force: true });
    }
    rmSync(aside, { recursive: true, force: true });
  }

  if (!existsSync(path.join(tmpDir, target.bin))) {
    fail(`解压后未找到 ${target.bin}，请检查包内部结构`);
  }

  // 整体替换 DEST：先清旧目录再搬入，保证旁车资源（theme/assets/native 等）与二进制同级且无残留
  rmSync(DEST, { recursive: true, force: true });
  mkdirSync(DEST, { recursive: true });
  for (const f of readdirSync(tmpDir)) {
    cpSync(path.join(tmpDir, f), path.join(DEST, f), { recursive: true, force: true });
  }
  // tar 通常保留执行位，保险起见显式补一次（Windows 无执行位概念，跳过）
  if (process.platform !== 'win32') {
    chmodSync(path.join(DEST, target.bin), 0o755);
  }
  writeFileSync(path.join(DEST, 'VERSION'), version);
  console.log(`==> 完成：pi ${version} -> ${PI_BIN}`);
} finally {
  rmSync(pkgPath, { force: true });
  rmSync(tmpDir, { recursive: true, force: true });
}
