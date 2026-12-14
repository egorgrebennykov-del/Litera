import dotenv from "dotenv";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { nhostGraphQL } from "../utils/nhostClient.js";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(scriptDir, "../.env") });
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

async function updateBookPicks() {
  const data = await nhostGraphQL(`
    query FetchBooksForPicks {
      books(order_by: { id: asc }, limit: 36) {
        id
        name
        price
        publisher
        image
        info
      }
    }
  `);

  const books = data?.books || [];
  if (books.length === 0) {
    console.warn("No books found in Nhost books table");
    return;
  }

  const picks = books.map((b) => ({
    id: b.id,
    title: b.name,
    url: `/book/${b.id}`,
    image: b.image || "",
    price: Number(b.price) || 0,
    currency: "EUR",
    publisher: b.publisher || "",
    author: b.info?.author || "",
    store: "transbaltik.ru",
  }));

  const lookup = await nhostGraphQL(`
    query LookupBookPicks {
      book_picks(limit: 1) {
        id
      }
    }
  `);
  const existingId = lookup?.book_picks?.[0]?.id;

  if (existingId) {
    await nhostGraphQL(
      `
        mutation UpdateBookPicks($id: uuid!, $books: json!) {
          update_book_picks_by_pk(pk_columns: { id: $id }, _set: { books: $books }) {
            id
          }
        }
      `,
      { id: existingId, books: picks },
    );
  } else {
    await nhostGraphQL(
      `
        mutation InsertBookPicks($books: json!) {
          insert_book_picks_one(object: { books: $books }) {
            id
          }
        }
      `,
      { books: picks },
    );
  }

  console.log(`Saved ${picks.length} book picks to Nhost book_picks table (EUR).`);
}

updateBookPicks().catch((err) => {
  console.error("Failed to update book picks:", err.message);
  process.exitCode = 1;
});
