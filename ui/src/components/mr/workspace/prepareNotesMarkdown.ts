import MarkdownIt from "markdown-it";
import type { MrSnapshot } from "../../../types";

export function splitPrepareNote(note: string): { filename: string; markdown: string } | null {
  const match = /^(readme(?:\.(?:md|rst|txt))?)\r?\n([\s\S]+)$/i.exec(note);
  return match ? { filename: match[1], markdown: match[2] } : null;
}

function resolveLink(href: string, snapshot: MrSnapshot, filename: string): string | null {
  if (/^(?:https?:\/\/|mailto:)/i.test(href)) return href;
  if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith("//") || href.includes("\\")) return null;
  const origin = new URL(snapshot.canonicalUrl).origin;
  if (!/^https?:\/\//.test(origin) || new URL(origin).host !== snapshot.host) return null;
  const path = new URL(href, `https://repository.invalid/${encodeURIComponent(filename)}`);
  if (path.origin !== "https://repository.invalid") return null;
  const project = snapshot.projectPath.split("/").map(encodeURIComponent).join("/");
  const blob = snapshot.platform === "gitlab" ? "-/blob" : "blob";
  return `${origin}/${project}/${blob}/${encodeURIComponent(snapshot.head.sha)}${path.pathname}${path.search}${path.hash}`;
}

const markdown = new MarkdownIt({ html: false });
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);
markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const href = env ? resolveLink(String(token.attrGet("href") ?? ""), env.snapshot as MrSnapshot, String(env.filename)) : null;
  if (href) token.attrSet("href", href);
  else token.attrs = (token.attrs ?? []).filter(([name]) => name !== "href");
  token.attrSet("target", "_blank");
  token.attrSet("rel", "noopener noreferrer");
  return renderer.renderToken(tokens, index, options);
};

export function renderPrepareMarkdown(source: string, snapshot: MrSnapshot, filename: string): string {
  return markdown.render(source, { snapshot, filename });
}

export function isPrepareSetupHeading(text: string): boolean {
  return /(?:\b(?:init(?:ialization)?|setup|set up|getting started|quick start|install(?:ation)?|bootstrap)\b|初始化|快速开始|环境搭建|环境配置|安装)/i.test(text);
}

export function isPrepareMarkdownFilename(filename: string): boolean {
  return /^readme(?:\.md)?$/i.test(filename);
}
