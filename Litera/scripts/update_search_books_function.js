import process from "node:process";
import "dotenv/config";
import { hasuraGraphQL, resolveNhostConfig } from "../server/hasuraProxy.js";
import { buildSearchBookPatterns } from "../utils/nhostClient.js";

const CREATE_SEARCH_BOOKS_SQL = `
CREATE OR REPLACE FUNCTION public.search_books(
  p_patterns_json text DEFAULT '[]'::text,
  p_extra_patterns_json text DEFAULT '[]'::text,
  p_require_image boolean DEFAULT true,
  p_limit integer DEFAULT 150
)
RETURNS SETOF public.books
LANGUAGE sql
STABLE
AS $function$
  WITH raw_groups AS (
    SELECT val, ordinality AS grp_idx
    FROM json_array_elements_text(
      COALESCE(NULLIF(p_patterns_json, ''), '[]')::json
    ) WITH ORDINALITY AS t(val, ordinality)
  ),
  group_specs AS (
    SELECT
      grp_idx,
      trim(both '%' from translate(lower(val), 'ё', 'е')) AS raw_group,
      (
        SELECT array_agg(v)
        FROM (
          SELECT trim(both '%' from translate(lower(part), 'ё', 'е')) AS v
          FROM regexp_split_to_table(val, '\\|') AS part
        ) s
        WHERE v <> ''
      ) AS variants,
      (
        SELECT string_agg(
          CASE
            WHEN v ~ '^[0-9]+$' THEN '(^|[^a-zа-я0-9])' || v
            WHEN char_length(v) <= 3 THEN '(^|[^a-zа-я0-9])' || v || '($|[^a-zа-я0-9]|(а|я|у|ю|е|и|ы|о|ов|ев|ей|ам|ям|ом|ем|ах|ях|ой|ий|ый|ая|ое|ые|ие|ик|ок|енок|енк|ята|ят)($|[^a-zа-я0-9]))'
            ELSE '(^|[^a-zа-я0-9])' || v
          END,
          '|'
        )
        FROM (
          SELECT regexp_replace(
            trim(both '%' from translate(lower(part), 'ё', 'е')),
            '([.^$*+?()\\[\\]{}\\\\|])',
            '\\\\\\1',
            'g'
          ) AS v
          FROM regexp_split_to_table(val, '\\|') AS part
        ) s
        WHERE v <> ''
      ) AS rx,
      (
        SELECT '(^|[^a-zа-я0-9])' ||
          regexp_replace(
            trim(both '%' from translate(lower(split_part(val, '|', 1)), 'ё', 'е')),
            '([.^$*+?()\\[\\]{}\\\\|])',
            '\\\\\\1',
            'g'
          ) || '($|[^a-zа-я0-9])'
      ) AS exact_rx
    FROM raw_groups
  ),
  extras AS (
    SELECT
      trim(both '%' from translate(lower(val), 'ё', 'е')) AS val,
      regexp_replace(lower(val), '[^a-z0-9]', '', 'g') AS compact
    FROM json_array_elements_text(
      COALESCE(NULLIF(p_extra_patterns_json, ''), '[]')::json
    ) AS t(val)
    WHERE trim(both '%' from val) <> ''
  ),
  cfg AS (
    SELECT
      (SELECT val FROM extras WHERE val !~ '^[0-9 -]+$' LIMIT 1) AS phrase,
      (
        SELECT regexp_replace(val, '([.^$*+?()\\[\\]{}\\\\|])', '\\\\\\1', 'g')
        FROM extras
        WHERE val !~ '^[0-9 -]+$'
        LIMIT 1
      ) AS phrase_esc,
      (SELECT array_agg(compact) FROM extras WHERE compact ~ '[0-9]{4,}') AS code_pats,
      (SELECT count(*)::int FROM group_specs WHERE rx IS NOT NULL) AS total_groups
  ),
  candidates AS (
    SELECT
      b.*,
      c.total_groups,
      c.phrase,
      c.phrase_esc,
      c.code_pats,
      (
        c.code_pats IS NOT NULL AND EXISTS (
          SELECT 1
          FROM unnest(c.code_pats) cp
          WHERE regexp_replace(lower(COALESCE(b.info->>'code', '') || ' ' || COALESCE(b.info->>'isbn', '')), '[^a-z0-9]', '', 'g') LIKE '%' || cp || '%'
        )
      ) AS code_hit
    FROM public.books b
    CROSS JOIN cfg c
    CROSS JOIN LATERAL (
      SELECT translate(
        lower(
          COALESCE(b.name, '') || ' ' ||
          COALESCE(b.publisher, '') || ' ' ||
          COALESCE(b.info::text, '')
        ),
        'ё',
        'е'
      ) AS t_all
    ) pre
    WHERE (NOT COALESCE(p_require_image, true) OR b.image IS NOT NULL)
      AND (
        (c.total_groups = 0 AND c.code_pats IS NULL)
        OR (
          c.code_pats IS NOT NULL AND EXISTS (
            SELECT 1
            FROM unnest(c.code_pats) cp
            WHERE regexp_replace(lower(COALESCE(b.info->>'code', '') || ' ' || COALESCE(b.info->>'isbn', '')), '[^a-z0-9]', '', 'g') LIKE '%' || cp || '%'
          )
        )
        OR (
          c.total_groups > 0 AND (
            SELECT count(*)::int
            FROM group_specs gs
            WHERE gs.rx IS NOT NULL AND (
              (
                EXISTS (SELECT 1 FROM unnest(gs.variants) v WHERE strpos(pre.t_all, v) > 0)
                AND pre.t_all ~ gs.rx
              )
              OR (
                gs.raw_group ~ '^[0-9]+$'
                AND regexp_replace(lower(COALESCE(b.info->>'code', '') || ' ' || COALESCE(b.info->>'isbn', '')), '[^a-z0-9]', '', 'g') LIKE '%' || gs.raw_group || '%'
              )
            )
          ) >= CASE
            WHEN c.total_groups <= 2 THEN c.total_groups
            ELSE ceil(c.total_groups * 0.67)::int
          END
        )
      )
  ),
  extracted AS (
    SELECT
      cand.*,
      translate(lower(COALESCE(cand.name, '')), 'ё', 'е') AS t_name,
      translate(lower(COALESCE(jb.info_jsonb->>'author', '')), 'ё', 'е') AS t_author,
      translate(lower(COALESCE(jb.info_jsonb->>'series', '')), 'ё', 'е') AS t_series,
      translate(lower(COALESCE(jb.info_jsonb->>'genre', '')), 'ё', 'е') AS t_genre,
      translate(lower(COALESCE(cand.publisher, '')), 'ё', 'е') AS t_pub,
      translate(lower(COALESCE(jb.info_jsonb->>'description', '')), 'ё', 'е') AS t_desc,
      regexp_replace(
        lower(
          COALESCE(jb.info_jsonb->>'code', '') || ' ' ||
          COALESCE(jb.info_jsonb->>'isbn', '')
        ),
        '[^a-z0-9]',
        '',
        'g'
      ) AS t_code
    FROM candidates cand
    CROSS JOIN LATERAL (
      SELECT COALESCE(cand.info, '{}'::json)::jsonb AS info_jsonb
    ) jb
  ),
  scored AS (
    SELECT
      ex.*,
      (
        SELECT count(*)::int
        FROM group_specs gs
        WHERE gs.rx IS NOT NULL AND (
          ex.t_name ~ gs.rx
          OR ex.t_author ~ gs.rx
          OR ex.t_series ~ gs.rx
          OR ex.t_genre ~ gs.rx
          OR ex.t_pub ~ gs.rx
          OR ex.t_desc ~ gs.rx
          OR (gs.raw_group ~ '^[0-9]+$' AND ex.t_code LIKE '%' || gs.raw_group || '%')
        )
      ) AS matched_groups,
      (
        CASE WHEN ex.total_groups = 0 AND ex.code_pats IS NULL THEN 1 ELSE 0 END
        + CASE WHEN ex.code_hit THEN 140 ELSE 0 END
        + CASE
            WHEN ex.phrase IS NOT NULL AND ex.t_name = ex.phrase THEN 200
            WHEN ex.phrase_esc IS NOT NULL AND ex.t_name ~ ('^' || ex.phrase_esc || '($|[^a-zа-я0-9])') THEN 140
            WHEN ex.phrase_esc IS NOT NULL AND ex.t_name ~ ('(^|[^a-zа-я0-9])' || ex.phrase_esc || '($|[^a-zа-я0-9])') THEN 110
            ELSE 0
          END
        + CASE WHEN ex.phrase_esc IS NOT NULL AND ex.t_author ~ ('(^|[^a-zа-я0-9])' || ex.phrase_esc || '($|[^a-zа-я0-9])') THEN 105 ELSE 0 END
        + CASE WHEN ex.phrase_esc IS NOT NULL AND ex.t_series ~ ('(^|[^a-zа-я0-9])' || ex.phrase_esc || '($|[^a-zа-я0-9])') THEN 85 ELSE 0 END
        + CASE WHEN ex.phrase_esc IS NOT NULL AND ex.t_pub ~ ('(^|[^a-zа-я0-9])' || ex.phrase_esc || '($|[^a-zа-я0-9])') THEN 80 ELSE 0 END
        + CASE WHEN ex.phrase_esc IS NOT NULL AND ex.t_genre ~ ('(^|[^a-zа-я0-9])' || ex.phrase_esc || '($|[^a-zа-я0-9])') THEN 70 ELSE 0 END
        + COALESCE((
            SELECT sum(
              CASE WHEN ex.t_name ~ gs.exact_rx THEN 36 WHEN ex.t_name ~ gs.rx THEN 24 ELSE 0 END
              + CASE WHEN ex.t_author ~ gs.exact_rx THEN 34 WHEN ex.t_author ~ gs.rx THEN 22 ELSE 0 END
              + CASE WHEN ex.t_series ~ gs.rx THEN 16 ELSE 0 END
              + CASE WHEN ex.t_pub ~ gs.rx THEN 14 ELSE 0 END
              + CASE WHEN ex.t_genre ~ gs.rx THEN 12 ELSE 0 END
              + CASE WHEN ex.t_desc ~ gs.rx AND NOT (
                  ex.t_name ~ gs.rx OR ex.t_author ~ gs.rx OR ex.t_series ~ gs.rx OR ex.t_pub ~ gs.rx OR ex.t_genre ~ gs.rx
                ) THEN 6 ELSE 0 END
            )
            FROM group_specs gs
            WHERE gs.rx IS NOT NULL
          ), 0)
      ) AS score
    FROM extracted ex
  ),
  qualified AS (
    SELECT
      *,
      bool_or(matched_groups = total_groups) OVER () AS has_full_match
    FROM scored
    WHERE score > 0 AND (
      (total_groups = 0 AND code_pats IS NULL)
      OR code_hit
      OR (total_groups <= 2 AND matched_groups = total_groups)
      OR (total_groups >= 3 AND matched_groups >= ceil(total_groups * 0.67)::int)
    )
  )
  SELECT
    q.id,
    q.created_at,
    q.price,
    q.name,
    q.image,
    q.publisher,
    q.info
  FROM qualified q
  WHERE (q.total_groups = 0 AND q.code_pats IS NULL)
     OR q.code_hit
     OR NOT q.has_full_match
     OR q.matched_groups = q.total_groups
  ORDER BY
    CASE WHEN q.total_groups = 0 AND q.code_pats IS NULL THEN 0 ELSE q.score END DESC,
    q.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 150), 1), 500);
$function$;
`;

async function runSql(sql, readOnly = true) {
  const { graphqlUrl, adminSecret } = resolveNhostConfig(process.env);
  if (!adminSecret) {
    throw new Error("Missing NHOST_ADMIN_SECRET in environment");
  }
  const sqlUrl = graphqlUrl.includes("/v1/graphql")
    ? graphqlUrl.replace(/\/v1\/graphql$/, "/v2/query")
    : `https://${process.env.NHOST_SUBDOMAIN}.hasura.${process.env.NHOST_REGION}.nhost.run/v2/query`;

  const res = await fetch(sqlUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-hasura-admin-secret": adminSecret,
    },
    body: JSON.stringify({
      type: "run_sql",
      args: { source: "default", sql, read_only: readOnly },
    }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.error || json?.internal?.error) {
    throw new Error(
      `Hasura run_sql failed: ${JSON.stringify(json || res.statusText)}`,
    );
  }
  return json;
}

async function main() {
  console.log("Applying updated public.search_books function to Nhost Postgres...");
  await runSql(CREATE_SEARCH_BOOKS_SQL, false);
  console.log("Successfully updated public.search_books.");

  for (const query of ["ислам", "носов", "актерское мастерство", "кот", "бог", "война и мир"]) {
    const { mainPatterns, extraPatterns } = buildSearchBookPatterns(query);
    const data = await hasuraGraphQL(
      process.env,
      `query VerifySearchBooks($pats: String!, $extra: String!) {
        search_books(
          args: {
            p_patterns_json: $pats
            p_extra_patterns_json: $extra
            p_require_image: true
            p_limit: 10
          }
        ) {
          id
          name
          publisher
          info
        }
      }`,
      {
        pats: JSON.stringify(mainPatterns),
        extra: JSON.stringify(extraPatterns),
      },
    );
    const rows = data?.search_books || [];
    console.log(
      `GraphQL search_books("${query}") => ${rows.length} rows:`,
      rows.slice(0, 3).map((r) => `${r.id}: ${r.name}`),
    );
  }
}

main().catch((err) => {
  console.error("Failed to update search_books:", err);
  process.exit(1);
});
