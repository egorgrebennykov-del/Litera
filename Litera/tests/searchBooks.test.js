import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSearchBookPatterns,
  expandSearchTokenVariants,
  getRussianWordStem,
} from "../utils/nhostClient.js";
import {
  calculateRelevance,
  isCoreWorkMatch,
} from "../utils/searchBooks.js";

test("getRussianWordStem preserves short noun/surname roots and strips real inflections", () => {
  assert.equal(getRussianWordStem("ислам"), "ислам");
  assert.equal(getRussianWordStem("носов"), "носов");
  assert.equal(getRussianWordStem("чехов"), "чехов");
  assert.equal(getRussianWordStem("ислама"), "ислам");
  assert.equal(getRussianWordStem("исламом"), "ислам");
  assert.equal(getRussianWordStem("исламского"), "исламск");
  assert.equal(getRussianWordStem("достоевского"), "достоевск");
  assert.equal(getRussianWordStem("толстой"), "толст");
  assert.equal(getRussianWordStem("актёрское"), "актерск");
  assert.equal(getRussianWordStem("сказки"), "сказк");
});

test("buildSearchBookPatterns emits word-group tokens, removes stopwords, and normalizes yo/e", () => {
  const islam = buildSearchBookPatterns("ислам");
  assert.deepEqual(islam.mainPatterns, ["ислам"]);
  assert.ok(!islam.mainPatterns.some((p) => p.includes("исл|") || p === "исл"));
  assert.ok(islam.extraPatterns.includes("ислам"));

  const warAndPeace = buildSearchBookPatterns("война и мир");
  assert.equal(warAndPeace.mainPatterns.length, 2);
  assert.ok(!warAndPeace.mainPatterns.includes("и"));
  assert.ok(warAndPeace.extraPatterns.includes("война и мир"));

  const acting = buildSearchBookPatterns("Актёрское мастерство");
  assert.ok(acting.mainPatterns.some((p) => p.includes("актерск")));
  assert.ok(acting.extraPatterns.includes("актерское мастерство"));

  const isbn = buildSearchBookPatterns("978-5-17-001");
  assert.ok(isbn.extraPatterns.includes("978517001"));
});

test("calculateRelevance and isCoreWorkMatch reject substring false positives across fields", () => {
  const islamArtBook = {
    title: "Главное в истории исламского искусства. Ключевые произведения, эпохи, династии, техники",
    author: "Ася Гимборг",
    publisher: "МИФ",
    genre: "Культура",
  };
  const tehranBook = {
    title: "Читая Лолиту в Тегеране",
    author: "Нафиси А.",
    publisher: "лайвбук",
    genre: "худ.лит",
    description: "Мемуары преподавательницы литературы о жизни женщин и религии, включая ислам в современном Иране.",
  };
  const stanislavsky = {
    title: "Актёрское мастерство. Мастер-класс от выдающихся педагогов",
    author: "Станиславский К.С., Гиппиус С.В.",
    publisher: "Издательство АСТ",
  };
  const sladeBook = {
    title: "Slade. Когда мир сходит с ума. Первая биография группы",
    author: "Исли Д.",
    publisher: "Издательство АСТ",
  };
  const mathBook = {
    title: "3000 примеров по математике. Вычисления по схемам в пределах 100. Все действия с тремя числами",
    author: "Узорова О.В.",
    publisher: "АСТ",
  };

  const islamArtScore = calculateRelevance(islamArtBook, "ислам");
  const tehranScore = calculateRelevance(tehranBook, "ислам");
  assert.ok(islamArtScore > 20, `expected high score for исламское искусство, got ${islamArtScore}`);
  assert.ok(tehranScore > 0 && tehranScore < islamArtScore);

  assert.equal(calculateRelevance(stanislavsky, "ислам"), 0);
  assert.equal(calculateRelevance(sladeBook, "ислам"), 0);
  assert.equal(calculateRelevance(mathBook, "ислам"), 0);

  // Short words with bounded suffixes vs unrelated prefixes
  assert.ok(calculateRelevance({ title: "Кот в сапогах" }, "кот") > 0);
  assert.ok(calculateRelevance({ title: "Коты-воители" }, "кот") > 0);
  assert.equal(calculateRelevance({ title: "Который час" }, "кот"), 0);

  assert.ok(calculateRelevance({ title: "Бог и государство" }, "бог") > 0);
  assert.equal(calculateRelevance({ title: "Богатый папа, бедный папа" }, "бог"), 0);

  // Nosov surname vs false substring matching old "нос" stem
  assert.ok(
    calculateRelevance({ title: "Фантазеры", author: "Носов Н.Н." }, "носов") > 100,
  );
  assert.equal(
    calculateRelevance(
      { title: "1000 упражнений для развития когнитивных способностей", author: "Дмитриева В.Г." },
      "носов",
    ),
    0,
  );

  // Yo / E normalization and phrase match
  assert.ok(calculateRelevance(stanislavsky, "актерское мастерство") > 200);
  assert.equal(isCoreWorkMatch(stanislavsky.title, "актерское мастерство"), true);
  assert.equal(isCoreWorkMatch(mathBook.title, "ислам"), false);
});

test("expandSearchTokenVariants and calculateRelevance handle Russian root alternations safely", () => {
  const turkeyVariants = expandSearchTokenVariants("турция");
  assert.ok(turkeyVariants.includes("турц"));
  assert.ok(turkeyVariants.includes("турецк"));

  const chekhovVariants = expandSearchTokenVariants("чехов");
  assert.ok(!chekhovVariants.includes("чешск"));
  assert.ok(!chekhovVariants.includes("чехи"));

  const fairyVariants = expandSearchTokenVariants("сказки");
  assert.ok(fairyVariants.includes("сказк"));
  assert.ok(fairyVariants.includes("сказок"));

  const turkishCourse = {
    title: "Учим язык по любимым сериалам. Клюквенный щербет: учебное пособие по турецкой разговорной речи",
    author: "Мансурова О.Ю.",
    publisher: "ЛИНГВО-БУК",
  };
  const athosBook = {
    title: "Описание святой горы Афонской",
    author: "Инок Парфений (Агеев)",
    publisher: "Белый город",
    description: "Описание путешествия по России, Молдавии, Турции и Святой Земле.",
  };

  const titleScore = calculateRelevance(turkishCourse, "турция");
  const descScore = calculateRelevance(athosBook, "турция");
  assert.ok(titleScore > descScore && descScore > 0);

  assert.ok(calculateRelevance({ title: "Сборник русских сказок" }, "сказка") > 0);
  assert.ok(calculateRelevance({ title: "Французский язык за 30 дней" }, "франция") > 0);
  assert.ok(calculateRelevance({ title: "Немецкий язык. Базовый курс" }, "германия") > 0);
});
