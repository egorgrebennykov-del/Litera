import { nhostGraphQL } from "../utils/nhostClient.js";
import {
  ALLOWED_HOMEPAGE_PUBLISHERS,
  CURATED_HOMEPAGE_BOOK_IDS,
  DEFAULT_HOMEPAGE_BOOKS,
  formatDbBookForHomepage,
  isSuitableHomepageBook,
} from "../utils/getHomepageBooks.js";

async function fetchBooksFromDb(limit = 40, orderDirection = "desc") {
  const dir = orderDirection === "asc" ? "asc" : "desc";
  const data = await nhostGraphQL(
    `
      query CatalogFetchBooks($limit: Int!) {
        books(order_by: { id: ${dir} }, limit: $limit) {
          id
          name
          price
          publisher
          image
          info
        }
      }
    `,
    { limit },
  );
  return data?.books || [];
}

async function upsertExchangeRate(payload) {
  const lookup = await nhostGraphQL(`
    query LookupExchangeRate {
      exchange_rate(
        where: { base_currency: { _eq: "EUR" }, quote_currency: { _eq: "RUB" } }
        limit: 1
      ) {
        id
      }
    }
  `);
  const existingId = lookup?.exchange_rate?.[0]?.id;
  if (existingId) {
    const res = await nhostGraphQL(
      `
        mutation UpdateExchangeRate($id: uuid!, $_set: exchange_rate_set_input!) {
          update_exchange_rate_by_pk(pk_columns: { id: $id }, _set: $_set) {
            id
          }
        }
      `,
      { id: existingId, _set: payload },
    );
    return res?.update_exchange_rate_by_pk;
  }
  const res = await nhostGraphQL(
    `
      mutation InsertExchangeRate($object: exchange_rate_insert_input!) {
        insert_exchange_rate_one(object: $object) {
          id
        }
      }
    `,
    { object: payload },
  );
  return res?.insert_exchange_rate_one;
}

async function upsertJsonShowcaseRow(table, payload) {
  const lookup = await nhostGraphQL(`
    query Lookup${table} {
      ${table}(limit: 1) {
        id
      }
    }
  `);
  const existingId = lookup?.[table]?.[0]?.id;
  if (existingId) {
    const res = await nhostGraphQL(
      `
        mutation Update${table}($id: uuid!, $_set: ${table}_set_input!) {
          update_${table}_by_pk(pk_columns: { id: $id }, _set: $_set) {
            id
          }
        }
      `,
      { id: existingId, _set: payload },
    );
    return res?.[`update_${table}_by_pk`];
  }
  const res = await nhostGraphQL(
    `
      mutation Insert${table}($object: ${table}_insert_input!) {
        insert_${table}_one(object: $object) {
          id
        }
      }
    `,
    { object: payload },
  );
  return res?.[`insert_${table}_one`];
}

export async function runUpdateExchangeRate() {
  let rate = 84.0;
  let rateDate = new Date().toISOString().slice(0, 10);

  try {
    const res = await fetch("https://www.transbaltik.ru/pricelists");
    if (res.ok) {
      const html = await res.text();
      const match = html.match(/КУРС\s*EUR\/RUB:\s*([\d.,]+)/i);
      if (match && match[1]) {
        const parsed = Number(match[1].replace(",", "."));
        if (Number.isFinite(parsed) && parsed > 0) {
          rate = parsed;
        }
      }
    }
  } catch {
    // fallback to 84.0
  }

  await upsertExchangeRate({
    base_currency: "EUR",
    quote_currency: "RUB",
    rate,
    rate_date: rateDate,
    updated_at: new Date().toISOString(),
  });

  return `Updated EUR/RUB exchange rate: ${rate} (${rateDate})`;
}

export async function runUpdateDiscounts() {
  const books = await fetchBooksFromDb(36, "desc");
  if (!books || books.length === 0) {
    throw new Error("No books in Nhost to create discounts from");
  }

  const discountedBooks = books.map((b) => {
    const price = Number(b.price) || 12.0;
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

  await upsertJsonShowcaseRow("discounts", {
    books: {
      updatedAt: new Date().toISOString(),
      products: discountedBooks,
    },
  });

  return `Saved ${discountedBooks.length} discounted books to Nhost`;
}

export async function runUpdateNewBooks() {
  const books = await fetchBooksFromDb(36, "desc");
  if (!books || books.length === 0) {
    throw new Error("No books in Nhost to create new books from");
  }

  const newBooks = books.map((b) => ({
    id: b.id,
    title: b.name,
    url: `/book/${b.id}`,
    image: b.image || "",
    price: Number(b.price) || 0,
    regularPrice: null,
    currency: "EUR",
    author: b.info?.author || "",
    publisher: b.publisher || "",
    store: "transbaltik.ru",
  }));

  await upsertJsonShowcaseRow("new_books", {
    books: {
      updatedAt: new Date().toISOString(),
      products: newBooks,
    },
  });

  return `Saved ${newBooks.length} new books to Nhost`;
}

export async function runUpdateBookPicks() {
  const books = await fetchBooksFromDb(36, "asc");
  if (!books || books.length === 0) {
    throw new Error("No books in Nhost to create book picks from");
  }

  const picks = books.map((b) => ({
    id: b.id,
    title: b.name,
    url: `/book/${b.id}`,
    image: b.image || "",
    price: Number(b.price) || 0,
    currency: "EUR",
    author: b.info?.author || "",
    publisher: b.publisher || "",
    store: "transbaltik.ru",
  }));

  await upsertJsonShowcaseRow("book_picks", { books: picks });
  return `Saved ${picks.length} book picks to Nhost`;
}

export async function runUpdateHomepageBooks() {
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
      const pubData = await nhostGraphQL(
        `
          query FetchHomePublisher($pattern: String!) {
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
      const candidates = (pubData?.books || []).filter((b) => isSuitableHomepageBook(b));
      const localHighRes = candidates.find((b) =>
        String(b.image || "").startsWith("/assets/img/home/"),
      );
      const chosen = localHighRes || candidates[0];
      if (chosen) {
        picked = formatDbBookForHomepage(chosen, pub.name);
      }
    } catch {
      // fall back to curated default below
    }

    if (picked) {
      selected.push(picked);
    } else if (def) {
      selected.push({ ...def });
    }
  }

  await upsertJsonShowcaseRow("books_on_home_page", { books: selected });
  return `Saved ${selected.length} homepage books to Nhost`;
}

export async function executeCatalogActionById(actionId) {
  switch (actionId) {
    case "sync-transbaltik-books":
      return await runUpdateExchangeRate();
    case "update-exchange-rate":
      return await runUpdateExchangeRate();
    case "update-discounts":
      return await runUpdateDiscounts();
    case "update-new-books":
      return await runUpdateNewBooks();
    case "update-book-picks":
      return await runUpdateBookPicks();
    case "update-home-books":
      return await runUpdateHomepageBooks();
    default:
      throw new Error(`Unknown action: ${actionId}`);
  }
}
