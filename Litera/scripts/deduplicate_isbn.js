import dotenv from "dotenv";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { nhostGraphQL } from "../utils/nhostClient.js";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env") });

function cleanIsbn(val) {
  if (!val) return "";
  const cleaned = String(val).replace(/[^0-9X]/gi, "").toUpperCase();
  if (cleaned.length === 10 || cleaned.length === 13) return cleaned;
  return "";
}

async function run() {
  console.log("Analyzing books with ISBN in Nhost database...");

  // Fetch in pages of 1000
  let page = 0;
  const pageSize = 1000;
  let hasMore = true;
  const allBooks = [];

  while (hasMore) {
    const data = await nhostGraphQL(
      `
        query FetchBooksPage($limit: Int!, $offset: Int!) {
          books(order_by: { id: asc }, limit: $limit, offset: $offset) {
            id
            price
            publisher
            name
            image
            info
          }
        }
      `,
      { limit: pageSize, offset: page * pageSize },
    );
    const rows = data?.books || [];
    if (rows.length === 0) {
      hasMore = false;
      break;
    }
    allBooks.push(...rows);
    console.log(`Fetched page ${page + 1}: ${rows.length} books (total: ${allBooks.length})`);
    if (rows.length < pageSize) {
      hasMore = false;
      break;
    }
    page++;
  }

  console.log(`Total books fetched: ${allBooks.length}`);

  // Group by clean ISBN
  const isbnGroups = new Map();
  for (const b of allBooks) {
    const rawIsbn = b.info?.isbn || b.info?.isbn13 || b.info?.isbn10;
    const isbn = cleanIsbn(rawIsbn);
    if (!isbn) continue;

    if (!isbnGroups.has(isbn)) {
      isbnGroups.set(isbn, []);
    }
    isbnGroups.get(isbn).push(b);
  }

  console.log(`Unique ISBN groups found: ${isbnGroups.size}`);

  const toDeleteIds = [];
  let duplicateGroupsCount = 0;

  for (const [, list] of isbnGroups.entries()) {
    if (list.length > 1) {
      duplicateGroupsCount++;
      // Sort by price ascending, then prefer one with image, then lowest id
      list.sort((a, b) => {
        const priceA = Number(a.price) || 999999;
        const priceB = Number(b.price) || 999999;
        if (Math.abs(priceA - priceB) > 0.001) {
          return priceA - priceB; // cheapest first
        }
        if (a.image && !b.image) return -1;
        if (!a.image && b.image) return 1;
        return a.id - b.id;
      });

      const losers = list.slice(1);
      for (const loser of losers) {
        toDeleteIds.push(loser.id);
      }
    }
  }

  console.log(`Found ${duplicateGroupsCount} ISBN groups with duplicates.`);
  console.log(`Total duplicate book IDs to delete: ${toDeleteIds.length}`);

  if (toDeleteIds.length > 0) {
    console.log(`Deleting ${toDeleteIds.length} duplicate books in batches...`);
    const batchSize = 100;
    let deletedCount = 0;
    for (let i = 0; i < toDeleteIds.length; i += batchSize) {
      const chunk = toDeleteIds.slice(i, i + batchSize);
      try {
        await nhostGraphQL(
          `
            mutation DeleteDuplicateBooks($ids: [bigint!]!) {
              delete_books(where: { id: { _in: $ids } }) {
                affected_rows
              }
            }
          `,
          { ids: chunk },
        );
        deletedCount += chunk.length;
        console.log(`Deleted batch ${Math.floor(i / batchSize) + 1}: ${deletedCount}/${toDeleteIds.length}`);
      } catch (err) {
        console.warn(`Delete batch failed:`, err.message);
      }
    }
    console.log(`🎉 Finished ISBN deduplication! Deleted ${deletedCount} higher-priced duplicates.`);
  }
}

run().catch(console.error);
