import { beforeEach, describe, expect, test, vi } from 'vitest';

describe( 'ensureHealthProbeFor', () => {
	const pollUntilHealthy = vi.fn();
	const increment = vi.fn();

	beforeEach( () => {
		vi.resetModules();
		vi.clearAllMocks();

		vi.doMock( '../src/health', () => ( {
			pollUntilHealthy: pollUntilHealthy.mockResolvedValue( 'healthy' ),
			probeContainerHealth: vi.fn(),
		} ) );
		vi.doMock( '../src/stats', () => ( {
			increment,
			decrement: vi.fn(),
			gauge: vi.fn(),
			timing: vi.fn(),
		} ) );
		vi.doMock( '../src/builder', () => ( {
			pendingHashes: new Set(),
		} ) );
		vi.doMock( '../src/logger', () => ( {
			l: {
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
			},
		} ) );
	} );

	const runningDserveContainer = ( id: string, hash: string, port: number ): any => ( {
		Id: id,
		Image: `dserve-wpcalypso:${ hash }`,
		State: 'running',
		Ports: [ { PublicPort: port } ],
		Labels: { calypsoEnvironment: 'calypso' },
	} );

	test( 'starts a probe when the container is not healthy and not already being probed', async () => {
		const { ensureHealthProbeFor, state } = await import( '../src/api' );
		state.containers = new Map();
		state.healthyContainers = new Set();
		state.probingContainers = new Map();

		const container = runningDserveContainer( 'cid-1', 'abcdef', 12345 );
		state.containers.set( container.Id, container );

		ensureHealthProbeFor( container );

		expect( pollUntilHealthy ).toHaveBeenCalledTimes( 1 );
		expect( pollUntilHealthy.mock.calls[ 0 ][ 0 ] ).toMatchObject( {
			port: 12345,
			healthPath: '/health',
			intervalMs: 500,
			ceilingMs: 30000,
			probeTimeoutMs: 1000,
		} );
		expect( state.probingContainers.has( 'cid-1' ) ).toBe( true );
		expect( increment ).toHaveBeenCalledWith( 'health.probe.started' );
	} );

	test( 'does not start a probe for a container already marked healthy', async () => {
		const { ensureHealthProbeFor, state } = await import( '../src/api' );
		state.containers = new Map();
		state.healthyContainers = new Set( [ 'cid-1' ] );
		state.probingContainers = new Map();

		const container = runningDserveContainer( 'cid-1', 'abcdef', 12345 );
		state.containers.set( container.Id, container );

		ensureHealthProbeFor( container );

		expect( pollUntilHealthy ).not.toHaveBeenCalled();
	} );

	test( 'does not start a duplicate probe when one is already in flight', async () => {
		const { ensureHealthProbeFor, state } = await import( '../src/api' );
		state.containers = new Map();
		state.healthyContainers = new Set();
		state.probingContainers = new Map( [ [ 'cid-1', Symbol() ] ] );

		const container = runningDserveContainer( 'cid-1', 'abcdef', 12345 );
		state.containers.set( container.Id, container );

		ensureHealthProbeFor( container );

		expect( pollUntilHealthy ).not.toHaveBeenCalled();
	} );

	test( 'skips containers without the dserve environment label', async () => {
		const { ensureHealthProbeFor, state } = await import( '../src/api' );
		state.containers = new Map();
		state.healthyContainers = new Set();
		state.probingContainers = new Map();

		const container: any = {
			Id: 'cid-1',
			Image: 'nginx:latest',
			State: 'running',
			Ports: [ { PublicPort: 80 } ],
			Labels: {},
		};
		state.containers.set( container.Id, container );

		ensureHealthProbeFor( container );

		expect( pollUntilHealthy ).not.toHaveBeenCalled();
	} );

	test( 'skips containers that have no published port yet', async () => {
		const { ensureHealthProbeFor, state } = await import( '../src/api' );
		state.containers = new Map();
		state.healthyContainers = new Set();
		state.probingContainers = new Map();

		const container: any = {
			Id: 'cid-1',
			Image: 'dserve-wpcalypso:abcdef',
			State: 'running',
			Ports: [] as Array< { PublicPort: number } >,
			Labels: { calypsoEnvironment: 'calypso' },
		};
		state.containers.set( container.Id, container );

		ensureHealthProbeFor( container );

		expect( pollUntilHealthy ).not.toHaveBeenCalled();
		expect( state.probingContainers.has( 'cid-1' ) ).toBe( false );
	} );

	test( 'removes the id from probingContainers once the probe resolves and marks healthy', async () => {
		const { ensureHealthProbeFor, state } = await import( '../src/api' );
		state.containers = new Map();
		state.healthyContainers = new Set();
		state.probingContainers = new Map();

		const container = runningDserveContainer( 'cid-1', 'abcdef', 12345 );
		state.containers.set( container.Id, container );

		await ensureHealthProbeFor( container );

		expect( state.probingContainers.has( 'cid-1' ) ).toBe( false );
		expect( state.healthyContainers.has( 'cid-1' ) ).toBe( true );
		expect( increment ).toHaveBeenCalledWith( 'health.probe.started' );
		expect( increment ).toHaveBeenCalledWith( 'health.probe.healthy' );
	} );

	test( 'emits health.probe.fail_open and marks healthy on ceiling-exceeded', async () => {
		pollUntilHealthy.mockResolvedValueOnce( 'ceiling-exceeded' );
		const { ensureHealthProbeFor, state } = await import( '../src/api' );
		state.containers = new Map();
		state.healthyContainers = new Set();
		state.probingContainers = new Map();

		const container = runningDserveContainer( 'cid-1', 'abcdef', 12345 );
		state.containers.set( container.Id, container );

		await ensureHealthProbeFor( container );

		expect( state.probingContainers.has( 'cid-1' ) ).toBe( false );
		expect( state.healthyContainers.has( 'cid-1' ) ).toBe( true );
		expect( increment ).toHaveBeenCalledWith( 'health.probe.fail_open' );
	} );

	test( 'emits health.probe.aborted when the probe loop is aborted', async () => {
		pollUntilHealthy.mockResolvedValueOnce( 'aborted' );
		const { ensureHealthProbeFor, state } = await import( '../src/api' );
		state.containers = new Map();
		state.healthyContainers = new Set();
		state.probingContainers = new Map();

		const container = runningDserveContainer( 'cid-1', 'abcdef', 12345 );
		state.containers.set( container.Id, container );

		await ensureHealthProbeFor( container );

		expect( state.probingContainers.has( 'cid-1' ) ).toBe( false );
		// Aborted path explicitly does NOT mark healthy.
		expect( state.healthyContainers.has( 'cid-1' ) ).toBe( false );
		expect( increment ).toHaveBeenCalledWith( 'health.probe.aborted' );
	} );

	test( 'emits health.probe.error when pollUntilHealthy rejects unexpectedly', async () => {
		pollUntilHealthy.mockRejectedValueOnce( new Error( 'boom' ) );
		const { ensureHealthProbeFor, state } = await import( '../src/api' );
		state.containers = new Map();
		state.healthyContainers = new Set();
		state.probingContainers = new Map();

		const container = runningDserveContainer( 'cid-1', 'abcdef', 12345 );
		state.containers.set( container.Id, container );

		await ensureHealthProbeFor( container );

		// Cleanup still runs on the error branch.
		expect( state.probingContainers.has( 'cid-1' ) ).toBe( false );
		// Error path explicitly does NOT mark healthy.
		expect( state.healthyContainers.has( 'cid-1' ) ).toBe( false );
		expect( increment ).toHaveBeenCalledWith( 'health.probe.error' );
	} );
} );
