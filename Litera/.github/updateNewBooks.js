import dotenv from "dotenv";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { nhostGraphQL } from "../utils/nhostClient.js";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(scriptDir, "../.env") });
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

async function updateNewBooks() {
  const data = await nhostGraphQL(`
    query FetchBooksForNew {
      books(order_by: { id: desc }, limit: 36) {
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

  const newBooks = books.map((b) => ({
    id: b.id,
    title: b.name,
    url: `/book/${b.id}`,
    image: b.image || "",
    price: Number(b.price) || 0,
    regularPrice: null,
    currency: "EUR",
    publisher: b.publisher || "",
    author: b.info?.author || "",
    store: "transbaltik.ru",
  }));

  const lookup = await nhostGraphQL(`
    query LookupNewBooks {
      new_books(limit: 1) {
        id
      }
    }
  `);
  const existingId = lookup?.new_books?.[0]?.id;

  const payload = {
    updatedAt: new Date().toISOString(),
    products: newBooks,
  };

  if (existingId) {
    await nhostGraphQL(
      `
        mutation UpdateNewBooks($id: uuid!, $books: json!) {
          update_new_books_by_pk(pk_columns: { id: $id }, _set: { books: $books }) {
            id
          }
        }
      `,
      { id: existingId, books: payload },
    );
  } else {
    await nhostGraphQL(
      `
        mutation InsertNewBooks($books: json!) {
          insert_new_books_one(object: { books: $books }) {
            id
          }
        }
      `,
      { books: payload },
    );
  }

  console.log(`Saved ${newBooks.length} new books to Nhost new_books table (EUR).`);
}

updateNewBooks().catch((err) => {
  console.error("Failed to update new books:", err.message);
  process.exitCode = 1;
});
