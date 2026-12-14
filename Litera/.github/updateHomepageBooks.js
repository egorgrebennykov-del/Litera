import dotenv from "dotenv";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { nhostGraphQL } from "../utils/nhostClient.js";
import {
  ALLOWED_HOMEPAGE_PUBLISHERS,
  CURATED_HOMEPAGE_BOOK_IDS,
  DEFAULT_HOMEPAGE_BOOKS,
  formatDbBookForHomepage,
  isSuitableHomepageBook,
} from "../utils/getHomepageBooks.js";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(scriptDir, "../.env") });
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

async function updateHomepageBooks() {
  const curatedData = await nhostGraphQL(
    `
      query FetchCuratedHomepageBooks($ids: [bigint!]!) {
        books(where: { id: { _in: $ids } }) {
          id
          name
          price
          publisher
          image
          info
        }
      }
    `,
    { ids: CURATED_HOMEPAGE_BOOK_IDS },
  );

  const curatedById = new Map(
    (curatedData?.books || []).map((b) => [Number(b.id), b]),
  );

  const selected = [];

  for (const pub of ALLOWED_HOMEPAGE_PUBLISHERS) {
    const def = DEFAULT_HOMEPAGE_BOOKS.find((b) => b.publisher === pub.name);
    const curatedRow = def ? curatedById.get(Number(def.id)) : null;
    if (curatedRow && isSuitableHomepageBook(curatedRow)) {
      selected.push(formatDbBookForHomepage(curatedRow, pub.name));
      continue;
    }

    let picked = null;
    try {
      const data = await nhostGraphQL(
        `
          query FetchHomePublisherFallback($pattern: String!) {
            books(
              where: { image: { _is_null: false }, publisher: { _ilike: $pattern } }
              order_by: { price: desc }
              limit: 40
            ) {
              id
              name
              price
              publisher
              image
              info
            }
          }
        `,
        { pattern: pub.ilikePattern },
      );

      const candidates = (data?.books || []).filter((b) => isSuitableHomepageBook(b));
      const localHighRes = candidates.find((b) =>
        String(b.image || "").startsWith("/assets/img/home/"),
      );
      const chosen = localHighRes || candidates[0];
      if (chosen) {
        picked = formatDbBookForHomepage(chosen, pub.name);
      }
    } catch (err) {
      console.warn(`Error fetching for ${pub.name}:`, err.message);
    }

    if (picked) {
      selected.push(picked);
    } else if (def) {
      selected.push({ ...def });
    }
  }

  if (selected.length === 0) {
    console.warn("No books found for target publishers");
    return;
  }

  const lookup = await nhostGraphQL(`
    query LookupHomepageBooks {
      books_on_home_page(limit: 1) {
        id
      }
    }
  `);
  const existingId = lookup?.books_on_home_page?.[0]?.id;

  if (existingId) {
    await nhostGraphQL(
      `
        mutation UpdateHomepageBooks($id: uuid!, $books: json!) {
          update_books_on_home_page_by_pk(pk_columns: { id: $id }, _set: { books: $books }) {
            id
          }
        }
      `,
      { id: existingId, books: selected },
    );
  } else {
    await nhostGraphQL(
      `
        mutation InsertHomepageBooks($books: json!) {
          insert_books_on_home_page_one(object: { books: $books }) {
            id
          }
        }
      `,
      { books: selected },
    );
  }

  console.log(
    `Saved ${selected.length} homepage books (${selected.map((b) => `${b.publisher}: ${b.title}`).join(" | ")}) to Nhost books_on_home_page.`,
  );
}

updateHomepageBooks().catch((err) => {
  console.error("Failed to update homepage books:", err.message);
  process.exitCode = 1;
});
