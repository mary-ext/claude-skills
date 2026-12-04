import type { Register } from 'claude-code';

import { analyze, denyMessage } from './etiquette.ts';

export const register: Register = (on) => {
	on('tool.call', { tool: 'Bash' }, ($, e, next) => {
		const breach = analyze(e.command);
		return breach ? { deny: denyMessage(breach) } : next(e);
	});
};
