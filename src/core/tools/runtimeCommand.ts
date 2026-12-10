import parse from 'shell-quote/parse';
import sh from 'mvdan-sh';

export interface RuntimeCommandArguments {
  program: string;
  args: string[];
}

/** A single argv operation, executed without a shell or further expansion. */
export function parseRuntimeCommand(command: string): RuntimeCommandArguments {
  if (typeof command !== 'string' || command.length === 0 || command.length > 65_536
    || /[\0\r\n]/.test(command)) throw new Error('A runtime command requires one bounded command line');
  const { syntax } = sh;
  const tree = syntax.NewParser(syntax.KeepComments(true)).Parse(command, 'runtime-command');
  const statement = tree.Stmts[0];
  if (tree.Stmts.length !== 1 || !statement || statement.Negated || statement.Background || statement.Coprocess
    || statement.Redirs.length || statement.Comments.length || tree.Last.length
    || syntax.NodeType(statement.Cmd) !== 'CallExpr') throw new Error('A runtime command requires one plain argv operation');
  const call = statement.Cmd as sh.CallExpr;
  if (call.Assigns.length || !call.Args.length) throw new Error('Assignments are unavailable in an argv command');
  for (const word of call.Args) if (word) syntax.SplitBraces(word);
  const allowedNodes = new Set(['File', 'Stmt', 'CallExpr', 'Word', 'Lit', 'SglQuoted', 'DblQuoted']);
  syntax.Walk(tree, node => {
    if (!node) return false;
    const type = syntax.NodeType(node);
    if (!allowedNodes.has(type) || ((type === 'SglQuoted' || type === 'DblQuoted') && (node as sh.SglQuoted).Dollar)) {
      throw new Error('Shell expansions are unavailable in an argv command');
    }
    return true;
  });
  const tokens = parse(command, () => { throw new Error('Environment expansion is unavailable in an argv command'); });
  if (!tokens.length || tokens.some(token => typeof token !== 'string' || token.includes('\0'))) {
    throw new Error('Shell operators, comments and expansions are unavailable in an argv command');
  }
  const [program, ...args] = tokens as string[];
  if (!program) throw new Error('A runtime command requires a program');
  return { program, args };
}
