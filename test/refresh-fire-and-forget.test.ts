import { beforeEach, describe, expect, test, vi } from 'vitest';

describe( 'refreshContainers fire-and-forget invariant', () => {
	const listContainers = vi.fn();
	const pollUntilHealthy = vi.fn();

	beforeEach( () => {
		vi.resetModules();
		vi.clearAllMocks();

		listContainers.mockResolvedValue( [
			{
				Id: 'cid-fire-and-forget',
				Image: 'dserve-wpcalypso:facef00d',
				State: 'running',
				Ports: [ { PublicPort: 30000 } ],
				Labels: { calypsoEnvironment: 'calypso' },
			},
		] );

		vi.doMock( 'dockerode', () => ( {
			// A function, not an arrow, as dserve constructs it with `new`.
			default: vi.fn( function () {
				return { listContainers };
			} ),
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
		vi.doMock( '../src/health', () => ( {
			pollUntilHealthy,
			probeContainerHealth: vi.fn(),
		} ) );
	} );

	test( 'refreshContainers resolves without waiting for probes to complete', async () => {
		// Probe promise that never resolves. If refreshContainers were to await
		// the fire-and-forget probe chain, this test would hang until vitest's
		// default 5s timeout and fail.
		pollUntilHealthy.mockReturnValueOnce( new Promise( () => {} ) );

		const { refreshContainers, state } = await import( '../src/api' );

		const start = Date.now();
		await refreshContainers();
		const elapsed = Date.now() - start;

		expect( elapsed ).toBeLessThan( 500 );

		// The probe did start — sanity check that the scan actually kicked it off
		// rather than skipping the container on some predicate.
		expect( state.probingContainers.has( 'cid-fire-and-forget' ) ).toBe( true );
		expect( pollUntilHealthy ).toHaveBeenCalledTimes( 1 );
	} );
} );
