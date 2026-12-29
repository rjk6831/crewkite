import { basename } from 'node:path';

// Which files are plain work and which may steer a check or a tool. No list of settings files is
// ever complete, so this lists the other side: the source, the documents and the styles a reviewer
// reads as such. Any other kind may be a setting, and a landing holds it until the person names
// the kind (`landingNamesKind`).

const words = (text: string) => new Set(text.split(' '));
const SOURCE = words(
  'js mjs cjs jsx ts mts cts tsx mdx vue svelte astro py pyi rb go rs java kt scala swift c h cc cpp cxx hh hpp hxx m mm cs fs vb php dart ex exs erl hrl hs clj cljs cljc elm ml mli jl lua r zig nim sol v sv pl pm cr graphql gql proto css scss sass less styl pcss html htm xhtml hbs handlebars mustache ejs pug jade liquid njk jinja jinja2 j2 twig erb haml slim cshtml razor svg',
);
const DOCUMENTS = words('md markdown rst adoc');
/** Documents by name alone. A license may name its kind, as LICENSE-APACHE-2.0 does. */
const NAMED_DOCUMENTS =
  /(?:^|\/)(?:readme|changelog|changes|history|authors|contributors|todo|(?:licen[cs]e|notice|copying)(?:-(?:mit|apache|bsd|isc|mpl|[al]?gpl|cc|ofl|zlib|boost|unlicense|third-party)[a-z0-9-]*(?:\.\d+)*)?)(?:\.txt)?$|^docs?\/.+\.txt$/i;

/** The start of a path inside the project, or inside one package of it. */
const PACKAGE =
  '^(?:(?:packages|apps|libs|modules|services|crates|plugins|projects)/(?:@[^/]+/)?[^/]+/)?';
/** Folders that hold what a project runs on itself, at its root or at a package's root. */
const PROGRAMS = new RegExp(
  `${PACKAGE}(?:scripts?|tools?|tooling|ci|hack|bin|build|checks?|configs?|conf)/`,
  'i',
);
/** A program at the same place that builds the project or sets it up. */
export const BUILD_PROGRAM = new RegExp(`${PACKAGE}(?:build|setup)\\.[a-z0-9]+$`, 'i');

export const extension = (path: string): string => {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};
export const isDocument = (path: string): boolean =>
  DOCUMENTS.has(extension(path)) || (NAMED_DOCUMENTS.test(path) && !PROGRAMS.test(path));
/** Code in a language a check may run straight from its file. */
export const isSource = (path: string): boolean => SOURCE.has(extension(path));

/** A document, a test's snapshot, or source outside the folders of a project's own programs. */
export const isPlainWork = (path: string): boolean =>
  isDocument(path) || ((isSource(path) || extension(path) === 'snap') && !PROGRAMS.test(path));

/** Whether a pattern names this path's kind, as `data/*.json` and `*.{json,yaml}` do. */
export function namesKind(pattern: string, path: string): boolean {
  const kind = extension(path).replace(/[^a-z0-9]/g, '\\$&');
  const last = pattern.slice(pattern.lastIndexOf('/') + 1);
  return (
    !!kind &&
    new RegExp(`\\.(?:\\{(?:[^{}]*,)?${kind}(?:,[^{}]*)?\\}|${kind}(?![a-z0-9]))`, 'i').test(last)
  );
}
