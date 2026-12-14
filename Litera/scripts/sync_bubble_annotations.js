import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import * as XLSX from "xlsx";
import { nhostGraphQL } from "../utils/nhostClient.js";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env") });

async function syncBubbleAnnotations() {
  const xlsxPath = "c:/Users/testuser/Desktop/KazBook/bubble.xlsx";
  if (!fs.existsSync(xlsxPath)) {
    console.log("bubble.xlsx not found, skipping.");
    return;
  }

  const xlsx = XLSX?.default || XLSX;
  const wb = xlsx.readFile(xlsxPath);
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = xlsx.utils.sheet_to_json(sheet, { header: 1 });
  const headerRow = rows[0];

  const nameCol = headerRow.indexOf("Наименование");
  const annotCol = headerRow.indexOf("Аннотация");
  const codeCol = headerRow.indexOf("Артикул");
  const isbnCol = headerRow.indexOf("ISBN/ISSN");
  const yearCol = headerRow.indexOf("Год издания");
  const pagesCol = headerRow.indexOf("Количество страниц");
  const bindingCol = headerRow.indexOf("Тип переплета ");
  const ageCol = headerRow.indexOf("Возрастные ограничения");

  console.log(`Parsed Excel header: name=${nameCol}, annot=${annotCol}, code=${codeCol}, pages=${pagesCol}`);

  const rowMap = new Map();
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;
    const name = String(row[nameCol] || "").replace(/\r?\n+/g, " ").trim();
    if (!name) continue;
    const annot = annotCol !== -1 ? String(row[annotCol] || "").trim() : "";
    const code = codeCol !== -1 ? String(row[codeCol] || "").trim() : "";
    const isbn = isbnCol !== -1 ? String(row[isbnCol] || "").trim() : "";
    const year = yearCol !== -1 ? String(row[yearCol] || "").trim() : "";
    const pages = pagesCol !== -1 ? String(row[pagesCol] || "").trim() : "";
    const binding = bindingCol !== -1 ? String(row[bindingCol] || "").trim() : "";
    const age = ageCol !== -1 ? String(row[ageCol] || "").trim() : "";

    rowMap.set(name.toLowerCase(), { annot, code, isbn, year, pages, binding, age });
  }
  console.log(`Indexed ${rowMap.size} books from bubble.xlsx`);

  // Fetch Bubble books from Nhost
  const data = await nhostGraphQL(`
    query FetchBubbleBooks {
      books(where: { publisher: { _eq: "Bubble" } }, limit: 350) {
        id
        name
        info
      }
    }
  `);
  const books = data?.books || [];
  console.log(`Found ${books.length} Bubble books in Nhost`);

  let updated = 0;
  for (const b of books) {
    const key = String(b.name || "").replace(/\r?\n+/g, " ").trim().toLowerCase();
    const match = rowMap.get(key);
    if (match && (match.annot || match.pages || match.binding || match.age)) {
      const newInfo = {
        ...(b.info || {}),
        description: match.annot || b.info?.description || null,
        year: match.year || b.info?.year || null,
        pages: match.pages || null,
        binding: match.binding || null,
        age: match.age || null,
      };

      try {
        await nhostGraphQL(
          `
            mutation UpdateBubbleBook($id: bigint!, $info: json!) {
              update_books_by_pk(pk_columns: { id: $id }, _set: { info: $info }) {
                id
              }
            }
          `,
          { id: b.id, info: newInfo },
        );
        updated++;
      } catch (err) {
        console.warn(`Failed to update book ${b.id}:`, err.message);
      }
    }
  }
  console.log(`Successfully updated ${updated} Bubble books with full annotations and details!`);
}

syncBubbleAnnotations().catch(console.error);
