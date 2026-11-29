// Build-time access to the knowledge graph for the site.
// Uses the same loader and schema as `npm run validate`.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { imageSize } from "image-size";
import { Marked, type Tokens } from "marked";
import { createMermaidRenderer } from "mermaid-isomorphic";
import { createHighlighter } from "shiki";
import { IMAGES_DIR, loadNodes, loadPaths, type Issue, type LoadedNode } from "../../scripts/lib/content.ts";
import { sectionTopics, type NodeFrontmatter, type PathFile, type PathSection } from "../../schema/node.ts";

export { sectionTopics };

// Drafts are visible in `astro dev` and in preview builds (SHOW_DRAFTS=true).
// Production only shows published nodes.
export const SHOW_DRAFTS = import.meta.env.DEV || process.env.SHOW_DRAFTS === "true";

const issues: Issue[] = [];
const loaded = loadNodes(issues);
const paths = loadPaths(issues);

if (issues.some((i) => i.level === "error")) {
  throw new Error('Content has errors. Run "npm run validate" for details.');
}

export type Node = NodeFrontmatter & { body: string };

export const nodes: Node[] = loaded.map((n: LoadedNode) => ({ ...n.data, body: n.body }));
export const nodeById = new Map(nodes.map((n) => [n.id, n]));
export const allPaths: PathFile[] = paths.map((p) => p.data);

/** A node's page shows its content only when it is published, or drafts are shown. */
export function isReadable(node: Node): boolean {
  if (node.status === "planned") return false;
  return node.status === "published" || SHOW_DRAFTS;
}

export function leadsTo(id: string): Node[] {
  return nodes.filter((n) => n.requires.includes(id));
}

export function byIds(ids: string[]): Node[] {
  return ids.map((id) => nodeById.get(id)).filter((n): n is Node => !!n);
}

/** A link at the bottom of a topic: the topic, and the choice it starts or ends ("Python"), if any. */
export type PathLink = { node: Node; choice?: string };

/** Where a topic sits in one learning path, and the links to the topics before and after it. */
export type PathPlace = {
  path: PathFile;
  /** "First Chapter: From Zero to Your Own Website" is shown as "First Chapter". */
  name: string;
  section: PathSection;
  /** The choice of a "choose one" part this topic is in ("Python"), if any. */
  choice?: string;
  /** "3" of "3 of 60", for a topic of an in-order part. */
  number?: number;
  total: number;
  prev: PathLink[];
  next: PathLink[];
};

/** The numbers of a path's in-order topics (1, 2, 3 …). Topics of "any order" and "choose one" parts have none. */
export function pathNumbers(path: PathFile): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const section of path.sections) {
    if ("nodes" in section && !section.any_order) for (const id of section.nodes) numbers.set(id, numbers.size + 1);
  }
  return numbers;
}

/**
 * "Before this path": topics that the path's pages require but the path does not include.
 * Only direct requirements: each of those pages lists its own "Learn first".
 * In reading order: as they come in the First Chapter, then the other paths, then by title.
 */
export function beforePath(path: PathFile): Node[] {
  const on = new Set(path.sections.flatMap(sectionTopics));
  const outside = new Set([...on].flatMap((id) => nodeById.get(id)!.requires).filter((id) => !on.has(id)));
  const order = new Map<string, number>();
  const firstChapterFirst = [...allPaths].sort((a, b) => Number(b.id === "first-chapter") - Number(a.id === "first-chapter"));
  for (const p of firstChapterFirst) for (const id of p.sections.flatMap(sectionTopics)) if (!order.has(id)) order.set(id, order.size);
  const rank = (n: Node) => order.get(n.id) ?? Infinity;
  return byIds([...outside]).sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title));
}

// The topics a part starts and ends with: one, or one per choice of a "choose one" part.
function ends(section: PathSection, end: "first" | "last"): PathLink[] {
  const pick = (ids: string[]) => nodeById.get(end === "first" ? ids[0]! : ids[ids.length - 1]!)!;
  return "choose_one" in section
    ? section.choose_one.map((c) => ({ node: pick(c.nodes), choice: c.title }))
    : [{ node: pick(section.nodes) }];
}

/** Every learning path a topic is in, with its neighbours in each. Most topics are in one. */
export function pathPlaces(id: string): PathPlace[] {
  const places: PathPlace[] = [];
  for (const path of allPaths) {
    const numbers = pathNumbers(path);
    path.sections.forEach((section, k) => {
      const runs = "choose_one" in section ? section.choose_one.map((c) => ({ ids: c.nodes, choice: c.title })) : [{ ids: section.nodes, choice: undefined }];
      for (const { ids, choice } of runs) {
        const i = ids.indexOf(id);
        if (i === -1) continue;
        const before = path.sections[k - 1];
        const after = path.sections[k + 1];
        places.push({
          path,
          name: path.title.split(":")[0]!,
          section,
          choice,
          number: numbers.get(id),
          total: numbers.size,
          prev: i > 0 ? [{ node: nodeById.get(ids[i - 1]!)! }] : before ? ends(before, "last") : [],
          next: i < ids.length - 1 ? [{ node: nodeById.get(ids[i + 1]!)! }] : after ? ends(after, "first") : [],
        });
      }
    });
  }
  return places;
}

/** A topic's address when read as part of a learning path: the path's links keep the reader on it. */
export const pathUrl = (id: string, pathId: string) => `/node/${id}?path=${pathId}`;

export const nodeUrl = (id: string) => `/node/${id}`;

// Mermaid diagrams are drawn into SVG at build time, so readers download no diagram code.
// Each diagram is drawn twice, for light and dark mode; CSS shows the one that matches.
const renderMermaid = createMermaidRenderer();
const DIAGRAM_THEMES = { light: "neutral", dark: "dark" } as const;
// Mermaid's default sequence diagrams are wide (150 px boxes, 50 px gaps, boxes repeated at the
// bottom). Tighter spacing lets a small diagram fit a phone without scrolling.
const SEQUENCE_LAYOUT = { width: 110, actorMargin: 24, boxMargin: 6, noteMargin: 6, messageMargin: 30, mirrorActors: false, wrap: true };
// Space for a diagram on a small phone (390 px screen minus the page's side padding).
const PHONE_WIDTH = 350;
// The dark theme's notes are grey on grey and its arrow labels sit on grey patches; fix both.
const DIAGRAM_COLORS = {
  // Arrow labels sit on the page's own color (--bg) instead of a white or grey patch.
  light: { edgeLabelBackground: "#fdfcf9" },
  dark: { noteBkgColor: "#2b3242", noteTextColor: "#e9e9ec", noteBorderColor: "#8fb0ff", edgeLabelBackground: "#15161a" },
} as const;

// [[node-id]] or [[node-id|label]] → link to the node, labelled with its title by default.
// Code blocks and inline code are left alone: Mermaid uses [[...]] for a box shape.
function resolveWikiLinks(markdown: string): string {
  return markdown
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) => (i % 2 ? part : linkWikiNames(part)))
    .join("");
}

function linkWikiNames(markdown: string): string {
  return markdown.replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_, rawId: string, label?: string) => {
    const id = rawId.trim();
    const text = label?.trim() || nodeById.get(id)?.title || id;
    return `[${text}](${nodeUrl(id)})`;
  });
}

// Smallest width of the margin on each side of a labelled picture, in % of the callout box.
const CALLOUT_MARGIN = 14;
// The gap between an arrow's tip and the part it points at, in pixels at a typical figure width.
const CALLOUT_GAP = 8;
const CALLOUT_REF_WIDTH = 650;

type Label = NodeFrontmatter["images"][number]["labels"][number];
type Credit = NodeFrontmatter["images"][number];

// Creative Commons licenses ask for the author, the source, a link to the license, and a note
// when the picture was changed. Every picture here is resized; a close-up also crops it.
function creditLine(image: Credit): string {
  const cc = image.license.match(/^CC (BY(?:-SA)?) (\d\.\d)$/);
  const deed = cc
    ? `https://creativecommons.org/licenses/${cc[1]!.toLowerCase()}/${cc[2]}/`
    : image.license === "CC0 1.0"
      ? "https://creativecommons.org/publicdomain/zero/1.0/"
      : undefined;
  const license = deed ? `<a href="${deed}">${escapeHtml(image.license)}</a>` : escapeHtml(image.license);
  const changes = cc ? `; resized${image.zoom ? ", with a cropped close-up" : ""}` : "";
  return `Image: <a href="${escapeHtml(image.source)}">${escapeHtml(image.author)}</a>, ${license}${changes}`;
}

// Callouts: labels sit in a margin beside the picture, with an arrow to the part,
// so nothing covers the photo. Positions are in % of the whole callout box.
// `aspect` is the picture's width divided by its height, used to aim the arrowheads.
function withCallouts(inner: string, labels: Label[], aspect: number): string {
  if (!labels.length) return inner;
  // The margin grows with the longest label, so names like "Germanium" fit on a phone too.
  const longest = Math.max(...labels.map((l) => l.text.length));
  const M = Math.min(28, Math.max(CALLOUT_MARGIN, Math.round(longest * 2.1)));
  const boxAspect = aspect / (1 - (2 * M) / 100); // the box is wider than the picture by the margins
  const toBox = (x: number) => M + (x * (100 - 2 * M)) / 100;
  const parts = labels.map((l) => {
    const side = l.side ?? (l.x < 50 ? "left" : "right");
    const lx = side === "left" ? M - 1 : 100 - M + 1;
    const labelY = l.ly ?? l.y;
    const px = toBox(l.x);
    // Stop the arrow a few pixels before the part, so the arrowhead does not hide it.
    // Lengths are estimated at a typical figure width; the gap scales with the screen.
    const width = CALLOUT_REF_WIDTH;
    const length = Math.hypot(((px - lx) * width) / 100, ((l.y - labelY) * width) / boxAspect / 100);
    const t = length > 0 ? Math.max(0, 1 - CALLOUT_GAP / length) : 1;
    return { ...l, side, lx, labelY, px, ex: lx + (px - lx) * t, ey: labelY + (l.y - labelY) * t };
  });
  const lines = parts
    // A white halo under a dark line keeps it visible on light and dark photos.
    .map((p) => ["halo", "ink"].map((c) => `<line class="${c}" x1="${p.lx}" y1="${p.labelY}" x2="${p.ex}" y2="${p.ey}" />`).join(""))
    .join("");
  // An arrowhead at the part, turned to follow its line (angles measured in real proportions).
  const arrows = parts
    .map((p) => {
      const angle = (Math.atan2(p.y - p.labelY, (p.px - p.lx) * boxAspect) * 180) / Math.PI;
      return `<span class="arrow" style="left:${p.ex}%;top:${p.ey}%;transform:rotate(${angle.toFixed(1)}deg)"><svg viewBox="0 0 14 12"><path d="M0 0 L14 6 L0 12 Z" /></svg></span>`;
    })
    .join("");
  const names = parts
    .map((p) => `<span class="callout ${p.side}" style="${p.side === "left" ? `right:${100 - p.lx}%` : `left:${p.lx}%`};top:${p.labelY}%">${escapeHtml(p.text)}</span>`)
    .join("");
  return `<span class="callouts" style="--m:${M}%">${inner}<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${lines}</svg>${arrows}${names}</span>`;
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

// Languages with colored code, and the name shown above their blocks. Colors are worked out here at
// build time, so reading needs no script. These themes keep comments readable on the site's backgrounds.
const CODE_LANGUAGES: Record<string, string> = { js: "JavaScript", python: "Python", go: "Go", html: "HTML" };
const highlighter = createHighlighter({
  themes: ["github-light-default", "github-dark-default"],
  langs: Object.keys(CODE_LANGUAGES),
});

export async function renderBody(node: Node): Promise<string> {
  const diagrams: string[] = [];
  const shiki = await highlighter;
  const credits = new Map(node.images.map((image) => [image.file, image]));

  const marked = new Marked({
    gfm: true,
    renderer: {
      // Sections get an id, so "On this page" can link to them.
      heading({ tokens, depth, text }) {
        if (depth !== 2) return false;
        return `<h2 id="${sectionId(text)}">${this.parser.parseInline(tokens)}</h2>\n`;
      },
      code({ text, lang }) {
        if (lang && CODE_LANGUAGES[lang]) {
          const code = shiki.codeToHtml(text, {
            lang,
            themes: { light: "github-light-default", dark: "github-dark-default" },
            defaultColor: false,
            transformers: [{ pre: (pre) => void delete pre.properties.style }],
          });
          return `<figure class="code-block"><figcaption data-pagefind-ignore>${CODE_LANGUAGES[lang]}</figcaption>${code}</figure>
`;
        }
        if (lang !== "mermaid") return false;
        diagrams.push(text);
        return `<!--diagram-${diagrams.length - 1}-->`;
      },
      // ![alt](images/<file>) → the node's own picture, with its credit (CC BY needs one).
      image({ href, text }) {
        if (!href.startsWith("images/")) return false;
        const file = href.slice("images/".length);
        const credit = credits.get(file);
        const caption = credit
          ? `<figcaption>${credit.caption ? `<span class="picture-caption">${escapeHtml(credit.caption)}</span>` : ""}${creditLine(credit)}</figcaption>`
          : "";
        const src = `/images/${node.id}/${file}`;
        const img = `<img src="${src}" alt="${escapeHtml(text)}" loading="lazy" />`;
        const zoom = credit?.zoom;
        const box = zoom
          ? `<span class="zoom-box" style="left:${zoom.x}%;top:${zoom.y}%;width:${zoom.w}%;height:${zoom.h}%" aria-hidden="true"></span>`
          : "";
        const { width = 1, height = 1 } = imageSize(readFileSync(join(IMAGES_DIR, node.id, file)));
        const main = withCallouts(`<span class="photo">${img}${box}</span>`, credit?.labels ?? [], width / height);
        if (!zoom) return `<figure class="picture">${main}${caption}</figure>`;

        // The close-up is the same file, enlarged and shifted inside a window with the
        // rectangle's shape, so it needs no extra image and stays in the same style.
        const scale = 100 / zoom.w;
        const closeImg = `<img src="${src}" alt="" loading="lazy" style="width:${scale * 100}%;left:${-zoom.x * scale}%;top:${(-zoom.y * 100) / zoom.h}%" />`;
        const close = withCallouts(
          `<span class="photo closeup" style="aspect-ratio:${width * zoom.w}/${height * zoom.h}">${closeImg}</span>`,
          zoom.labels,
          (width * zoom.w) / (height * zoom.h),
        );
        return `<figure class="picture zoomed"><span class="picture-row"><span class="picture-main">${main}</span><span class="picture-zoom">${close}<span class="zoom-caption">${escapeHtml(zoom.text)}</span></span></span>${caption}</figure>`;
      },
    },
  });

  // A code block can scroll sideways; tabindex lets keyboard users reach it and scroll it too.
  let html = marked.parse(resolveWikiLinks(node.body), { async: false }).replaceAll("<pre>", '<pre tabindex="0">');
  html = html.replace(/<!-- tabs -->([\s\S]*?)<!-- \/tabs -->/g, (_, inner: string) => {
    const panels = inner.split(/(?=<h3>)/).filter((p) => p.trim());
    return `<div class="code-tabs">${panels.map((p) => `<div class="tab-panel">${p}</div>`).join("")}</div>\n`;
  });
  if (!diagrams.length) return html;

  const [light, dark] = await Promise.all(
    (["light", "dark"] as const).map((mode) =>
      renderMermaid(diagrams, {
        prefix: `${node.id}-${mode}`,
        mermaidConfig: { theme: DIAGRAM_THEMES[mode], themeVariables: DIAGRAM_COLORS[mode], sequence: SEQUENCE_LAYOUT },
      }),
    ),
  );
  html = html.replace(/<!--diagram-(\d+)-->/g, (_, i: string) => {
    const [l, d] = [light![Number(i)]!, dark![Number(i)]!];
    if (l.status === "rejected") throw new Error(`${node.id}: mermaid diagram ${i} failed: ${l.reason}`);
    if (d.status === "rejected") throw new Error(`${node.id}: mermaid diagram ${i} failed: ${d.reason}`);
    // The natural width lets small screens shrink a diagram only so far, then scroll instead.
    // A diagram too wide for a phone gets a note to scroll sideways. One that is only slightly too
    // wide (up to 10% more) shrinks a little past 80% instead, so its text stays readable.
    const wide = l.value.width * 0.8 > PHONE_WIDTH * 1.1;
    const hint = wide ? `<p class="scroll-hint">Scroll sideways to see the whole diagram →</p>` : "";
    return `<figure class="diagram${wide ? " wide" : ""}" style="--w:${Math.round(l.value.width)}">${hint}<div class="diagram-light"${wide ? ' tabindex="0"' : ""}>${l.value.svg}</div><div class="diagram-dark" aria-hidden="true">${d.value.svg}</div></figure>`;
  });
  return html;
}

/** "🧪 Try it in your browser" → "try-it-in-your-browser". */
function sectionId(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-|-$/g, "");
}

/** The node's sections (its ## headings), for "On this page". */
export function sectionsOf(node: Node): { id: string; title: string }[] {
  return new Marked()
    .lexer(node.body)
    .filter((t): t is Tokens.Heading => t.type === "heading" && t.depth === 2)
    .map((t) => ({ id: sectionId(t.text), title: t.text }));
}

/** Small search index embedded in the page: titles, aliases and questions. */
export function searchIndex() {
  return nodes.map((n) => ({
    id: n.id,
    title: n.title,
    summary: isReadable(n) ? (n.summary ?? "") : "",
    part: n.part,
    readable: isReadable(n),
    terms: [n.title, ...n.aliases, ...n.questions].join(" ").toLowerCase(),
  }));
}
