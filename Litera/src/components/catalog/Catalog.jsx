import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { addToCart, getCart, removeFromCart } from "../../../utils/cart";
import decodeHtmlEntities from "../../../utils/decodeHtmlEntities";
import {
  buildCatalogSearchParams,
  fetchCatalogBooks,
  fetchCatalogFacets,
  getCachedCatalogFacets,
  getCachedCatalogPage,
} from "../../../utils/getCatalogBooks";
import { useAuth } from "../../context/AuthContext";
import { useLanguage } from "../../context/languageContext";
import BookImage from "../common/BookImage";
import "./Catalog.css";

const PAGE_SIZE = 24;
const DEFAULT_VISIBLE_FACETS = 10;

const PRICE_PRESETS = [
  { id: "up-to-10", labelKey: "catalog.priceUpTo10", min: "", max: "10" },
  { id: "10-20", labelKey: "catalog.price10To20", min: "10", max: "20" },
  { id: "20-40", labelKey: "catalog.price20To40", min: "20", max: "40" },
  { id: "from-40", labelKey: "catalog.priceFrom40", min: "40", max: "" },
];

function uniqueTrimmed(values) {
  const seen = new Set();
  const out = [];
  for (const val of values) {
    const clean = String(val ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function parseFiltersFromParams(sp) {
  const rawPage = Number.parseInt(sp.get("page") || "1", 10);
  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const rawSort = String(sp.get("sort") || "default").trim();
  const sort = ["default", "price_asc", "price_desc", "year_desc", "title_asc"].includes(
    rawSort,
  )
    ? rawSort
    : "default";

  return {
    q: String(sp.get("q") || "").trim(),
    minPrice: String(sp.get("minPrice") || "").trim(),
    maxPrice: String(sp.get("maxPrice") || "").trim(),
    publishers: uniqueTrimmed(sp.getAll("publisher")),
    genres: uniqueTrimmed(sp.getAll("genre")),
    years: uniqueTrimmed(sp.getAll("year")),
    yearFrom: String(sp.get("yearFrom") || "").trim(),
    yearTo: String(sp.get("yearTo") || "").trim(),
    sort,
    page,
  };
}

function formatEuroPrice(price) {
  const num = Number(price);
  if (!Number.isFinite(num)) return "—";
  return new Intl.NumberFormat("ru-RU", {
    style: "currency",
    currency: "EUR",
    maximumFractionDigits: 2,
  }).format(num);
}

function buildPaginationItems(currentPage, totalPages) {
  if (totalPages <= 1) return [];
  const pages = new Set([1, totalPages]);
  for (let p = currentPage - 1; p <= currentPage + 1; p += 1) {
    if (p > 1 && p < totalPages) pages.add(p);
  }
  if (currentPage <= 3) {
    for (let p = 2; p <= Math.min(4, totalPages - 1); p += 1) pages.add(p);
  }
  if (currentPage >= totalPages - 2) {
    for (let p = Math.max(2, totalPages - 3); p < totalPages; p += 1) pages.add(p);
  }

  const sorted = [...pages].sort((a, b) => a - b);
  const result = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const p = sorted[i];
    if (i > 0) {
      const prev = sorted[i - 1];
      if (p - prev === 2) {
        result.push({ type: "page", value: prev + 1 });
      } else if (p - prev > 2) {
        result.push({ type: "ellipsis", key: `el-${prev}-${p}` });
      }
    }
    result.push({ type: "page", value: p });
  }
  return result;
}

function normalizeFacetSearch(text) {
  return String(text || "")
    .trim()
    .toLowerCase()
    .replace(/ё/g, "е");
}

function FacetSection({
  title,
  searchPlaceholder,
  noMatchesLabel,
  showAllLabel,
  collapseLabel,
  items,
  selectedValues,
  onToggle,
}) {
  const [filterText, setFilterText] = useState("");
  const [expanded, setExpanded] = useState(false);

  const selectedSet = useMemo(() => new Set(selectedValues), [selectedValues]);
  const queryNorm = normalizeFacetSearch(filterText);

  const orderedItems = useMemo(() => {
    const map = new Map();
    for (const item of items || []) {
      map.set(item.value, item.count);
    }
    for (const sel of selectedValues) {
      if (!map.has(sel)) map.set(sel, null);
    }

    const combined = Array.from(map.entries()).map(([value, count]) => ({
      value,
      count,
      selected: selectedSet.has(value),
    }));

    const filtered = queryNorm
      ? combined.filter((item) =>
          normalizeFacetSearch(item.value).includes(queryNorm),
        )
      : combined;

    filtered.sort((a, b) => {
      if (a.selected !== b.selected) return a.selected ? -1 : 1;
      return 0;
    });

    return filtered;
  }, [items, selectedValues, selectedSet, queryNorm]);

  const showAll = expanded || Boolean(queryNorm);
  const visibleLimit = Math.max(DEFAULT_VISIBLE_FACETS, selectedValues.length);
  const displayedItems = showAll
    ? orderedItems
    : orderedItems.slice(0, visibleLimit);
  const hasMore = !queryNorm && orderedItems.length > visibleLimit;

  return (
    <div className="catalog__filter-group">
      <div className="catalog__filter-header">
        <h3 className="catalog__filter-title">{title}</h3>
        {selectedValues.length > 0 && (
          <span className="catalog__filter-badge">{selectedValues.length}</span>
        )}
      </div>
      <div className="catalog__facet-search-wrap">
        <i className="ri-search-line catalog__facet-search-icon" aria-hidden="true" />
        <input
          type="text"
          className="catalog__facet-search"
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
        />
        {filterText && (
          <button
            type="button"
            className="catalog__facet-clear"
            onClick={() => setFilterText("")}
            aria-label="Clear filter search"
          >
            <i className="ri-close-line" />
          </button>
        )}
      </div>

      {displayedItems.length === 0 ? (
        <p className="catalog__facet-empty">{noMatchesLabel}</p>
      ) : (
        <ul className="catalog__facet-list">
          {displayedItems.map((item) => (
            <li key={item.value} className="catalog__facet-item">
              <label className="catalog__checkbox-label">
                <input
                  type="checkbox"
                  checked={item.selected}
                  onChange={() => onToggle(item.value)}
                />
                <span className="catalog__checkbox-text" title={item.value}>
                  {item.value}
                </span>
                {item.count !== null && (
                  <span className="catalog__checkbox-count">{item.count}</span>
                )}
              </label>
            </li>
          ))}
        </ul>
      )}

      {hasMore && (
        <button
          type="button"
          className="catalog__show-more-btn"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded
            ? collapseLabel
            : `${showAllLabel} (${orderedItems.length})`}
        </button>
      )}
    </div>
  );
}

export default function Catalog() {
  const { language, t } = useLanguage();
  const { user, isLoggedIn: loggedIn, isPrivileged: isPriv } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const catalogTopRef = useRef(null);
  const restoredScrollRef = useRef(false);

  const urlFilters = useMemo(
    () => parseFiltersFromParams(searchParams),
    [searchParams],
  );

  const qsKey = useMemo(
    () =>
      buildCatalogSearchParams({
        ...urlFilters,
        pageSize: PAGE_SIZE,
      }).toString(),
    [urlFilters],
  );

  // Sync draft text/price inputs with external URL changes cleanly without effect setState
  const [urlSync, setUrlSync] = useState(() => ({
    q: urlFilters.q,
    minPrice: urlFilters.minPrice,
    maxPrice: urlFilters.maxPrice,
  }));
  const [qInput, setQInput] = useState(urlFilters.q);
  const [minPriceInput, setMinPriceInput] = useState(urlFilters.minPrice);
  const [maxPriceInput, setMaxPriceInput] = useState(urlFilters.maxPrice);

  if (
    urlFilters.q !== urlSync.q ||
    urlFilters.minPrice !== urlSync.minPrice ||
    urlFilters.maxPrice !== urlSync.maxPrice
  ) {
    setUrlSync({
      q: urlFilters.q,
      minPrice: urlFilters.minPrice,
      maxPrice: urlFilters.maxPrice,
    });
    setQInput(urlFilters.q);
    setMinPriceInput(urlFilters.minPrice);
    setMaxPriceInput(urlFilters.maxPrice);
  }

  const qTimerRef = useRef(null);
  const priceTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      clearTimeout(qTimerRef.current);
      clearTimeout(priceTimerRef.current);
    };
  }, []);

  const [facets, setFacets] = useState(() => getCachedCatalogFacets());
  const [reloadTick, setReloadTick] = useState(0);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  const requestKey = `${qsKey}::${reloadTick}`;
  const cachedPage = getCachedCatalogPage(qsKey);
  const [fetchState, setFetchState] = useState(() => ({
    requestKey: cachedPage ? requestKey : "",
    qs: cachedPage ? qsKey : "",
    data: cachedPage || null,
    error: "",
  }));

  const [cartItems, setCartItems] = useState(() => new Map());
  const [quantities, setQuantities] = useState(() => new Map());
  const [pendingUrls, setPendingUrls] = useState(() => new Set());
  const [cartLoaded, setCartLoaded] = useState(false);
  const [addingUrls, setAddingUrls] = useState(() => new Set());
  const [cartError, setCartError] = useState("");
  const userId = user?.id;
  const needsCartCheck = loggedIn && Boolean(userId);
  const cartReady = !needsCartCheck || cartLoaded;

  useEffect(() => {
    let active = true;
    fetchCatalogFacets()
      .then((res) => {
        if (active && res) setFacets(res);
      })
      .catch(() => {
        // Facet errors do not block browsing
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (getCachedCatalogPage(qsKey)) return undefined;
    const controller = new AbortController();
    let active = true;
    const reqParams = new URLSearchParams(qsKey);

    fetchCatalogBooks(reqParams, { signal: controller.signal })
      .then((res) => {
        if (!active) return;
        setFetchState({
          requestKey,
          qs: qsKey,
          data: res,
          error: "",
        });
      })
      .catch((err) => {
        if (!active || err?.name === "AbortError") return;
        setFetchState((prev) => ({
          requestKey,
          qs: prev?.qs || "",
          data: prev?.data || null,
          error: err?.message || "Failed to load catalog",
        }));
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [qsKey, requestKey]);

  useEffect(() => {
    if (!needsCartCheck) return undefined;
    let cancelled = false;
    getCart(userId)
      .then((items) => {
        if (cancelled) return;
        setCartItems(new Map(items.map((item) => [item.link, item])));
        setQuantities(
          new Map(
            items.map((item) => [
              item.link,
              Math.max(1, Number(item.quantity) || 1),
            ]),
          ),
        );
      })
      .catch((error) => !cancelled && setCartError(error.message))
      .finally(() => !cancelled && setCartLoaded(true));
    return () => {
      cancelled = true;
    };
  }, [needsCartCheck, userId]);

  const activeData = cachedPage || fetchState.data;
  const isUpdating = !cachedPage && fetchState.requestKey !== requestKey;
  const isInitialLoading = !activeData && isUpdating;
  const hasError =
    !cachedPage && fetchState.requestKey === requestKey && Boolean(fetchState.error);
  const books = useMemo(() => activeData?.items || [], [activeData]);
  const totalCount = Number(activeData?.total ?? 0);
  const totalPages = Math.max(1, Number(activeData?.totalPages ?? 1));

  useEffect(() => {
    if (restoredScrollRef.current || !location.state?.restoreCatalogScroll) return;
    if (isInitialLoading) return;
    const saved = Number(sessionStorage.getItem("kazbook-catalog-scroll"));
    sessionStorage.removeItem("kazbook-catalog-scroll");
    restoredScrollRef.current = true;
    if (!Number.isFinite(saved) || saved <= 0) return;
    requestAnimationFrame(() => window.scrollTo(0, saved));
  }, [isInitialLoading, location.state]);

  const applyFilterPatch = (patch, { resetPage = true } = {}) => {
    const next = {
      ...urlFilters,
      ...patch,
      ...(resetPage ? { page: 1 } : {}),
    };

    const nextQ = String(next.q || "").trim();
    const nextMin = String(next.minPrice || "").trim();
    const nextMax = String(next.maxPrice || "").trim();

    setUrlSync({ q: nextQ, minPrice: nextMin, maxPrice: nextMax });
    const nextParams = buildCatalogSearchParams({
      ...next,
      q: nextQ,
      minPrice: nextMin,
      maxPrice: nextMax,
    });
    setSearchParams(nextParams);
  };

  const handleQChange = (value) => {
    setQInput(value);
    clearTimeout(qTimerRef.current);
    qTimerRef.current = setTimeout(() => {
      const clean = value.trim();
      if (clean !== urlFilters.q) {
        applyFilterPatch({ q: clean });
      }
    }, 300);
  };

  const handleQSubmit = (e) => {
    e.preventDefault();
    clearTimeout(qTimerRef.current);
    const clean = qInput.trim();
    if (clean !== urlFilters.q) {
      applyFilterPatch({ q: clean });
    }
  };

  const handleQClear = () => {
    clearTimeout(qTimerRef.current);
    setQInput("");
    if (urlFilters.q) {
      applyFilterPatch({ q: "" });
    }
  };

  const commitPriceValues = (nextMinRaw, nextMaxRaw) => {
    const cleanMin = String(nextMinRaw ?? "").trim().replace(",", ".");
    const cleanMax = String(nextMaxRaw ?? "").trim().replace(",", ".");
    if (cleanMin !== urlFilters.minPrice || cleanMax !== urlFilters.maxPrice) {
      applyFilterPatch({ minPrice: cleanMin, maxPrice: cleanMax });
    }
  };

  const handlePriceInputChange = (field, value) => {
    const nextMin = field === "minPrice" ? value : minPriceInput;
    const nextMax = field === "maxPrice" ? value : maxPriceInput;
    if (field === "minPrice") setMinPriceInput(value);
    else setMaxPriceInput(value);

    clearTimeout(priceTimerRef.current);
    priceTimerRef.current = setTimeout(() => {
      commitPriceValues(nextMin, nextMax);
    }, 350);
  };

  const handlePriceKeyDown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      clearTimeout(priceTimerRef.current);
      commitPriceValues(minPriceInput, maxPriceInput);
    }
  };

  const handlePricePreset = (preset) => {
    clearTimeout(priceTimerRef.current);
    const isActive =
      urlFilters.minPrice === preset.min && urlFilters.maxPrice === preset.max;
    const nextMin = isActive ? "" : preset.min;
    const nextMax = isActive ? "" : preset.max;
    setMinPriceInput(nextMin);
    setMaxPriceInput(nextMax);
    applyFilterPatch({ minPrice: nextMin, maxPrice: nextMax });
  };

  const toggleMultiFilter = (field, value) => {
    const current = urlFilters[field] || [];
    const next = current.includes(value)
      ? current.filter((item) => item !== value)
      : [...current, value];
    applyFilterPatch({ [field]: next });
  };

  const handleYearSelectChange = (bound, value) => {
    if (bound === "yearFrom") {
      const nextFrom = value;
      const shouldClearTo =
        nextFrom && urlFilters.yearTo && Number(nextFrom) > Number(urlFilters.yearTo);
      applyFilterPatch({
        yearFrom: nextFrom,
        ...(shouldClearTo ? { yearTo: "" } : {}),
        years: [],
      });
    } else {
      const nextTo = value;
      const shouldClearFrom =
        nextTo && urlFilters.yearFrom && Number(nextTo) < Number(urlFilters.yearFrom);
      applyFilterPatch({
        yearTo: nextTo,
        ...(shouldClearFrom ? { yearFrom: "" } : {}),
        years: [],
      });
    }
  };

  const handleYearChipClick = (yearStr) => {
    const isExact =
      urlFilters.yearFrom === yearStr && urlFilters.yearTo === yearStr;
    if (isExact) {
      applyFilterPatch({ yearFrom: "", yearTo: "", years: [] });
    } else {
      applyFilterPatch({ yearFrom: yearStr, yearTo: yearStr, years: [] });
    }
  };

  const handleResetAllFilters = () => {
    clearTimeout(qTimerRef.current);
    clearTimeout(priceTimerRef.current);
    setQInput("");
    setMinPriceInput("");
    setMaxPriceInput("");
    applyFilterPatch({
      q: "",
      minPrice: "",
      maxPrice: "",
      publishers: [],
      genres: [],
      years: [],
      yearFrom: "",
      yearTo: "",
    });
  };

  const handlePageChange = (targetPage) => {
    if (targetPage === urlFilters.page || targetPage < 1 || targetPage > totalPages) {
      return;
    }
    applyFilterPatch({ page: targetPage }, { resetPage: false });
    if (catalogTopRef.current) {
      const top =
        catalogTopRef.current.getBoundingClientRect().top + window.scrollY - 96;
      window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    } else {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  };

  const handleToggleCart = async (book) => {
    if (!loggedIn) {
      navigate("/cart");
      return;
    }

    setCartError("");
    const cartItem = cartItems.get(book.url);
    if (cartItem) {
      setAddingUrls((current) => new Set(current).add(book.url));
      try {
        await removeFromCart(cartItem.id, userId);
        setCartItems((current) => {
          const next = new Map(current);
          next.delete(book.url);
          return next;
        });
        setQuantities((current) => new Map(current).set(book.url, 1));
        setPendingUrls((current) => {
          const next = new Set(current);
          next.delete(book.url);
          return next;
        });
      } catch (error) {
        setCartError(error.message);
      } finally {
        setAddingUrls((current) => {
          const next = new Set(current);
          next.delete(book.url);
          return next;
        });
      }
      return;
    }

    if (!pendingUrls.has(book.url)) {
      setQuantities((current) => new Map(current).set(book.url, 1));
      setPendingUrls((current) => new Set(current).add(book.url));
      return;
    }

    setAddingUrls((current) => new Set(current).add(book.url));
    try {
      const quantity = Math.max(
        1,
        Math.floor(Number(quantities.get(book.url)) || 1),
      );
      const inserted = await addToCart(
        {
          title: book.title,
          url: book.url,
          price: book.price,
          currency: "EUR",
          image: book.image,
          publisher: book.publisher,
          store: book.store,
          quantity,
        },
        userId,
      );
      if (inserted) {
        setCartItems((current) => new Map(current).set(book.url, inserted));
        setQuantities((current) =>
          new Map(current).set(
            book.url,
            Math.max(1, Number(inserted.quantity) || quantity),
          ),
        );
        setPendingUrls((current) => {
          const next = new Set(current);
          next.delete(book.url);
          return next;
        });
      }
    } catch (error) {
      setCartError(error.message);
    } finally {
      setAddingUrls((current) => {
        const next = new Set(current);
        next.delete(book.url);
        return next;
      });
    }
  };

  const handleRemoveChip = (chip) => {
    if (chip.kind === "q") {
      handleQClear();
      return;
    }
    if (chip.kind === "price") {
      clearTimeout(priceTimerRef.current);
      setMinPriceInput("");
      setMaxPriceInput("");
      applyFilterPatch({ minPrice: "", maxPrice: "" });
      return;
    }
    if (chip.kind === "publisher") {
      toggleMultiFilter("publishers", chip.value);
      return;
    }
    if (chip.kind === "genre") {
      toggleMultiFilter("genres", chip.value);
      return;
    }
    if (chip.kind === "year-range") {
      applyFilterPatch({ yearFrom: "", yearTo: "" });
      return;
    }
    if (chip.kind === "year") {
      toggleMultiFilter("years", chip.value);
    }
  };

  const activeChips = [];
  if (urlFilters.q) {
    activeChips.push({
      key: "q",
      kind: "q",
      label: `${t("catalog.chipSearch")}: «${urlFilters.q}»`,
    });
  }
  if (urlFilters.minPrice || urlFilters.maxPrice) {
    const priceText =
      urlFilters.minPrice && urlFilters.maxPrice
        ? `${urlFilters.minPrice}–${urlFilters.maxPrice} €`
        : urlFilters.minPrice
          ? `${t("catalog.from").toLowerCase()} ${urlFilters.minPrice} €`
          : `${t("catalog.to").toLowerCase()} ${urlFilters.maxPrice} €`;
    activeChips.push({
      key: "price",
      kind: "price",
      label: `${t("catalog.chipPrice")}: ${priceText}`,
    });
  }
  for (const pub of urlFilters.publishers) {
    activeChips.push({
      key: `pub-${pub}`,
      kind: "publisher",
      value: pub,
      label: `${t("catalog.chipPublisher")}: ${pub}`,
    });
  }
  for (const genre of urlFilters.genres) {
    activeChips.push({
      key: `genre-${genre}`,
      kind: "genre",
      value: genre,
      label: `${t("catalog.chipGenre")}: ${genre}`,
    });
  }
  if (urlFilters.yearFrom || urlFilters.yearTo) {
    const yrText =
      urlFilters.yearFrom && urlFilters.yearFrom === urlFilters.yearTo
        ? urlFilters.yearFrom
        : urlFilters.yearFrom && urlFilters.yearTo
          ? `${urlFilters.yearFrom}–${urlFilters.yearTo}`
          : urlFilters.yearFrom
            ? `${t("catalog.from").toLowerCase()} ${urlFilters.yearFrom}`
            : `${t("catalog.to").toLowerCase()} ${urlFilters.yearTo}`;
    activeChips.push({
      key: "year-range",
      kind: "year-range",
      label: `${t("catalog.chipYear")}: ${yrText}`,
    });
  }
  for (const yr of urlFilters.years) {
    activeChips.push({
      key: `year-${yr}`,
      kind: "year",
      value: yr,
      label: `${t("catalog.chipYear")}: ${yr}`,
    });
  }

  const activeFilterCount = activeChips.length;
  const paginationItems = buildPaginationItems(urlFilters.page, totalPages);
  const yearOptions = facets?.years || [];
  const quickYears = yearOptions.slice(0, 6);

  return (
    <section className="catalog section" id="catalog" ref={catalogTopRef}>
      <div className="container">
        <div className="catalog__header">
          <h1 className="section__title catalog__title">{t("catalog.title")}</h1>
          <p className="catalog__subtitle">{t("catalog.subtitle")}</p>
        </div>

        {/* Top Search & Controls Bar */}
        <div className="catalog__topbar">
          <form className="catalog__search-form" onSubmit={handleQSubmit}>
            <i className="ri-search-line catalog__search-icon" aria-hidden="true" />
            <input
              type="search"
              className="catalog__search-input"
              value={qInput}
              onChange={(e) => handleQChange(e.target.value)}
              placeholder={t("catalog.searchPlaceholder")}
              aria-label={t("catalog.searchPlaceholder")}
            />
            {qInput && (
              <button
                type="button"
                className="catalog__search-clear"
                onClick={handleQClear}
                title={t("catalog.searchClear")}
                aria-label={t("catalog.searchClear")}
              >
                <i className="ri-close-line" />
              </button>
            )}
            <button type="submit" className="button catalog__search-submit">
              {t("catalog.searchSubmit")}
            </button>
          </form>

          <div className="catalog__controls">
            <button
              type="button"
              className="catalog__mobile-filter-btn"
              onClick={() => setMobileFiltersOpen((prev) => !prev)}
              aria-expanded={mobileFiltersOpen}
            >
              <i className="ri-equalizer-line" aria-hidden="true" />
              <span>
                {mobileFiltersOpen
                  ? t("catalog.filtersHide")
                  : t("catalog.filtersShow")}
              </span>
              {activeFilterCount > 0 && (
                <span className="catalog__filter-badge">{activeFilterCount}</span>
              )}
            </button>

            <div className="catalog__sort-wrap">
              <label htmlFor="catalog-sort" className="catalog__sort-label">
                {t("catalog.sortLabel")}:
              </label>
              <select
                id="catalog-sort"
                className="catalog__sort-select"
                value={urlFilters.sort}
                onChange={(e) => applyFilterPatch({ sort: e.target.value })}
              >
                <option value="default">{t("catalog.sortDefault")}</option>
                <option value="price_asc">{t("catalog.sortPriceAsc")}</option>
                <option value="price_desc">{t("catalog.sortPriceDesc")}</option>
                <option value="year_desc">{t("catalog.sortYearDesc")}</option>
                <option value="title_asc">{t("catalog.sortTitleAsc")}</option>
              </select>
            </div>

            {activeData && (
              <span className="catalog__count-pill">
                {t("catalog.found")}{" "}
                <strong>{totalCount.toLocaleString(language === "ru" ? "ru-RU" : "en-US")}</strong>
              </span>
            )}
          </div>
        </div>

        <div className="catalog__layout">
          {/* Sidebar Filters */}
          <aside
            className={`catalog__sidebar ${mobileFiltersOpen ? "catalog__sidebar--open" : ""}`}
            aria-label={t("catalog.filtersTitle")}
          >
            <div className="catalog__sidebar-head">
              <h2 className="catalog__sidebar-title">
                <i className="ri-filter-3-line" aria-hidden="true" />
                {t("catalog.filtersTitle")}
              </h2>
              {activeFilterCount > 0 && (
                <button
                  type="button"
                  className="catalog__reset-link"
                  onClick={handleResetAllFilters}
                >
                  {t("catalog.resetFilters")}
                </button>
              )}
            </div>

            {/* Price Filter */}
            <div className="catalog__filter-group">
              <div className="catalog__filter-header">
                <h3 className="catalog__filter-title">{t("catalog.priceTitle")}</h3>
              </div>
              <div className="catalog__range-inputs">
                <label className="catalog__range-field">
                  <span>{t("catalog.from")}</span>
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    inputMode="decimal"
                    value={minPriceInput}
                    placeholder={
                      facets?.priceRange ? String(facets.priceRange.min) : "0"
                    }
                    onChange={(e) =>
                      handlePriceInputChange("minPrice", e.target.value)
                    }
                    onKeyDown={handlePriceKeyDown}
                    onBlur={() => {
                      clearTimeout(priceTimerRef.current);
                      commitPriceValues(minPriceInput, maxPriceInput);
                    }}
                  />
                </label>
                <label className="catalog__range-field">
                  <span>{t("catalog.to")}</span>
                  <input
                    type="number"
                    min="0"
                    step="0.5"
                    inputMode="decimal"
                    value={maxPriceInput}
                    placeholder={
                      facets?.priceRange ? String(facets.priceRange.max) : "200"
                    }
                    onChange={(e) =>
                      handlePriceInputChange("maxPrice", e.target.value)
                    }
                    onKeyDown={handlePriceKeyDown}
                    onBlur={() => {
                      clearTimeout(priceTimerRef.current);
                      commitPriceValues(minPriceInput, maxPriceInput);
                    }}
                  />
                </label>
              </div>
              <div className="catalog__chip-row">
                {PRICE_PRESETS.map((preset) => {
                  const isActive =
                    urlFilters.minPrice === preset.min &&
                    urlFilters.maxPrice === preset.max;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={`catalog__preset-chip ${isActive ? "catalog__preset-chip--active" : ""}`}
                      onClick={() => handlePricePreset(preset)}
                    >
                      {t(preset.labelKey)}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Year Filter */}
            <div className="catalog__filter-group">
              <div className="catalog__filter-header">
                <h3 className="catalog__filter-title">{t("catalog.yearTitle")}</h3>
              </div>
              <div className="catalog__range-inputs">
                <label className="catalog__range-field">
                  <span>{t("catalog.from")}</span>
                  <select
                    value={urlFilters.yearFrom}
                    onChange={(e) =>
                      handleYearSelectChange("yearFrom", e.target.value)
                    }
                    aria-label={`${t("catalog.yearTitle")} ${t("catalog.from")}`}
                  >
                    <option value="">{t("catalog.yearAny")}</option>
                    {yearOptions.map((y) => (
                      <option key={y.value} value={String(y.value)}>
                        {y.value} ({y.count})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="catalog__range-field">
                  <span>{t("catalog.to")}</span>
                  <select
                    value={urlFilters.yearTo}
                    onChange={(e) =>
                      handleYearSelectChange("yearTo", e.target.value)
                    }
                    aria-label={`${t("catalog.yearTitle")} ${t("catalog.to")}`}
                  >
                    <option value="">{t("catalog.yearAny")}</option>
                    {yearOptions.map((y) => (
                      <option key={y.value} value={String(y.value)}>
                        {y.value} ({y.count})
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {quickYears.length > 0 && (
                <div className="catalog__chip-row">
                  {quickYears.map((y) => {
                    const yStr = String(y.value);
                    const isActive =
                      (urlFilters.yearFrom === yStr &&
                        urlFilters.yearTo === yStr) ||
                      urlFilters.years.includes(yStr);
                    return (
                      <button
                        key={yStr}
                        type="button"
                        className={`catalog__preset-chip ${isActive ? "catalog__preset-chip--active" : ""}`}
                        onClick={() => handleYearChipClick(yStr)}
                      >
                        {yStr}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Publisher Filter */}
            <FacetSection
              title={t("catalog.publisherTitle")}
              searchPlaceholder={t("catalog.publisherSearch")}
              noMatchesLabel={t("catalog.noFacetMatches")}
              showAllLabel={t("catalog.showAll")}
              collapseLabel={t("catalog.collapse")}
              items={facets?.publishers || []}
              selectedValues={urlFilters.publishers}
              onToggle={(val) => toggleMultiFilter("publishers", val)}
            />

            {/* Genre Filter */}
            <FacetSection
              title={t("catalog.genreTitle")}
              searchPlaceholder={t("catalog.genreSearch")}
              noMatchesLabel={t("catalog.noFacetMatches")}
              showAllLabel={t("catalog.showAll")}
              collapseLabel={t("catalog.collapse")}
              items={facets?.genres || []}
              selectedValues={urlFilters.genres}
              onToggle={(val) => toggleMultiFilter("genres", val)}
            />
          </aside>

          {/* Main Results Area */}
          <div className="catalog__content">
            {activeChips.length > 0 && (
              <div className="catalog__active-chips">
                {activeChips.map((chip) => (
                  <button
                    key={chip.key}
                    type="button"
                    className="catalog__active-chip"
                    onClick={() => handleRemoveChip(chip)}
                  >
                    <span>{chip.label}</span>
                    <i className="ri-close-line" aria-hidden="true" />
                  </button>
                ))}
                <button
                  type="button"
                  className="catalog__clear-all-btn"
                  onClick={handleResetAllFilters}
                >
                  {t("catalog.resetAll")}
                </button>
              </div>
            )}

            {isUpdating && !isInitialLoading && (
              <div className="catalog__updating-pill" role="status">
                <span className="catalog__mini-spinner" />
                <span>{t("catalog.updating")}</span>
              </div>
            )}

            {cartError && (
              <p className="catalog__error-banner" role="alert">
                {cartError}
              </p>
            )}

            {hasError && (
              <div className="catalog__error-box" role="alert">
                <p>{t("catalog.errorText")}</p>
                <button
                  type="button"
                  className="button"
                  onClick={() => setReloadTick((n) => n + 1)}
                >
                  {t("catalog.retry")}
                </button>
              </div>
            )}

            {isInitialLoading && (
              <div
                className="catalog__grid"
                aria-busy="true"
                aria-label={t("catalog.loading")}
              >
                {Array.from({ length: 12 }).map((_, idx) => (
                  <div key={idx} className="catalog__skeleton-card">
                    <div className="catalog__skeleton-img" />
                    <div className="catalog__skeleton-line catalog__skeleton-line--lg" />
                    <div className="catalog__skeleton-line catalog__skeleton-line--sm" />
                    <div className="catalog__skeleton-line catalog__skeleton-line--btn" />
                  </div>
                ))}
              </div>
            )}

            {!isInitialLoading && !hasError && books.length === 0 && (
              <div className="catalog__empty">
                <i className="ri-book-open-line catalog__empty-icon" aria-hidden="true" />
                <h2>{t("catalog.emptyTitle")}</h2>
                <p>{t("catalog.emptyDesc")}</p>
                <div className="catalog__empty-actions">
                  {urlFilters.page > 1 && (
                    <button
                      type="button"
                      className="button"
                      onClick={() => handlePageChange(1)}
                    >
                      {t("catalog.page")} 1
                    </button>
                  )}
                  {activeFilterCount > 0 && (
                    <button
                      type="button"
                      className="button button--ghost"
                      onClick={handleResetAllFilters}
                    >
                      {t("catalog.resetFilters")}
                    </button>
                  )}
                </div>
              </div>
            )}

            {!isInitialLoading && !hasError && books.length > 0 && (
              <>
                <div
                  className={`catalog__grid ${isUpdating ? "catalog__grid--updating" : ""}`}
                >
                  {books.map((book, index) => {
                    const cartItem = cartItems.get(book.url);
                    const quantity = Math.max(
                      1,
                      Number(quantities.get(book.url) ?? cartItem?.quantity) || 1,
                    );
                    const isBusy = addingUrls.has(book.url) || !cartReady;
                    const isPending = pendingUrls.has(book.url);
                    const displayAuthor =
                      book.author && book.author !== "." ? book.author : "";

                    return (
                      <article className="catalog__card" key={book.id}>
                        <Link
                          className="catalog__card-link"
                          to={`/book/${book.id}?source=catalog`}
                          state={{
                            book: {
                              title: book.title,
                              url: book.url,
                              image: book.image,
                              store: book.publisher,
                              price: book.price,
                              currency: "EUR",
                            },
                            fromCatalog: true,
                            catalogSearch: location.search,
                          }}
                          onClick={() => {
                            sessionStorage.setItem(
                              "kazbook-catalog-scroll",
                              String(window.scrollY),
                            );
                            sessionStorage.setItem(
                              "kazbook-catalog-search",
                              location.search,
                            );
                          }}
                        >
                          <BookImage
                            className="catalog__card-img"
                            src={book.image}
                            alt={book.title}
                            title={book.title}
                            author={displayAuthor}
                            publisher={book.publisher}
                            series={book.series}
                            id={book.id}
                            loading={index < 6 ? "eager" : "lazy"}
                            decoding="async"
                            fetchPriority={index < 4 ? "high" : "auto"}
                          />
                          <div className="catalog__card-body">
                            <h2 className="catalog__card-title">
                              {decodeHtmlEntities(book.title)}
                            </h2>
                            {displayAuthor && (
                              <p className="catalog__card-author">
                                {decodeHtmlEntities(displayAuthor)}
                              </p>
                            )}
                            <p className="catalog__card-meta">
                              <span>{book.publisher}</span>
                              {book.year ? (
                                <span className="catalog__card-year">
                                  · {book.year}
                                </span>
                              ) : null}
                            </p>
                            {book.genre && (
                              <span className="catalog__card-genre" title={book.genre}>
                                {book.genre}
                              </span>
                            )}
                            {isPriv && book.id && (
                              <span className="catalog__card-id">#{book.id}</span>
                            )}
                            <span className="catalog__card-price">
                              {formatEuroPrice(book.price)}
                            </span>
                          </div>
                        </Link>

                        <div className="catalog__cart-actions">
                          {isPending && !cartItem && (
                            <div className="catalog__quantity-control">
                              <div className="catalog__quantity" aria-label="Quantity">
                                <button
                                  type="button"
                                  aria-label={`Decrease ${book.title} quantity`}
                                  disabled={isBusy || quantity <= 1}
                                  onClick={() =>
                                    setQuantities((current) =>
                                      new Map(current).set(book.url, quantity - 1),
                                    )
                                  }
                                >
                                  −
                                </button>
                                <input
                                  type="number"
                                  min="1"
                                  step="1"
                                  aria-label={`${book.title} quantity`}
                                  value={quantities.get(book.url) ?? quantity}
                                  disabled={isBusy}
                                  onChange={(event) =>
                                    setQuantities((current) =>
                                      new Map(current).set(
                                        book.url,
                                        event.target.value,
                                      ),
                                    )
                                  }
                                  onBlur={() =>
                                    setQuantities((current) =>
                                      new Map(current).set(
                                        book.url,
                                        Math.max(
                                          1,
                                          Math.floor(
                                            Number(current.get(book.url)) || 1,
                                          ),
                                        ),
                                      ),
                                    )
                                  }
                                />
                                <button
                                  type="button"
                                  aria-label={`Increase ${book.title} quantity`}
                                  disabled={isBusy}
                                  onClick={() =>
                                    setQuantities((current) =>
                                      new Map(current).set(book.url, quantity + 1),
                                    )
                                  }
                                >
                                  +
                                </button>
                              </div>
                              <button
                                className="catalog__cart-confirm"
                                type="button"
                                aria-label={`Confirm adding ${book.title} to cart`}
                                title={t("cart.confirm")}
                                disabled={isBusy}
                                onClick={() => handleToggleCart(book)}
                              >
                                <i className="ri-check-line" />
                              </button>
                            </div>
                          )}

                          {(!isPending || cartItem) && (
                            <button
                              className={`button catalog__cart-button ${cartItem ? "catalog__cart-button--added" : ""}`}
                              type="button"
                              disabled={isBusy}
                              title={cartItem ? t("cart.remove") : t("cart.addToCart")}
                              onClick={() => handleToggleCart(book)}
                            >
                              <i
                                className={
                                  cartItem
                                    ? "ri-check-line"
                                    : "ri-shopping-basket-2-line"
                                }
                              />
                              <span>
                                {addingUrls.has(book.url)
                                  ? cartItem
                                    ? t("cart.removing")
                                    : t("cart.adding")
                                  : cartItem
                                    ? t("cart.addedToCart")
                                    : cartReady
                                      ? t("cart.addToCart")
                                      : t("cart.checking")}
                              </span>
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>

                {totalPages > 1 && (
                  <nav className="catalog__pagination" aria-label="Pagination">
                    <button
                      type="button"
                      className="catalog__page-btn"
                      disabled={urlFilters.page <= 1}
                      onClick={() => handlePageChange(urlFilters.page - 1)}
                    >
                      <i className="ri-arrow-left-s-line" aria-hidden="true" />
                      <span>{t("catalog.prevPage")}</span>
                    </button>

                    <div className="catalog__page-numbers">
                      {paginationItems.map((item) =>
                        item.type === "ellipsis" ? (
                          <span key={item.key} className="catalog__page-ellipsis">
                            …
                          </span>
                        ) : (
                          <button
                            key={item.value}
                            type="button"
                            className={`catalog__page-num ${item.value === urlFilters.page ? "catalog__page-num--active" : ""}`}
                            onClick={() => handlePageChange(item.value)}
                            aria-current={
                              item.value === urlFilters.page ? "page" : undefined
                            }
                          >
                            {item.value}
                          </button>
                        ),
                      )}
                    </div>

                    <button
                      type="button"
                      className="catalog__page-btn"
                      disabled={urlFilters.page >= totalPages}
                      onClick={() => handlePageChange(urlFilters.page + 1)}
                    >
                      <span>{t("catalog.nextPage")}</span>
                      <i className="ri-arrow-right-s-line" aria-hidden="true" />
                    </button>
                  </nav>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
