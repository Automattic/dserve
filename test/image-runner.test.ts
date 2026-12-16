import express from 'express';
import { get as httpGet, IncomingHttpHeaders } from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { FakeGit, mockGit } from './fake-git';

const REPO = 'registry.a8c.com/calypso/app';
const SHA = '20ab23234e264bedc031b01e29efa0c6494b0948';
const OTHER_SHA = 'feedfacefeedfacefeedfacefeedfacefeedface';
const COMMIT_IMAGE = `${ REPO }:commit-${ SHA }`;
const BUILD_IMAGE = `${ REPO }:build-208013`;
const VALID_LABELS = { 'com.a8c.target': 'calypso-live' };
const REGISTRY_404 = '(HTTP code 404) unexpected - manifest unknown';
const DEFAULT_ENV = 'calypso';
const OTHER_ENV = 'jetpack';
const UNKNOWN_ENV = 'unknown-env';
const IMAGE_REFUSED =
	'Only images built from the latest commit of a branch, committed in the last 24 hours and including trunk as of 24 hours ago, can be loaded.';
const SUPERSEDED_SHA = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const SUPERSEDED_ON_OLD_TRUNK = 'cafebabecafebabecafebabecafebabecafebabe';
const OLD_TRUNK = '6666666666666666666666666666666666666666';
const TRUNK_BASE = '7777777777777777777777777777777777777777';
const UNFETCHED_SHA = 'abcdabcdabcdabcdabcdabcdabcdabcdabcdabcd';
const HOURS_OVER_MAX_AGE = 25;
const HTTP_OK = 200;
const HTTP_SERVICE_UNAVAILABLE = 503;
const CHROME_ACCEPT =
	'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7';
const NOT_READY_RETRY_SECONDS = '2';
const ONE_HOUR_IN_SECONDS = 60 * 60;
const hoursAgo = ( hours: number ) => Math.floor( Date.now() / 1000 ) - hours * ONE_HOUR_IN_SECONDS;
const NEW_CONTAINER = {
	Id: 'new-container',
	Image: COMMIT_IMAGE,
	Names: [ '/happy_turing' ],
	State: 'created',
	Labels: { calypsoEnvironment: 'calypso' },
};

const CONTAINER_HOST = 'container-happy-turing.calypso.live';
const RUNNING_CONTAINER = {
	...NEW_CONTAINER,
	Image: BUILD_IMAGE,
	ImageID: 'sha256:build',
	State: 'running',
	Ports: [ { PublicPort: 12345 } ],
};

type LocalImage = {
	Id: string;
	RepoTags: string[];
	Labels?: Record< string, string >;
	Created: number;
	sha?: string;
};

describe( 'image-runner middleware', () => {
	let localImages: LocalImage[];
	let containers: any[];
	let git: FakeGit;
	const inspect = vi.fn();
	const tag = vi.fn();
	const createContainer = vi.fn();
	const pull = vi.fn();
	const followProgress = vi.fn();
	const increment = vi.fn();
	const fetchImpl = vi.fn();
	const proxy = vi.fn( ( _req, res ) => res.end( 'proxied' ) );
	const start = vi.fn( async () => { containers = [ RUNNING_CONTAINER ]; } );
	const stop = vi.fn();
	const remove = vi.fn( async () => { containers = []; } );

	// Loads the modules against a mocked Docker daemon holding `localImages`.
	async function loadModules( { refreshed = true } = {} ) {
		vi.doMock( 'dockerode', () => ( {
			// A function, not an arrow, as dserve constructs it with `new`.
			default: vi.fn( function () {
				return {
					listImages: vi.fn( async () => localImages.map( ( { sha, ...image } ) => image ) ),
					listContainers: vi.fn( async () => containers ),
					pull,
					modem: { followProgress },
					createContainer,
					getContainer: ( id: string ) => ( { id, start, stop, remove } ),
					getImage: ( id: string ) => ( {
						inspect: () => inspect( id ),
						tag: ( options: { repo: string; tag: string } ) => tag( id, options ),
					} ),
				};
			} ),
		} ) );

		const api = await import( '../src/api' );
		await api.refreshLocalImages();
		await api.refreshContainers();
		if ( refreshed ) {
			await api.refreshRemoteBranches();
		}
		return {
			api,
			...( await import( '../src/image-runner' ) ),
			...( await import( '../src/error' ) ),
		};
	}

	// Runs the middleware, resolving once it redirects or hands an error to next().
	function request( middleware: Function, image: string, host = 'calypso.live', env?: string ) {
		return new Promise< { redirect?: string; error?: any } >( resolve => {
			const req = {
				query: image ? { image, env } : {},
				headers: { host },
				secure: true,
				path: '/',
			};
			const res = {
				header: vi.fn(),
				redirect: ( url: string ) => resolve( { redirect: url } ),
			};
			middleware( req, res, ( error: any ) => resolve( { error } ) );
		} );
	}

	async function requestContainer( middleware: express.RequestHandler, accept: string | null, path = '/' ) {
		const hostname = '127.0.0.1';
		const server = express().use( middleware ).listen( 0, hostname );
		try {
			await new Promise< void >( ( resolve, reject ) => {
				server.once( 'listening', resolve ).once( 'error', reject );
			} );
			const { port } = server.address() as AddressInfo;
			const headers = accept === null ? { host: CONTAINER_HOST } : { host: CONTAINER_HOST, accept };
			return await new Promise< { status: number; headers: IncomingHttpHeaders; body: string } >(
				( resolve, reject ) => {
					httpGet( { hostname, port, path, headers, signal: AbortSignal.timeout( 1000 ) }, res => {
						let body = '';
						res.setEncoding( 'utf8' );
						res.on( 'data', chunk => ( body += chunk ) );
						res.on( 'error', reject );
						res.on( 'end', () => resolve( { status: res.statusCode, headers: res.headers, body } ) );
					} ).on( 'error', reject );
				}
			);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	}

	function setupRunningImage() {
		localImages = [ {
			Id: RUNNING_CONTAINER.ImageID,
			RepoTags: [ BUILD_IMAGE ],
			Labels: VALID_LABELS,
			Created: 100,
			sha: SHA,
		} ];
		containers = [ RUNNING_CONTAINER ];
	}

	beforeEach( () => {
		vi.resetModules();
		vi.clearAllMocks();
		vi.stubEnv( 'DSERVE_HEALTH_GATE_ENABLED', undefined );
		fetchImpl.mockReset().mockImplementation( () => new Promise( () => {} ) );
		vi.stubGlobal( 'fetch', fetchImpl );
		vi.doMock( 'http-proxy', () => ( {
			default: { createProxyServer: () => ( { web: proxy } ) },
		} ) );

		containers = [];
		localImages = [];
		pull.mockRejectedValue( new Error( REGISTRY_404 ) );

		inspect.mockImplementation( async ( id: string ) => {
			const image = localImages.find( candidate => candidate.Id === id );
			const commitEnv = image.sha ? [ `COMMIT_SHA=${ image.sha }` ] : [];
			return {
				Id: id,
				Created: new Date( image.Created * 1000 ).toISOString(),
				Config: { Env: [ 'PATH=/usr/bin', ...commitEnv ] },
			};
		} );
		tag.mockImplementation( async ( id: string, options: { repo: string; tag: string } ) => {
			localImages
				.find( candidate => candidate.Id === id )
				.RepoTags.push( `${ options.repo }:${ options.tag }` );
		} );
		createContainer.mockImplementation( async () => {
			containers = [ NEW_CONTAINER ];
			return { id: NEW_CONTAINER.Id };
		} );

		vi.doMock( 'get-port', () => ( { default: vi.fn().mockResolvedValue( 12345 ) } ) );
		vi.doMock( '../src/builder', () => ( { pendingHashes: new Set(), buildQueue: [] } ) );
		vi.doMock( '../src/logger', () => ( {
			l: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		} ) );
		vi.doMock( '../src/stats', () => ( { increment, timing: vi.fn() } ) );

		git = mockGit();
		git.landOnTrunk( OLD_TRUNK, 72 );
		git.landOnTrunk( TRUNK_BASE, 30 );
		git.push( 'feature', SUPERSEDED_ON_OLD_TRUNK, 1, OLD_TRUNK );
		git.clone.add( SUPERSEDED_ON_OLD_TRUNK );
		git.push( 'feature', SUPERSEDED_SHA );
		git.push( 'feature', SHA );
		git.clone.add( SUPERSEDED_SHA );
		git.push( 'trunk', OTHER_SHA, HOURS_OVER_MAX_AGE );
	} );

	afterEach( () => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	} );

	test( 'serves the loading page for an unhealthy registry container', async () => {
		setupRunningImage();
		const { middleware } = await loadModules();

		const response = await requestContainer( middleware, CHROME_ACCEPT, '/?keep=1' );

		expect( response.status ).toBe( HTTP_OK );
		expect( response.body ).toContain( 'Starting container' );
		expect( response.headers[ 'content-type' ] ).toMatch( /^text\/html/ );
		expect( response.headers.refresh ).toBeUndefined();
		expect( proxy ).not.toHaveBeenCalled();
		expect( fetchImpl.mock.calls[ 0 ][ 0 ] ).toBe( 'http://127.0.0.1:12345/health' );
	} );

	test( 'returns a plain 503 with Retry-After for an unhealthy registry container', async () => {
		setupRunningImage();
		const { middleware } = await loadModules();

		const response = await requestContainer( middleware, '*/*' );

		expect( response.status ).toBe( 503 );
		expect( response.headers[ 'retry-after' ] ).toBe( '2' );
		expect( response.headers[ 'content-type' ] ).toMatch( /^text\/plain/ );
		expect( response.body ).toBe( 'Container not ready' );
		expect( proxy ).not.toHaveBeenCalled();
	} );

	test( 'returns 503 with Retry-After to a request without Accept', async () => {
		setupRunningImage();
		const { middleware } = await loadModules();

		const response = await requestContainer( middleware, null );

		expect( response.status ).toBe( HTTP_SERVICE_UNAVAILABLE );
		expect( response.headers[ 'retry-after' ] ).toBe( NOT_READY_RETRY_SECONDS );
		expect( response.body ).toBe( 'Container not ready' );
		expect( proxy ).not.toHaveBeenCalled();
	} );

	test( 'proxies a registry container after its probe succeeds', async () => {
		setupRunningImage();
		fetchImpl.mockResolvedValue( { status: 200 } );
		const { api, middleware } = await loadModules();
		await vi.waitFor( () => expect( api.state.healthyContainers.has( RUNNING_CONTAINER.Id ) ).toBe( true ) );

		const response = await requestContainer( middleware, '*/*' );

		expect( response.body ).toBe( 'proxied' );
		expect( proxy ).toHaveBeenCalledOnce();
	} );

	test( 'proxies an unhealthy registry container when the gate is disabled', async () => {
		vi.stubEnv( 'DSERVE_HEALTH_GATE_ENABLED', 'false' );
		setupRunningImage();
		const { middleware } = await loadModules();

		const response = await requestContainer( middleware, '*/*' );

		expect( response.body ).toBe( 'proxied' );
		expect( proxy ).toHaveBeenCalledOnce();
		expect( fetchImpl ).toHaveBeenCalledOnce();
	} );

	test( 'probes a revived container before proxying it', async () => {
		setupRunningImage();
		fetchImpl.mockResolvedValue( { status: 200 } );
		const { api, middleware } = await loadModules();
		await vi.waitFor( () => expect( api.state.healthyContainers.has( RUNNING_CONTAINER.Id ) ).toBe( true ) );
		containers = [ { ...RUNNING_CONTAINER, State: 'exited' } ];
		await api.refreshContainers();
		let resolveProbe: ( value: { status: number } ) => void = () => {};
		fetchImpl
			.mockReset()
			.mockImplementation( () => new Promise( resolve => { resolveProbe = resolve; } ) );

		const response = await requestContainer( middleware, '*/*' );

		expect( response.status ).toBe( 503 );
		expect( response.body ).toBe( 'Container not ready' );
		expect( proxy ).not.toHaveBeenCalled();
		expect( fetchImpl ).toHaveBeenCalledOnce();

		resolveProbe( { status: 200 } );
		await vi.waitFor( () => expect( api.state.healthyContainers.has( RUNNING_CONTAINER.Id ) ).toBe( true ) );
		expect( ( await requestContainer( middleware, '*/*' ) ).body ).toBe( 'proxied' );
	} );

	test( 'probes a revived container on a fresh clock instead of the old ceiling', async () => {
		vi.useFakeTimers();
		setupRunningImage();
		fetchImpl.mockReset().mockResolvedValue( { status: 503 } );
		const { api, middleware } = await loadModules();
		await vi.advanceTimersByTimeAsync( 1000 );

		containers = [ { ...RUNNING_CONTAINER, State: 'exited' } ];
		await api.refreshContainers();
		await vi.advanceTimersByTimeAsync( 100 );

		const revived = await requestContainer( middleware, '*/*' );

		expect( revived.status ).toBe( 503 );
		const started = increment.mock.calls.filter( ( [ metric ] ) => metric === 'health.probe.started' );
		expect( started ).toHaveLength( 2 );

		// Past the old loop's 30s ceiling, before the new loop's.
		await vi.advanceTimersByTimeAsync( 29_500 );
		expect( api.state.healthyContainers.has( RUNNING_CONTAINER.Id ) ).toBe( false );
		expect( ( await requestContainer( middleware, '*/*' ) ).status ).toBe( 503 );

		fetchImpl.mockResolvedValue( { status: 200 } );
		await vi.advanceTimersByTimeAsync( 1000 );
		expect( ( await requestContainer( middleware, '*/*' ) ).body ).toBe( 'proxied' );
	} );

	test( 'stops the retired probe loop at its next check after a revive', async () => {
		vi.useFakeTimers();
		setupRunningImage();
		fetchImpl.mockReset().mockResolvedValue( { status: 503 } );
		const { api, middleware } = await loadModules();
		const { l } = await import( '../src/logger' );
		await vi.advanceTimersByTimeAsync( 1000 );

		containers = [ { ...RUNNING_CONTAINER, State: 'exited' } ];
		await api.refreshContainers();
		await vi.advanceTimersByTimeAsync( 100 );

		await requestContainer( middleware, '*/*' );
		fetchImpl.mockClear();
		await vi.advanceTimersByTimeAsync( 5000 );

		expect( fetchImpl ).toHaveBeenCalledTimes( 10 );
		expect(
			increment.mock.calls.filter( ( [ metric ] ) => metric === 'health.probe.aborted' )
		).toHaveLength( 1 );
		expect( l.info ).toHaveBeenCalledWith(
			expect.anything(),
			'Health probe aborted (container revived)'
		);
	} );

	test( 'does not mark healthy when the old probe ceiling passes during start', async () => {
		vi.useFakeTimers();
		setupRunningImage();
		const probes: Array< ( response: { status: number } ) => void > = [];
		fetchImpl.mockReset().mockImplementation(
			() => new Promise( resolve => { probes.push( resolve ); } )
		);
		let finishStart: () => void = () => {};
		let startCalled: () => void = () => {};
		const startPending = new Promise< void >( resolve => { startCalled = resolve; } );
		start.mockImplementationOnce(
			() =>
				new Promise< void >( resolve => {
					startCalled();
					finishStart = () => {
						containers = [ RUNNING_CONTAINER ];
						resolve();
					};
				} )
		);
		const { api, middleware } = await loadModules();
		containers = [ { ...RUNNING_CONTAINER, State: 'exited' } ];
		await api.refreshContainers();

		const reviving = requestContainer( middleware, '*/*' );
		await startPending;
		await vi.advanceTimersByTimeAsync( 30_001 );
		probes[ 0 ]( { status: 503 } );
		await vi.advanceTimersByTimeAsync( 0 );
		await vi.advanceTimersByTimeAsync( 0 );

		finishStart();
		const response = await reviving;

		expect( response.status ).toBe( 503 );
		expect( response.body ).toBe( 'Container not ready' );
		expect( proxy ).not.toHaveBeenCalled();
	} );

	test( 'answers not-ready to a request arriving while a revive is starting', async () => {
		vi.useFakeTimers();
		setupRunningImage();
		fetchImpl.mockReset().mockResolvedValue( { status: 200 } );
		let finishStart: () => void = () => {};
		let startCalled: () => void = () => {};
		const startPending = new Promise< void >( resolve => { startCalled = resolve; } );
		start.mockImplementationOnce(
			() =>
				new Promise< void >( resolve => {
					startCalled();
					finishStart = () => {
						containers = [ RUNNING_CONTAINER ];
						resolve();
					};
				} )
		);
		const { api, middleware } = await loadModules();
		await vi.advanceTimersByTimeAsync( 0 );
		await vi.advanceTimersByTimeAsync( 0 );
		expect( api.state.healthyContainers.has( RUNNING_CONTAINER.Id ) ).toBe( true );
		containers = [ { ...RUNNING_CONTAINER, State: 'exited' } ];
		await api.refreshContainers();

		const reviving = requestContainer( middleware, '*/*' );
		await startPending;
		// Docker reports the started container as running while start still awaits.
		containers = [ RUNNING_CONTAINER ];
		fetchImpl.mockReset().mockImplementation( () => new Promise( () => {} ) );
		await api.refreshContainers();
		const other = await requestContainer( middleware, '*/*' );
		finishStart();
		const revived = await reviving;

		expect( other.status ).toBe( 503 );
		expect( other.body ).toBe( 'Container not ready' );
		expect( revived.status ).toBe( 503 );
		expect( proxy ).not.toHaveBeenCalled();
	} );

	test( 'records an access time for a not-ready container', async () => {
		setupRunningImage();
		const { api, middleware } = await loadModules();

		const response = await requestContainer( middleware, '*/*' );

		expect( response.status ).toBe( 503 );
		expect( api.getContainerAccessTime( 'happy_turing' ) ).toBeDefined();
	} );

	test( 'does not probe an unlabeled container even with the local image prefix', async () => {
		containers = [ { ...RUNNING_CONTAINER, Image: `dserve-wpcalypso:${ SHA }`, Labels: {} } ];

		await loadModules();

		expect( fetchImpl ).not.toHaveBeenCalled();
	} );

	test( 'revives a dormant registry container before applying the gate', async () => {
		setupRunningImage();
		containers = [ { ...RUNNING_CONTAINER, State: 'created' } ];
		const { middleware } = await loadModules();

		const response = await requestContainer( middleware, '*/*' );

		expect( start ).toHaveBeenCalledOnce();
		expect( fetchImpl ).toHaveBeenCalledOnce();
		expect( response.status ).toBe( 503 );
		expect( proxy ).not.toHaveBeenCalled();
	} );

	test( 'deletes an unready container before checking image eligibility or readiness', async () => {
		containers = [ RUNNING_CONTAINER ];
		const { middleware } = await loadModules();

		const response = await requestContainer( middleware, '*/*', '/?delete' );

		expect( response.body ).toBe( 'Container happy_turing deleted' );
		expect( remove ).toHaveBeenCalledOnce();
		expect( proxy ).not.toHaveBeenCalled();
	} );

	// Calypso e2e loads `?image=<repo>:build-N`; a push during the run must not break it.
	test.each( [
		[ 'a recent branch head, built long ago', SHA, 100, true ],
		[ 'a superseded commit, built within the grace period', SUPERSEDED_SHA, hoursAgo( 2 ), true ],
		[ 'a superseded commit, built before the grace period', SUPERSEDED_SHA, hoursAgo( 4 ), false ],
		[ 'a branch head older than the max commit age', OTHER_SHA, hoursAgo( 4 ), false ],
		[
			'a superseded commit missing trunk as of the max base age, built within the grace period',
			SUPERSEDED_ON_OLD_TRUNK,
			hoursAgo( 2 ),
			false,
		],
		[ 'no commit, built within the grace period', undefined, hoursAgo( 2 ), false ],
		// git takes any ref: a branch name resolves to its head.
		[ 'a branch name, built within the grace period', 'origin/feature', hoursAgo( 2 ), false ],
		[
			'a commit never fetched, built within the grace period',
			UNFETCHED_SHA,
			hoursAgo( 2 ),
			false,
		],
	] )( 'image built from %s', async ( _name, sha, created, servable ) => {
		localImages = [
			{
				Id: 'sha256:build',
				RepoTags: [ BUILD_IMAGE ],
				Labels: VALID_LABELS,
				Created: created,
				sha,
			},
		];
		const { middleware, ImageNotBranchHead } = await loadModules();

		const result = await request( middleware, BUILD_IMAGE );

		if ( servable ) {
			expect( result ).toEqual( { redirect: 'https://container-happy-turing.calypso.live/' } );
			return;
		}
		expect( result.error ).toBeInstanceOf( ImageNotBranchHead );
		expect( result.error.message ).toBe( IMAGE_REFUSED );
		expect( createContainer ).not.toHaveBeenCalled();
	} );

	test.each( [
		[ 'an unknown env', UNKNOWN_ENV, DEFAULT_ENV ],
		[ 'a configured env', OTHER_ENV, OTHER_ENV ],
	] )( 'creates the container for %s in the env it resolves to', async ( _case, env, expected ) => {
		localImages = [
			{
				Id: 'sha256:build',
				RepoTags: [ BUILD_IMAGE ],
				Labels: VALID_LABELS,
				Created: 100,
				sha: SHA,
			},
		];
		const { middleware } = await loadModules();

		const result = await request( middleware, BUILD_IMAGE, 'calypso.live', env );

		expect( result ).toEqual( { redirect: 'https://container-happy-turing.calypso.live/' } );
		expect( createContainer.mock.calls[ 0 ][ 0 ] ).toMatchObject( {
			Labels: { calypsoEnvironment: expected },
		} );
	} );

	test( 'redirects an unknown env to the existing default-env container', async () => {
		localImages = [
			{
				Id: 'sha256:build',
				RepoTags: [ BUILD_IMAGE ],
				Labels: VALID_LABELS,
				Created: 100,
				sha: SHA,
			},
		];
		containers = [ { ...NEW_CONTAINER, Image: BUILD_IMAGE, ImageID: 'sha256:build' } ];
		const { middleware } = await loadModules();

		const result = await request( middleware, BUILD_IMAGE, 'calypso.live', UNKNOWN_ENV );

		expect( result ).toEqual( { redirect: 'https://container-happy-turing.calypso.live/' } );
		expect( createContainer ).not.toHaveBeenCalled();
	} );

	// Only the hash route can carry a head pushed since the last fetch.
	test( 'refuses an image built before the grace period from a commit never fetched without fetching', async () => {
		localImages = [
			{
				Id: 'sha256:build',
				RepoTags: [ BUILD_IMAGE ],
				Labels: VALID_LABELS,
				Created: hoursAgo( 4 ),
				sha: UNFETCHED_SHA,
			},
		];
		const { middleware, ImageNotBranchHead } = await loadModules();
		const fetchesBefore = git.fetches;

		const result = await request( middleware, BUILD_IMAGE );

		expect( result.error ).toBeInstanceOf( ImageNotBranchHead );
		expect( git.fetches - fetchesBefore ).toBe( 0 );
	} );

	// After a restart, the trunk base is unknown until the first fetch ends.
	test( 'waits for the first fetch to run a grace-period image', async () => {
		localImages = [
			{
				Id: 'sha256:build',
				RepoTags: [ BUILD_IMAGE ],
				Labels: VALID_LABELS,
				Created: hoursAgo( 2 ),
				sha: SUPERSEDED_SHA,
			},
		];
		const { middleware } = await loadModules( { refreshed: false } );

		const result = await request( middleware, BUILD_IMAGE );

		expect( result ).toEqual( { redirect: 'https://container-happy-turing.calypso.live/' } );
	} );

	test( 'does not redirect to an existing container of a superseded commit', async () => {
		localImages = [
			{
				Id: 'sha256:build',
				RepoTags: [ BUILD_IMAGE ],
				Labels: VALID_LABELS,
				Created: 100,
				sha: SUPERSEDED_SHA,
			},
		];
		containers = [ { ...NEW_CONTAINER, Image: BUILD_IMAGE, ImageID: 'sha256:build' } ];
		const { middleware, ImageNotBranchHead } = await loadModules();

		const result = await request( middleware, BUILD_IMAGE );

		expect( result.error ).toBeInstanceOf( ImageNotBranchHead );
	} );

	test.each( [
		[ 'refuses', 'created', 'before', 100, IMAGE_REFUSED ],
		[ 'refuses', 'running', 'before', 100, IMAGE_REFUSED ],
		// Served: reaches the proxy step, which fails on the portless container.
		[
			'serves',
			'running',
			'within',
			hoursAgo( 2 ),
			'Could not find port for container happy_turing',
		],
	] )(
		'%s the %s container of a superseded commit built %s the grace period',
		async ( _verb, state, _when, created, expectedError ) => {
			if ( _verb === 'serves' ) {
				vi.stubEnv( 'DSERVE_HEALTH_GATE_ENABLED', 'false' );
			}
			localImages = [
				{
					Id: 'sha256:build',
					RepoTags: [ BUILD_IMAGE ],
					Labels: VALID_LABELS,
					Created: created,
					sha: SUPERSEDED_SHA,
				},
			];
			containers = [
				{
					...NEW_CONTAINER,
					Image: BUILD_IMAGE,
					ImageID: 'sha256:build',
					State: state,
					Ports: [],
				},
			];
			const { api, middleware } = await loadModules();

			const result = await request( middleware, undefined, 'container-happy-turing.calypso.live' );

			expect( result.error.message ).toBe( expectedError );
			if ( _verb === 'refuses' ) {
				expect( start ).not.toHaveBeenCalled();
				expect( api.getContainerAccessTime( 'happy_turing' ) ).toBeUndefined();
			}
		}
	);

	test( 'tags a local image built from the commit when the registry dropped the tag', async () => {
		localImages = [
			{
				Id: 'sha256:build',
				RepoTags: [ BUILD_IMAGE ],
				Labels: VALID_LABELS,
				Created: 100,
				sha: SHA,
			},
		];
		const { middleware } = await loadModules();

		const result = await request( middleware, COMMIT_IMAGE );

		expect( tag ).toHaveBeenCalledWith( 'sha256:build', {
			repo: REPO,
			tag: `commit-${ SHA }`,
		} );
		expect( createContainer.mock.calls[ 0 ][ 0 ] ).toMatchObject( { Image: COMMIT_IMAGE } );
		expect( result ).toEqual( {
			redirect: 'https://container-happy-turing.calypso.live/',
		} );
	} );

	test( 'tags the newest local image when several were built from the commit', async () => {
		localImages = [
			{
				Id: 'sha256:old',
				RepoTags: [ `${ REPO }:build-1` ],
				Labels: VALID_LABELS,
				Created: 100,
				sha: SHA,
			},
			{
				Id: 'sha256:new',
				RepoTags: [ `${ REPO }:build-3` ],
				Labels: VALID_LABELS,
				Created: 300,
				sha: SHA,
			},
			{
				Id: 'sha256:mid',
				RepoTags: [ `${ REPO }:build-2` ],
				Labels: VALID_LABELS,
				Created: 200,
				sha: SHA,
			},
		];
		const { middleware } = await loadModules();

		const result = await request( middleware, COMMIT_IMAGE );

		expect( tag ).toHaveBeenCalledTimes( 1 );
		expect( tag.mock.calls[ 0 ][ 0 ] ).toBe( 'sha256:new' );
		expect( result.redirect ).toBeDefined();
	} );

	test( 'throws ImageNotFound when no local image was built from the commit', async () => {
		localImages = [
			{
				Id: 'sha256:other',
				RepoTags: [ BUILD_IMAGE, `${ REPO }:build-208012` ],
				Labels: VALID_LABELS,
				Created: 100,
				sha: OTHER_SHA,
			},
			{
				Id: 'sha256:prefix',
				RepoTags: [ `${ REPO }:build-2` ],
				Labels: VALID_LABELS,
				Created: 200,
				sha: `${ SHA }0`,
			},
			{
				Id: 'sha256:other-repo',
				RepoTags: [ `${ REPO }-other:build-1` ],
				Labels: VALID_LABELS,
				Created: 300,
				sha: SHA,
			},
		];
		const { middleware } = await loadModules();
		const { ImageNotFound } = await import( '../src/error' );

		const result = await request( middleware, COMMIT_IMAGE );

		expect( result.error ).toBeInstanceOf( ImageNotFound );
		expect( result.error.imageName ).toBe( COMMIT_IMAGE );
		expect( inspect.mock.calls ).toEqual( [ [ 'sha256:prefix' ], [ 'sha256:other' ] ] );
		expect( tag ).not.toHaveBeenCalled();
		expect( createContainer ).not.toHaveBeenCalled();
	} );

	test( 'ignores local images not built for Calypso Live', async () => {
		localImages = [
			{ Id: 'sha256:unlabelled', RepoTags: [ BUILD_IMAGE ], Created: 100, sha: SHA },
		];
		const { middleware } = await loadModules();
		const { ImageNotFound } = await import( '../src/error' );

		const result = await request( middleware, COMMIT_IMAGE );

		expect( result.error ).toBeInstanceOf( ImageNotFound );
		expect( inspect ).not.toHaveBeenCalled();
		expect( tag ).not.toHaveBeenCalled();
	} );

	test( 'throws ImageNotFound without a fallback for non-commit tags', async () => {
		localImages = [
			{
				Id: 'sha256:build',
				RepoTags: [ `${ REPO }:build-1` ],
				Labels: VALID_LABELS,
				Created: 100,
				sha: SHA,
			},
		];
		const { middleware } = await loadModules();
		const { ImageNotFound } = await import( '../src/error' );

		const result = await request( middleware, BUILD_IMAGE );

		expect( result.error ).toBeInstanceOf( ImageNotFound );
		expect( inspect ).not.toHaveBeenCalled();
		expect( tag ).not.toHaveBeenCalled();
	} );

	test( 'rethrows registry errors other than 404 without a fallback', async () => {
		const registryError = new Error( '(HTTP code 500) server error' );
		pull.mockRejectedValue( registryError );
		localImages = [
			{
				Id: 'sha256:build',
				RepoTags: [ BUILD_IMAGE ],
				Labels: VALID_LABELS,
				Created: 100,
				sha: SHA,
			},
		];
		const { middleware } = await loadModules();

		const result = await request( middleware, COMMIT_IMAGE );

		expect( result.error ).toBe( registryError );
		expect( inspect ).not.toHaveBeenCalled();
		expect( tag ).not.toHaveBeenCalled();
	} );

	test( 'escapes HTML in the streamed pull log', async () => {
		pull.mockResolvedValue( {} );
		followProgress.mockImplementation( ( _stream, onFinished, onProgress ) => {
			onProgress( { status: '</pre><script>alert(1)</script> & done' } );
			onFinished( null );
		} );
		const { middleware } = await loadModules();
		const writes: string[] = [];

		await new Promise< void >( resolve => {
			const res = {
				header: vi.fn(),
				status: () => res,
				write: ( chunk: string ) => writes.push( chunk ),
				end: resolve,
			};
			middleware( { query: { image: COMMIT_IMAGE } } as any, res as any, resolve );
		} );

		expect( writes[ 1 ] ).toMatch(
			/^\d+ - \{"status":"&lt;\/pre>&lt;script>alert\(1\)&lt;\/script> &amp; done"\}\n$/
		);
	} );

	test.each( [ [ 'inspecting', inspect ], [ 'tagging', tag ] ] )(
		'fails without creating a container when %s the local image fails',
		async ( _step, failingCall ) => {
			const dockerError = new Error( '(HTTP code 404) no such image' );
			failingCall.mockRejectedValue( dockerError );
			localImages = [
				{
					Id: 'sha256:build',
					RepoTags: [ BUILD_IMAGE ],
					Labels: VALID_LABELS,
					Created: 100,
					sha: SHA,
				},
			];
			const { middleware } = await loadModules();

			const result = await request( middleware, COMMIT_IMAGE );

			expect( result.error ).toBe( dockerError );
			expect( createContainer ).not.toHaveBeenCalled();
		}
	);
} );
