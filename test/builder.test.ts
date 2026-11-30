import { beforeEach, describe, expect, test, vi } from 'vitest';

import { FakeGit, mockGit } from './fake-git';

const HEAD = '1111111111111111111111111111111111111111';

describe( 'buildImageForHash', () => {
	let git: FakeGit;

	beforeEach( () => {
		vi.resetModules();
		vi.doMock( 'dockerode', () => ( { default: vi.fn( function () {} ) } ) );
		vi.doMock( '../src/logger', () => ( {
			l: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
			getLoggerForBuild: () => ( { info: vi.fn(), error: vi.fn() } ),
			closeLogger: vi.fn(),
		} ) );
		vi.doMock( '../src/stats', () => ( {
			increment: vi.fn(),
			timing: vi.fn(),
			gauge: vi.fn(),
		} ) );
		git = mockGit();
		git.push( 'feature', HEAD );
	} );

	// A clone fails when gc moves objects under it.
	test( 'clones the repo only after a running gc ends', async () => {
		let endGc: () => void;
		git.gc = () => new Promise< void >( resolve => ( endGc = resolve ) );
		// Stops the build before it reaches docker.
		git.cloneRepo.mockRejectedValue( new Error( 'stop after clone' ) );
		const api = await import( '../src/api' );
		const builder = await import( '../src/builder' );
		await api.refreshRemoteBranches();

		try {
			const build = builder.buildImageForHash( HEAD );
			await new Promise( resolve => setTimeout( resolve, 10 ) );
			const clonesDuringGc = git.cloneRepo.mock.calls.length;
			endGc();
			await build;

			expect( clonesDuringGc ).toBe( 0 );
			expect( git.cloneRepo ).toHaveBeenCalledTimes( 1 );
		} finally {
			await builder.cleanupBuildDir( HEAD );
		}
	} );
} );
