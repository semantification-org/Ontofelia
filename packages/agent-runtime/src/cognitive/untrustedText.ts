/**
 * Neutralisation of untrusted text before it is spliced into the system prompt.
 *
 * Shared by the "while you were away" digest and the recalled block of the
 * prompt assembler: both quote text that came from outside the agent (relayed
 * notifications, earlier user messages) and must stay inert single-line data.
 */

/** Control characters: newlines, tabs, and the C1 range with U+0085 (next line). */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;

/** Every control character and run of whitespace becomes one space. */
function toOneLine(message: string): string {
  return String(message ?? '').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
}

/** Square brackets around a word become round ones: `[Self]` cannot pose as a block heading. */
function dropHeadings(line: string): string {
  return line.replace(/\[\s*([A-Za-z][^\][]{0,80})\]/g, '($1)');
}

function cut(line: string, max: number): string {
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Collapse `message` to one inert line:
 *  - control characters (newlines, tabs) and runs of whitespace become one space,
 *    so nothing can start a new markdown line or heading,
 *  - leading markdown structure characters (`#`, `>`, `-`, `*`, `` ` ``, `|`,
 *    `=`, `~`, `+`) are stripped,
 *  - the result is cut to `max` characters (with an ellipsis).
 */
export function neutraliseLine(message: string, max: number): string {
  return cut(toOneLine(message).replace(/^[#>\-*`|=~+]+\s*/, '').trim(), max);
}

/**
 * {@link neutraliseLine} plus two further rules for text quoted inside a fenced
 * block of the prompt:
 *  - anything that looks like one of our section headers (`[Self]`,
 *    `[Active goal]`, `[Recalled]`, …) loses its square brackets, so quoted
 *    text can never pose as a block of the prompt;
 *  - runs of three or more `<` / `>` are removed, so quoted text can never close
 *    (or open) the fence that delimits it.
 */
export function neutraliseQuoted(message: string, max: number): string {
  // One line first: a line break inside the brackets must not hide a heading.
  let stripped = toOneLine(message);
  // Repeat until stable: removing an inner pair can complete an outer one.
  for (let prev = ''; prev !== stripped; ) {
    prev = stripped;
    stripped = dropHeadings(stripped).replace(/[<>]{3,}/g, ' ');
  }
  return neutraliseLine(stripped, max);
}

/**
 * For text that always follows other text on its line, such as a goal label
 * after `- `: one line without headings, like {@link neutraliseQuoted}, but the
 * meaning is kept. A leading sign stays (`-5 kg`, `> 100 visitors`), because it
 * cannot open a line there. A run of three or more `<` / `>` is shortened to
 * two, so it is not the fence of a quoted block.
 */
export function neutraliseInline(message: string, max: number): string {
  let line = toOneLine(message).replace(/[<>]{3,}/g, (run) => run.slice(0, 2));
  for (let prev = ''; prev !== line; ) {
    prev = line;
    line = dropHeadings(line);
  }
  return cut(line, max);
}
