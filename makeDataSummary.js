import { Day, DateTime, TimeZone } from "https://js.sabae.cc/DateTime.js";
import { loadData, existsData } from "./saveData.js";
import { CSV } from "https://js.sabae.cc/CSV.js";
import { existsFile } from "./existsFile.js";
import { ensureDay, removeLocalDay } from "./rawArchive.js";

const min1 = 60 * 1000;
const min5 = 5 * min1;
const hour1 = 60 * min1;
const day1 = 24 * hour1;

export const makeDataSummary = async (sdate) => {
  // 実行環境のタイムゾーン（GitHub Actions は UTC）に依存しないよう JST 0:00 を明示
  const start = new DateTime(sdate, TimeZone.JST);
  const end = new DateTime(start.getTime() + day1);
  const dt = min5;

  const id = "常時観測点コード";

  const itemstay = [
    "地方整備局等番号", "開発建設部／都道府県コード", "常時観測点コード", "収集時間フラグ（5分間／1時間）", "観測年月日", "時間帯",
    "カメラプリセット位置",
    "道路種別", "時間コード", "lat", "lng", "lng2", "lat2",
    "count",
  ];
  // 方向ごとに交通量が空欄でない（有効な）5分枠かどうか
  const valid = (i, dir) => i[dir + "・小型交通量"] !== "" || i[dir + "・大型交通量"] !== "" || i[dir + "・車種判別不能交通量"] !== "";
  const addValidity = (d, i) => {
    d["上り・有効数"] += valid(i, "上り") ? 1 : 0;
    d["下り・有効数"] += valid(i, "下り") ? 1 : 0;
    d["プリセット異常数"] += i["カメラプリセット位置"] === "1" ? 1 : 0;
  };

  const sensors = [];
  for (let d = start; d.getTime() < end.getTime(); d = new DateTime(d.getTime() + dt)) {
    const sdt = d.toLocal(TimeZone.JST).toStringMinLog();
    if (!await existsData(sdt)) {
      console.log(sdt, "skip");
      continue;
    }

    const data = await loadData(sdt);

    data.forEach(i => {
      const d = sensors.find(j => j[id] == i[id]);
      if (!d) {
        for (const name in i) {
          if (itemstay.indexOf(name) >= 0) continue;
          if (i[name] != "") {
            i[name] = parseInt(i[name]);
          }
        }
        i.count = 1;
        i["上り・有効数"] = 0;
        i["下り・有効数"] = 0;
        i["プリセット異常数"] = 0;
        addValidity(i, i);
        sensors.push(i);
      } else {
        d.count++;
        addValidity(d, i);
        for (const name in i) {
          if (itemstay.indexOf(name) >= 0) continue;
          if (i[name] != "") {
            if (d[name] == "") {
              d[name] = parseInt(i[name]);
            } else {
              d[name] += parseInt(i[name]);
            }
          }
        }
      }
    });
  }

  const p = (n) => n === "" ? 0 : n;
  for (const i of sensors) {
    i.color = i["カメラプリセット位置"] !== "" ? "blue" : "red";
    i["上り・交通量"] = p(i["上り・小型交通量"]) + p(i["上り・大型交通量"]) + p(i["上り・車種判別不能交通量"]);
    i["下り・交通量"] = p(i["下り・小型交通量"]) + p(i["下り・大型交通量"]) + p(i["下り・車種判別不能交通量"]);
    i["交通量"] = i["上り・交通量"] + i["下り・交通量"];
    delete i["時間帯"];
    delete i["時間コード"];
  }
  await Deno.writeTextFile("data_processed/" + sdate + ".csv", CSV.stringify(sensors));
};

const slotsPerDay = day1 / min5; // 288
const recheckDays = 7; // 直近この日数分は 5分枠が揃っていなければ再集計する

const isComplete = async (fn) => {
  const data = await CSV.fetchJSON(fn);
  return data.some(i => parseInt(i.count) >= slotsPerDay);
};

if (import.meta.main) {
  const force = Deno.args.includes("--force"); // 全期間を再集計

  const today = new DateTime().toLocal(TimeZone.JST).day;
  const startday = new Day("20250512");
  let n = 0;
  for (let d = today.prevDay(); d.isAfter(startday) || d.equals(startday); d = d.prevDay(), n++) {
    const sdate = d.toStringYMD();
    const fn = "data_processed/" + sdate + ".csv";
    if (!force && await existsFile(fn)) {
      if (n >= recheckDays || await isComplete(fn)) continue;
      console.log(sdate, "incomplete, re-aggregate");
    }
    // 5分データはローカルになければ GitHub Releases から取得
    const src = await ensureDay(sdate);
    if (src == "none") {
      console.log(sdate, "no raw data, skip");
      continue;
    }
    console.log(sdate);
    await makeDataSummary(sdate);
    // 全期間の再集計ではディスクを圧迫しないよう、取得した分は消す
    if (force && src == "downloaded") await removeLocalDay(sdate);
  }
}
