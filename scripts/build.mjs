/**
 * Сборка русскоязычного плейлиста «IPTV-playlist».
 *
 * Как работает:
 *   1. Каталог каналов iptv-org (channels.json) даёт названия, страны, категории, логотипы.
 *   2. Потоки iptv-org (streams.json) — все варианты ссылок на каждый канал.
 *   3. Запасные источники (RU/BY/KZ плейлисты) добавляют потоки, которых нет в каталоге.
 *   4. Отдельно подбираются русские названия каналов из плейлистов стран (каталог даёт латиницу).
 *   5. Каждый поток проверяется вживую: https, CORS, манифест, вариант, видеофрагмент, скорость.
 *   6. Рабочие потоки раскладываются по категориям, с архивом — первыми.
 *   7. Пишется IPTV-playlist.m3u + папка playlists/ и streams/ (по категориям и по одному каналу).
 *
 * Запуск:  node scripts/build.mjs [--limit-per-channel=4] [--concurrency=10] [--timeout=15000]
 */

import path from 'node:path';
import fs from 'node:fs';
import {
  ROOT, CATEGORIES, categoryTitle, cleanName, ensureDir, fetchJson, fetchText,
  mapLimit, parseM3U, pickCategory, probeStream, slugify, writeFile,
} from './lib.mjs';
import { CHECK } from './config.mjs';
import { russianName } from './names.mjs';

const args = Object.fromEntries(
  process.argv.slice(2)
    .filter((arg) => arg.startsWith('--'))
    .map((arg) => {
      const [key, value = 'true'] = arg.replace(/^--/, '').split('=');
      return [key, value];
    }),
);

const LIMIT_PER_CHANNEL = Number(args['limit-per-channel'] || CHECK.limitPerChannel);
const CONCURRENCY = Number(args.concurrency || CHECK.concurrency);
const TIMEOUT_MS = Number(args.timeout || CHECK.timeoutMs);
const MAX_TOTAL_MS = CHECK.maxTotalMs;

/** Запасные источники: только открытые плейлисты стран. */
const SOURCES = [
  { id: 'ru', name: 'Россия', url: 'https://iptv-org.github.io/iptv/countries/ru.m3u' },
  { id: 'by', name: 'Беларусь', url: 'https://iptv-org.github.io/iptv/countries/by.m3u' },
  { id: 'kz', name: 'Казахстан', url: 'https://iptv-org.github.io/iptv/countries/kz.m3u' },
  { id: 'ua', name: '�������', url: 'https://iptv-org.github.io/iptv/countries/ua.m3u' },{ id: 'rus', name: 'Русскоязычные', url: 'https://iptv-org.github.io/iptv/languages/rus.m3u' },
  { id: 'ee', name: '�������', url: 'https://iptv-org.github.io/iptv/countries/ee.m3u' },{ id: 'lv', name: '������', url: 'https://iptv-org.github.io/iptv/countries/lv.m3u' },{ id: 'lt', name: '�����', url: 'https://iptv-org.github.io/iptv/countries/lt.m3u' },{ id: 'free-tv', name: 'Free-TV', url: 'https://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8' },
];

const CYRILLIC = /[а-яё]/i;

/** Русскоязычность: кириллица в названии, страна RU/BY/KZ или язык rus. */
function isRussian(channel) {
  const countries = (channel.countries || []).map((c) => String(c).toUpperCase());
  if (countries.some((c) => ['RU', 'BY', 'KZ'].includes(c))) return true;
  if ((channel.languages || []).some((l) => String(l).toLowerCase() === 'rus')) return true;
  return CYRILLIC.test(channel.name || '');
}

async function loadCatalog() {
  console.log('Загружаю каталог iptv-org (channels, streams, logos)…');
  const [channels, streams, logos] = await Promise.all([
    fetchJson('https://iptv-org.github.io/api/channels.json'),
    fetchJson('https://iptv-org.github.io/api/streams.json'),
    fetchJson('https://iptv-org.github.io/api/logos.json'),
  ]);

  const channelsById = new Map(channels.map((c) => [c.id, c]));

  const streamsByChannel = new Map();
  for (const stream of streams) {
    if (!stream.channel) continue;
    if (stream.status && stream.status !== 'online') continue;
    if (!/^https:\/\//i.test(stream.url || '')) continue;
    if (!channelsById.has(stream.channel)) continue;
    const list = streamsByChannel.get(stream.channel) || [];
    list.push(stream.url);
    streamsByChannel.set(stream.channel, list);
  }

  const logoByChannel = new Map();
  for (const logo of logos) {
    if (!logo.channel || !logo.feed || !logo.in_use) continue;
    if (!logoByChannel.has(logo.channel)) logoByChannel.set(logo.channel, logo.url);
  }

  console.log(`  каналов: ${channels.length}, каналов с https-потоками: ${streamsByChannel.size}`);
  return { channelsById, streamsByChannel, logoByChannel };
}

async function loadExtraSources(catalog, names) {
  const extras = [];

  for (const source of SOURCES) {
    try {
      const text = await fetchText(source.url);
      const items = parseM3U(text, source.url);
      console.log(`  ${source.name}: ${items.length} строк`);
      for (const item of items) {
        if (!/^https:\/\//i.test(item.url)) continue;
        const tvgId = item.attrs['tvg-id'] || '';
        const baseId = tvgId.split('@')[0];
        const catalogEntry = baseId ? catalog.channelsById.get(baseId) : null;
        const name = cleanName(item.name || catalogEntry?.name || '');
        if (!name) continue;
        const key = baseId || slugify(name);

        if (baseId && CYRILLIC.test(name) && !names.has(baseId)) names.set(baseId, name);

        extras.push({
          channelKey: key,
          name,
          catalogName: catalogEntry?.name || name,
          logo: item.attrs['tvg-logo'] || (baseId ? catalog.logoByChannel.get(baseId) : '') || '',
          countries: catalogEntry ? catalogEntry.countries || [] : source.id === 'by' ? ['BY'] : source.id === 'kz' ? ['KZ'] : ['RU'],
          categories: catalogEntry ? catalogEntry.categories || [] : [],
          languages: catalogEntry ? catalogEntry.languages || [] : ['rus'],
          url: item.url,
          catchup: Boolean(item.catchup),
          source: source.name,
        });
      }
    } catch (error) {
      console.log(`  ${source.name}: ошибка (${error.message})`);
    }
  }

  return extras;
}

function buildCandidates(catalog, extras) {
  const byKey = new Map();

  const add = (candidate) => {
    const key = candidate.channelKey;
    const entry = byKey.get(key) || {
      key,
      catalogName: candidate.catalogName,
      logo: candidate.logo,
      countries: candidate.countries,
      categories: candidate.categories,
      languages: candidate.languages,
      flows: [],
      sources: new Set(),
      names: new Set(),
    };

    if (candidate.logo && !entry.logo) entry.logo = candidate.logo;
    if (candidate.categories && candidate.categories.length) entry.categories = candidate.categories;
    if (candidate.languages && candidate.languages.length) entry.languages = candidate.languages;
    entry.sources.add(candidate.source);
    if (candidate.name) entry.names.add(cleanName(candidate.name));

    const known = entry.flows.find((flow) => flow.url === candidate.url);
    if (known) known.catchup = known.catchup || candidate.catchup;
    else entry.flows.push({ url: candidate.url, catchup: candidate.catchup, source: candidate.source });

    byKey.set(key, entry);
  };

  for (const [id, urls] of catalog.streamsByChannel) {
    const channel = catalog.channelsById.get(id);
    if (!channel) continue;
    const candidate = {
      channelKey: id,
      name: channel.name,
      catalogName: channel.name,
      logo: catalog.logoByChannel.get(id) || '',
      countries: channel.countries || [],
      categories: channel.categories || [],
      languages: channel.languages || [],
      source: 'iptv-org',
    };
    if (!isRussian(candidate)) continue;
    for (const url of urls) add({ ...candidate, url, catchup: false });
  }

  for (const item of extras) {
    if (!isRussian(item)) continue;
    add(item);
  }

  return [...byKey.values()];
}

/** Имя канала для пользователя: русское название, если оно есть, иначе из каталога. */
function pickDisplayName(entry, names) {
  const ru = names.get(entry.key);
  if (ru) return cleanName(ru);
  const cyr = [...entry.names].find((name) => CYRILLIC.test(name));
  if (cyr) return cleanName(cyr);
  const base = cleanName(entry.catalogName || entry.key);
  return russianName(base) || base;
}

async function main() {
  const started = Date.now();
  const catalog = await loadCatalog();
  console.log('Загружаю запасные источники…');
  const names = new Map();
  const extras = await loadExtraSources(catalog, names);

  const entries = buildCandidates(catalog, extras);
  console.log(`\nКандидатов (уникальных каналов): ${entries.length}`);

  const tasks = [];
  for (const entry of entries) {
    const flows = [...entry.flows]
      .sort((a, b) => Number(b.catchup) - Number(a.catchup) || a.url.length - b.url.length)
      .slice(0, LIMIT_PER_CHANNEL);
    for (const flow of flows) tasks.push({ entry, flow });
  }
  console.log(`Потоков к проверке: ${tasks.length}\n`);

  let done = 0;
  const results = await mapLimit(tasks, CONCURRENCY, async ({ entry, flow }) => {
    const probe = await probeStream(flow.url, { timeoutMs: TIMEOUT_MS, maxTotalMs: MAX_TOTAL_MS });
    done++;
    if (done % 25 === 0 || done === tasks.length) process.stdout.write(`\r  проверено ${done}/${tasks.length}   `);
    return { entry, flow, probe };
  });
  process.stdout.write('\n');

  const alive = results.filter((result) => result.probe.alive);
  console.log(`Живых потоков: ${alive.length} из ${results.length}`);

  // Для каждого канала — лучший поток (с архивом в приоритете, затем по скорости).
  const bestByKey = new Map();
  for (const result of alive) {
    const key = result.entry.key;
    const current = bestByKey.get(key);
    if (!current) { bestByKey.set(key, result); continue; }
    if (result.flow.catchup && !current.flow.catchup) { bestByKey.set(key, result); continue; }
    if (!result.flow.catchup && current.flow.catchup) continue;
    if (result.probe.ms < current.probe.ms) bestByKey.set(key, result);
  }

  const channels = [...bestByKey.values()].map(({ entry, flow, probe }) => {
    const name = pickDisplayName(entry, names);
    const category = pickCategory({ name, categories: entry.categories, countries: entry.countries });
    return {
      name,
      url: flow.url,
      logo: entry.logo,
      category,
      categoryTitle: categoryTitle(category),
      catchup: Boolean(flow.catchup),
      ms: probe.ms,
      sources: [...entry.sources],
      countries: entry.countries,
      slug: slugify(entry.key),
      channelKey: entry.key,
    };
  });

  channels.sort((a, b) => a.name.localeCompare(b.name, 'ru'));

  console.log(`\nРабочих каналов: ${channels.length}`);
  for (const category of CATEGORIES) {
    const count = channels.filter((channel) => channel.category === category.id).length;
    console.log(`  ${category.title}: ${count}`);
  }
  const withArchive = channels.filter((channel) => channel.catchup).length;
  const sortedMs = channels.map((c) => c.ms).sort((a, b) => a - b);
  console.log(`  с архивом: ${withArchive}, медиана отклика: ${sortedMs[Math.floor(sortedMs.length / 2)] || 0} мс`);

  writeOutputs(channels, { tasks: tasks.length, checked: results.length, alive: alive.length });
  console.log(`\nГотово за ${Math.round((Date.now() - started) / 1000)} с. Файлы: ${ROOT}`);
}

function m3uEntry(channel) {
  const attrs = [
    `tvg-id="${String(channel.channelKey || '').replace(/"/g, '')}"`,
    `tvg-logo="${String(channel.logo || '').replace(/"/g, '')}"`,
    `group-title="${channel.categoryTitle}"`,
    `tvg-name="${channel.name.replace(/"/g, "'")}"`,
  ];
  const lines = [`#EXTINF:-1 ${attrs.join(' ')},${channel.name}`];
  if (channel.catchup) lines.push('#EXTVLCOPT:vlc-loop');
  lines.push(channel.url);
  return lines;
}

function writeOutputs(channels, stats) {
  const date = new Date().toISOString().slice(0, 10);

  // 1) Общий плейлист по категориям.
  const main = ['#EXTM3U url-tvg="https://epgx.net/epg.xml.gz"', `# IPTV-playlist · ${date} · каналов: ${channels.length} · проверено автоматически`];
  for (const category of CATEGORIES) {
    const list = channels.filter((channel) => channel.category === category.id);
    if (!list.length) continue;
    main.push('', `# ===== ${category.title} (${list.length}) =====`);
    for (const channel of list) main.push(...m3uEntry(channel));
  }
  writeFile(path.join(ROOT, 'IPTV-playlist.m3u'), main.join('\n'));

  // 2) Плейлисты по категориям.
  for (const category of CATEGORIES) {
    const list = channels.filter((channel) => channel.category === category.id);
    if (!list.length) continue;
    const lines = ['#EXTM3U', `# ${category.title} · ${date} · каналов: ${list.length}`];
    for (const channel of list) lines.push(...m3uEntry(channel));
    writeFile(path.join(ROOT, 'playlists', `${category.id}.m3u`), lines.join('\n'));
  }

  // 3) Один канал — один файл.
  const streamsDir = path.join(ROOT, 'streams');
  ensureDir(streamsDir);
  for (const file of fs.readdirSync(streamsDir)) {
    if (file.endsWith('.m3u')) fs.unlinkSync(path.join(streamsDir, file));
  }
  for (const channel of channels) {
    if (!channel.slug || !/^[a-z0-9-]+$/.test(channel.slug)) channel.slug = slugify(channel.name);
    writeFile(path.join(streamsDir, `${channel.slug}.m3u`), ['#EXTM3U', ...m3uEntry(channel)].join('\n'));
  }

  // 4) Данные для сайта и автообновления.
  writeFile(path.join(ROOT, 'data', 'channels.json'), JSON.stringify({
    updatedAt: new Date().toISOString(),
    total: channels.length,
    stats,
    channels: channels.map((channel) => ({
      n: channel.name,
      u: channel.url,
      l: channel.logo,
      c: channel.category,
      g: channel.categoryTitle,
      a: channel.catchup,
      s: channel.slug,
      ms: channel.ms,
      src: channel.sources,
    })),
  }, null, 2));

  const summary = CATEGORIES
    .map((category) => ({ id: category.id, title: category.title, count: channels.filter((c) => c.category === category.id).length }))
    .filter((category) => category.count);

  writeFile(path.join(ROOT, 'data', 'summary.json'), JSON.stringify({
    updatedAt: new Date().toISOString(),
    total: channels.length,
    withArchive: channels.filter((c) => c.catchup).length,
    categories: summary,
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});






