import dotenv from "dotenv";
import https from "node:https";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { nhostGraphQL } from "../utils/nhostClient.js";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(scriptDir, "../.env") });

function fetchHttpsText(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        rejectUnauthorized: false,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return resolve(fetchHttpsText(res.headers.location));
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error(`Failed to fetch: HTTP ${res.statusCode}`));
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve(body));
      },
    );
    req.on("error", reject);
    req.setTimeout(25000, () => {
      req.destroy(new Error("Request timeout"));
    });
  });
}

async function updateExchangeRate() {
  try {
    console.log("[ExchangeRate] Fetching transbaltik.ru/pricelists for EUR/RUB rate...");
    const html = await fetchHttpsText("https://www.transbaltik.ru/pricelists");

    let rate = 84.0;
    const match = html.match(/КУРС\s*EUR\/RUB:\s*([\d.,]+)/i);
    if (match && match[1]) {
      const parsed = Number(match[1].replace(",", "."));
      if (Number.isFinite(parsed) && parsed > 0) {
        rate = parsed;
      }
    }

    console.log(`[ExchangeRate] Detected EUR/RUB rate: ${rate}`);
    const rateDate = new Date().toISOString().split("T")[0];
    const payload = {
      base_currency: "EUR",
      quote_currency: "RUB",
      rate,
      rate_date: rateDate,
      updated_at: new Date().toISOString(),
    };

    const lookup = await nhostGraphQL(`
      query LookupExchangeRate {
        exchange_rate(limit: 1) {
          id
        }
      }
    `);
    const existingId = lookup?.exchange_rate?.[0]?.id;

    if (existingId) {
      await nhostGraphQL(
        `
          mutation UpdateExchangeRate($id: uuid!, $_set: exchange_rate_set_input!) {
            update_exchange_rate_by_pk(pk_columns: { id: $id }, _set: $_set) {
              id
            }
          }
        `,
        { id: existingId, _set: payload },
      );
      console.log(`[ExchangeRate] Successfully updated exchange rate id ${existingId} to ${rate}`);
    } else {
      await nhostGraphQL(
        `
          mutation InsertExchangeRate($object: exchange_rate_insert_input!) {
            insert_exchange_rate_one(object: $object) {
              id
            }
          }
        `,
        { object: payload },
      );
      console.log(`[ExchangeRate] Successfully inserted new exchange rate row: ${rate}`);
    }
  } catch (err) {
    console.error("[ExchangeRate] Error updating exchange rate:", err);
    process.exit(1);
  }
}

updateExchangeRate();
