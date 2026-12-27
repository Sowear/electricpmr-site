import type { LineItemPreset } from "@/types/estimator";

export type CatalogCsvItem = Pick<
  LineItemPreset,
  "name" | "description" | "category" | "unit" | "base_price" | "market_min" | "market_max" | "tags" | "synonyms" | "complexity" | "popularity_score" | "calc_default"
>;

const COLUMNS = [
  "name",
  "description",
  "category",
  "unit",
  "base_price",
  "market_min",
  "market_max",
  "tags",
  "synonyms",
  "complexity",
  "popularity_score",
  "calc_default",
] as const;

const normalizeHeader = (value: string) => value.trim().toLocaleLowerCase("ru-RU").replace(/[\s_-]+/g, "");

const HEADER_ALIASES: Record<string, (typeof COLUMNS)[number]> = {
  name: "name",
  название: "name",
  description: "description",
  описание: "description",
  category: "category",
  категория: "category",
  unit: "unit",
  единица: "unit",
  единицаизмерения: "unit",
  baseprice: "base_price",
  price: "base_price",
  цена: "base_price",
  marketmin: "market_min",
  минимальнаярыночнаяцена: "market_min",
  marketmax: "market_max",
  максимальнаярыночнаяцена: "market_max",
  tags: "tags",
  теги: "tags",
  synonyms: "synonyms",
  синонимы: "synonyms",
  complexity: "complexity",
  сложность: "complexity",
  popularityscore: "popularity_score",
  популярность: "popularity_score",
  calcdefault: "calc_default",
  типрасчета: "calc_default",
};

const detectDelimiter = (line: string) => {
  let quoted = false;
  let commas = 0;
  let semicolons = 0;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"' && line[index + 1] === '"' && quoted) index++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === ",") commas++;
    else if (!quoted && char === ";") semicolons++;
  }
  return semicolons > commas ? ";" : ",";
};

const parseRows = (input: string) => {
  const text = input.replace(/^\uFEFF/, "");
  const firstLine = text.split(/\r?\n/, 1)[0] || "";
  const delimiter = detectDelimiter(firstLine);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') {
        cell += '"';
        index++;
      } else {
        quoted = !quoted;
      }
    } else if (char === delimiter && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && text[index + 1] === "\n") index++;
      row.push(cell);
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += char;
    }
  }
  row.push(cell);
  if (row.some((value) => value.trim())) rows.push(row);
  if (quoted) throw new Error("В CSV не закрыта кавычка. Проверьте файл и попробуйте снова.");
  return rows;
};

const parseNumber = (value: string, rowNumber: number, field: string, optional = false) => {
  const cleaned = value.trim().replace(/\s/g, "").replace(",", ".");
  if (!cleaned && optional) return null;
  if (!cleaned) throw new Error(`Строка ${rowNumber}: не заполнено поле «${field}».`);
  const number = Number(cleaned);
  if (!Number.isFinite(number) || number < 0) throw new Error(`Строка ${rowNumber}: проверьте поле «${field}» (нужно число не меньше нуля).`);
  return number;
};

const parseList = (value: string) => value.split(/[|;]/).map((item) => item.trim()).filter(Boolean);

export function parseCatalogCsv(input: string): CatalogCsvItem[] {
  const rows = parseRows(input);
  if (rows.length < 2) throw new Error("В CSV нет строк с позициями.");
  const sourceHeaders = rows[0].map(normalizeHeader);
  const mappedHeaders = sourceHeaders.map((header) => HEADER_ALIASES[header]);
  const nameIndex = mappedHeaders.indexOf("name");
  const priceIndex = mappedHeaders.indexOf("base_price");
  if (nameIndex < 0 || priceIndex < 0) {
    throw new Error("В первой строке нужны столбцы name (Название) и base_price (Цена).");
  }

  const items: CatalogCsvItem[] = [];
  const errors: string[] = [];
  rows.slice(1).forEach((values, offset) => {
    const rowNumber = offset + 2;
    try {
      const valueFor = (column: (typeof COLUMNS)[number]) => {
        const index = mappedHeaders.indexOf(column);
        return index < 0 ? "" : (values[index] || "").trim();
      };
      const name = values[nameIndex]?.trim() || "";
      if (!name) throw new Error(`Строка ${rowNumber}: не заполнено название.`);
      const basePrice = parseNumber(values[priceIndex] || "", rowNumber, "Цена");
      if (basePrice === null) throw new Error(`Строка ${rowNumber}: не заполнена цена.`);
      const marketMin = parseNumber(valueFor("market_min"), rowNumber, "Минимальная рыночная цена", true);
      const marketMax = parseNumber(valueFor("market_max"), rowNumber, "Максимальная рыночная цена", true);
      if (marketMin !== null && marketMax !== null && marketMin > marketMax) {
        throw new Error(`Строка ${rowNumber}: минимум выше максимума рыночной цены.`);
      }
      const complexityText = valueFor("complexity").toLowerCase();
      const complexity = complexityText === "high" || complexityText === "высокая"
        ? "high"
        : complexityText === "medium" || complexityText === "средняя"
          ? "medium"
          : "low";
      const popularity = valueFor("popularity_score") ? parseNumber(valueFor("popularity_score"), rowNumber, "Популярность") : 0;
      if (popularity !== null && popularity > 10) throw new Error(`Строка ${rowNumber}: популярность должна быть от 0 до 10.`);

      items.push({
        name,
        description: valueFor("description"),
        category: valueFor("category") || "Прочее",
        unit: valueFor("unit") || "шт",
        base_price: basePrice,
        market_min: marketMin,
        market_max: marketMax,
        tags: parseList(valueFor("tags")),
        synonyms: parseList(valueFor("synonyms")),
        complexity,
        popularity_score: popularity ?? 0,
        calc_default: valueFor("calc_default") || "piece",
      });
    } catch (error) {
      errors.push(error instanceof Error ? error.message : `Строка ${rowNumber}: некорректные данные.`);
    }
  });

  if (errors.length) throw new Error(errors.slice(0, 8).join(" ") + (errors.length > 8 ? ` И ещё ошибок: ${errors.length - 8}.` : ""));
  if (items.length > 500) throw new Error("За один раз можно импортировать не больше 500 строк.");
  return items;
}

const escapeCell = (value: unknown) => {
  const text = value === null || value === undefined ? "" : String(value);
  return `"${text.replace(/"/g, '""')}"`;
};

export function createCatalogCsv(items: LineItemPreset[] = []) {
  const lines = [COLUMNS.join(";")];
  for (const item of items) {
    lines.push([
      item.name,
      item.description,
      item.category,
      item.unit,
      item.base_price ?? item.unit_price,
      item.market_min,
      item.market_max,
      (item.tags || []).join("|"),
      (item.synonyms || []).join("|"),
      item.complexity,
      item.popularity_score,
      item.calc_default,
    ].map(escapeCell).join(";"));
  }
  return `\uFEFF${lines.join("\r\n")}`;
}
