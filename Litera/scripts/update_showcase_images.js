import dotenv from "dotenv";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { generateBookCoverSvg } from "../utils/generateBookCoverSvg.js";
import { nhostGraphQL } from "../utils/nhostClient.js";
import {
  CURATED_HOMEPAGE_BOOK_IDS,
  selectCuratedHomepageBooks,
} from "../utils/getHomepageBooks.js";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env") });

async function upsertShowcase(table, booksValue) {
  const lookup = await nhostGraphQL(`
    query Lookup${table} {
      ${table}(limit: 1) {
        id
      }
    }
  `);
  const existingId = lookup?.[table]?.[0]?.id;
  if (existingId) {
    await nhostGraphQL(
      `
        mutation Update${table}($id: uuid!, $books: json!) {
          update_${table}_by_pk(pk_columns: { id: $id }, _set: { books: $books }) {
            id
          }
        }
      `,
      { id: existingId, books: booksValue },
    );
  } else {
    await nhostGraphQL(
      `
        mutation Insert${table}($books: json!) {
          insert_${table}_one(object: { books: $books }) {
            id
          }
        }
      `,
      { books: booksValue },
    );
  }
}

async function run() {
  console.log("Fetching books from Nhost...");
  const data = await nhostGraphQL(`
    query FetchBooksForShowcase {
      books(limit: 2000) {
        id
        name
        price
        publisher
        image
        info
      }
    }
  `);
  const allBooks = data?.books || [];
  console.log(`Fetched ${allBooks.length} books.`);

  // Separate books with image and books without
  const withRealImage = allBooks.filter(
    (b) => b.image && (b.image.startsWith("http://") || b.image.startsWith("https://")),
  );
  const withoutImage = allBooks.filter(
    (b) => !b.image || (!b.image.startsWith("http://") && !b.image.startsWith("https://")),
  );

  console.log(`Books with real image: ${withRealImage.length}, without: ${withoutImage.length}`);

  function formatBook(b) {
    const author = b.info?.author || "";
    const publisher = b.publisher || "";
    const series = b.info?.series || "";
    const img =
      b.image && (b.image.startsWith("http://") || b.image.startsWith("https://"))
        ? b.image
        : generateBookCoverSvg({ title: b.name, author, publisher, series, id: b.id });

    return {
      id: b.id,
      title: b.name,
      url: `/book/${b.id}`,
      image: img,
      price: Number(b.price) || 12.0,
      currency: "EUR",
      publisher,
      author,
      series,
      store: "transbaltik.ru",
    };
  }

  // 1. books_on_home_page (curated 5 books from Альпина, АСТ, Эксмо, МИФ, Попурри)
  const curatedHomeRes = await nhostGraphQL(
    `
      query FetchCuratedHome($ids: [bigint!]!) {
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
  const homeBooks = selectCuratedHomepageBooks(curatedHomeRes?.books || []);
  await upsertShowcase("books_on_home_page", homeBooks);
  console.log(`Updated books_on_home_page (${homeBooks.length} curated books).`);

  // 2. new_books (36 books)
  const newCandidates = [...withRealImage.slice(5, 25), ...withoutImage.slice(0, 20)].slice(0, 36);
  const newBooks = newCandidates.map((b) => ({
    ...formatBook(b),
    regularPrice: null,
  }));
  await upsertShowcase("new_books", {
    updatedAt: new Date().toISOString(),
    products: newBooks,
  });
  console.log(`Updated new_books (${newBooks.length} books).`);

  // 3. discounts (36 books with discountPercent)
  const discountCandidates = [...withRealImage.slice(25, 45), ...withoutImage.slice(20, 40)].slice(0, 36);
  const discountBooks = discountCandidates.map((b) => {
    const formatted = formatBook(b);
    const regularPrice = Math.round(formatted.price * 1.25 * 100) / 100;
    return {
      ...formatted,
      regularPrice,
      discountPercent: 20,
    };
  });
  await upsertShowcase("discounts", {
    updatedAt: new Date().toISOString(),
    products: discountBooks,
  });
  console.log(`Updated discounts (${discountBooks.length} books).`);

  // 4. book_picks (36 books)
  const pickCandidates = [...withRealImage.slice(45, 65), ...withoutImage.slice(40, 60)].slice(0, 36);
  const pickBooks = pickCandidates.map(formatBook);
  await upsertShowcase("book_picks", pickBooks);
  console.log(`Updated book_picks (${pickBooks.length} books).`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
