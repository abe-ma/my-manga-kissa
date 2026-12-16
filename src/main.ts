import { readFile, writeFile } from "node:fs/promises";
import { XMLParser } from "fast-xml-parser";
import { discover } from "./discover.js";
import type { ViewData, ViewEpisode, ViewFound } from "./view.js";

// kind 省略時は RSS。"rookie" はジャンプルーキー、"yanmaga" はヤンマガWebの作品ページを読む。
// "mangaone" はマンガワンの話一覧API(protobuf)を読む。
// "magapoke-free" はマガポケの作品ページを見て、無料話の更新を知らせる(話ごとの無料判定はできないため)
type Series = { name: string; feed: string; kind?: "rookie" | "magapoke-free" | "yanmaga" | "mangaone" };
// tag は新連載・読切(登録していない作品の通知)のとき。guid はその話のURL
type Episode = { guid: string; series: string; title: string; url: string; date?: string; tag?: string };
type State = { feeds: Record<string, string[]>; discovery?: string[] };

const STATE_PATH = new URL("../state/seen.json", import.meta.url);
const VIEW_PATH = new URL("../state/episodes.json", import.meta.url);
const CONFIG_PATH = new URL("../config/series.json", import.meta.url);
const MAX_SEEN_PER_FEED = 200;
const DIGEST_CHUNK = 20;
const VIEW_EPISODES = 5;
const MAX_DISCOVERY = 2000;
const VIEW_FOUND = 30;
const TAG_LABEL = { new: "新連載", oneshot: "読切" } as const;

const UA = { "User-Agent": "my-manga-kissa/0.1 (personal use)" };

// これらのサイトは、無料で読める話だけを返すフィード(?free_only=1)を持つ。
// 先行公開(有料)の話ではなく、無料になった時点で通知するために使う
const FREE_ONLY_HOSTS = new Set(["shonenjumpplus.com", "tonarinoyj.jp", "www.sunday-webry.com", "comic-days.com"]);

const toIso = (v: unknown) => (v ? new Date(String(v)).toISOString() : undefined);

async function fetchRss(s: Series): Promise<Episode[]> {
  const url = new URL(s.feed);
  if (FREE_ONLY_HOSTS.has(url.host)) url.searchParams.set("free_only", "1");
  const res = await fetch(url, { headers: UA });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const xml = new XMLParser().parse(await res.text());
  const items = [xml.rss.channel.item ?? []].flat();
  return items.map((i: Record<string, unknown>) => ({
    guid: String(i.guid),
    series: s.name,
    title: String(i.title),
    url: String(i.link),
    // 無料になった日時があればそれを、なければ公開日時を使う
    date: toIso(i["giga:freeTermStartDate"] ?? i.pubDate),
  }));
}

// ジャンプルーキーはRSSが無いので、作品ページの話一覧を読む
async function fetchRookie(s: Series): Promise<Episode[]> {
  const res = await fetch(s.feed, { headers: UA });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const origin = new URL(s.feed).origin;
  const episodes = [
    ...html.matchAll(
      /data-episode-id="(\d+)"[\s\S]*?<a class="episode-content" href="([^"]+)"[\s\S]*?class="episode-title">([^<]*)</g,
    ),
  ].map((m) => ({ guid: m[1], series: s.name, title: m[3].replace(/\s+/g, " ").trim(), url: origin + m[2] }));
  episodes.reverse(); // ページは古い順なので、RSSと同じ新しい順にそろえる
  // 0件はページ構造の変更を疑い、「新着なし」と区別するためエラーにする
  if (episodes.length === 0) throw new Error("no episodes found (page layout changed?)");
  return episodes;
}

// ヤンマガWebはRSSが無いので、作品ページの話一覧を読む。一覧には最初の数話と最新の数話が並び、
// 話ごとに無料かどうかのフラグ(data-is-free)があるので、無料になった話だけを返す
async function fetchYanmaga(s: Series): Promise<Episode[]> {
  const res = await fetch(s.feed, { headers: UA });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const origin = new URL(s.feed).origin;
  const items = [...html.matchAll(/<li class="mod-episode-item"([^>]*)>([\s\S]*?)<\/li>/g)];
  // 0件はページ構造の変更を疑い、「新着なし」と区別するためエラーにする
  if (items.length === 0) throw new Error("no episodes found (page layout changed?)");
  const attr = (attrs: string, name: string) => attrs.match(new RegExp(`${name}="([^"]*)"`))?.[1];
  const decode = (t: string) => t.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
  const episodes: Episode[] = [];
  for (const [, attrs, body] of items) {
    const path = attr(attrs, "data-original-url");
    const title = attr(attrs, "data-episode-title");
    // data-is-free が false でも、キャンペーンで「70pt → 無料」と表示される話は無料で読める(会員登録は必要)
    const free = attr(attrs, "data-is-free") === "true" || body.includes("mod-episode-point--free");
    if (!path || !title || !free) continue;
    const d = body.match(/mod-episode-date">(\d{4})\/(\d{2})\/(\d{2})</);
    episodes.push({
      guid: path.split("/").pop()!,
      series: s.name,
      title: decode(title),
      url: origin + path,
      date: d ? new Date(`${d[1]}-${d[2]}-${d[3]}T00:00:00+09:00`).toISOString() : undefined,
    });
  }
  console.log(`yanmaga ${s.name}: ${items.length} items, ${episodes.length} free`);
  return episodes.reverse(); // 古い順なので、新しい順にそろえる
}

// マンガワンの話一覧API(protobuf)を読む。一覧の各話は 1:id 2:話数 5:日付 16:閲覧条件(ある話は
// チケット/アイテムが必要) を持つので、16が無い話=誰でも無料で読める話だけを返す
function pbFields(b: Uint8Array): [number, number | Uint8Array][] {
  const out: [number, number | Uint8Array][] = [];
  let i = 0;
  const varint = () => {
    let v = 0;
    for (let sh = 0; ; sh += 7) {
      const c = b[i++];
      v += (c & 0x7f) * 2 ** sh;
      if (c < 128) return v;
    }
  };
  while (i < b.length) {
    const k = varint();
    const w = k & 7;
    if (w === 0) out.push([k >> 3, varint()]);
    else if (w === 2) {
      const l = varint();
      out.push([k >> 3, b.subarray(i, i + l)]);
      i += l;
    } else if (w === 5) i += 4;
    else if (w === 1) i += 8;
    else throw new Error(`unsupported wire type ${w}`);
  }
  return out;
}

async function fetchMangaone(s: Series): Promise<Episode[]> {
  const u = new URL(s.feed);
  const titleId = u.pathname.match(/\/manga\/(\d+)/)?.[1];
  if (!titleId) throw new Error("title id not found in feed url");
  const api = new URL("/api/client", u.origin);
  api.search = `?rq=viewer/chapter_list&title_id=${titleId}&type=chapter&page=1&limit=10&sort_type=desc`;
  const res = await fetch(api, { headers: UA });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const top = pbFields(new Uint8Array(await res.arrayBuffer()));
  const list = top.find(([f]) => f === 1)?.[1];
  if (!(list instanceof Uint8Array)) throw new Error("chapter list not found (API changed?)");
  const dec = new TextDecoder();
  const items = pbFields(list).filter(([f]) => f === 1).map(([, v]) => pbFields(v as Uint8Array));
  if (items.length === 0) throw new Error("no episodes found (API changed?)");
  const episodes: Episode[] = [];
  for (const it of items) {
    const get = (n: number) => it.find(([f]) => f === n)?.[1];
    const id = get(1);
    const title = get(2);
    if (typeof id !== "number" || !(title instanceof Uint8Array) || (get(16) as Uint8Array | undefined)?.length) continue;
    const d = get(5) instanceof Uint8Array ? dec.decode(get(5) as Uint8Array).match(/(\d{4})\/(\d{2})\/(\d{2})/) : null;
    episodes.push({
      guid: String(id),
      series: s.name,
      title: dec.decode(title),
      url: `${u.origin}/manga/${titleId}/chapter/${id}`,
      date: d ? new Date(`${d[1]}-${d[2]}-${d[3]}T00:00:00+09:00`).toISOString() : undefined,
    });
  }
  console.log(`mangaone ${s.name}: ${items.length} items, ${episodes.length} free`);
  return episodes; // APIは新しい順
}

// マガポケは話ごとの無料/有料が公開ページに無いので、「無料話の件数」と「次回無料更新」の表示が
// 変わったことを、無料話の更新として扱う(どの話かは分からないので、作品ページへのリンクになる)
async function fetchMagapokeFree(s: Series): Promise<Episode[]> {
  const res = await fetch(s.feed, { headers: UA });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const json = html.match(/<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (!json) throw new Error("__NUXT_DATA__ not found (page layout changed?)");
  const data = JSON.parse(json) as unknown[];
  // devalue形式: オブジェクトの値は、配列内の位置(インデックス)で参照されている
  const info = data.find((v) => typeof v === "object" && v !== null && "free_episode_count" in v) as
    | Record<string, number>
    | undefined;
  if (!info) throw new Error("free_episode_count not found (page layout changed?)");
  const count = data[info.free_episode_count];
  const next = String(data[info.next_updated_text] ?? "");
  if (typeof count !== "number") throw new Error("free_episode_count is not a number");
  return [
    {
      guid: `free:${count}|${next}`,
      series: s.name,
      title: `無料話が更新されました(無料${count}話)`,
      url: s.feed,
    },
  ];
}

const fetchEpisodes = (s: Series) =>
  s.kind === "rookie"
    ? fetchRookie(s)
    : s.kind === "magapoke-free"
      ? fetchMagapokeFree(s)
      : s.kind === "yanmaga"
        ? fetchYanmaga(s)
        : s.kind === "mangaone"
          ? fetchMangaone(s)
          : fetchRss(s);

// Markdownのリンク文字列に [ ] があると壊れるので、全角にする
const mdText = (t: string) => t.replace(/\[/g, "［").replace(/\]/g, "］");

async function notifyDigest(eps: Episode[]): Promise<void> {
  const topic = process.env.NTFY_TOPIC;
  if (!topic) throw new Error("NTFY_TOPIC is not set");
  const server = process.env.NTFY_SERVER ?? "https://ntfy.sh";
  const res = await fetch(server, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      topic,
      title: eps.length === 1 ? eps[0].series : `新着 ${eps.length}話`,
      message: eps
        .map((e) => `- ${e.tag ? `【${e.tag}】` : ""}[${mdText(e.title.includes(e.series) ? e.title : `${e.series} ${e.title}`)}](${e.url})`)
        .join("\n"),
      markdown: true,
      click: eps.length === 1 ? eps[0].url : undefined,
      tags: ["books"],
    }),
  });
  if (!res.ok) throw new Error(`ntfy: HTTP ${res.status}`);
}

async function main() {
  const series: Series[] = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
  const state: State = JSON.parse(await readFile(STATE_PATH, "utf8"));

  const pending: Episode[] = [];
  const nextFeeds: Record<string, string[]> = {};
  const failed: string[] = [];
  const prevView: ViewData = await readFile(VIEW_PATH, "utf8").then(JSON.parse, () => ({ series: {} }));
  const now = new Date().toISOString();
  const view: ViewData = { updatedAt: now, series: {} };

  for (const s of series) {
    // 既読が空のものは、まだ登録されていないものとして扱う(取得に失敗した作品を「既読ゼロ」で保存すると、
    // 次回に全話が新着として通知されてしまうため)
    const known = state.feeds[s.feed]?.length ? state.feeds[s.feed] : undefined;
    // 取得失敗でも既存の既読状態は保持する
    if (known) nextFeeds[s.feed] = known;
    let episodes: Episode[];
    try {
      episodes = await fetchEpisodes(s);
    } catch (e) {
      console.error(`fetch failed: ${s.name}`, e);
      failed.push(s.name);
      continue;
    }
    const guids = episodes.map((e) => e.guid);
    const prevEps = new Map(prevView.series[s.feed]?.episodes.map((e) => [e.guid, e]));
    view.series[s.feed] = {
      name: s.name,
      episodes: episodes.slice(0, VIEW_EPISODES).map((e): ViewEpisode => ({
        guid: e.guid,
        title: e.title,
        url: e.url,
        date: e.date ?? null,
        // 既読済みの話は、いつ見つけたか分からないので null にする(新着だけ現在時刻)
        firstSeen: prevEps.get(e.guid)?.firstSeen ?? (known && !known.includes(e.guid) ? now : null),
      })),
    };
    if (!known) {
      // 新規に追加した作品は、既存の話を通知せず登録だけする
      nextFeeds[s.feed] = guids;
      console.log(`seeded: ${s.name} (${guids.length})`);
      continue;
    }
    const seen = new Set(known);
    pending.push(...episodes.filter((e) => !seen.has(e.guid)));
  }

  // 登録していない作品の新連載・読切。初回(既読リストが無いとき)は通知せず登録だけする
  const watched = new Set(series.map((s) => s.name));
  const { found, failed: discoverFailed } = await discover();
  const nextDiscovery = [...(state.discovery ?? [])];
  const knownKeys = new Set(nextDiscovery);
  const freshFound = found.filter((f) => !knownKeys.has(f.key));
  const seedingDiscovery = !state.discovery;
  const viewFound: ViewFound[] = freshFound.map((f) => ({ ...f, firstSeen: seedingDiscovery ? null : now }));
  if (seedingDiscovery) {
    nextDiscovery.push(...freshFound.map((f) => f.key));
    console.log(`seeded discovery: ${freshFound.length}`);
  } else {
    for (const f of freshFound) {
      // 登録済みの作品の話は、作品ごとの通知で届くので除く
      if (f.kind === "new" && watched.has(f.series)) nextDiscovery.push(f.key);
      else pending.push({ guid: f.key, series: f.series, title: f.title, url: f.url, tag: TAG_LABEL[f.kind] });
    }
  }
  const shown = viewFound.filter((f) => !(f.kind === "new" && watched.has(f.series)));
  const shownKeys = new Set(shown.map((f) => f.key));
  view.found = [...shown, ...(prevView.found ?? []).filter((f) => !shownKeys.has(f.key))].slice(0, VIEW_FOUND);

  // 通知に失敗した話は既読にせず、次回に再試行する
  const feedOf = new Map(series.map((s) => [s.name, s.feed]));
  for (let i = 0; i < pending.length; i += DIGEST_CHUNK) {
    const chunk = pending.slice(i, i + DIGEST_CHUNK);
    try {
      await notifyDigest(chunk);
      console.log(`notified: ${chunk.length} episodes`);
    } catch (e) {
      console.error(`notify failed (${chunk.length} episodes)`, e);
      continue;
    }
    for (const ep of chunk) (ep.tag ? nextDiscovery : nextFeeds[feedOf.get(ep.series)!]).push(ep.guid);
  }
  for (const feed of Object.keys(nextFeeds)) nextFeeds[feed] = nextFeeds[feed].slice(-MAX_SEEN_PER_FEED);

  // 取得に失敗した作品は、前回の表示データを残す
  for (const s of series) view.series[s.feed] ??= prevView.series[s.feed];
  await writeFile(VIEW_PATH, JSON.stringify(view, null, 1) + "\n");
  await writeFile(STATE_PATH, JSON.stringify({ feeds: nextFeeds, discovery: nextDiscovery.slice(-MAX_DISCOVERY) }, null, 1) + "\n");
  if (failed.length || discoverFailed.length) console.error(`failed: ${[...failed, ...discoverFailed].join(", ")}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
