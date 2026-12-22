import type { MrShortcutAction, MrShortcutsConfig } from "../../types";

export const MR_SHORTCUT_ACTIONS = [
  "search",
  "next_file",
  "prev_file",
  "toggle_read",
  "file_comment",
  "toggle_wrap",
  "font_increase",
  "font_decrease",
  "font_reset",
  "expand_context_before",
  "expand_context_after",
  "save_comment",
] as const satisfies readonly MrShortcutAction[];

export const DEFAULT_MR_SHORTCUTS: MrShortcutsConfig = {
  search: "/",
  next_file: "j",
  prev_file: "k",
  toggle_read: "r",
  file_comment: "c",
  toggle_wrap: "w",
  font_increase: "Mod+=",
  font_decrease: "Mod+-",
  font_reset: "Mod+0",
  expand_context_before: "u",
  expand_context_after: "d",
  save_comment: "Mod+Enter",
};

interface ParsedShortcut {
  mod: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string;
}

const BARE_MODIFIER_KEYS = new Set([
  "Meta",
  "Control",
  "Alt",
  "Shift",
  "OS",
  "Super",
  "Hyper",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "AltGraph",
  "Fn",
  "FnLock",
]);

const NAMED_KEY_ALIASES: Record<string, string> = {
  enter: "Enter",
  return: "Enter",
  esc: "Escape",
  escape: "Escape",
  space: "Space",
  spacebar: "Space",
  " ": "Space",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  arrowup: "ArrowUp",
  up: "ArrowUp",
  arrowdown: "ArrowDown",
  down: "ArrowDown",
  arrowleft: "ArrowLeft",
  left: "ArrowLeft",
  arrowright: "ArrowRight",
  right: "ArrowRight",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  equal: "=",
  minus: "-",
  plus: "+",
  slash: "/",
};

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const plat = nav.userAgentData?.platform ?? nav.platform ?? nav.userAgent ?? "";
  return /mac|iphone|ipad|ipod/i.test(plat);
}

export function resolveShortcuts(
  config?: Partial<Record<MrShortcutAction, string>> | null,
): MrShortcutsConfig {
  const out = {} as MrShortcutsConfig;
  for (const action of MR_SHORTCUT_ACTIONS) {
    const raw = config?.[action];
    out[action] = typeof raw === "string" ? raw.trim() : DEFAULT_MR_SHORTCUTS[action];
  }
  return out;
}

function splitShortcutTokens(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed === "+") return ["+"];

  const parts = trimmed.split("+");
  // Handle trailing "+" as the key itself, e.g. "Mod++" -> ["Mod", "+"]
  if (parts.length >= 2 && parts[parts.length - 1] === "" && parts[parts.length - 2] === "") {
    parts.splice(parts.length - 2, 2, "+");
  }
  return parts.map((p) => p.trim()).filter(Boolean);
}

function canonicalizeKeyToken(token: string): string {
  if (!token) return "";
  const lower = token.toLowerCase();
  if (lower in NAMED_KEY_ALIASES) {
    return NAMED_KEY_ALIASES[lower];
  }
  if (/^f([1-9]|1[0-2])$/i.test(token)) {
    return token.toUpperCase();
  }
  if (token.length === 1 && /^[a-z]$/i.test(token)) {
    return token.toLowerCase();
  }
  return token;
}

function parseShortcut(raw: string): ParsedShortcut | null {
  const tokens = splitShortcutTokens(raw);
  if (tokens.length === 0) return null;

  let mod = false;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let meta = false;
  let key = "";

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const lower = tok.toLowerCase();
    const isLast = i === tokens.length - 1;
    if (!isLast) {
      if (lower === "mod" || lower === "cmd" || lower === "command" || lower === "cmdorctrl") {
        mod = true;
      } else if (lower === "ctrl" || lower === "control") {
        ctrl = true;
      } else if (lower === "alt" || lower === "option" || lower === "opt") {
        alt = true;
      } else if (lower === "shift") {
        shift = true;
      } else if (lower === "meta" || lower === "super" || lower === "win") {
        meta = true;
      } else {
        // Unknown modifier prefix -> invalid
        return null;
      }
    } else {
      key = canonicalizeKeyToken(tok);
    }
  }

  if (!key) return null;

  // Treat Mod++ / Mod+Shift+= equivalently as Mod+=
  if (mod && !ctrl && !alt && !meta && (key === "+" || key === "=") && (shift || key === "+")) {
    shift = false;
    key = "=";
  }

  return { mod, ctrl, alt, shift, meta, key };
}

function formatParsedShortcut(parsed: ParsedShortcut): string {
  const parts: string[] = [];
  if (parsed.mod) parts.push("Mod");
  if (parsed.ctrl) parts.push("Ctrl");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  if (parsed.meta) parts.push("Meta");
  parts.push(parsed.key);
  return parts.join("+");
}

export function normalizeShortcutString(raw: string): string {
  if (!raw || !raw.trim()) return "";
  const parsed = parseShortcut(raw);
  if (!parsed) return raw.trim();
  return formatParsedShortcut(parsed);
}

function resolveKeyFromEvent(e: KeyboardEvent): string | null {
  if (!e.key || BARE_MODIFIER_KEYS.has(e.key)) return null;
  if (e.isComposing || e.key === "Process" || e.key === "Dead" || e.key === "Unidentified") {
    return null;
  }

  // On macOS Option+letter/digit produces non-ASCII glyphs (e.g. Option+J -> ∆).
  // Fall back to physical e.code for ASCII Key/Digit when Alt is held.
  if (e.altKey && e.code && /[^\x20-\x7e]/.test(e.key)) {
    const keyMatch = /^Key([A-Z])$/.exec(e.code);
    if (keyMatch) return keyMatch[1].toLowerCase();
    const digitMatch = /^Digit([0-9])$/.exec(e.code);
    if (digitMatch) return digitMatch[1];
    if (e.code === "Equal") return "=";
    if (e.code === "Minus") return "-";
    if (e.code === "Slash") return "/";
  }

  return canonicalizeKeyToken(e.key);
}

function isLetterOrNamedKey(key: string): boolean {
  if (key.length === 1) {
    return /^[a-z]$/i.test(key);
  }
  return true;
}

export function eventToShortcutString(
  e: KeyboardEvent,
  mac: boolean = isMacPlatform(),
): string | null {
  const key = resolveKeyFromEvent(e);
  if (!key) return null;

  const mod = mac ? e.metaKey : e.ctrlKey;
  const ctrl = mac ? e.ctrlKey : false;
  const meta = mac ? false : e.metaKey;
  const alt = e.altKey;

  // Normalize Cmd+= / Cmd+Shift+= / Cmd++ -> Mod+=
  if (mod && !ctrl && !alt && !meta && (key === "=" || key === "+")) {
    return "Mod+=";
  }

  // For single letters and named keys (Enter, Space, Escape, Arrow*, F1-F12),
  // preserve Shift explicitly. For shifted punctuation (e.g. Shift+/ -> '?'),
  // e.key already encodes the shifted character unless a non-Shift modifier is held.
  const includeShift =
    e.shiftKey && (isLetterOrNamedKey(key) || ((mod || ctrl || alt || meta) && /^[0-9=\-]$/.test(key)));

  return formatParsedShortcut({
    mod,
    ctrl,
    alt,
    shift: includeShift,
    meta,
    key,
  });
}

export function matchesShortcut(
  e: KeyboardEvent,
  binding: string,
  mac: boolean = isMacPlatform(),
): boolean {
  const trimmed = binding.trim();
  if (!trimmed) return false;
  const parsed = parseShortcut(trimmed);
  if (!parsed) return false;
  if (e.isComposing || e.key === "Process") return false;

  const expectMeta = mac ? parsed.mod : parsed.meta;
  const expectCtrl = mac ? parsed.ctrl : parsed.mod;

  if (e.metaKey !== expectMeta || e.ctrlKey !== expectCtrl || e.altKey !== parsed.alt) {
    return false;
  }

  // Special equivalence for Mod+= / Mod++ (supports both '=' and Shift+'=' / '+')
  if (
    parsed.mod &&
    !parsed.ctrl &&
    !parsed.alt &&
    !parsed.meta &&
    (parsed.key === "=" || parsed.key === "+")
  ) {
    return e.key === "=" || e.key === "+";
  }

  const eventKey = resolveKeyFromEvent(e);
  if (!eventKey) return false;

  if (isLetterOrNamedKey(parsed.key)) {
    if (e.shiftKey !== parsed.shift) return false;
    return eventKey.toLowerCase() === parsed.key.toLowerCase();
  }

  if (parsed.shift && !e.shiftKey) return false;
  return eventKey === parsed.key;
}

function formatKeyDisplay(key: string, mac: boolean): string {
  if (key.length === 1 && /^[a-z]$/i.test(key)) {
    return key.toUpperCase();
  }
  switch (key) {
    case "Enter":
      return mac ? "↵" : "Enter";
    case "Space":
      return mac ? "␣" : "Space";
    case "Escape":
      return "Esc";
    case "Backspace":
      return mac ? "⌫" : "Backspace";
    case "Delete":
      return mac ? "⌦" : "Del";
    case "ArrowUp":
      return "↑";
    case "ArrowDown":
      return "↓";
    case "ArrowLeft":
      return "←";
    case "ArrowRight":
      return "→";
    default:
      return key;
  }
}

export function formatShortcutLabel(
  binding: string,
  mac: boolean = isMacPlatform(),
): string {
  const trimmed = binding.trim();
  if (!trimmed) return "";
  const parsed = parseShortcut(trimmed);
  if (!parsed) return trimmed;

  const keyLabel = formatKeyDisplay(parsed.key, mac);

  if (mac) {
    let prefix = "";
    if (parsed.ctrl) prefix += "⌃";
    if (parsed.alt) prefix += "⌥";
    if (parsed.shift) prefix += "⇧";
    if (parsed.mod || parsed.meta) prefix += "⌘";
    return `${prefix}${keyLabel}`;
  }

  const parts: string[] = [];
  if (parsed.mod) parts.push("Ctrl");
  if (parsed.ctrl) parts.push("Ctrl");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  if (parsed.meta) parts.push("Meta");
  parts.push(keyLabel);
  return parts.join("+");
}
