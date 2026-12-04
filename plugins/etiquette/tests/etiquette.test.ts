import { describe, expect, test } from 'claude-code/testing';

type Expect = false | 'read' | 'write' | 'edit' | 'pipe' | 'chain';

// A phrase from each rule's deny message.
const MESSAGE: Record<Exclude<Expect, false>, string> = {
	read: 'Read tool',
	write: 'Write tool',
	edit: 'Edit tool',
	pipe: 'Drop `|',
	chain: 'own Bash call',
};

const SCREENSHOT =
	'cat lib/utils/library-item-maps*.ts lib/utils/library-item-maps/*.ts 2>/dev/null | head -60; cat lib/utils/unpurchased-product*.ts lib/utils/unpurchased-product/*.ts 2>/dev/null | grep -n -A12 "getSelectableProductIds"; ls lib/components/atoms/icons; grep -rn "archive" lib/components/atoms/icons | head';

const CASES: [command: string, expected: Expect, note: string][] = [
	[SCREENSHOT, 'chain', 'the original offender'],
	[
		'cat lib/utils/library-item-maps*.ts lib/utils/library-item-maps/*.ts 2>/dev/null | head -60',
		'read',
		'its first stage alone',
	],

	// Reading files
	['cat README.md', 'read', 'cat a file'],
	['cat -n src/a.ts', 'read', 'cat with flags'],
	['cat a.ts b.ts', 'read', 'cat several files'],
	["cat f | awk '{print $1}'", 'read', 'cat feeding a pipe still reads'],
	["sed -n '1,50p' src/a.ts", 'read', 'sed printing a range'],
	["sed 's/a/b/' src/a.ts", 'read', 'sed transforming a file to stdout'],
	['sudo cat /etc/hosts', 'read', 'cat behind a wrapper'],
	["bash -c 'cat README.md'", 'read', 'cat inside bash -c'],
	["git diff --name-only | sed 's/^/- /'", false, 'sed as a pipe filter'],
	['cat a b > c', false, 'cat concatenating into a file'],
	["sed 's/a/b/' in.txt > out.txt", false, 'sed transforming into another file'],
	['cat <<EOF\nhello\nEOF', false, 'heredoc to stdout'],
	['git commit -m "$(cat <<\'EOF\'\nmsg\nEOF\n)"', false, 'heredoc commit message'],
	['ls | cat', false, 'bare cat as a pipe stage'],
	['ls | cat -', false, 'cat reading stdin by name'],
	['echo cat README.md', false, 'cat is an argument'],

	// Writing files
	['cat > out.txt <<EOF\nhello\nEOF', 'write', 'cat heredoc into a file'],
	["cat <<'EOF' > s.sh\nls\nEOF", 'write', 'quoted heredoc into a file'],
	['cat >> log.txt', 'write', 'cat appending stdin'],
	['tee out.txt <<EOF\nhello\nEOF', 'write', 'tee heredoc into a file'],
	['cat <<EOF > /dev/stderr\nhi\nEOF', false, 'heredoc to a device'],
	['cat <<EOF 2>err.log\nhi\nEOF', false, 'stderr redirect is not a write'],

	// Editing files
	["sed -i 's/a/b/' src/a.ts", 'edit', 'sed -i on one file'],
	["sed -i.bak -e 's/a/b/' src/a.ts", 'edit', 'sed -i with backup and -e'],
	["sed --in-place 's/a/b/' src/a.ts", 'edit', 'long in-place flag'],
	["perl -pi -e 's/a/b/' src/a.ts", 'edit', 'perl -pi on one file'],
	[
		"python3 -c \"p='a.ts'; s=open(p).read(); open(p,'w').write(s.replace('a','b'))\"",
		'edit',
		'python -c write',
	],
	[
		"python3 - <<'EOF'\nfrom pathlib import Path\nPath('a.ts').write_text('x')\nEOF",
		'edit',
		'python heredoc write',
	],
	["sed -i 's/a/b/' a.ts b.ts", false, 'sed -i across files'],
	["find . -name '*.ts' -exec sed -i 's/a/b/' {} +", false, 'sed -i over find results'],
	["python3 -c 'print(1)'", false, 'python without writes'],
	['python3 -c \'import sys; sys.stdout.write("x")\'', false, 'python writing to stdout'],
	['perl -Ilib script.pl input.txt', false, 'perl include path is not in-place'],

	// Chained commands
	['git add -A && git commit -m x', 'chain', '&& chain'],
	['cd src; ls', 'chain', '; chain'],
	['ls\npwd', 'chain', 'newline chain'],
	['(cd src && make)', 'chain', 'chain inside a subshell'],
	['{ a; b; }', 'chain', 'chain inside a brace group'],
	["bash -c 'a && b'", 'chain', 'chain inside bash -c'],
	['cat <<EOF > s.sh\na\nb\nEOF\nls', 'chain', 'command after a heredoc body'],
	['test -f x || echo missing', false, '|| fallback is one operation'],
	['a ||\n  b', false, 'newline after ||'],
	['for f in *.ts; do echo "$f"; done', false, 'for loop'],
	['while read l; do echo "$l"; done < f', false, 'while loop with redirect'],
	['if test -f x; then echo y; fi', false, 'if block'],
	['{ make; } 2>&1', false, 'one command in a brace group'],
	['echo "a && b; c"', false, 'joiners inside quotes'],
	['echo a \\\n  b', false, 'line continuation'],
	['ls\n', false, 'trailing newline'],
	["git commit -F - <<'EOF'\nline one\nline two\nEOF", false, 'multi-line heredoc body'],

	// Output filters
	['seq 100 | head', 'pipe', 'head'],
	['seq 100 | tail -n 5', 'pipe', 'tail'],
	['ps aux | grep node', 'pipe', 'grep'],
	['ls | rg node', 'pipe', 'rg'],
	["curl -s url | jq '.data'", 'pipe', 'jq'],
	['seq 100 | less', 'pipe', 'less'],
	['seq 100 | more', 'pipe', 'more'],
	['seq 100 | sudo head', 'pipe', 'filter behind a wrapper'],
	['seq 100 |\n  head', 'pipe', 'filter after a newline'],
	['pnpm build 2>&1 | grep -i error', 'pipe', 'grep on build output'],
	['git ls-files |\n  wc -l', false, 'newline after a pipe'],
	['git ls-files | wc -l', false, 'wc aggregates'],
	['ls | sort | uniq', false, 'sort and uniq'],
	['grep -rn pattern src/', false, 'grep as the primary command'],
	['head -n 5 file.txt', false, 'head without a pipe'],

	// Opting out
	['# etiquette: need both in one shell\ncd src && make', false, 'bypass with a reason'],
	['  #etiquette: pipe output is huge and known\nseq 1000000 | tail -1', false, 'bypass with loose spacing'],
	['# etiquette:\ncd src && make', 'chain', 'bypass without a reason'],
	['# etiquette: \ncd src && make', 'chain', 'bypass with a blank reason'],
	['cd src && make # etiquette: reason', 'chain', 'marker not on the first line'],
	['ls\n# etiquette: reason\ncd src && make', 'chain', 'marker on a later line'],
];

describe('etiquette', () => {
	for (const [command, expected, note] of CASES) {
		test(`${expected ? `blocks (${expected})` : 'allows'} ${note}: ${JSON.stringify(command)}`, async ($, on) => {
			// Stands in for the engine: a command that gets here ran.
			on('tool.call', { tool: 'Bash' }, () => ({
				result: { stdout: 'ran', stderr: '', interrupted: false },
			}));
			const ran = await $.tool.call({ tool: 'Bash', command });
			if (expected) {
				expect(ran.deny).toContain(MESSAGE[expected]);
				expect(ran.deny).toContain('# etiquette: <reason>');
			} else expect(ran.deny).toBeUndefined();
		});
	}
});
