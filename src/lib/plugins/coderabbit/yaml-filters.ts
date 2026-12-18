function parseYamlScalarItem(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

export function mergeCodeRabbitYamlPathFilters(
  existingText: string | null,
  excludeFilters: readonly string[],
): string {
  const cleanFilters = [...new Set(excludeFilters.filter(Boolean))];
  if (cleanFilters.length === 0) {
    return existingText ?? "";
  }

  if (!existingText || !existingText.trim()) {
    const items = cleanFilters.map((f) => `    - ${JSON.stringify(f)}`).join("\n");
    return `reviews:\n  path_filters:\n${items}\n`;
  }

  const normalizedNewlines = existingText.replace(/\r\n/g, "\n");
  const lines = normalizedNewlines.split("\n");
  const reviewsIdx = lines.findIndex((line) => /^reviews\s*:\s*(#.*)?$/.test(line));

  if (reviewsIdx === -1) {
    const prefix = normalizedNewlines.endsWith("\n")
      ? normalizedNewlines
      : `${normalizedNewlines}\n`;
    const items = cleanFilters.map((f) => `    - ${JSON.stringify(f)}`).join("\n");
    return `${prefix}reviews:\n  path_filters:\n${items}\n`;
  }

  let reviewsEnd = lines.length;
  for (let i = reviewsIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (!/^\s/.test(line)) {
      reviewsEnd = i;
      break;
    }
  }

  let childIndent = "  ";
  for (let i = reviewsIdx + 1; i < reviewsEnd; i += 1) {
    const match = lines[i].match(/^(\s+)\S/);
    if (match) {
      childIndent = match[1];
      break;
    }
  }

  let pathFiltersIdx = -1;
  let pathFiltersIndent = childIndent;
  for (let i = reviewsIdx + 1; i < reviewsEnd; i += 1) {
    const match = lines[i].match(/^(\s+)path_filters\s*:\s*(.*)$/);
    if (match && match[1].length === childIndent.length) {
      pathFiltersIdx = i;
      pathFiltersIndent = match[1];
      break;
    }
  }

  const itemIndent = `${pathFiltersIndent}  `;

  if (pathFiltersIdx === -1) {
    const newBlock = [
      `${childIndent}path_filters:`,
      ...cleanFilters.map((f) => `${itemIndent}- ${JSON.stringify(f)}`),
    ];
    lines.splice(reviewsIdx + 1, 0, ...newBlock);
    const out = lines.join("\n");
    return out.endsWith("\n") ? out : `${out}\n`;
  }

  const afterColon = (lines[pathFiltersIdx].match(/^(\s+)path_filters\s*:\s*(.*)$/)?.[2] ?? "").trim();
  if (afterColon.startsWith("[")) {
    const endBracket = afterColon.lastIndexOf("]");
    const inner = endBracket >= 0 ? afterColon.slice(1, endBracket) : afterColon.slice(1);
    const existingItems = inner
      .split(",")
      .map((part) => parseYamlScalarItem(part))
      .filter(Boolean);
    const merged = [...existingItems];
    for (const f of cleanFilters) {
      if (!merged.includes(f)) merged.push(f);
    }
    const replacement = [
      `${pathFiltersIndent}path_filters:`,
      ...merged.map((f) => `${itemIndent}- ${JSON.stringify(f)}`),
    ];
    lines.splice(pathFiltersIdx, 1, ...replacement);
    const out = lines.join("\n");
    return out.endsWith("\n") ? out : `${out}\n`;
  }

  let listEnd = pathFiltersIdx + 1;
  const existingValues = new Set<string>();
  let detectedItemIndent = itemIndent;
  for (let i = pathFiltersIdx + 1; i < reviewsEnd; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) {
      listEnd = i + 1;
      continue;
    }
    const indentMatch = line.match(/^(\s*)/);
    const indentLen = indentMatch ? indentMatch[1].length : 0;
    const trimmed = line.trim();
    if (indentLen <= pathFiltersIndent.length && !trimmed.startsWith("-")) {
      break;
    }
    if (trimmed.startsWith("-")) {
      if (indentMatch && indentMatch[1]) {
        detectedItemIndent = indentMatch[1];
      }
      const itemVal = parseYamlScalarItem(trimmed.slice(1));
      if (itemVal) existingValues.add(itemVal);
      listEnd = i + 1;
      continue;
    }
    break;
  }

  const additions = cleanFilters
    .filter((f) => !existingValues.has(f))
    .map((f) => `${detectedItemIndent}- ${JSON.stringify(f)}`);
  if (additions.length > 0) {
    lines.splice(listEnd, 0, ...additions);
  }
  const out = lines.join("\n");
  return out.endsWith("\n") ? out : `${out}\n`;
}
