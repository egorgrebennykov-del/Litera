import dotenv from "dotenv";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { nhostGraphQL } from "../utils/nhostClient.js";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(scriptDir, "../.env") });
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

async function updateDiscounts() {
  const data = await nhostGraphQL(`
    query FetchBooksForDiscounts {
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

  const discountedBooks = books.map((b) => {
    const price = Number(b.price) || 10;
    const regularPrice = Math.round(price * 1.25 * 100) / 100;
    return {
      id: b.id,
      title: b.name,
      url: `/book/${b.id}`,
      image: b.image || "",
      price,
      regularPrice,
      currency: "EUR",
      publisher: b.publisher || "",
      author: b.info?.author || "",
      store: "transbaltik.ru",
      discountPercent: 20,
    };
  });

  const lookup = await nhostGraphQL(`
    query LookupDiscounts {
      discounts(limit: 1) {
        id
      }
    }
  `);
  const existingId = lookup?.discounts?.[0]?.id;

  const payload = {
    updatedAt: new Date().toISOString(),
    products: discountedBooks,
  };

  if (existingId) {
    await nhostGraphQL(
      `
        mutation UpdateDiscounts($id: uuid!, $books: json!) {
          update_discounts_by_pk(pk_columns: { id: $id }, _set: { books: $books }) {
            id
          }
        }
      `,
      { id: existingId, books: payload },
    );
  } else {
    await nhostGraphQL(
      `
        mutation InsertDiscounts($books: json!) {
          insert_discounts_one(object: { books: $books }) {
            id
          }
        }
      `,
      { books: payload },
    );
  }

  console.log(`Saved ${discountedBooks.length} discounted books to Nhost discounts table (EUR).`);
}

updateDiscounts().catch((err) => {
  console.error("Failed to update discounts:", err.message);
  process.exitCode = 1;
});
