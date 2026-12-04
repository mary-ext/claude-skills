type Token = { type: 'word' | 'op'; value: string; fd?: string; body?: string };
type Heredoc = { token: Token; stripTabs: boolean };
type Breach = { kind: 'read' | 'write' | 'edit' | 'pipe'; name: string } | { kind: 'chain'; op: string };
type SimpleCommand = {
	name: string;
	args: string[];
	redirs: { op: string; fd?: string; target: string; body?: string }[];
	// The operator before the command, `|` for a pipe stage.
	after?: string;
};

// A leading `# etiquette: <reason>` line opts the whole command out.
const BYPASS = /^\s*#\s*etiquette:[ \t]*\S/;

// Filters that hide output Claude has not seen yet.
const PIPE_FILTERS = new Set(['head', 'tail', 'cut', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'jq']);

// Transparent command wrappers.
const WRAPPERS = new Set(['sudo', 'command', 'env', 'nice', 'time', 'stdbuf', 'nohup', 'builtin', 'exec']);

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);

// Operators that start a simple command. Redirections are excluded.
const CMD_START_OPS = new Set(['|', '||', '|&', '&', '&&', ';', ';;', ';&', ';;&', '(', '\n']);

// Reserved words that expect a command next.
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '{', '!']);

// Compound commands count as one command when looking for chains.
const COMPOUND_OPEN = new Set(['if', 'for', 'while', 'until', 'case', 'select']);
const COMPOUND_CLOSE = new Set(['fi', 'done', 'esac']);

// `||` is allowed: `cmd || fallback` is one operation.
const CHAIN_OPS = new Set(['&&', ';', '\n']);

const PIPE_OPS = new Set(['|', '|&']);

// The word after a redirection is a target, not a command.
const REDIR_OPS = new Set(['<', '<&', '<<', '<<-', '<<<', '>', '>&', '>>', '>|', '&>', '&>>']);

// Redirections that send stdout to a file.
const STDOUT_OPS = new Set(['>', '>>', '>|', '&>', '&>>']);

// `<<<` is a here-string, not a heredoc.
const HEREDOC_OPS = new Set(['<<', '<<-']);

// Other backslashes inside double quotes remain literal.
const DQUOTE_ESCAPES = new Set(['"', '\\', '$', '`']);

const PYTHON_WRITE = /(?<!std(?:out|err))\.write\(|\.write_text\(|\.write_bytes\(/;

// A newline after these continues the command instead of ending it.
const CONTINUING_OPS = new Set(['|', '|&', '||', '&&']);

const basename = (w: string) => (w.includes('/') ? w.slice(w.lastIndexOf('/') + 1) : w);
const isAssignment = (w: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);

// Match the longest operator at `cmd[i]`.
function matchOp(cmd: string, i: number): { value: string; len: number } | null {
	const c = cmd[i];
	const c2 = cmd[i + 1];
	const c3 = cmd[i + 2];
	switch (c) {
		case '|':
			if (c2 === '&') return { value: '|&', len: 2 };
			if (c2 === '|') return { value: '||', len: 2 };
			return { value: '|', len: 1 };
		case '&':
			if (c2 === '>' && c3 === '>') return { value: '&>>', len: 3 };
			if (c2 === '>') return { value: '&>', len: 2 };
			if (c2 === '&') return { value: '&&', len: 2 };
			return { value: '&', len: 1 };
		case ';':
			if (c2 === ';' && c3 === '&') return { value: ';;&', len: 3 };
			if (c2 === ';') return { value: ';;', len: 2 };
			if (c2 === '&') return { value: ';&', len: 2 };
			return { value: ';', len: 1 };
		case '>':
			if (c2 === '&') return { value: '>&', len: 2 };
			if (c2 === '>') return { value: '>>', len: 2 };
			if (c2 === '|') return { value: '>|', len: 2 };
			return { value: '>', len: 1 };
		case '<':
			if (c2 === '&') return { value: '<&', len: 2 };
			if (c2 === '<' && c3 === '<') return { value: '<<<', len: 3 };
			if (c2 === '<' && c3 === '-') return { value: '<<-', len: 3 };
			if (c2 === '<') return { value: '<<', len: 2 };
			return { value: '<', len: 1 };
		case '(':
		case ')':
			return { value: c, len: 1 };
		default:
			return null;
	}
}

// Read pending heredoc bodies after a newline onto their delimiter tokens.
function readHeredocBodies(cmd: string, i: number, heredocs: Heredoc[]): number {
	for (const { token, stripTabs } of heredocs) {
		const lines: string[] = [];
		while (i < cmd.length) {
			let eol = cmd.indexOf('\n', i);
			if (eol === -1) eol = cmd.length;
			const line = cmd.slice(i, eol);
			i = Math.min(eol + 1, cmd.length);
			if ((stripTabs ? line.replace(/^\t+/, '') : line) === token.value) break;
			lines.push(line);
		}
		token.body = lines.join('\n');
	}
	return i;
}

// Tokenize shell words and operators. Unquoted newlines become `\n` operators.
function tokenize(cmd: string): Token[] {
	const tokens: Token[] = [];
	let word = '';
	// Preserve empty quoted words.
	let hasWord = false;
	let heredocs: Heredoc[] = [];
	let heredocOp: string | null = null;
	const pushWord = () => {
		if (hasWord) {
			const token: Token = { type: 'word', value: word };
			if (heredocOp) {
				heredocs.push({ token, stripTabs: heredocOp === '<<-' });
				heredocOp = null;
			}
			tokens.push(token);
			word = '';
			hasWord = false;
		}
	};

	let i = 0;
	const n = cmd.length;
	while (i < n) {
		const c = cmd[i];
		if (c === "'") {
			hasWord = true;
			i++;
			while (i < n && cmd[i] !== "'") {
				word += cmd[i];
				i++;
			}
			i++;
			continue;
		}
		if (c === '"') {
			hasWord = true;
			i++;
			while (i < n && cmd[i] !== '"') {
				if (cmd[i] === '\\' && i + 1 < n) {
					const next = cmd[i + 1]!;
					if (next === '\n') {
						i += 2;
					} else if (DQUOTE_ESCAPES.has(next)) {
						word += next;
						i += 2;
					} else {
						word += cmd[i];
						i++;
					}
				} else {
					word += cmd[i];
					i++;
				}
			}
			i++;
			continue;
		}
		if (c === '\\') {
			if (i + 1 < n) {
				if (cmd[i + 1] === '\n') {
					i += 2;
				} else {
					word += cmd[i + 1];
					hasWord = true;
					i += 2;
				}
			} else {
				i++;
			}
			continue;
		}
		if (c === '#' && !hasWord) {
			while (i < n && cmd[i] !== '\n') i++;
			continue;
		}
		if (c === '\n') {
			pushWord();
			const last = tokens.at(-1);
			if (!(last?.type === 'op' && CONTINUING_OPS.has(last.value))) tokens.push({ type: 'op', value: '\n' });
			i++;
			if (heredocs.length) {
				i = readHeredocBodies(cmd, i, heredocs);
				heredocs = [];
			}
			continue;
		}
		if (c === ' ' || c === '\t' || c === '\r') {
			pushWord();
			i++;
			continue;
		}
		const op = matchOp(cmd, i);
		if (op) {
			const token: Token = { type: 'op', value: op.value };
			// `2>` names a file descriptor, not an argument.
			if (hasWord && /^\d+$/.test(word) && (c === '<' || c === '>')) {
				token.fd = word;
				word = '';
				hasWord = false;
			}
			pushWord();
			tokens.push(token);
			if (HEREDOC_OPS.has(op.value)) heredocOp = op.value;
			i += op.len;
			continue;
		}
		word += c;
		hasWord = true;
		i++;
	}
	pushWord();
	if (heredocs.length) readHeredocBodies(cmd, n, heredocs);
	return tokens;
}

// Yield each simple command's starting token.
function* commandStarts(tokens: Token[]): Generator<number> {
	let atStart = true;
	for (let i = 0; i < tokens.length; i++) {
		const tk = tokens[i]!;
		if (tk.type === 'op') {
			atStart = CMD_START_OPS.has(tk.value);
			continue;
		}
		if (atStart && KEYWORDS.has(tk.value)) continue;
		if (atStart) yield i;
		atStart = false;
	}
}

// Resolve a simple command past assignments and wrappers, with its arguments and redirections.
function simpleCommand(tokens: Token[], start: number): SimpleCommand | null {
	let inWrapper = false;
	let j = start;
	let name: string | null = null;
	for (; j < tokens.length; j++) {
		const tk = tokens[j]!;
		if (tk.type === 'op') {
			if (tk.value === '(') continue;
			return null;
		}
		if (isAssignment(tk.value)) continue;
		const base = basename(tk.value);
		if (WRAPPERS.has(base)) {
			inWrapper = true;
			continue;
		}
		if (inWrapper && tk.value.startsWith('-')) continue;
		name = base;
		break;
	}
	if (name === null) return null;

	let before = start - 1;
	while (before >= 0 && tokens[before]!.value === '(') before--;
	const prev = tokens[before];
	const cmd: SimpleCommand = {
		name,
		args: [],
		redirs: [],
		after: prev?.type === 'op' ? prev.value : undefined,
	};
	for (j++; j < tokens.length; j++) {
		const tk = tokens[j]!;
		if (tk.type === 'op') {
			if (!REDIR_OPS.has(tk.value)) break;
			const target = tokens[j + 1];
			if (target?.type !== 'word') break;
			cmd.redirs.push({
				op: tk.value,
				fd: tk.fd,
				target: target.value,
				body: target.body,
			});
			j++;
			continue;
		}
		cmd.args.push(tk.value);
	}
	return cmd;
}

const writesStdoutToFile = (cmd: SimpleCommand) =>
	cmd.redirs.some(
		(r) => STDOUT_OPS.has(r.op) && (r.fd === undefined || r.fd === '1') && !r.target.startsWith('/dev/'),
	);

const hasHeredoc = (cmd: SimpleCommand) => cmd.redirs.some((r) => HEREDOC_OPS.has(r.op) || r.op === '<<<');

// File operands; `-` is stdin.
const operands = (args: string[]) => args.filter((a) => !a.startsWith('-'));

// Split sed's arguments into flags and file operands.
function sedFiles(args: string[]): { inPlace: boolean; files: string[] } {
	let inPlace = false;
	let hasScript = false;
	const rest: string[] = [];
	for (let k = 0; k < args.length; k++) {
		const a = args[k]!;
		if (a === '--') {
			rest.push(...args.slice(k + 1));
			break;
		}
		if (a === '-e' || a === '-f' || a === '--expression' || a === '--file') {
			hasScript = true;
			k++;
			continue;
		}
		if (a.startsWith('--expression=') || a.startsWith('--file=')) {
			hasScript = true;
			continue;
		}
		if (a === '--in-place' || a.startsWith('--in-place=')) {
			inPlace = true;
			continue;
		}
		if (a.startsWith('--')) continue;
		if (a.startsWith('-') && a !== '-') {
			// Short flags may cluster, e.g. `-ni`, `-i.bak`, `-Ee`.
			const flags = /^-([A-Za-z]*)/.exec(a)![1]!;
			if (flags.includes('i')) inPlace = true;
			if (/[ef]$/.test(flags) && a === `-${flags}`) {
				hasScript = true;
				k++;
			} else if (/[ef]/.test(flags)) {
				hasScript = true;
			}
			continue;
		}
		rest.push(a);
	}
	return {
		inPlace,
		files: (hasScript ? rest : rest.slice(1)).filter((f) => f !== '-'),
	};
}

// Split perl's arguments into flags and file operands.
function perlFiles(args: string[]): { inPlace: boolean; files: string[] } {
	let inPlace = false;
	let hasScript = false;
	const rest: string[] = [];
	for (let k = 0; k < args.length; k++) {
		const a = args[k]!;
		if (a.startsWith('-') && a !== '-') {
			// Walk the cluster until a switch that takes the rest as its value.
			for (let p = 1; p < a.length; p++) {
				const f = a[p]!;
				if (f === 'i') {
					inPlace = true;
					break;
				}
				if (f === 'e' || f === 'E') {
					hasScript = true;
					if (p === a.length - 1) k++;
					break;
				}
				if ('IMmdDxlC0'.includes(f)) break;
			}
			continue;
		}
		rest.push(a);
	}
	return {
		inPlace,
		files: (hasScript ? rest : rest.slice(1)).filter((f) => f !== '-'),
	};
}

// Inline Python code, from `-c` or a heredoc.
function pythonCode(cmd: SimpleCommand): string | null {
	const c = cmd.args.indexOf('-c');
	if (c !== -1) return cmd.args[c + 1] ?? null;
	return cmd.redirs.find((r) => HEREDOC_OPS.has(r.op))?.body ?? null;
}

function checkCommand(cmd: SimpleCommand): Breach | null {
	const { name, args } = cmd;

	if (cmd.after && PIPE_OPS.has(cmd.after) && PIPE_FILTERS.has(name)) return { kind: 'pipe', name };

	if (name === 'cat') {
		const files = operands(args);
		if (writesStdoutToFile(cmd)) {
			// `cat a b > c` concatenates; only a stdin-fed `cat > file` writes a file.
			if (files.length === 0) return { kind: 'write', name };
			return null;
		}
		if (files.length > 0) return { kind: 'read', name };
		return null;
	}

	if (name === 'tee' && hasHeredoc(cmd) && operands(args).length === 1) return { kind: 'write', name };

	if (name === 'sed') {
		const { inPlace, files } = sedFiles(args);
		if (inPlace) return files.length === 1 ? { kind: 'edit', name } : null;
		if (files.length > 0 && !writesStdoutToFile(cmd)) return { kind: 'read', name };
		return null;
	}

	if (name === 'perl') {
		const { inPlace, files } = perlFiles(args);
		if (inPlace && files.length === 1) return { kind: 'edit', name };
		return null;
	}

	if (/^python[0-9.]*$/.test(name)) {
		const code = pythonCode(cmd);
		if (code && PYTHON_WRITE.test(code)) return { kind: 'edit', name };
		return null;
	}

	return null;
}

// Find more than one top-level command joined by `&&`, `;` or a newline.
function firstChain(tokens: Token[]): Breach | null {
	let depth = 0;
	let atStart = true;
	let inCommand = false;
	let expectTarget = false;
	let seen = 0;
	let joiner: string | null = null;
	for (const tk of tokens) {
		if (tk.type === 'op') {
			if (REDIR_OPS.has(tk.value)) {
				expectTarget = true;
				continue;
			}
			expectTarget = false;
			if (depth === 0 && CHAIN_OPS.has(tk.value) && inCommand) {
				seen++;
				inCommand = false;
				joiner ??= tk.value;
			}
			atStart = CMD_START_OPS.has(tk.value);
			continue;
		}
		if (expectTarget) {
			expectTarget = false;
			continue;
		}
		if (atStart) {
			if (COMPOUND_OPEN.has(tk.value)) depth++;
			else if (COMPOUND_CLOSE.has(tk.value)) depth = Math.max(0, depth - 1);
			else if (tk.value === '}') {
				// Closing a brace group is not a command of its own.
				atStart = false;
				continue;
			}
		}
		// A command after a joiner makes it a chain.
		if (seen > 0 && !inCommand) return { kind: 'chain', op: joiner! };
		inCommand = true;
		atStart = atStart && KEYWORDS.has(tk.value);
	}
	return null;
}

// Inspect `<shell> -c <string>` recursively.
function firstInShellC(tokens: Token[], depth: number): Breach | null {
	for (const i of commandStarts(tokens)) {
		const cmd = simpleCommand(tokens, i);
		if (!cmd || !SHELLS.has(cmd.name)) continue;
		for (let k = 0; k < cmd.args.length; k++) {
			const a = cmd.args[k]!;
			if (a !== '-c' && !/^-[A-Za-z]*c$/.test(a)) continue;
			const script = cmd.args[k + 1];
			if (script === undefined) continue;
			const nested = analyzeAt(script, depth + 1);
			if (nested) return nested;
		}
	}
	return null;
}

function analyzeAt(cmd: string, depth: number): Breach | null {
	if (depth > 5) return null;
	const tokens = tokenize(cmd);
	const chain = firstChain(tokens);
	if (chain) return chain;
	for (const i of commandStarts(tokens)) {
		const simple = simpleCommand(tokens, i);
		const breach = simple && checkCommand(simple);
		if (breach) return breach;
	}
	return firstInShellC(tokens, depth);
}

export const analyze = (cmd: string): Breach | null => (BYPASS.test(cmd) ? null : analyzeAt(cmd, 0));

const BYPASS_HINT =
	'If you have a good reason to run it as written, make the first line of the command `# etiquette: <reason>`';

export function denyMessage(breach: Breach): string {
	return `${advice(breach)}. ${BYPASS_HINT}`;
}

function advice(breach: Breach): string {
	switch (breach.kind) {
		case 'read':
			return `Use the Read tool to read files instead of \`${breach.name}\``;
		case 'write':
			return `Use the Write tool to write a file instead of \`${breach.name}\``;
		case 'edit':
			return `Use the Edit tool to change a single file instead of \`${breach.name}\``;
		case 'pipe':
			return `Drop \`| ${breach.name}\`. Claude Code saves long output to a file you can Read, and a filter hides output you have not seen yet`;
		case 'chain': {
			const op = breach.op === '\n' ? 'a newline' : `\`${breach.op}\``;
			return `Run each command in its own Bash call instead of joining them with ${op}. Independent calls can run in parallel`;
		}
	}
}
