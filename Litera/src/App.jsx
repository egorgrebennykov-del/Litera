import { Component, lazy, Suspense, useEffect, useState } from "react";
import {
  Routes,
  Route,
  Navigate,
  useLocation,
  useNavigate,
} from "react-router";
import Footer from "./components/footer/Footer";
import Header from "./components/header/Header";
import Home from "./components/home/Home";
import Search from "./components/search/Search";
import { useAuth } from "./context/AuthContext";
import { getCookie, setCookie } from "../utils/cookies";
import getBookPicks from "../utils/getBookPicks";
import getExchangeRate from "../utils/getExchangeRate";
import getHomepageBooks from "../utils/getHomepageBooks";
import { fetchActiveAnnouncements } from "../utils/announcements";

const SITE_ORIGIN = "https://litera.egor-grebennykov.workers.dev";
const DEFAULT_SEO_DESC =
  "Онлайн-магазин книг на русском языке Litera: художественная литература, детские книги, бизнес и классика с доставкой по Европе.";

const ROUTE_SEO = {
  "/": {
    title: "Litera — Книги на русском языке в Европе",
    description: DEFAULT_SEO_DESC,
  },
  "/catalog": {
    title: "Каталог книг — Litera",
    description:
      "Полный каталог книг на русском языке в магазине Litera: фильтрация по цене, издательству, году издания, жанру и поиск по названию.",
  },
  "/featured": {
    title: "Подборки книг — Litera",
    description: "Рекомендуемые книги и популярные подборки в каталоге Litera.",
  },
  "/search": {
    title: "Поиск книг — Litera",
    description: "Поиск по каталогу книг, авторам, издательствам и ISBN в магазине Litera.",
  },
  "/contacts": {
    title: "Контакты — Litera",
    description: "Свяжитесь со службой поддержки онлайн-магазина книг Litera.",
  },
  "/login": { title: "Вход — Litera", noindex: true },
  "/sign-up": { title: "Регистрация — Litera", noindex: true },
  "/join": { title: "Присоединиться — Litera", noindex: true },
  "/profile": { title: "Профиль — Litera", noindex: true },
  "/orders": { title: "Мои заказы — Litera", noindex: true },
  "/cart": { title: "Корзина — Litera", noindex: true },
  "/checkout": { title: "Оформление заказа — Litera", noindex: true },
  "/privileged": { title: "Панель администратора — Litera", noindex: true },
  "/admin": { title: "Панель администратора — Litera", noindex: true },
  "/404": { title: "Страница не найдена — Litera", noindex: true },
};

const NOINDEX_PATH_RE =
  /^\/(?:login|sign-up|join|profile|orders|cart|checkout|privileged|admin|404)(?:\/|$)/i;

function upsertHeadMeta(attrName, attrValue, content) {
  if (typeof document === "undefined") return;
  let el = document.head.querySelector(`meta[${attrName}="${attrValue}"]`);
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(attrName, attrValue);
    document.head.appendChild(el);
  }
  el.setAttribute("content", content);
}

function upsertCanonicalLink(href) {
  if (typeof document === "undefined") return;
  let link = document.head.querySelector('link[rel="canonical"]');
  if (!link) {
    link = document.createElement("link");
    link.setAttribute("rel", "canonical");
    document.head.appendChild(link);
  }
  link.setAttribute("href", href);
}

function lazyWithRetry(loader, chunkKey) {
  return lazy(async () => {
    try {
      const mod = await loader();
      if (typeof window !== "undefined") {
        window.sessionStorage?.removeItem(`litera_chunk_reload_${chunkKey}`);
      }
      return mod;
    } catch (firstErr) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const mod = await loader();
        if (typeof window !== "undefined") {
          window.sessionStorage?.removeItem(`litera_chunk_reload_${chunkKey}`);
        }
        return mod;
      } catch (secondErr) {
        if (typeof window !== "undefined" && window.sessionStorage) {
          const storageKey = `litera_chunk_reload_${chunkKey}`;
          if (!window.sessionStorage.getItem(storageKey)) {
            window.sessionStorage.setItem(storageKey, "1");
            window.location.reload();
            return new Promise(() => {});
          }
        }
        throw secondErr || firstErr;
      }
    }
  });
}

class RouteErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidUpdate(prevProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <section className="section container" style={{ textAlign: "center", padding: "5rem 1.5rem" }}>
          <h1 className="section__title">Не удалось загрузить страницу</h1>
          <p style={{ marginBottom: "1.5rem" }}>
            Возможно, соединение прервалось или вышла новая версия сайта.
          </p>
          <div style={{ display: "flex", gap: "1rem", justifyContent: "center", flexWrap: "wrap" }}>
            <button
              type="button"
              className="button"
              onClick={() => window.location.reload()}
            >
              Обновить страницу
            </button>
            <a href="/" className="button">
              На главную
            </a>
          </div>
        </section>
      );
    }
    return this.props.children;
  }
}

function DeferredAssistant() {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (ready || typeof window === "undefined") return undefined;
    let activated = false;
    const activate = () => {
      if (activated) return;
      activated = true;
      setReady(true);
      events.forEach((ev) => window.removeEventListener(ev, activate));
    };
    const events = ["pointerdown", "keydown", "touchstart", "scroll"];
    events.forEach((ev) => window.addEventListener(ev, activate, { passive: true, once: true }));

    let idleId = null;
    const timer = setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(activate, { timeout: 2500 });
      } else {
        activate();
      }
    }, 1500);

    return () => {
      clearTimeout(timer);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
      events.forEach((ev) => window.removeEventListener(ev, activate));
    };
  }, [ready]);

  if (!ready) return null;
  return (
    <Suspense fallback={null}>
      <LiteraAssistant />
    </Suspense>
  );
}

// Immediately warm critical homepage data as soon as the bundle loads
if (typeof window !== "undefined") {
  getHomepageBooks().catch(() => {});
  fetchActiveAnnouncements().catch(() => {});
  getExchangeRate().catch(() => {});
}

const loadCatalog = () => import("./components/catalog/Catalog");
const loadFeatured = () => import("./components/featured/Featured");
const loadContacts = () => import("./components/contacts/Contacts");
const loadCart = () => import("./components/cart/Cart");
const loadCheckout = () => import("./components/checkout/Checkout");
const loadSearchResults = () => import("./components/searchresults/SearchResults");
const loadBookDetails = () => import("./components/bookdetails/BookDetails");
const loadProfile = () => import("./components/profile/Profile");
const loadOrders = () => import("./components/orders/Orders");
const loadPrivileged = () => import("./components/privileged/Privileged");
const loadLogin = () => import("./components/login/Login");
const loadSignUp = () => import("./components/signup/SignUp");
const loadJoin = () => import("./components/join/Join");
const loadNotFound = () => import("./components/notfound/NotFound");
const loadLiteraAssistant = () => import("./components/litera/LiteraAssistant");

const Catalog = lazyWithRetry(loadCatalog, "catalog");
const Featured = lazyWithRetry(loadFeatured, "featured");
const Contacts = lazyWithRetry(loadContacts, "contacts");
const Cart = lazyWithRetry(loadCart, "cart");
const Checkout = lazyWithRetry(loadCheckout, "checkout");
const SearchResults = lazyWithRetry(loadSearchResults, "searchresults");
const BookDetails = lazyWithRetry(loadBookDetails, "bookdetails");
const Profile = lazyWithRetry(loadProfile, "profile");
const Orders = lazyWithRetry(loadOrders, "orders");
const Privileged = lazyWithRetry(loadPrivileged, "privileged");
const Login = lazyWithRetry(loadLogin, "login");
const SignUp = lazyWithRetry(loadSignUp, "signup");
const Join = lazyWithRetry(loadJoin, "join");
const NotFound = lazyWithRetry(loadNotFound, "notfound");
const LiteraAssistant = lazyWithRetry(loadLiteraAssistant, "litera-assistant");

const THEME_COOKIE_KEY = "litera_theme";

function getInitialTheme() {
  if (typeof document === "undefined") return true;
  try {
    const saved = getCookie(THEME_COOKIE_KEY) || getCookie("theme");
    if (saved === "dark") return false;
    if (saved === "light") return true;
  } catch {
    // Ignore error
  }
  // Default: light theme
  return true;
}

function GuestOnly({ children }) {
  const { isLoggedIn, loading } = useAuth();
  if (loading) {
    return (
      <div className="app-route-loader" role="status" aria-live="polite">
        <div className="app-route-loader__spinner" />
      </div>
    );
  }
  return isLoggedIn ? <Navigate to="/" replace /> : children;
}

function PrivateRoute({ children, redirectTo, privilegedOnly = false }) {
  const location = useLocation();
  const { isLoggedIn, isPrivileged, loading } = useAuth();

  if (loading) {
    return (
      <div className="app-route-loader" role="status" aria-live="polite">
        <div className="app-route-loader__spinner" />
      </div>
    );
  }

  if (!isLoggedIn) {
    const target =
      redirectTo ||
      `/login?redirect=${encodeURIComponent(location.pathname + location.search)}`;
    return <Navigate to={target} replace />;
  }

  if (privilegedOnly && !isPrivileged) {
    return <Navigate to="/" replace />;
  }

  return children;
}

function App() {
  const [lightTheme, setLightTheme] = useState(getInitialTheme);
  const [showSearch, setShowSearch] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  const shouldRestoreScroll = Boolean(
    location.state?.restoreCartScroll ||
    location.state?.restoreCatalogScroll ||
    location.state?.restoreHomeScroll ||
    location.state?.restoreSearchScroll ||
    location.state?.restoreFeaturedScroll ||
    (location.pathname === "/search" && sessionStorage.getItem("kazbook-search-scroll") !== null),
  );

  useEffect(() => {
    // Defer background prefetching until after initial page render is complete
    // so it never competes with homepage critical resources on first load
    const runIdlePrefetch = () => {
      fetch("/api/warmup", { method: "POST" }).catch(() => {});
      getBookPicks().catch(() => {});
      loadCatalog();
      loadFeatured();
      loadBookDetails();
      loadSearchResults();
    };

    const timer = setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(runIdlePrefetch, { timeout: 4000 });
      } else {
        runIdlePrefetch();
      }
    }, 2500);

    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    const cleanPath = location.pathname.replace(/\/+$/, "") || "/";
    const baseRoute = `/${cleanPath.split("/")[1] || ""}`;
    const isBookRoute = /^\/book(?:\/[^/]+)?$/i.test(cleanPath);
    const seo =
      ROUTE_SEO[cleanPath] ||
      ROUTE_SEO[baseRoute] ||
      (isBookRoute ? ROUTE_SEO["/"] : ROUTE_SEO["/404"]);
    const isNoindex = Boolean(seo.noindex) || NOINDEX_PATH_RE.test(cleanPath);
    if (!isBookRoute && seo.title) {
      document.title = seo.title;
    }
    const desc = seo.description || DEFAULT_SEO_DESC;
    if (!isBookRoute) {
      upsertHeadMeta("name", "description", desc);
      upsertHeadMeta("property", "og:title", seo.title || "Litera");
      upsertHeadMeta("property", "og:description", desc);
    }
    upsertHeadMeta("name", "robots", isNoindex ? "noindex, nofollow" : "index, follow");
    upsertCanonicalLink(`${SITE_ORIGIN}${cleanPath === "/" ? "/" : cleanPath}`);
  }, [location.pathname]);

  useEffect(() => {
    if (shouldRestoreScroll) return;
    window.scrollTo(0, 0);
  }, [location.pathname, location.search, shouldRestoreScroll]);

  useEffect(() => {
    document.body.classList.toggle("dark-theme", !lightTheme);
    setCookie(THEME_COOKIE_KEY, lightTheme ? "light" : "dark");
  }, [lightTheme]);

  const theme = () => {
    setLightTheme((currentTheme) => !currentTheme);
  };

  const login = () => navigate(`/login${location.search}`);
  const signUp = () => navigate(`/sign-up${location.search}`);
  const closeAuth = () => navigate("/");

  return (
    <>
      <Header
        theme={theme}
        isLight={lightTheme}
        onSearch={() => setShowSearch(true)}
      />
      <Search show={showSearch} onClose={() => setShowSearch(false)} />
      <RouteErrorBoundary resetKey={`${location.pathname}${location.search}`}>
        <Suspense
          fallback={
            <div className="app-route-loader" role="status" aria-live="polite">
              <div className="app-route-loader__spinner" />
            </div>
          }
        >
          <Routes>
            <Route path="/" element={<Home />} />
            <Route
              path="/login"
              element={
                <GuestOnly>
                  <Login onSignUp={signUp} onClose={closeAuth} />
                </GuestOnly>
              }
            />
            <Route
              path="/sign-up"
              element={
                <GuestOnly>
                  <SignUp onLogin={login} onClose={closeAuth} />
                </GuestOnly>
              }
            />
            <Route path="/join" element={<Join />} />
            <Route
              path="/profile"
              element={
                <PrivateRoute>
                  <Profile />
                </PrivateRoute>
              }
            />
            <Route
              path="/orders"
              element={
                <PrivateRoute>
                  <Orders defaultTab="current" key="orders-current" />
                </PrivateRoute>
              }
            />
            <Route
              path="/orders/:tab"
              element={
                <PrivateRoute>
                  <Orders />
                </PrivateRoute>
              }
            />
            <Route
              path="/privileged"
              element={
                <PrivateRoute privilegedOnly>
                  <Privileged />
                </PrivateRoute>
              }
            />
            <Route
              path="/admin"
              element={
                <PrivateRoute privilegedOnly>
                  <Privileged />
                </PrivateRoute>
              }
            />
            <Route
              path="/cart"
              element={
                <PrivateRoute>
                  <Cart onSearch={() => setShowSearch(true)} />
                </PrivateRoute>
              }
            />
            <Route
              path="/checkout"
              element={
                <PrivateRoute>
                  <Checkout />
                </PrivateRoute>
              }
            />
            <Route path="/search" element={<SearchResults />} />
            <Route path="/search/:query" element={<SearchResults />} />
            <Route path="/book" element={<BookDetails />} />
            <Route path="/book/:bookId" element={<BookDetails />} />
            <Route path="/catalog" element={<Catalog />} />
            <Route path="/featured" element={<Featured />} />
            <Route path="/contacts" element={<Contacts />} />
            <Route path="/404" element={<NotFound />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
      </RouteErrorBoundary>

      <main className="main"></main>
      <DeferredAssistant />
      <Footer />
      <a href="#" className="scrollup" id="scroll-up">
        <i className="ri-arrow-up-line" />
      </a>
    </>
  );
}

export default App;
