import { beforeEach, describe, expect, test, vi } from 'vitest';

import { FakeGit, mockGit } from './fake-git';

const HEAD = '1111111111111111111111111111111111111111';
const SUPERSEDED = '2222222222222222222222222222222222222222';
const STALE_HEAD = '3333333333333333333333333333333333333333';
const UNKNOWN = '4444444444444444444444444444444444444444';
const JUST_PUSHED = '5555555555555555555555555555555555555555';
const HOURS_OVER_MAX_AGE = 25;
const FUTURE_HEAD = 'cccccccccccccccccccccccccccccccccccccccc';
const SKEWED_HEAD = 'dddddddddddddddddddddddddddddddddddddddd';
// Negative: committed in the future.
const HOURS_PAST_CLOCK_SKEW = -2;
const HOURS_WITHIN_CLOCK_SKEW = -0.5;
const OLD_TRUNK = '6666666666666666666666666666666666666666';
const TRUNK_BASE = '7777777777777777777777777777777777777777';
const NEWER_TRUNK_BASE = '8888888888888888888888888888888888888888';
const ON_OLD_TRUNK = '9999999999999999999999999999999999999999';
const RECENT_TRUNK = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ON_NEWER_TRUNK = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ON_DEMAND_FETCH_INTERVAL_MS = 10 * 1000;
const NO_HASH = 'could not find a hash for that branch';
const REFUSED =
	'Only the latest commit of a branch, committed in the last 24 hours and including trunk as of 24 hours ago, can be loaded. Use the full commit SHA of a branch head, or ?branch=<name>.';

describe( 'determineCommitHash', () => {
	let git: FakeGit;

	async function loadModules( { refreshed = true } = {} ) {
		vi.doMock( 'dockerode', () => ( { default: vi.fn( function () {} ) } ) );
		vi.doMock( '../src/builder', () => ( { pendingHashes: new Set() } ) );
		vi.doMock( '../src/logger', () => ( {
			l: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		} ) );
		vi.doMock( '../src/stats', () => ( { timing: vi.fn() } ) );

		const api = await import( '../src/api' );
		if ( refreshed ) {
			await api.refreshRemoteBranches();
		}
		return {
			...( await import( '../src/middlewares' ) ),
			...( await import( '../src/error' ) ),
		};
	}

	// Runs the middleware, resolving with what it passed to next().
	function request( middleware: Function, host: string, session: Record< string, string > ) {
		return new Promise< any >( resolve => {
			middleware( { headers: { host }, session }, { send: vi.fn() }, resolve );
		} );
	}

	// Runs the middleware, resolving with the redirect URLs, bodies sent and errors passed on once it answers.
	function redirect( middleware: Function, query: Record< string, string > ) {
		return new Promise< unknown[] >( resolve => {
			const answers: unknown[] = [];
			const answer = ( url: unknown ) => {
				answers.push( url );
				resolve( answers );
			};
			const res = { redirect: answer, send: answer, end: vi.fn() };
			middleware( { query, headers: { host: 'calypso.live' }, path: '/' }, res, answer );
		} );
	}

	beforeEach( async () => {
		vi.resetModules();
		git = mockGit();
		git.landOnTrunk( OLD_TRUNK, 72 );
		git.landOnTrunk( TRUNK_BASE, 30 );
		git.push( 'feature', SUPERSEDED );
		git.clone.add( SUPERSEDED );
		git.push( 'feature', HEAD );
		git.push( 'abandoned', STALE_HEAD, HOURS_OVER_MAX_AGE );
		// Old code force-pushed with a fresh committer date.
		git.push( 'force-pushed', ON_OLD_TRUNK, 1, OLD_TRUNK );
		// A future committer date would keep a head servable past the max commit age.
		git.push( 'future', FUTURE_HEAD, HOURS_PAST_CLOCK_SKEW );
		git.push( 'skewed', SKEWED_HEAD, HOURS_WITHIN_CLOCK_SKEW );
	} );

	// The subdomain wins over the commit a previous request left in the session.
	// The head needs trunk as of the max base age, not the latest trunk.
	test( 'loads a recent branch head', async () => {
		git.landOnTrunk( RECENT_TRUNK, 1 );
		const { determineCommitHash } = await loadModules();
		const session: Record< string, string > = { commitHash: SUPERSEDED };

		const error = await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, session );

		expect( error ).toBeUndefined();
		expect( session.commitHash ).toBe( HEAD );
	} );

	// Fetching only for full SHAs missing from the clone keeps stale links from fetching on every request.
	test.each( [
		[ 'superseded commit', SUPERSEDED, 0 ],
		[ 'branch head older than the max commit age', STALE_HEAD, 0 ],
		[ 'branch head committed in the future', FUTURE_HEAD, 0 ],
		[ 'recent branch head missing trunk as of the max base age', ON_OLD_TRUNK, 0 ],
		[ 'abbreviated branch head', HEAD.slice( 0, 7 ), 0 ],
		[ 'unknown commit', UNKNOWN, 1 ],
	] )( 'refuses a %s', async ( _name, sha, expectedFetches ) => {
		const { determineCommitHash, NotBranchHead } = await loadModules();
		const fetchesBefore = git.fetches;
		const session: Record< string, string > = {};

		const error = await request( determineCommitHash, `hash-${ sha }.calypso.live`, session );

		expect( error ).toBeInstanceOf( NotBranchHead );
		expect( error.message ).toBe( REFUSED );
		expect( session.commitHash ).toBeUndefined();
		expect( git.fetches - fetchesBefore ).toBe( expectedFetches );
	} );

	test( 'loads a head committed within the clock skew allowance', async () => {
		const { determineCommitHash } = await loadModules();

		const error = await request( determineCommitHash, `hash-${ SKEWED_HEAD }.calypso.live`, {} );

		expect( error ).toBeUndefined();
	} );

	test( 'refuses a head once the trunk base moves past it', async () => {
		const { determineCommitHash, NotBranchHead } = await loadModules();
		const api = await import( '../src/api' );
		const loadedBefore = await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, {} );
		git.landOnTrunk( NEWER_TRUNK_BASE, 26 );

		await api.refreshRemoteBranches();
		const error = await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, {} );

		expect( loadedBefore ).toBeUndefined();
		expect( error ).toBeInstanceOf( NotBranchHead );
	} );

	test( 'loads a just-pushed head without waiting for the gc after the fetch', async () => {
		const { determineCommitHash } = await loadModules();
		git.gc = () => new Promise( () => undefined );
		git.push( 'feature', JUST_PUSHED );
		const session: Record< string, string > = {};

		const outcome = await Promise.race( [
			request( determineCommitHash, `hash-${ JUST_PUSHED }.calypso.live`, session ).then(
				() => 'loaded'
			),
			new Promise( resolve => setTimeout( () => resolve( 'waiting on gc' ), 100 ) ),
		] );

		expect( outcome ).toBe( 'loaded' );
		expect( session.commitHash ).toBe( JUST_PUSHED );
	} );

	// git gc docs: gc alongside another writer risks corrupting the repository.
	test( 'fetches only after a running gc ends', async () => {
		let endGc: () => void;
		git.gc = () => new Promise< void >( resolve => ( endGc = resolve ) );
		await loadModules();
		const api = await import( '../src/api' );
		const fetchesBefore = git.fetches;

		const refresh = api.refreshRemoteBranches();
		await new Promise( resolve => setTimeout( resolve, 10 ) );
		const fetchesDuringGc = git.fetches - fetchesBefore;
		endGc();
		await refresh;

		expect( fetchesDuringGc ).toBe( 0 );
		expect( git.fetches - fetchesBefore ).toBe( 1 );
	} );

	test( 'keeps the last trunk base when finding it fails', async () => {
		const { determineCommitHash } = await loadModules();
		const api = await import( '../src/api' );
		git.trunkError = new Error( 'rev-list failed' );

		await api.refreshRemoteBranches();
		const error = await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, {} );

		expect( error ).toBeUndefined();
	} );

	// Fetching per request would queue all traffic behind fetch and gc.
	test( 'refuses heads without fetching while the trunk base is unknown', async () => {
		git.trunkError = new Error( 'rev-list failed' );
		const { determineCommitHash, NotBranchHead } = await loadModules();
		const fetchesBefore = git.fetches;

		await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, {} );
		const error = await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, {} );

		expect( error ).toBeInstanceOf( NotBranchHead );
		expect( git.fetches - fetchesBefore ).toBe( 0 );
	} );

	test( 'refuses a head whose check was in flight when the trunk base moved past it', async () => {
		const { determineCommitHash, NotBranchHead } = await loadModules();
		const api = await import( '../src/api' );
		let endCheck: () => void;
		git.holdAncestry = new Promise< void >( resolve => ( endCheck = resolve ) );
		const inFlight = request( determineCommitHash, `hash-${ HEAD }.calypso.live`, {} );
		await new Promise( resolve => setTimeout( resolve, 10 ) );
		git.holdAncestry = undefined;
		git.landOnTrunk( NEWER_TRUNK_BASE, 26 );
		git.push( 'other', ON_NEWER_TRUNK );
		await api.refreshRemoteBranches();
		await request( determineCommitHash, `hash-${ ON_NEWER_TRUNK }.calypso.live`, {} );
		endCheck();
		await inFlight;

		const error = await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, {} );

		expect( error ).toBeInstanceOf( NotBranchHead );
	} );

	// Retries are left to the refresh loop.
	test( 'refreshes once for requests while the first refresh failed', async () => {
		git.listError = new Error( 'for-each-ref failed' );
		const { determineCommitHash, NotBranchHead } = await loadModules( { refreshed: false } );
		git.clone.add( HEAD );

		await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, {} );
		const error = await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, {} );

		expect( error ).toBeInstanceOf( NotBranchHead );
		expect( git.fetches ).toBe( 1 );
	} );

	test( 'keeps the last branch map when listing branches fails', async () => {
		const { determineCommitHash } = await loadModules();
		const api = await import( '../src/api' );
		git.listError = new Error( 'for-each-ref failed' );

		await api.refreshRemoteBranches();
		const error = await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, {} );

		expect( error ).toBeUndefined();
	} );

	// Builds clone the repo.
	test.each( [ [ 'skips', [ HEAD ], 0 ], [ 'runs', [], 1 ] ] )(
		'%s the gc after a fetch when builds pending: %s',
		async ( _verb, pending, expectedGcs ) => {
			await loadModules();
			const api = await import( '../src/api' );
			const { pendingHashes } = await import( '../src/builder' );
			pending.forEach( hash => pendingHashes.add( hash ) );
			const gc = vi.fn( async () => undefined );
			git.gc = gc;

			await api.refreshRemoteBranches();

			expect( gc ).toHaveBeenCalledTimes( expectedGcs );
		}
	);

	// After a restart, the branch map is empty until the first fetch ends; heads in the clone must still load.
	test( 'waits for the first fetch to load a head already in the clone', async () => {
		const { determineCommitHash } = await loadModules( { refreshed: false } );
		git.clone.add( HEAD );
		const session: Record< string, string > = {};

		const error = await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, session );

		expect( error ).toBeUndefined();
		expect( session.commitHash ).toBe( HEAD );
		expect( git.fetches ).toBe( 1 );
	} );

	test( 'fetches once to load a head pushed since the last fetch', async () => {
		const { determineCommitHash } = await loadModules();
		git.push( 'feature', JUST_PUSHED );
		const session: Record< string, string > = {};

		const error = await request(
			determineCommitHash,
			`hash-${ JUST_PUSHED }.calypso.live`,
			session
		);

		expect( error ).toBeUndefined();
		expect( session.commitHash ).toBe( JUST_PUSHED );
	} );

	test( 'hands a git failure to the error handler without loading the commit', async () => {
		const { determineCommitHash } = await loadModules();
		git.clone.delete( HEAD );
		const session: Record< string, string > = {};

		const error = await request( determineCommitHash, `hash-${ HEAD }.calypso.live`, session );

		expect( error.message ).toBe( `unknown commit ${ HEAD }` );
		expect( session.commitHash ).toBeUndefined();
	} );

	test( 'loads a session commit still a branch head', async () => {
		const { determineCommitHash } = await loadModules();
		const session: Record< string, string > = { commitHash: HEAD };

		const error = await request( determineCommitHash, 'calypso.live', session );

		expect( error ).toBeUndefined();
		expect( session.commitHash ).toBe( HEAD );
	} );

	// Requests for unknown SHAs must not each cost a fetch.
	test( 'fetches at most once per interval for unknown commits', async () => {
		const { determineCommitHash, redirectHashFromQueryStringToSubdomain } = await loadModules();
		vi.useFakeTimers( { toFake: [ 'setTimeout', 'Date' ] } );
		const fetchesBefore = git.fetches;

		await request( determineCommitHash, `hash-${ UNKNOWN }.calypso.live`, {} );
		const later = redirect( redirectHashFromQueryStringToSubdomain, { branch: 'nope' } );
		await vi.advanceTimersByTimeAsync( ON_DEMAND_FETCH_INTERVAL_MS - 1 );
		const fetchesWithinInterval = git.fetches - fetchesBefore;
		await vi.advanceTimersByTimeAsync( 1 );
		await later;
		vi.useRealTimers();

		expect( fetchesWithinInterval ).toBe( 1 );
		expect( git.fetches - fetchesBefore ).toBe( 2 );
	} );

	// Joining the running fetch would miss the head.
	test( 'fetches again for a head pushed while a fetch runs', async () => {
		const { determineCommitHash } = await loadModules();
		vi.useFakeTimers( { toFake: [ 'setTimeout', 'Date' ] } );
		const fetchesBefore = git.fetches;
		let endFetch: () => void;
		git.holdFetch = new Promise( resolve => ( endFetch = resolve ) );

		const first = request( determineCommitHash, `hash-${ UNKNOWN }.calypso.live`, {} );
		while ( git.fetches === fetchesBefore ) {
			await Promise.resolve();
		}
		git.push( 'feature', JUST_PUSHED );
		const session: Record< string, string > = {};
		const second = request( determineCommitHash, `hash-${ JUST_PUSHED }.calypso.live`, session );
		git.holdFetch = undefined;
		endFetch();
		await first;
		await vi.advanceTimersByTimeAsync( ON_DEMAND_FETCH_INTERVAL_MS );
		const error = await second;
		vi.useRealTimers();

		expect( error ).toBeUndefined();
		expect( session.commitHash ).toBe( JUST_PUSHED );
	} );

	describe( 'redirectHashFromQueryStringToSubdomain', () => {
		test.each( [
			[ 'a full SHA', { hash: HEAD }, `https://hash-${ HEAD }.calypso.live/` ],
			[ 'a configured env', { branch: 'feature', env: 'jetpack' }, `https://jetpack-hash-${ HEAD }.calypso.live/` ],
			[ 'an unknown env', { branch: 'feature', env: 'unknown-env' }, `https://hash-${ HEAD }.calypso.live/` ],
		] )( 'answers %s', async ( _, query, expected ) => {
			const { redirectHashFromQueryStringToSubdomain } = await loadModules();

			expect( await redirect( redirectHashFromQueryStringToSubdomain, query ) ).toEqual( [ expected ] );
		} );

		test( 'refuses a non-SHA hash without redirecting', async () => {
			const { redirectHashFromQueryStringToSubdomain, NotBranchHead } = await loadModules();

			const answers = await redirect( redirectHashFromQueryStringToSubdomain, {
				hash: 'not-a-sha',
			} );

			expect( answers ).toEqual( [ expect.any( NotBranchHead ) ] );
		} );

		test( 'fetches once for an unknown branch', async () => {
			const { redirectHashFromQueryStringToSubdomain } = await loadModules();
			const fetchesBefore = git.fetches;

			const answer = await redirect( redirectHashFromQueryStringToSubdomain, { branch: 'nope' } );

			expect( answer ).toEqual( [ NO_HASH ] );
			expect( git.fetches - fetchesBefore ).toBe( 1 );
		} );
	} );

	test( 'refuses and forgets a session commit no longer a branch head', async () => {
		const { determineCommitHash, NotBranchHead } = await loadModules();
		const session: Record< string, string > = { commitHash: SUPERSEDED };

		const error = await request( determineCommitHash, 'calypso.live', session );

		expect( error ).toBeInstanceOf( NotBranchHead );
		expect( session.commitHash ).toBeUndefined();
	} );
} );
