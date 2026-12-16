import type { ContainerInfo } from 'dockerode';
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from 'vitest';

describe( 'dserve restart recovery', () => {
	let fetchImpl: Mock;
	const listContainers = vi.fn();
	const increment = vi.fn();
	const warn = vi.fn();
	const info = vi.fn();
	const container: ContainerInfo = {
		Id: 'post-restart-id',
		Names: [ '/restored_container' ],
		Image: 'dserve-wpcalypso:abc123',
		ImageID: 'sha256:local-image',
		State: 'running',
		Status: 'Up',
		Ports: [ { IP: '0.0.0.0', PrivatePort: 3000, PublicPort: 54321, Type: 'tcp' } ],
		Labels: { calypsoEnvironment: 'calypso' },
		Command: 'node server.js',
		Created: Math.floor( Date.now() / 1000 ),
		HostConfig: { NetworkMode: 'bridge' },
		NetworkSettings: { Networks: {} },
		Mounts: [],
	};

	beforeEach( () => {
		vi.resetModules();
		vi.clearAllMocks();
		listContainers.mockReset().mockResolvedValue( [ container ] );
		vi.doMock( 'dockerode', () => ( {
			default: vi.fn( function () {
				return { listContainers };
			} ),
		} ) );
		vi.doMock( '../src/stats', () => ( { increment } ) );

		fetchImpl = vi.fn().mockResolvedValue( { status: 200 } );

		// Global fetch is called by ensureHealthProbeFor → pollUntilHealthy. Stub it so
		// tests can control probe responses without real network calls.
		vi.stubGlobal( 'fetch', fetchImpl );

		vi.doMock( '../src/builder', () => ( {
			pendingHashes: new Set(),
		} ) );

		vi.doMock( '../src/logger', () => ( {
			l: {
				info,
				warn,
				error: vi.fn(),
			},
		} ) );
	} );

	afterEach( () => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	} );

	test( 'marks an existing running container healthy after the first refresh', async () => {
		const { refreshContainers, state } = await import( '../src/api' );

		await refreshContainers();

		expect( listContainers ).toHaveBeenCalledWith( { all: true } );
		await vi.waitFor( () => expect( state.healthyContainers.has( container.Id ) ).toBe( true ) );
		expect( state.probingContainers.has( container.Id ) ).toBe( false );
		expect( fetchImpl.mock.calls[ 0 ][ 0 ] ).toBe( 'http://127.0.0.1:54321/health' );
	} );

	test( 'aborts an in-flight poll when Docker still lists the container as exited', async () => {
		vi.useFakeTimers();
		fetchImpl.mockResolvedValue( { status: 503 } );
		const { ensureHealthProbeFor, refreshContainers, state } = await import( '../src/api' );
		state.containers.set( container.Id, container );
		const probe = ensureHealthProbeFor( container );
		expect( fetchImpl ).toHaveBeenCalledTimes( 1 );

		listContainers.mockResolvedValueOnce( [ { ...container, State: 'exited' } ] );
		await refreshContainers();
		await vi.runAllTimersAsync();
		await probe;

		expect( increment ).toHaveBeenCalledWith( 'health.probe.aborted' );
		expect( increment ).not.toHaveBeenCalledWith( 'health.probe.fail_open' );
		expect( state.healthyContainers.has( container.Id ) ).toBe( false );
		expect( state.probingContainers.has( container.Id ) ).toBe( false );
		expect( fetchImpl ).toHaveBeenCalledTimes( 1 );
		expect( info ).toHaveBeenCalledWith(
			expect.objectContaining( { containerId: container.Id } ),
			'Health probe aborted (container gone or stopped)'
		);
	} );

	test( 'aborts an in-flight poll when Docker drops the container from the listing', async () => {
		vi.useFakeTimers();
		fetchImpl.mockResolvedValue( { status: 503 } );
		const { ensureHealthProbeFor, refreshContainers, state } = await import( '../src/api' );
		state.containers.set( container.Id, container );
		const probe = ensureHealthProbeFor( container );
		expect( fetchImpl ).toHaveBeenCalledTimes( 1 );

		listContainers.mockResolvedValueOnce( [] );
		await refreshContainers();
		await vi.runAllTimersAsync();
		await probe;

		expect( increment ).toHaveBeenCalledWith( 'health.probe.aborted' );
		expect( state.healthyContainers.has( container.Id ) ).toBe( false );
		expect( state.probingContainers.has( container.Id ) ).toBe( false );
		expect( fetchImpl ).toHaveBeenCalledTimes( 1 );
	} );

	test( 'fails open at the probe ceiling and logs the registry image', async () => {
		vi.useFakeTimers();
		fetchImpl.mockResolvedValue( { status: 503 } );
		const image = 'registry.a8c.com/calypso/app:build-208013';
		listContainers.mockResolvedValueOnce( [ { ...container, Image: image } ] );
		const { refreshContainers, state } = await import( '../src/api' );

		await refreshContainers();
		await vi.advanceTimersByTimeAsync( 29_999 );
		expect( state.healthyContainers.has( container.Id ) ).toBe( false );
		await vi.advanceTimersByTimeAsync( 1 );

		expect( state.healthyContainers.has( container.Id ) ).toBe( true );
		expect( increment ).toHaveBeenCalledWith( 'health.probe.fail_open' );
		expect( warn ).toHaveBeenCalledWith(
			{ containerId: container.Id, image, freePort: 54321 },
			'Container /health did not return 200 before ceiling; failing open'
		);
	} );

	test( 'logs the commit hash of a local image at the probe ceiling', async () => {
		vi.useFakeTimers();
		fetchImpl.mockResolvedValue( { status: 503 } );
		const sha = 'abc123';
		listContainers.mockResolvedValueOnce( [ { ...container, Image: `dserve-wpcalypso:${ sha }` } ] );
		const { refreshContainers } = await import( '../src/api' );
		await refreshContainers();
		await vi.advanceTimersByTimeAsync( 29_999 );
		await vi.advanceTimersByTimeAsync( 1 );

		expect( warn ).toHaveBeenCalledWith(
			{ containerId: container.Id, commitHash: sha, freePort: 54321 },
			'Container /health did not return 200 before ceiling; failing open'
		);
	} );

	test( 'prunes unlisted healthy ids and keeps listed ones on refreshContainers', async () => {
		const { refreshContainers, state } = await import( '../src/api' );
		state.healthyContainers = new Set( [ 'gone', container.Id ] );
		listContainers.mockResolvedValueOnce( [ container ] );

		await refreshContainers();

		expect( state.healthyContainers.has( 'gone' ) ).toBe( false );
		expect( state.healthyContainers.has( container.Id ) ).toBe( true );
		expect( fetchImpl ).not.toHaveBeenCalled();
	} );

	test( 'keeps one poll loop across a transiently empty listing', async () => {
		vi.useFakeTimers();
		fetchImpl.mockResolvedValueOnce( { status: 503 } );
		listContainers.mockResolvedValueOnce( [ container ] )
			.mockResolvedValueOnce( [] )
			.mockResolvedValueOnce( [ container ] );
		const { refreshContainers, state } = await import( '../src/api' );

		await refreshContainers();
		await refreshContainers();
		await refreshContainers();
		await vi.runAllTimersAsync();

		expect( increment.mock.calls.filter( ( [ metric ] ) => metric === 'health.probe.started' ) )
			.toHaveLength( 1 );
		expect( fetchImpl ).toHaveBeenCalledTimes( 2 );
		expect( state.healthyContainers.has( container.Id ) ).toBe( true );
	} );
} );
