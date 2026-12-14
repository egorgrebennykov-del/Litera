import test from "node:test";
import assert from "node:assert/strict";
import {
  clearYandexDiskImageCache,
  extractPartHint,
  isYandexDiskUrl,
  pickBestImageItem,
  pickMatchingSubdir,
  resolveYandexDiskImageUrl,
} from "../server/yandexDiskImage.js";

test("isYandexDiskUrl and extractPartHint detect URLs and part numbers cleanly", () => {
  assert.equal(isYandexDiskUrl("https://disk.yandex.ru/d/UHT9Aegtwyx8Zw"), true);
  assert.equal(isYandexDiskUrl("https://disk.360.yandex.ru/i/abc"), true);
  assert.equal(isYandexDiskUrl("https://cdn.eksmo.ru/cover.jpg"), false);

  assert.equal(
    extractPartHint("Учебник арабского языка Корана. Часть 2. 6-е изд."),
    "2",
  );
  assert.equal(
    extractPartHint("Учебник арабского языка Корана. В 4 ч. Ч. 3 (2 книги)"),
    "3",
  );
  assert.equal(extractPartHint("Арабско-русский словарь пословиц"), "");
});

test("pickBestImageItem prefers full-size image over _240/_65 thumbnails and honors part hint", () => {
  const best = pickBestImageItem([
    {
      name: "Словарь_65.jpg",
      type: "file",
      media_type: "image",
      size: 2500,
      preview: "https://downloader.disk.yandex.ru/preview/thumb65",
    },
    {
      name: "Словарь_240.jpg",
      type: "file",
      media_type: "image",
      size: 12000,
      preview: "https://downloader.disk.yandex.ru/preview/thumb240",
    },
    {
      name: "Словарь.jpg",
      type: "file",
      media_type: "image",
      size: 180000,
      preview: "https://downloader.disk.yandex.ru/preview/full",
    },
  ]);
  assert.equal(best, "https://downloader.disk.yandex.ru/preview/full");

  const partPicked = pickBestImageItem(
    [
      {
        name: "Книга_1.jpg",
        type: "file",
        media_type: "image",
        size: 100000,
        preview: "https://downloader.disk.yandex.ru/preview/part1",
      },
      {
        name: "Книга_2.jpg",
        type: "file",
        media_type: "image",
        size: 100000,
        preview: "https://downloader.disk.yandex.ru/preview/part2",
      },
    ],
    "Книга. Часть 2",
  );
  assert.equal(partPicked, "https://downloader.disk.yandex.ru/preview/part2");
});

test("pickMatchingSubdir matches nested Ч.1 / Ч.2 / Ч.3 directories accurately", () => {
  const dirs = [
    { name: "Ч.1", type: "dir", path: "/Ч.1" },
    { name: "Ч.2", type: "dir", path: "/Ч.2" },
    { name: "Ч.3", type: "dir", path: "/Ч.3" },
  ];

  assert.equal(
    pickMatchingSubdir(dirs, "Учебник Корана. Часть 2")?.name,
    "Ч.2",
  );
  assert.equal(
    pickMatchingSubdir(dirs, "Учебник Корана. В 4 ч. Ч. 3 (2 книги)")?.name,
    "Ч.3",
  );
  assert.equal(pickMatchingSubdir(dirs, "")?.name, "Ч.1");
});

test("resolveYandexDiskImageUrl handles single files, folders, nested subdirs, and caches calls", async (t) => {
  clearYandexDiskImageCache();
  t.after(() => clearYandexDiskImageCache());

  let apiCalls = 0;
  const mockFetch = async (urlStr) => {
    apiCalls += 1;
    const u = new URL(urlStr);
    const pub = u.searchParams.get("public_key");
    const subPath = u.searchParams.get("path") || "";

    if (pub === "https://disk.yandex.ru/i/single") {
      return new Response(
        JSON.stringify({
          type: "file",
          preview: "https://downloader.disk.yandex.ru/preview/single",
        }),
        { status: 200 },
      );
    }

    if (pub === "https://disk.yandex.ru/d/flat") {
      return new Response(
        JSON.stringify({
          type: "dir",
          _embedded: {
            items: [
              {
                name: "Cover_240.jpg",
                type: "file",
                media_type: "image",
                size: 8000,
                preview: "https://downloader.disk.yandex.ru/preview/flat_240",
              },
              {
                name: "Cover.jpg",
                type: "file",
                media_type: "image",
                size: 95000,
                preview: "https://downloader.disk.yandex.ru/preview/flat_full",
              },
            ],
          },
        }),
        { status: 200 },
      );
    }

    if (pub === "https://disk.yandex.ru/d/nested" && !subPath) {
      return new Response(
        JSON.stringify({
          type: "dir",
          _embedded: {
            items: [
              { name: "Ч.1", type: "dir", path: "/Ч.1" },
              { name: "Ч.2", type: "dir", path: "/Ч.2" },
              { name: "Ч.3", type: "dir", path: "/Ч.3" },
            ],
          },
        }),
        { status: 200 },
      );
    }

    if (pub === "https://disk.yandex.ru/d/nested" && subPath === "/Ч.2") {
      return new Response(
        JSON.stringify({
          type: "dir",
          _embedded: {
            items: [
              {
                name: "Ch2_240.jpg",
                type: "file",
                media_type: "image",
                size: 7000,
                preview: "https://downloader.disk.yandex.ru/preview/ch2_240",
              },
              {
                name: "Ch2.jpg",
                type: "file",
                media_type: "image",
                size: 88000,
                preview: "https://downloader.disk.yandex.ru/preview/ch2_full",
              },
            ],
          },
        }),
        { status: 200 },
      );
    }

    if (pub === "https://disk.yandex.ru/d/nested" && subPath === "/Ч.1") {
      return new Response(
        JSON.stringify({
          type: "dir",
          _embedded: {
            items: [
              {
                name: "Ch1.jpg",
                type: "file",
                media_type: "image",
                size: 82000,
                preview: "https://downloader.disk.yandex.ru/preview/ch1_full",
              },
            ],
          },
        }),
        { status: 200 },
      );
    }

    return new Response("{}", { status: 404 });
  };

  assert.equal(
    await resolveYandexDiskImageUrl("https://disk.yandex.ru/i/single", {
      fetchImpl: mockFetch,
    }),
    "https://downloader.disk.yandex.ru/preview/single",
  );

  assert.equal(
    await resolveYandexDiskImageUrl("https://disk.yandex.ru/d/flat", {
      fetchImpl: mockFetch,
    }),
    "https://downloader.disk.yandex.ru/preview/flat_full",
  );

  const ch2 = await resolveYandexDiskImageUrl("https://disk.yandex.ru/d/nested", {
    titleHint: "Учебник арабского языка Корана. Часть 2",
    fetchImpl: mockFetch,
  });
  assert.equal(ch2, "https://downloader.disk.yandex.ru/preview/ch2_full");

  const callsBeforeCache = apiCalls;
  const ch2Cached = await resolveYandexDiskImageUrl(
    "https://disk.yandex.ru/d/nested",
    {
      titleHint: "Другая книга. Часть 2",
      fetchImpl: mockFetch,
    },
  );
  assert.equal(ch2Cached, "https://downloader.disk.yandex.ru/preview/ch2_full");
  assert.equal(apiCalls, callsBeforeCache);

  const chDefault = await resolveYandexDiskImageUrl(
    "https://disk.yandex.ru/d/nested",
    { fetchImpl: mockFetch },
  );
  assert.equal(chDefault, "https://downloader.disk.yandex.ru/preview/ch1_full");
});
