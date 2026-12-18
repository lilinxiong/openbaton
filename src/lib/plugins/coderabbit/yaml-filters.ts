import {
  Document,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  Scalar,
  YAMLMap,
  YAMLSeq,
} from "yaml";

function makeDoubleQuotedScalar(value: string): Scalar<string> {
  const node = new Scalar(value);
  node.type = Scalar.QUOTE_DOUBLE;
  return node;
}

/** Normalize a repository-relative path to POSIX format without leading slashes. */
export function normalizeRepoRelativePath(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
}

/**
 * Escape Minimatch glob metacharacters in a repository-relative path so it
 * matches literally inside CodeRabbit's `reviews.path_filters`.
 */
export function escapeMinimatchPath(repoRelativePath: string): string {
  const normalized = normalizeRepoRelativePath(repoRelativePath);
  return normalized.replace(/[\\*?[\]{}()!+@]/g, "\\$&");
}

/**
 * Merge exclude globs into `.coderabbit.yaml`'s `reviews.path_filters` while
 * preserving existing comments, formatting, and quoted globs containing commas.
 */
export function mergeCodeRabbitYamlPathFilters(
  existingText: string | null,
  excludeFilters: readonly string[],
): string {
  const cleanFilters = [...new Set(excludeFilters.filter(Boolean))];
  if (cleanFilters.length === 0) {
    return existingText ?? "";
  }

  const normalized = existingText ? existingText.replace(/\r\n/g, "\n") : "";
  const doc = normalized.trim() ? parseDocument(normalized) : new Document();

  if (doc.errors.length > 0 || (doc.contents !== null && !isMap(doc.contents))) {
    const fallbackDoc = new Document(new YAMLMap());
    const reviewsMap = new YAMLMap();
    const pathFiltersSeq = new YAMLSeq();
    for (const filter of cleanFilters) {
      pathFiltersSeq.add(makeDoubleQuotedScalar(filter));
    }
    reviewsMap.set("path_filters", pathFiltersSeq);
    fallbackDoc.set("reviews", reviewsMap);
    const out = fallbackDoc.toString();
    return out.endsWith("\n") ? out : `${out}\n`;
  }

  if (!doc.contents) {
    doc.contents = new YAMLMap();
  }

  const existingReviews = doc.get("reviews", true);
  let reviews: YAMLMap;
  if (isMap(existingReviews)) {
    reviews = existingReviews;
  } else {
    reviews = new YAMLMap();
    doc.set("reviews", reviews);
  }

  const existingPathFilters = reviews.get("path_filters", true);
  let pathFilters: YAMLSeq;
  if (isSeq(existingPathFilters)) {
    pathFilters = existingPathFilters;
  } else {
    pathFilters = new YAMLSeq();
    reviews.set("path_filters", pathFilters);
  }

  const existingValues = new Set<string>();
  for (const item of pathFilters.items) {
    if (isScalar(item) && item.value !== null && item.value !== undefined) {
      const val = String(item.value).trim();
      if (val) existingValues.add(val);
    }
  }

  for (const filter of cleanFilters) {
    if (!existingValues.has(filter)) {
      pathFilters.add(makeDoubleQuotedScalar(filter));
      existingValues.add(filter);
    }
  }

  const out = doc.toString();
  return out.endsWith("\n") ? out : `${out}\n`;
}
