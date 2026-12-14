import process from "node:process";
import "dotenv/config";
import { hasuraGraphQL } from "../server/hasuraProxy.js";
import {
  enrichBookDescription,
  hasRealDescription,
} from "../server/bookDescriptionService.js";

function parseArgs(argv) {
  let ids = [];
  let featured = false;
  let limit = 40;

  for (const arg of argv) {
    if (arg.startsWith("--ids=")) {
      ids.push(
        ...arg
          .slice(6)
          .split(",")
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 0),
      );
    } else if (arg === "--featured") {
      featured = true;
    } else if (arg.startsWith("--limit=")) {
      const parsed = Number(arg.slice(8));
      if (Number.isInteger(parsed) && parsed > 0) {
        limit = parsed;
      }
    }
  }
  return { ids: [...new Set(ids)], featured, limit };
}

function extractBookIdsFromJson(value) {
  const list = Array.isArray(value)
    ? value
    : Array.isArray(value?.products)
      ? value.products
      : [];
  const ids = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (Number.isInteger(Number(item.id)) && Number(item.id) > 0) {
      ids.push(Number(item.id));
    } else if (item.url) {
      const m = /\/book\/(\d+)/.exec(String(item.url));
      if (m?.[1]) ids.push(Number(m[1]));
    }
  }
  return ids;
}

async function collectTargetIds({ ids, featured, limit }) {
  const ordered = [...ids];
  const seen = new Set(ordered);

  if (featured) {
    try {
      const data = await hasuraGraphQL(
        process.env,
        `query ShowcaseTablesForBackfill {
          books_on_home_page(limit: 1) { books }
          book_picks(limit: 1) { books }
          discounts(limit: 1) { books }
          new_books(limit: 1) { books }
        }`,
      );
      for (const field of [
        "books_on_home_page",
        "book_picks",
        "discounts",
        "new_books",
      ]) {
        const raw = data?.[field]?.[0]?.books;
        for (const id of extractBookIdsFromJson(raw)) {
          if (!seen.has(id)) {
            seen.add(id);
            ordered.push(id);
          }
        }
      }
    } catch (err) {
      console.warn("Could not read showcase tables:", err.message);
    }
  }

  return ordered.slice(0, limit);
}

async function fetchBooksByIds(ids) {
  if (!ids.length) return [];
  const data = await hasuraGraphQL(
    process.env,
    `query BooksForEnrichmentById($ids: [bigint!]!) {
      books(where: { id: { _in: $ids } }) {
        id
        name
        price
        publisher
        image
        info
      }
    }`,
    { ids },
  );
  const rows = Array.isArray(data?.books) ? data.books : [];
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

async function fetchFallbackMissingBooks(count) {
  if (count <= 0) return [];
  const data = await hasuraGraphQL(
    process.env,
    `query CandidateBooksMissingDesc {
      books(
        where: { image: { _is_null: false } }
        order_by: { id: asc }
        limit: 250
      ) {
        id
        name
        price
        publisher
        image
        info
      }
    }`,
  );
  const rows = Array.isArray(data?.books) ? data.books : [];
  return rows.filter((b) => !hasRealDescription(b)).slice(0, count);
}

async function runPool(items, concurrency, worker) {
  let index = 0;
  const results = [];
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      results[current] = await worker(items[current], current);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const targetIds = await collectTargetIds(args);
  let books = await fetchBooksByIds(targetIds);

  const missingQueue = books.filter((b) => !hasRealDescription(b));
  if (args.featured && missingQueue.length < args.limit) {
    const extra = await fetchFallbackMissingBooks(
      args.limit - missingQueue.length,
    );
    const seen = new Set(missingQueue.map((b) => Number(b.id)));
    for (const b of extra) {
      if (!seen.has(Number(b.id))) {
        seen.add(Number(b.id));
        missingQueue.push(b);
      }
    }
  }

  const batch = missingQueue.slice(0, args.limit);
  console.log(
    `Selected ${books.length} target books; ${batch.length} missing descriptions (limit=${args.limit}).`,
  );

  let updated = 0;
  let skipped = 0;

  await runPool(batch, 3, async (book) => {
    const res = await enrichBookDescription(book, process.env, {
      persist: true,
      awaitPersist: true,
    });
    if (hasRealDescription(res)) {
      updated += 1;
      console.log(
        `  [+] ${res.id} (${res.info?.description_source}): ${res.name} => ${String(res.info?.description || "").slice(0, 90)}...`,
      );
    } else {
      skipped += 1;
      console.log(`  [-] ${book.id}: could not enrich (${book.name})`);
    }
  });

  console.log(`Backfill finished. Enriched & persisted: ${updated}, Skipped: ${skipped}.`);
}

main().catch((err) => {
  console.error("Backfill failed:", err);
  process.exit(1);
});
