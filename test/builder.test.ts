import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { FakeGit, mockGit } from './fake-git';

const HEAD = '1111111111111111111111111111111111111111';
const TRUNK_BASE = '7777777777777777777777777777777777777777';
const NEXT_HEAD = '2222222222222222222222222222222222222222';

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
		git.landOnTrunk( TRUNK_BASE, 30 );
		git.push( 'feature', HEAD );
		// Stops any build before it reaches docker.
		git.cloneRepo.mockRejectedValue( new Error( 'stop after clone' ) );
	} );

	afterEach( async () => {
		const builder = await import( '../src/builder' );
		await builder.cleanupBuildDir( HEAD );
	} );

	// A clone fails when gc moves objects under it.
	test( 'clones the repo only after a running gc ends', async () => {
		let endGc: () => void;
		git.gc = () => new Promise< void >( resolve => ( endGc = resolve ) );
		const api = await import( '../src/api' );
		const builder = await import( '../src/builder' );
		await api.refreshRemoteBranches();

		const build = builder.buildImageForHash( HEAD );
		await new Promise( resolve => setTimeout( resolve, 10 ) );
		const clonesDuringGc = git.cloneRepo.mock.calls.length;
		endGc();
		await build;

		expect( clonesDuringGc ).toBe( 0 );
		expect( git.cloneRepo ).toHaveBeenCalledTimes( 1 );
	} );

	test( 'skips a queued commit superseded before its build starts', async () => {
		const api = await import( '../src/api' );
		const builder = await import( '../src/builder' );
		await api.refreshRemoteBranches();
		git.push( 'feature', NEXT_HEAD );
		await api.refreshRemoteBranches();

		await builder.buildImageForHash( HEAD );

		expect( git.cloneRepo ).not.toHaveBeenCalled();
	} );

	// Nothing awaits builds: a rejection would go unhandled.
	test( 'skips the build when checking the commit fails', async () => {
		const api = await import( '../src/api' );
		const builder = await import( '../src/builder' );
		await api.refreshRemoteBranches();
		git.clone.delete( HEAD );

		await builder.buildImageForHash( HEAD );

		expect( git.cloneRepo ).not.toHaveBeenCalled();
	} );
} );
