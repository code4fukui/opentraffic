// 5分データ（data/YYYYMMDD/YYYYMMDDhhmm.csv）を GitHub Releases に日単位で保存・復元する
//
// 保存形式: リリース "data-YYYYMM" のアセット "YYYYMMDD.csv.gz"
//   1日分の 5分データを 1 つの CSV にまとめて gzip したもの（「時間コード」列で 5分枠を区別）
//
// usage:
//   deno -A rawArchive.js download YYYYMMDD... | --recent N   ローカルの data/ に復元
//   deno -A rawArchive.js upload YYYYMMDD... | --recent N     ローカルの data/ をアップロード（既存アセットとマージ）
//   deno -A rawArchive.js migrate                             ローカルの data/ を全日アップロード（既存アセットはスキップ）
//
// gh CLI を使用（GitHub Actions では GH_TOKEN を設定）

import { CSV } from "https://js.sabae.cc/CSV.js";
import { DateTime, TimeZone } from "https://js.sabae.cc/DateTime.js";

const REPO = Deno.env.get("GITHUB_REPOSITORY") ?? "code4fukui/opentraffic";
const SLOT_KEY = "時間コード";

export const getTag = (ymd) => "data-" + ymd.substring(0, 6);
export const getAssetName = (ymd) => ymd + ".csv.gz";
const getDayDir = (ymd) => "data/" + ymd;

const gh = async (args) => {
  const out = await new Deno.Command("gh", { args, stdout: "piped", stderr: "piped" }).output();
  const dec = new TextDecoder();
  return { code: out.code, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr) };
};

const ghOrThrow = async (args) => {
  const r = await gh(args);
  if (r.code != 0) throw new Error("gh " + args.join(" ") + " failed: " + r.stderr);
  return r.stdout;
};

// リリース情報（存在しなければ null）
const getRelease = async (tag) => {
  const r = await gh(["api", `repos/${REPO}/releases/tags/${tag}`]);
  if (r.code != 0) {
    if (r.stderr.includes("HTTP 404")) return null;
    throw new Error("failed to get release " + tag + ": " + r.stderr);
  }
  return JSON.parse(r.stdout);
};

const findAsset = (release, name) => release?.assets.find((a) => a.name == name) ?? null;

const ensureRelease = async (tag) => {
  const release = await getRelease(tag);
  if (release) return release;
  const ym = tag.substring(5);
  await ghOrThrow([
    "release", "create", tag, "-R", REPO, "--latest=false",
    "--title", `raw data ${ym.substring(0, 4)}/${ym.substring(4)}`,
    "--notes", "5分間交通量データ（日ごとに YYYYMMDD.csv.gz）。各 CSV は1日分の 5分データをまとめたもので、「時間コード」列で 5分枠を区別します。",
  ]);
  return await getRelease(tag);
};

const existsDir = async (path) => {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  }
};

const listSlotFiles = async (ymd) => {
  const dir = getDayDir(ymd);
  if (!await existsDir(dir)) return [];
  const files = [];
  for await (const f of Deno.readDir(dir)) {
    if (f.isFile && /^\d{12}\.csv$/.test(f.name)) files.push(f.name);
  }
  return files.sort();
};

const gzip = async (text) => {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

const gunzip = async (bin) => {
  const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
};

// ローカルの 1日分の 5分データを 1 つの CSV.gz にまとめる
export const pack = async (ymd) => {
  const files = await listSlotFiles(ymd);
  const rows = [];
  for (const fn of files) {
    const data = CSV.parse(await Deno.readTextFile(getDayDir(ymd) + "/" + fn));
    const slot = fn.substring(0, 12);
    for (const row of data) {
      if (row[SLOT_KEY] != slot) throw new Error(`${SLOT_KEY} mismatch in ${fn}: ${row[SLOT_KEY]}`);
      rows.push(row);
    }
  }
  return { nslots: files.length, gz: await gzip(CSV.stringify(rows)) };
};

// CSV.gz を 5分データのファイルに展開する（既にあるファイルは上書きしない）
export const unpack = async (ymd, bin) => {
  const rows = CSV.parse(await gunzip(bin));
  const slots = new Map();
  for (const row of rows) {
    const slot = row[SLOT_KEY];
    if (!slots.has(slot)) slots.set(slot, []);
    slots.get(slot).push(row);
  }
  const dir = getDayDir(ymd);
  await Deno.mkdir(dir, { recursive: true });
  const exists = new Set(await listSlotFiles(ymd));
  let n = 0;
  for (const [slot, data] of slots) {
    const fn = slot + ".csv";
    if (exists.has(fn)) continue;
    await Deno.writeTextFile(dir + "/" + fn, CSV.stringify(data));
    n++;
  }
  return n;
};

const downloadAsset = async (ymd) => {
  const tmp = await Deno.makeTempDir();
  try {
    await ghOrThrow(["release", "download", getTag(ymd), "-R", REPO, "-p", getAssetName(ymd), "-D", tmp]);
    return await Deno.readFile(tmp + "/" + getAssetName(ymd));
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
};

// 指定日の 5分データをローカルに用意する
// "local": 既にローカルにある / "downloaded": リリースから復元した / "none": どこにもない
export const ensureDay = async (ymd) => {
  if ((await listSlotFiles(ymd)).length > 0) return "local";
  const asset = findAsset(await getRelease(getTag(ymd)), getAssetName(ymd));
  if (!asset) return "none";
  const n = await unpack(ymd, await downloadAsset(ymd));
  console.log(ymd, "downloaded", n, "slots");
  return "downloaded";
};

export const removeLocalDay = async (ymd) => {
  await Deno.remove(getDayDir(ymd), { recursive: true });
};

// ローカルの 1日分をアップロードする。既存アセットにだけある 5分枠は先にローカルへ取り込むので、欠けることはない
export const uploadDay = async (ymd, { merge = true } = {}) => {
  if ((await listSlotFiles(ymd)).length == 0) {
    console.log(ymd, "no local data, skip");
    return false;
  }
  const tag = getTag(ymd);
  const name = getAssetName(ymd);
  const release = await ensureRelease(tag);
  if (merge && findAsset(release, name)) {
    const n = await unpack(ymd, await downloadAsset(ymd));
    if (n > 0) console.log(ymd, "merged", n, "slots from existing asset");
  }
  const { nslots, gz } = await pack(ymd);
  const tmp = await Deno.makeTempDir();
  try {
    await Deno.writeFile(tmp + "/" + name, gz);
    await ghOrThrow(["release", "upload", tag, tmp + "/" + name, "-R", REPO, "--clobber"]);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
  const uploaded = findAsset(await getRelease(tag), name);
  if (!uploaded || uploaded.size != gz.length) {
    throw new Error(`upload verification failed: ${tag}/${name} (local ${gz.length} bytes, remote ${uploaded?.size})`);
  }
  console.log(ymd, "uploaded", nslots, "slots,", gz.length, "bytes");
  return true;
};

const getRecentDays = (n) => {
  const days = [];
  let d = new DateTime().toLocal(TimeZone.JST).day;
  for (let i = 0; i < n; i++, d = d.prevDay()) days.push(d.toStringYMD());
  return days;
};

const parseDays = (args) => {
  const i = args.indexOf("--recent");
  if (i >= 0) return getRecentDays(parseInt(args[i + 1]));
  return args.filter((a) => /^\d{8}$/.test(a));
};

const listLocalDays = async () => {
  const days = [];
  if (!await existsDir("data")) return days;
  for await (const f of Deno.readDir("data")) {
    if (f.isDirectory && /^\d{8}$/.test(f.name)) days.push(f.name);
  }
  return days.sort();
};

const migrate = async () => {
  const days = await listLocalDays();
  for (const ymd of days) {
    const release = await getRelease(getTag(ymd));
    if (findAsset(release, getAssetName(ymd))) {
      console.log(ymd, "already uploaded, merge");
    }
    await uploadDay(ymd);
  }
  // 全日アップロードされたことを確認
  const missing = [];
  const releases = new Map();
  for (const ymd of days) {
    const tag = getTag(ymd);
    if (!releases.has(tag)) releases.set(tag, await getRelease(tag));
    if (!findAsset(releases.get(tag), getAssetName(ymd))) missing.push(ymd);
  }
  if (missing.length > 0) throw new Error("missing assets: " + missing.join(", "));
  console.log("migrated", days.length, "days");
};

if (import.meta.main) {
  const [cmd, ...args] = Deno.args;
  if (cmd == "download") {
    for (const ymd of parseDays(args)) console.log(ymd, await ensureDay(ymd));
  } else if (cmd == "upload") {
    for (const ymd of parseDays(args)) await uploadDay(ymd);
  } else if (cmd == "migrate") {
    await migrate();
  } else {
    console.log("usage: deno -A rawArchive.js download|upload YYYYMMDD... | --recent N, or migrate");
    Deno.exit(1);
  }
}
