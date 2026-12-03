import { defineConfig } from 'vitest/config';

export default defineConfig( {
	// Classic JSX, as `tsconfig.json`: the locked React 16 has no `react/jsx-dev-runtime`.
	oxc: { jsx: { runtime: 'classic' } },
	test: {
		environment: 'node',
		include: [ 'test/**/*.test.ts' ],
		setupFiles: [ './test/setup.ts' ],
	},
} );
