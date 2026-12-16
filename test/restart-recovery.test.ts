import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from 'vitest';

describe( 'dserve restart recovery', () => {
	let fetchImpl: Mock;

	beforeEach( () => {
		vi.resetModules();

		fetchImpl = vi.fn().mockResolvedValue( { status: 200 } );

		// Global fetch is called by ensureHealthProbeFor → pollUntilHealthy. Stub it so
		// tests can control probe responses without real network calls.
		vi.stubGlobal( 'fetch', fetchImpl );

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

	afterEach( () => {
		vi.unstubAllGlobals();
	} );

	test( 'a running container discovered via refresh (not startContainer) eventually becomes healthy', async () => {
		const {
			ensureHealthProbesForRunningContainers,
			state,
		} = await import( '../src/api' );

		// Simulate the state dserve would be in right after a restart: containers
		// known from the Docker daemon (via refreshContainers) but healthyContainers
		// empty because the in-memory set was lost on restart.
		state.containers = new Map( [
			[
				'post-restart-id',
				{
					Id: 'post-restart-id',
					Image: 'dserve-wpcalypso:abc123',
					State: 'running',
					Ports: [ { PublicPort: 54321 } ],
					Labels: { calypsoEnvironment: 'calypso' },
				},
			],
		] as any );
		state.healthyContainers = new Set();
		state.probingContainers = new Set();

		// In production this is called fire-and-forget from refreshContainers, but
		// the function returns a Promise<void> explicitly so tests can await the
		// full chain deterministically without microtask bookkeeping.
		await ensureHealthProbesForRunningContainers();

		expect( state.healthyContainers.has( 'post-restart-id' ) ).toBe( true );
		expect( state.probingContainers.has( 'post-restart-id' ) ).toBe( false );

		// Proves the real pollUntilHealthy → probeContainerHealth → fetch path ran,
		// not a mock shortcut.
		expect( fetchImpl ).toHaveBeenCalled();
		const url = fetchImpl.mock.calls[ 0 ][ 0 ];
		expect( url ).toBe( 'http://127.0.0.1:54321/health' );
	} );
} );
