/**
 * Splits a shell line into its simple commands, without running or expanding anything. Enough to say
 * what a line would do (see permission.ts), not to run it.
 */

export interface ShellCommand {
  /** Without their quotes. An expansion stays as written, `$` or backtick included. */
  words: string[];
  /** Where its output is redirected to. */
  writes: string[];
  /** The files its input is redirected from. */
  reads: string[];
  /** The text of its here-documents and here-strings. */
  input: string[];
  /** The commands before it in its pipeline. */
  piped: ShellCommand[];
}

/** A list is a subshell or a substitution: a `cd` in it does not outlast it. */
export type ShellNode = ShellCommand | ShellNode[];

const UNREADABLE = new Error("unreadable");

/** The line's commands in order, or undefined when a quote, bracket or here-document never closes. */
export function parseShell(source: string): ShellNode[] | undefined {
  let at = 0;

  /** What stands between a `(` and its `)`, or the whole line. */
  function list(nested: boolean): ShellNode[] {
    const nodes: ShellNode[] = [];
    let command: ShellCommand = { words: [], writes: [], reads: [], input: [], piped: [] };
    let word: string | undefined;
    /** What the next word is, when it follows a redirection. */
    let target: "<" | ">" | "<<" | "<<-" | "<<<" | undefined;
    let closed = false;
    const heredocs: { command: ShellCommand; delimiter: string; tabs: boolean }[] = [];

    const endWord = (): void => {
      if (word === undefined) return;
      if (target === undefined) command.words.push(word);
      else if (target === ">") command.writes.push(word);
      else if (target === "<<<") command.input.push(word);
      else if (target === "<") command.reads.push(word);
      else heredocs.push({ command, delimiter: word, tabs: target === "<<-" });
      word = target = undefined;
    };
    const endCommand = (pipe = false): void => {
      endWord();
      const done = command;
      if (done.words.length === 0 && done.writes.length === 0) return;
      nodes.push(done);
      command = { words: [], writes: [], reads: [], input: [], piped: pipe ? [...done.piped, done] : [] };
    };
    const add = (text: string): void => {
      word = (word ?? "") + text;
    };
    const substitution = (opening: number): void => {
      const start = at;
      at += opening;
      nodes.push(list(true));
      add(source.slice(start, at));
    };
    const backticks = (): void => {
      let end = at + 1;
      while (end < source.length && source[end] !== "`") end += source[end] === "\\" ? 2 : 1;
      if (end >= source.length) throw UNREADABLE;
      const inner = parseShell(source.slice(at + 1, end));
      if (!inner) throw UNREADABLE;
      nodes.push(inner);
      add(source.slice(at, end + 1));
      at = end + 1;
    };
    const doubleQuoted = (): void => {
      add("");
      for (at++; source[at] !== '"'; ) {
        const char = source[at];
        if (char === undefined) throw UNREADABLE;
        if (char === "\\" && '"\\$`\n'.includes(source[at + 1] ?? " ")) {
          if (source[at + 1] !== "\n") add(source[at + 1]!);
          at += 2;
        } else if (char === "$" && source[at + 1] === "(") substitution(2);
        else if (char === "`") backticks();
        else {
          add(char);
          at++;
        }
      }
      at++;
    };
    /** The bodies of the here-documents whose line has just ended. */
    const readHeredocs = (): void => {
      for (const { command: owner, delimiter, tabs } of heredocs.splice(0)) {
        const lines: string[] = [];
        for (;;) {
          if (at >= source.length) throw UNREADABLE;
          const newline = source.indexOf("\n", at);
          const end = newline === -1 ? source.length : newline;
          const line = source.slice(at, end);
          at = end + 1;
          if ((tabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
          lines.push(line);
        }
        owner.input.push(lines.join("\n"));
      }
    };

    while (at < source.length) {
      const char = source[at]!;
      const next = source[at + 1];
      if (char === "\\") {
        if (next !== "\n") add(next ?? "");
        at += 2;
      } else if (char === "'" || (char === "$" && next === "'")) {
        const start = at + (char === "$" ? 2 : 1);
        const end = source.indexOf("'", start);
        if (end === -1) throw UNREADABLE;
        add(source.slice(start, end));
        at = end + 1;
      } else if (char === '"') doubleQuoted();
      else if (char === "`") backticks();
      else if (char === "$" && next === "(") substitution(2);
      else if (char === " " || char === "\t") {
        endWord();
        at++;
      } else if (char === "#" && word === undefined) {
        const newline = source.indexOf("\n", at);
        at = newline === -1 ? source.length : newline;
      } else if (char === "\n") {
        endCommand();
        at++;
        readHeredocs();
      } else if (char === "&" && next === ">") {
        endWord();
        target = ">";
        at += source[at + 2] === ">" ? 3 : 2;
      } else if (char === "|" && next !== "|") {
        endCommand(true);
        at += next === "&" ? 2 : 1;
      } else if (char === ";" || char === "&" || char === "|") {
        endCommand();
        at += next === char ? 2 : 1;
      } else if ((char === "<" || char === ">") && next === "(") substitution(2);
      else if (char === "<" || char === ">") {
        // A number right before it is the descriptor, not a word.
        if (word !== undefined && /^\d+$/.test(word)) word = undefined;
        endWord();
        const operator = /^(<<<|<<-|<<|<>|<&|<|>>|>\||>&|>)/.exec(source.slice(at, at + 3))![0];
        at += operator.length;
        target = operator === "<<<" || operator === "<<-" || operator === "<<" ? operator : char === ">" ? ">" : "<";
      } else if (char === "(") {
        endCommand();
        at++;
        nodes.push(list(true));
      } else if (char === ")") {
        at++;
        closed = nested;
        if (closed) break;
        // Outside brackets it ends a pattern of `case`.
        endCommand();
      } else {
        add(char);
        at++;
      }
    }
    if (nested && !closed) throw UNREADABLE;
    endCommand();
    if (heredocs.length > 0) throw UNREADABLE;
    return nodes;
  }

  try {
    return list(false);
  } catch (error) {
    if (error === UNREADABLE) return undefined;
    throw error;
  }
}
